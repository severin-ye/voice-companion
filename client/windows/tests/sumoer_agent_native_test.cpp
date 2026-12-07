#include "../runner/agent_security.h"

#include <windows.h>
#include <aclapi.h>
#include <winioctl.h>

#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vector>

namespace {
void Require(bool condition, const char* reason) {
  if (!condition) throw std::runtime_error(reason);
}

void CheckAcl(const std::filesystem::path& path, bool protected_directory) {
  HANDLE token = nullptr;
  Require(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) != 0, "token");
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &size);
  std::vector<BYTE> buffer(size);
  const bool got_user = GetTokenInformation(token, TokenUser, buffer.data(), size, &size) != 0;
  CloseHandle(token);
  Require(got_user, "current SID");
  PSID user = reinterpret_cast<TOKEN_USER*>(buffer.data())->User.Sid;
  BYTE system[SECURITY_MAX_SID_SIZE]{};
  size = sizeof(system);
  Require(CreateWellKnownSid(WinLocalSystemSid, nullptr, system, &size) != 0, "SYSTEM SID");

  PACL acl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  Require(GetNamedSecurityInfoW(path.c_str(), SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION, nullptr, nullptr, &acl, nullptr, &descriptor) ==
      ERROR_SUCCESS, "read ACL");
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  const bool got_control = GetSecurityDescriptorControl(descriptor, &control, &revision) != 0;
  bool valid = got_control && acl && acl->AceCount == 2;
  bool user_found = false, system_found = false;
  if (valid) {
    for (DWORD i = 0; i < acl->AceCount; ++i) {
      void* raw = nullptr;
      if (!GetAce(acl, i, &raw)) { valid = false; break; }
      auto ace = static_cast<ACCESS_ALLOWED_ACE*>(raw);
      PSID sid = &ace->SidStart;
      valid = valid && ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE &&
          ace->Mask == FILE_ALL_ACCESS;
      if (EqualSid(sid, user)) user_found = true;
      else if (EqualSid(sid, system)) system_found = true;
      else valid = false;
    }
  }
  const bool is_protected = (control & SE_DACL_PROTECTED) != 0;
  LocalFree(descriptor);
  Require(valid && user_found && system_found, "ACL grants only current user and SYSTEM");
  Require(!protected_directory || is_protected, "directory DACL blocks inheritance");
}

