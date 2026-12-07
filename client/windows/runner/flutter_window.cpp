#include "flutter_window.h"

#include <optional>

#include "flutter/generated_plugin_registrant.h"
#include "sumoer_audio.h"
#include "sumoer_credentials.h"
#include "sumoer_bluetooth.h"
#include "agent_security.h"
#include <flutter/standard_method_codec.h>

FlutterWindow::FlutterWindow(const flutter::DartProject& project, bool background)
    : project_(project), background_(background) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  sumoer::RegisterAudioBridge(flutter_controller_->engine()->messenger(), GetHandle());
  sumoer::RegisterCredentials(flutter_controller_->engine()->messenger());
  sumoer::RegisterBluetoothBridge(flutter_controller_->engine()->messenger());
  lifecycle_ = std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
    flutter_controller_->engine()->messenger(), "sumoer/lifecycle", &flutter::StandardMethodCodec::GetInstance());
  lifecycle_->SetMethodCallHandler([this](const auto& call, auto result) {
    if (call.method_name() == "completeExit") { result->Success(); quitting_ = true; Destroy(); }
    else if (call.method_name() == "hostAwake") {
      const auto enabled = call.arguments() ? std::get_if<bool>(call.arguments()) : nullptr;
      if (!enabled) { result->Error("invalid", "Expected boolean hosting state"); return; }
      const auto flags = ES_CONTINUOUS | (*enabled ? ES_SYSTEM_REQUIRED : 0);
      result->Success(flutter::EncodableValue(SetThreadExecutionState(flags) != 0));
    }
    else if (call.method_name() == "protectAgentDirectory") {
      const auto args = call.arguments()
          ? std::get_if<flutter::EncodableMap>(call.arguments()) : nullptr;
      const auto found = args ? args->find(flutter::EncodableValue("path"))
                              : flutter::EncodableMap::const_iterator{};
      const auto path = args && found != args->end()
          ? std::get_if<std::string>(&found->second) : nullptr;
      if (!path || path->empty()) {
        result->Error("invalid", "Expected an absolute agent directory path");
        return;
      }
      const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS,
          path->data(), static_cast<int>(path->size()), nullptr, 0);
      std::wstring wide_path(length > 0 ? length : 0, L'\0');
      const bool converted = length > 0 && MultiByteToWideChar(CP_UTF8,
          MB_ERR_INVALID_CHARS, path->data(), static_cast<int>(path->size()),
          wide_path.data(), length) == length;
      result->Success(flutter::EncodableValue(
          converted && sumoer::ProtectAgentDirectory(wide_path)));
    }
    else if (call.method_name() == "agentWindowState") {
      result->Success(flutter::EncodableValue(flutter::EncodableMap{
          {flutter::EncodableValue("firstFrame"), flutter::EncodableValue(first_frame_)},
          {flutter::EncodableValue("visible"), flutter::EncodableValue(IsWindowVisible(GetHandle()) != FALSE)},
          {flutter::EncodableValue("pid"), flutter::EncodableValue(static_cast<int64_t>(GetCurrentProcessId()))},
      }));
    }
    else result->NotImplemented();
  });
  tray_.cbSize = sizeof(tray_); tray_.hWnd = GetHandle(); tray_.uID = 1;
  tray_.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP; tray_.uCallbackMessage = WM_APP + 1;
  tray_.hIcon = LoadIcon(GetModuleHandle(nullptr), MAKEINTRESOURCE(101));
  wcscpy_s(tray_.szTip, L"语音陪伴助手仍在后台陪伴");
  Shell_NotifyIconW(NIM_ADD, &tray_);
  SetChildContent(flutter_controller_->view()->GetNativeWindow(), !background_);

  flutter_controller_->engine()->SetNextFrameCallback([this]() {
    first_frame_ = true;
    if (!background_) Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

void FlutterWindow::OnDestroy() {
  SetThreadExecutionState(ES_CONTINUOUS);
  Shell_NotifyIconW(NIM_DELETE, &tray_);
  if (lifecycle_) lifecycle_->SetMethodCallHandler(nullptr);
  lifecycle_.reset();
  sumoer::DisposeAudioBridge();
  sumoer::DisposeCredentials();
  sumoer::DisposeBluetoothBridge();
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  if (sumoer::HandleAudioBridgeMessage(message, wparam, lparam)) return 0;
  if (message == WM_CLOSE && !quitting_) { ShowWindow(hwnd, SW_HIDE); return 0; }
  if (message == WM_APP + 1) {
    if (lparam == WM_LBUTTONUP || lparam == WM_LBUTTONDBLCLK) { ShowWindow(hwnd, SW_RESTORE); SetForegroundWindow(hwnd); }
    if (lparam == WM_RBUTTONUP) {
      POINT point; GetCursorPos(&point); SetForegroundWindow(hwnd);
      HMENU menu = CreatePopupMenu(); AppendMenuW(menu, MF_STRING, 1, L"打开语音陪伴助手"); AppendMenuW(menu, MF_STRING, 2, L"结束通话并退出");
      const UINT selected = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, point.x, point.y, 0, hwnd, nullptr); DestroyMenu(menu);
      if (selected == 1) { ShowWindow(hwnd, SW_RESTORE); SetForegroundWindow(hwnd); }
      if (selected == 2 && !quitting_ && lifecycle_) { quitting_ = true; lifecycle_->InvokeMethod("requestExit", nullptr); }
    }
    return 0;
  }
  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}
