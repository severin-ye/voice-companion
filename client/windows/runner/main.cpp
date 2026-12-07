#include <flutter/dart_project.h>
#include <flutter/flutter_view_controller.h>
#include <windows.h>
#include <shellapi.h>
#include <filesystem>
#include <cstdint>

#include "flutter_window.h"
#include "agent_security.h"
#include "utils.h"

namespace {
// Scope the window to the same canonical data directory as its backend. Test
// copies can run independently; opening the same installation raises its window.
std::wstring InstanceName() {
  wchar_t profile[32768]{};
  const DWORD profile_length = GetEnvironmentVariableW(L"USERPROFILE", profile, 32768);
  std::wstring data;
  if (profile_length > 0 && profile_length < 32768 && std::filesystem::path(profile).is_absolute()) {
    data = std::wstring(profile) + L"/.sumoer-companion";
  }
  int count = 0;
  auto args = CommandLineToArgvW(GetCommandLineW(), &count);
  const std::wstring prefix = L"--sumoer-user-data-dir=";
  if (args) {
    for (int i = 1; i < count; ++i) {
      const std::wstring value(args[i]);
      if (value.rfind(prefix, 0) == 0) { data = value.substr(prefix.size()); break; }
    }
    LocalFree(args);
  }
  if (data.empty() || !std::filesystem::path(data).is_absolute()) return L"";
  std::error_code error;
  const auto canonical = std::filesystem::weakly_canonical(data, error);
  if (!error) data = canonical.wstring();
  for (auto& ch : data) { if (ch == L'/') ch = L'\\'; }
  CharLowerBuffW(data.data(), static_cast<DWORD>(data.size()));
  uint64_t hash = 14695981039346656037ull;
  for (const auto ch : data) { hash ^= static_cast<uint16_t>(ch); hash *= 1099511628211ull; }
  return L"Sumoer.Flutter.Data." + std::to_wstring(hash);
}

BOOL CALLBACK RaiseInstance(HWND window, LPARAM name) {
  if (!GetPropW(window, reinterpret_cast<LPCWSTR>(name))) return TRUE;
  ShowWindow(window, SW_RESTORE);
  SetForegroundWindow(window);
  return FALSE;
}
struct InstanceLock {
  HANDLE handle;
  ~InstanceLock() { if (handle) CloseHandle(handle); }
};
}  // namespace

int APIENTRY wWinMain(_In_ HINSTANCE instance, _In_opt_ HINSTANCE prev,
                      _In_ wchar_t *command_line, _In_ int show_command) {
  int argument_count = 0;
  auto raw_arguments = CommandLineToArgvW(GetCommandLineW(), &argument_count);
  if (!raw_arguments) return EXIT_FAILURE;
  std::vector<std::wstring> arguments;
  for (int i = 1; i < argument_count; ++i) arguments.emplace_back(raw_arguments[i]);
  LocalFree(raw_arguments);
  const bool background = sumoer::IsBackgroundLaunch(arguments);
  const auto instance_name = InstanceName();
  if (instance_name.empty()) {
    if (!background) MessageBoxW(nullptr, L"无法确认正式数据目录，已停止启动以保护原有内容。", L"语音陪伴助手", MB_OK | MB_ICONERROR);
    return EXIT_FAILURE;
  }
  InstanceLock lock{CreateMutexW(nullptr, TRUE, (L"Local\\" + instance_name).c_str())};
  if (!lock.handle) return EXIT_FAILURE;
  if (GetLastError() == ERROR_ALREADY_EXISTS) {
    if (!background) EnumWindows(RaiseInstance, reinterpret_cast<LPARAM>(instance_name.c_str()));
    return EXIT_SUCCESS;
  }
  // Attach to console when present (e.g., 'flutter run') or create a
  // new console when running with a debugger.
  if (!::AttachConsole(ATTACH_PARENT_PROCESS) && ::IsDebuggerPresent()) {
    CreateAndAttachConsole();
  }

  // Initialize COM, so that it is available for use in the library and/or
  // plugins.
  ::CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);

  flutter::DartProject project(L"data");

  std::vector<std::string> command_line_arguments =
      GetCommandLineArguments();

  project.set_dart_entrypoint_arguments(std::move(command_line_arguments));

  FlutterWindow window(project, background);
  Win32Window::Point origin(10, 10);
  Win32Window::Size size(1280, 860);
  if (!window.Create(L"语音陪伴助手", origin, size)) {
    return EXIT_FAILURE;
  }
  SetPropW(window.GetHandle(), instance_name.c_str(), reinterpret_cast<HANDLE>(1));
  window.SetQuitOnClose(true);

  ::MSG msg;
  while (::GetMessage(&msg, nullptr, 0, 0)) {
    ::TranslateMessage(&msg);
    ::DispatchMessage(&msg);
  }

  ::CoUninitialize();
  return EXIT_SUCCESS;
}
