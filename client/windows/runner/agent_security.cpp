#include "agent_security.h"

#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <filesystem>
#include <memory>

namespace sumoer {
namespace {
struct HandleCloser {
  void operator()(void* value) const {
    if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
  }
};
using Handle = std::unique_ptr<void, HandleCloser>;
struct LocalCloser {
  void operator()(void* value) const { if (value) LocalFree(value); }
};
using LocalMemory = std::unique_ptr<void, LocalCloser>;

bool IsDirectoryWithoutLink(HANDLE handle) {
  FILE_ATTRIBUTE_TAG_INFO info{};
  return GetFileInformationByHandleEx(handle, FileAttributeTagInfo, &info,
                                     sizeof(info)) &&
         (info.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
         !(info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
}

bool IsOwnedBy(HANDLE handle, PSID user) {
  PSID owner = nullptr;
  PSECURITY_DESCRIPTOR raw = nullptr;
  if (GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION,
          &owner, nullptr, nullptr, nullptr, &raw) != ERROR_SUCCESS) return false;
  LocalMemory descriptor(raw);
  return owner && EqualSid(owner, user);
}

bool CheckExistingFiles(const std::filesystem::path& path, PSID user,
                        std::vector<Handle>& files) {
  // SetSecurityInfo may propagate inheritable ACEs. Never let propagation
  // touch a linked target, another owner's file, or an unexpected subtree.
  WIN32_FIND_DATAW entry{};
  const HANDLE search = FindFirstFileW((path / L"*").c_str(), &entry);
  if (search == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_FILE_NOT_FOUND;
  bool safe = true;
  do {
    if (wcscmp(entry.cFileName, L".") == 0 || wcscmp(entry.cFileName, L"..") == 0) continue;
    if (files.size() >= 32 || (entry.dwFileAttributes &
        (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY))) {
      safe = false;
      break;
    }
    Handle file(CreateFileW((path / entry.cFileName).c_str(),
        FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ, nullptr,
        OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    FILE_STANDARD_INFO standard{};
    if (file.get() == INVALID_HANDLE_VALUE ||
        !GetFileInformationByHandleEx(file.get(), FileAttributeTagInfo,
            &attributes, sizeof(attributes)) ||
        (attributes.FileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) ||
        !GetFileInformationByHandleEx(file.get(), FileStandardInfo,
            &standard, sizeof(standard)) || standard.NumberOfLinks != 1 ||
        !IsOwnedBy(file.get(), user)) {
      safe = false;
      break;
    }
    files.push_back(std::move(file));
  } while (FindNextFileW(search, &entry));
  const DWORD last_error = GetLastError();
  FindClose(search);
  return safe && last_error == ERROR_NO_MORE_FILES;
}
}  // namespace

bool IsBackgroundLaunch(const std::vector<std::wstring>& arguments) {
  for (const auto& argument : arguments) {
    if (argument == L"--background" || argument == L"--agent-host") return true;
  }
  return false;
}

bool ProtectAgentDirectory(const std::wstring& value) {
  // Accept ordinary drive-absolute paths only: no device namespaces, UNC,
  // alternate streams, dot aliases or Win32 trailing-dot/space aliases.
  if (value.size() < 4 || value[1] != L':' ||
      !((value[0] >= L'A' && value[0] <= L'Z') ||
        (value[0] >= L'a' && value[0] <= L'z')) ||
      (value[2] != L'\\' && value[2] != L'/')) return false;
  if (value.find(L':', 2) != std::wstring::npos ||
      value.find(L'\0') != std::wstring::npos) return false;
  const std::filesystem::path path(value);
  if (!path.is_absolute() ||
      _wcsicmp(path.filename().c_str(), L"agent") != 0) return false;
  for (const auto& component : path.relative_path()) {
    const auto part = component.wstring();
    if (part.empty() || part == L"." || part == L".." ||
        part.back() == L'.' || part.back() == L' ') return false;
  }

  HANDLE raw_token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw_token)) return false;
  Handle token(raw_token);
  DWORD bytes = 0;
  GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
  if (!bytes) return false;
  std::vector<BYTE> user_buffer(bytes);
  if (!GetTokenInformation(token.get(), TokenUser, user_buffer.data(), bytes,
                           &bytes)) return false;
  PSID user = reinterpret_cast<TOKEN_USER*>(user_buffer.data())->User.Sid;
  LPWSTR raw_sid = nullptr;
  if (!ConvertSidToStringSidW(user, &raw_sid)) return false;
  LocalMemory sid(raw_sid);
  // Inheritance supplies the same restricted access to newly published files.
  const auto sddl = L"O:" + std::wstring(raw_sid) +
      L"D:P(A;OICI;FA;;;" + std::wstring(raw_sid) + L")(A;OICI;FA;;;SY)";
  PSECURITY_DESCRIPTOR raw_descriptor = nullptr;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
          sddl.c_str(), SDDL_REVISION_1, &raw_descriptor, nullptr)) return false;
  LocalMemory descriptor(raw_descriptor);