// Junctions do not require symlink privileges. This is an isolated mount-point
// fixture, never a change to user data or an installed application.
void CreateJunction(const std::filesystem::path& link,
                    const std::filesystem::path& target) {
  std::filesystem::create_directory(link);
  const auto substitute = L"\\??\\" + target.wstring();
  const auto print = target.wstring();
  struct MountPoint {
    DWORD tag;
    WORD length;
    WORD reserved;
    WORD substitute_offset;
    WORD substitute_length;
    WORD print_offset;
    WORD print_length;
    wchar_t path[32768];
  } data{};
  data.tag = IO_REPARSE_TAG_MOUNT_POINT;
  data.substitute_length = static_cast<WORD>(substitute.size() * sizeof(wchar_t));
  data.print_offset = static_cast<WORD>(data.substitute_length + sizeof(wchar_t));
  data.print_length = static_cast<WORD>(print.size() * sizeof(wchar_t));
  memcpy(data.path, substitute.c_str(), data.print_offset);
  memcpy(reinterpret_cast<BYTE*>(data.path) + data.print_offset,
         print.c_str(), data.print_length + sizeof(wchar_t));
  data.length = static_cast<WORD>(8 + data.print_offset + data.print_length + sizeof(wchar_t));
  HANDLE handle = CreateFileW(link.c_str(), GENERIC_WRITE, 0, nullptr,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, nullptr);
  Require(handle != INVALID_HANDLE_VALUE, "open junction fixture");
  DWORD returned = 0;
  const bool created = DeviceIoControl(handle, FSCTL_SET_REPARSE_POINT, &data,
      data.length + 8, nullptr, 0, &returned, nullptr) != 0;
  CloseHandle(handle);
  Require(created, "create junction fixture");
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc != 2) return 2;
  const auto root = std::filesystem::absolute(argv[1]);
  // A failed earlier run is evidence; never silently reuse or erase it.
  if (std::filesystem::exists(root)) return 3;
  std::filesystem::create_directory(root);
  std::ofstream(root / "fixture-owner.txt") << "sumoer-agent-native-1112 isolated native test\n";
  try {
    using sumoer::IsBackgroundLaunch;
    Require(!IsBackgroundLaunch({}), "ordinary GUI remains foreground policy");
    Require(IsBackgroundLaunch({L"--background"}), "background option");
    Require(IsBackgroundLaunch({L"--agent-host"}), "agent-host alias");
    Require(IsBackgroundLaunch({L"--sumoer-user-data-dir=C:\\isolated", L"--background"}), "argument order");
    Require(!IsBackgroundLaunch({L"--background=false", L"background"}), "exact flag parsing");
    const auto agent = root / "agent";
    Require(sumoer::ProtectAgentDirectory(agent.wstring()), "create protected directory");
    CheckAcl(agent, true);
    std::ofstream(agent / "instance.json.tmp") << "isolated-test-no-token\n";
    CheckAcl(agent / "instance.json.tmp", false);
    Require(sumoer::ProtectAgentDirectory(agent.wstring()), "repeat protection");
    Require(!sumoer::ProtectAgentDirectory(L"agent"), "reject relative path");
    Require(!sumoer::ProtectAgentDirectory(L"C:\\"), "reject drive root");
    Require(!sumoer::ProtectAgentDirectory(root.wstring()), "reject non-agent directory");
    Require(!sumoer::ProtectAgentDirectory((root / ".." / "agent").wstring()), "reject dot traversal");
    Require(!sumoer::ProtectAgentDirectory(agent.wstring() + L":stream"), "reject alternate stream");
    Require(!sumoer::ProtectAgentDirectory(L"\\\\?\\" + agent.wstring()), "reject device namespace");
    Require(!sumoer::ProtectAgentDirectory((root / "missing" / "agent").wstring()), "do not create parents");
    const auto existing_parent = root / "preexisting";
    std::filesystem::create_directory(existing_parent);
    const auto existing_agent = existing_parent / "agent";
    std::filesystem::create_directory(existing_agent);
    std::ofstream(existing_agent / "instance.json") << "stale-isolated-test\n";
    Require(sumoer::ProtectAgentDirectory(existing_agent.wstring()), "protect existing owned directory");
    CheckAcl(existing_agent, true);
    CheckAcl(existing_agent / "instance.json", false);
    const auto hard_link = agent / "hard-link";
    Require(CreateHardLinkW(hard_link.c_str(), (existing_agent / "instance.json").c_str(), nullptr) != 0, "create isolated hard link");
    Require(!sumoer::ProtectAgentDirectory(agent.wstring()), "reject hard link before ACL propagation");
    std::filesystem::remove(hard_link);
    const auto redirect = root / "redirect";
    const auto junction = root / "junction";
    std::filesystem::create_directory(redirect);
    CreateJunction(junction, redirect);
    Require(!sumoer::ProtectAgentDirectory((junction / "agent").wstring()), "reject ancestor junction");
    Require(!std::filesystem::exists(redirect / "agent"), "junction target untouched");
    CreateJunction(agent / "linked-child", redirect);
    Require(!sumoer::ProtectAgentDirectory(agent.wstring()), "reject child junction before ACL propagation");
    Require(RemoveDirectoryW((agent / "linked-child").c_str()) != 0, "remove child junction only");
    const auto linked_parent = root / "linked-final";
    std::filesystem::create_directory(linked_parent);
    CreateJunction(linked_parent / "agent", redirect);
    Require(!sumoer::ProtectAgentDirectory((linked_parent / "agent").wstring()), "reject final junction");
    // No recursive deletion crosses either junction.
    Require(RemoveDirectoryW((linked_parent / "agent").c_str()) != 0, "remove final junction only");
    Require(RemoveDirectoryW(junction.c_str()) != 0, "remove ancestor junction only");
    std::filesystem::remove(linked_parent);
    std::filesystem::remove(redirect);
    std::filesystem::remove(existing_agent / "instance.json");
    std::filesystem::remove(existing_agent);
    std::filesystem::remove(existing_parent);
    std::filesystem::remove(agent / "instance.json.tmp");
    std::filesystem::remove(agent);
    std::filesystem::remove(root / "fixture-owner.txt");
    std::filesystem::remove(root);
    std::cout << "PASS background parsing, current-user/SYSTEM DACL, inherited file ACL, unsafe paths, junction rejection; isolated fixtures removed\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "FAIL " << error.what() << "; retained fixture: " << root.string() << '\n';
    return 1;
  }
}