  // Hold every parent without delete/write sharing until the child has been
  // checked and protected. Refuse reparse points anywhere in the path.
  std::vector<Handle> parents;
  auto cursor = path.root_path();
  std::vector<std::filesystem::path> ancestors{cursor};
  for (const auto& component : path.parent_path().relative_path()) {
    cursor /= component;
    ancestors.push_back(cursor);
  }
  for (const auto& ancestor : ancestors) {
    Handle parent(CreateFileW(ancestor.c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
    if (parent.get() == INVALID_HANDLE_VALUE ||
        !IsDirectoryWithoutLink(parent.get())) return false;
    parents.push_back(std::move(parent));
  }

  SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES),
                                  raw_descriptor, FALSE};
  if (!CreateDirectoryW(path.c_str(), &attributes) &&
      GetLastError() != ERROR_ALREADY_EXISTS) return false;
  Handle directory(CreateFileW(path.c_str(), READ_CONTROL | WRITE_DAC |
      FILE_READ_ATTRIBUTES, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr));
  if (directory.get() == INVALID_HANDLE_VALUE ||
      !IsDirectoryWithoutLink(directory.get())) return false;
  if (!IsOwnedBy(directory.get(), user)) return false;
  std::vector<Handle> existing_files;
  if (!CheckExistingFiles(path, user, existing_files)) return false;

  BOOL present = FALSE, defaulted = FALSE;
  PACL acl = nullptr;
  if (!GetSecurityDescriptorDacl(raw_descriptor, &present, &acl, &defaulted) ||
      !present || !acl) return false;
  if (SetSecurityInfo(directory.get(), SE_FILE_OBJECT,
          DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
          nullptr, nullptr, acl, nullptr) != ERROR_SUCCESS) return false;

  PSECURITY_DESCRIPTOR raw_verified = nullptr;
  PACL verified_acl = nullptr;
  if (GetSecurityInfo(directory.get(), SE_FILE_OBJECT,
          DACL_SECURITY_INFORMATION, nullptr, nullptr, &verified_acl, nullptr,
          &raw_verified) != ERROR_SUCCESS) return false;
  LocalMemory verified(raw_verified);
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(raw_verified, &control, &revision) ||
      !(control & SE_DACL_PROTECTED) || !verified_acl ||
      verified_acl->AceCount != 2) return false;
  BYTE system_buffer[SECURITY_MAX_SID_SIZE]{};
  DWORD system_size = sizeof(system_buffer);
  if (!CreateWellKnownSid(WinLocalSystemSid, nullptr, system_buffer,
                          &system_size)) return false;
  bool found_user = false, found_system = false;
  for (DWORD i = 0; i < verified_acl->AceCount; ++i) {
    void* raw_ace = nullptr;
    if (!GetAce(verified_acl, i, &raw_ace)) return false;
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw_ace);
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE ||
        ace->Mask != FILE_ALL_ACCESS ||
        (ace->Header.AceFlags & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) !=
            (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) return false;
    PSID ace_sid = const_cast<DWORD*>(&ace->SidStart);
    if (EqualSid(ace_sid, user)) found_user = true;
    else if (EqualSid(ace_sid, system_buffer)) found_system = true;
    else return false;
  }
  return found_user && found_system;
}
}  // namespace sumoer
