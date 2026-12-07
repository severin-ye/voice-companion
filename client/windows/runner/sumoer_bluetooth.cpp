// RFCOMM carries opaque TLS/WSS bytes exclusively to the desktop's own HTTPS
// loopback port. No Bluetooth PAN, routing, remote destination or TLS inspection.
// Protocol v1: SMBT\x01\0\0\0 echo; type:u8 / id:u32BE / size:u32BE.
// OPEN=1 (client-only monotonic nonzero ID), DATA=2 (1..16384), CLOSE=3,
// RESET=4 (all controls size=0). Maximum 32 streams, 256KiB queued per stream,
// 2MiB per session. Recently terminated IDs have at most 64 tombstones for
// 10 seconds: only their in-flight DATA/CLOSE/RESET are drained; never-opened
// IDs, repeated OPEN, invalid type/size/hello terminate the whole session.
#include <winsock2.h>
#include <ws2bth.h>
#include <windows.h>
#include <bluetoothapis.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifndef SUMOER_BLUETOOTH_TEST
#include "sumoer_bluetooth.h"
#include <flutter/encodable_value.h>
#include <flutter/method_channel.h>
#include <flutter/standard_method_codec.h>
#endif

namespace sumoer {
namespace {
constexpr char kUuidText[] = "f67a5b3e-8a66-4d8f-9f1b-1fe3256983a1";
const GUID kUuid = {0xf67a5b3e, 0x8a66, 0x4d8f,
                   {0x9f, 0x1b, 0x1f, 0xe3, 0x25, 0x69, 0x83, 0xa1}};
constexpr std::array<uint8_t, 8> kHello = {0x53, 0x4d, 0x42, 0x54, 1, 0, 0, 0};
constexpr size_t kFrameMax = 16384;
constexpr size_t kStreamMax = 256 * 1024;
constexpr size_t kSessionMax = 2 * 1024 * 1024;
constexpr size_t kMaxSessions = 4;
using Clock = std::chrono::steady_clock;

void CloseSocket(SOCKET& socket) {
  if (socket != INVALID_SOCKET) { shutdown(socket, SD_BOTH); closesocket(socket); socket = INVALID_SOCKET; }
}
bool Nonblocking(SOCKET socket) {
  u_long value = 1;
  return ioctlsocket(socket, FIONBIO, &value) == 0;
}
bool WouldBlock() { return WSAGetLastError() == WSAEWOULDBLOCK; }
#ifdef SUMOER_BLUETOOTH_TEST
size_t test_send_limit = 0;
#endif
int SocketSend(SOCKET socket, const uint8_t* bytes, size_t length) {
#ifdef SUMOER_BLUETOOTH_TEST
  if (test_send_limit) length = (std::min)(length, test_send_limit);
#endif
  return send(socket, reinterpret_cast<const char*>(bytes), static_cast<int>(length), 0);
}
uint32_t Read32(const uint8_t* value) {
  return (static_cast<uint32_t>(value[0]) << 24) |
      (static_cast<uint32_t>(value[1]) << 16) |
      (static_cast<uint32_t>(value[2]) << 8) | value[3];
}
void Write32(uint8_t* target, uint32_t value) {
  target[0] = static_cast<uint8_t>(value >> 24);
  target[1] = static_cast<uint8_t>(value >> 16);
  target[2] = static_cast<uint8_t>(value >> 8);
  target[3] = static_cast<uint8_t>(value);
}
struct Chunk {
  std::vector<uint8_t> bytes;
  size_t offset = 0;
  uint32_t id = 0;
};
struct Stream {
  SOCKET socket = INVALID_SOCKET;
  bool connecting = true;
  bool closing = false;
  bool write_shutdown = false;
  size_t queued = 0;
  size_t outbound = 0;
  std::deque<Chunk> input;
  Clock::time_point deadline = Clock::now() + std::chrono::seconds(10);
  ~Stream() { CloseSocket(socket); }
};

// One bounded reactor owns every socket. Each tick reads at most one chunk per
// stream and sends one transport chunk, preventing a busy stream monopolising it.
class Session {
 public:
  Session(SOCKET socket, uint16_t port) : socket_(socket), port_(port) { alive_ = Nonblocking(socket_); }
  ~Session() { CloseSocket(socket_); }
  Session(const Session&) = delete;
  Session& operator=(const Session&) = delete;
  bool Tick() {
    if (!alive_) return false;
    if (!hello_ && Clock::now() > deadline_) return false;
    std::array<uint8_t, kFrameMax> buffer{};
    const int received = recv(socket_, reinterpret_cast<char*>(buffer.data()), static_cast<int>(buffer.size()), 0);
    if (received == 0 || (received == SOCKET_ERROR && !WouldBlock())) return false;
    if (received > 0) {
      incoming_.insert(incoming_.end(), buffer.begin(), buffer.begin() + received);
      if (!Parse()) return false;
    }
    // Read one stream per tick, rotating even under transport backpressure.
    // Iterating from ID 1 on every tick would starve later IDs near the cap.
    auto next_reader = streams_.upper_bound(read_cursor_);
    if (next_reader == streams_.end()) next_reader = streams_.begin();
    const uint32_t reader = next_reader == streams_.end() ? 0 : next_reader->first;
    read_cursor_ = reader;
    for (auto it = streams_.begin(); it != streams_.end();) {
      const uint32_t id = it->first;
      Stream& stream = *it->second;
      bool reset = false;
      if (stream.connecting) {
        fd_set writes, errors; FD_ZERO(&writes); FD_ZERO(&errors);
        FD_SET(stream.socket, &writes); FD_SET(stream.socket, &errors);
        timeval timeout{};
        const int selected = select(0, nullptr, &writes, &errors, &timeout);
        if (selected == SOCKET_ERROR || Clock::now() > stream.deadline) reset = true;
        else if (selected > 0) {
          int error = 0; int length = sizeof(error);
          if (getsockopt(stream.socket, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&error), &length) || error) reset = true;
          else stream.connecting = false;
        }
      }
      if (!reset && !stream.connecting && !stream.input.empty()) {
        Chunk& chunk = stream.input.front();
        const int sent = SocketSend(stream.socket, chunk.bytes.data() + chunk.offset, chunk.bytes.size() - chunk.offset);
        if (sent == SOCKET_ERROR && !WouldBlock()) reset = true;
        else if (sent > 0) {
          chunk.offset += static_cast<size_t>(sent); stream.queued -= static_cast<size_t>(sent); queued_ -= static_cast<size_t>(sent);
          if (chunk.offset == chunk.bytes.size()) stream.input.pop_front();
        }
      }
      if (!reset && !stream.connecting && stream.closing && !stream.write_shutdown && stream.input.empty()) {
        shutdown(stream.socket, SD_SEND);
        stream.write_shutdown = true;
      }
      if (!reset && id == reader && !stream.connecting && stream.queued + stream.outbound + kFrameMax + 9 <= kStreamMax &&
          queued_ + kFrameMax + 9 <= kSessionMax) {
        const int count = recv(stream.socket, reinterpret_cast<char*>(buffer.data()), static_cast<int>(buffer.size()), 0);
        if (count > 0) Queue(2, id, buffer.data(), static_cast<size_t>(count));
        else if (count == 0) {
          Queue(3, id); RememberClosed(id); queued_ -= stream.queued; it = streams_.erase(it); continue;
        } else if (!WouldBlock()) reset = true;
      }
      if (reset) {
        Queue(4, id); RememberClosed(id); queued_ -= stream.queued; it = streams_.erase(it);
      } else ++it;
    }
    if (!alive_) return false;
    if (!output_.empty()) {
      Chunk& chunk = output_.front();
      const int sent = SocketSend(socket_, chunk.bytes.data() + chunk.offset, chunk.bytes.size() - chunk.offset);
      if (sent == SOCKET_ERROR && !WouldBlock()) return false;
      if (sent > 0) {
        chunk.offset += static_cast<size_t>(sent); queued_ -= static_cast<size_t>(sent);
        const auto found = streams_.find(chunk.id);
        if (found != streams_.end()) found->second->outbound -= static_cast<size_t>(sent);
        if (chunk.offset == chunk.bytes.size()) output_.pop_front();
      }
    }
    return true;
  }
 private:
  void RememberClosed(uint32_t id) {
    if (closed_.size() == 64) closed_.pop_front();
    closed_.emplace_back(id, Clock::now() + std::chrono::seconds(10));
  }
  void Queue(uint8_t type, uint32_t id, const uint8_t* data = nullptr, size_t length = 0) {
    const size_t size = length + 9;
    if (queued_ + size > kSessionMax) { alive_ = false; return; }
    Chunk chunk; chunk.bytes.resize(size); chunk.id = id;
    chunk.bytes[0] = type; Write32(chunk.bytes.data() + 1, id); Write32(chunk.bytes.data() + 5, static_cast<uint32_t>(length));
    if (length) std::copy_n(data, length, chunk.bytes.begin() + 9);
    queued_ += size;
    const auto found = streams_.find(id);
    if (found != streams_.end()) found->second->outbound += size;
    output_.push_back(std::move(chunk));
  }
  bool Parse() {
    while (!closed_.empty() && closed_.front().second < Clock::now()) closed_.pop_front();
    size_t offset = 0;
    if (!hello_) {
      if (incoming_.size() < kHello.size()) return true;
      if (!std::equal(kHello.begin(), kHello.end(), incoming_.begin())) return false;
      Chunk hello; hello.bytes.assign(kHello.begin(), kHello.end()); output_.push_back(std::move(hello)); queued_ += kHello.size();
      hello_ = true; offset = kHello.size();
    }
    while (incoming_.size() - offset >= 9) {
      const auto* header = incoming_.data() + offset;
      const uint8_t type = header[0]; const uint32_t id = Read32(header + 1); const uint32_t length = Read32(header + 5);
      if (id == 0 || type < 1 || type > 4 || (type == 2 ? (length == 0 || length > kFrameMax) : length != 0)) return false;
      if (incoming_.size() - offset < 9 + length) break;
      auto found = streams_.find(id);
      if (type == 1) {
        if (id <= last_id_ || streams_.size() >= 32) return false;
        last_id_ = id;
        auto stream = std::make_unique<Stream>();
        stream->socket = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (stream->socket == INVALID_SOCKET || !Nonblocking(stream->socket)) { Queue(4, id); RememberClosed(id); }
        else {
          sockaddr_in destination{}; destination.sin_family = AF_INET;
          destination.sin_addr.s_addr = htonl(INADDR_LOOPBACK); destination.sin_port = htons(port_);
          const int result = connect(stream->socket, reinterpret_cast<sockaddr*>(&destination), sizeof(destination));
          if (result == SOCKET_ERROR && !WouldBlock()) { Queue(4, id); RememberClosed(id); }
          else { stream->connecting = result != 0; streams_.emplace(id, std::move(stream)); }
        }
      } else {
        if (found == streams_.end()) {
          // A RESET/CLOSE can cross DATA already in flight. Drain only known
          // recently closed IDs; never-opened IDs and duplicate OPEN are fatal.
          const bool retired = std::any_of(closed_.begin(), closed_.end(), [id](const auto& entry) { return entry.first == id; });
          if (!retired) return false;
          offset += 9 + length; continue;
        }
        Stream& stream = *found->second;
        if (type == 2) {
          if (stream.closing || stream.queued + length + stream.outbound > kStreamMax || queued_ + length > kSessionMax) return false;
          Chunk chunk; chunk.bytes.assign(header + 9, header + 9 + length);
          stream.input.push_back(std::move(chunk)); stream.queued += length; queued_ += length;
        } else if (type == 3) {
          if (stream.closing) return false;
          stream.closing = true;
        } else { RememberClosed(id); queued_ -= stream.queued; streams_.erase(found); }
      }
      offset += 9 + length;
    }
    incoming_.erase(incoming_.begin(), incoming_.begin() + static_cast<std::ptrdiff_t>(offset));
    return incoming_.size() <= kFrameMax + 9 && alive_;
  }
  SOCKET socket_;
  uint16_t port_;
  bool hello_ = false;
  bool alive_ = true;
  uint32_t last_id_ = 0;
  uint32_t read_cursor_ = 0;
  size_t queued_ = 0;
  std::vector<uint8_t> incoming_;
  std::deque<Chunk> output_;
  std::map<uint32_t, std::unique_ptr<Stream>> streams_;
  std::deque<std::pair<uint32_t, Clock::time_point>> closed_;
  Clock::time_point deadline_ = Clock::now() + std::chrono::seconds(10);
};

struct HostStatus {
  bool ready = false;
  std::string address;
  std::string error;
};
class BluetoothHost {
 public:
  ~BluetoothHost() { Stop(); }
  HostStatus Start(uint16_t port) {
    HostStatus status;
    if (!Stop()) { status.error = "bluetooth_sdp_cleanup_failed"; return status; }
    BLUETOOTH_FIND_RADIO_PARAMS find{}; find.dwSize = sizeof(find);
    HANDLE radio = nullptr;
    HBLUETOOTH_RADIO_FIND radios = BluetoothFindFirstRadio(&find, &radio);
    if (!radios) { status.error = "bluetooth_no_adapter"; return status; }
    BLUETOOTH_RADIO_INFO info{}; info.dwSize = sizeof(info);
    const DWORD radio_result = BluetoothGetRadioInfo(radio, &info);
    CloseHandle(radio); BluetoothFindRadioClose(radios);
    if (radio_result != ERROR_SUCCESS) { status.error = "bluetooth_radio_unavailable"; return status; }
    listener_ = socket(AF_BTH, SOCK_STREAM, BTHPROTO_RFCOMM);
    if (listener_ == INVALID_SOCKET) { status.error = "bluetooth_unavailable"; return status; }
    ULONG enabled = TRUE;
    if (setsockopt(listener_, SOL_RFCOMM, SO_BTH_AUTHENTICATE, reinterpret_cast<const char*>(&enabled), sizeof(enabled)) ||
        setsockopt(listener_, SOL_RFCOMM, SO_BTH_ENCRYPT, reinterpret_cast<const char*>(&enabled), sizeof(enabled))) {
      status.error = "bluetooth_security_required"; Stop(); return status;
    }
    SOCKADDR_BTH local{}; local.addressFamily = AF_BTH; local.port = BT_PORT_ANY; local.btAddr = info.address.ullLong;
    if (bind(listener_, reinterpret_cast<sockaddr*>(&local), sizeof(local))) {
      status.error = "bluetooth_bind_failed"; Stop(); return status;
    }
    int size = sizeof(local);
    if (getsockname(listener_, reinterpret_cast<sockaddr*>(&local), &size) ||
        listen(listener_, 4) || !Nonblocking(listener_)) {
      status.error = "bluetooth_listen_failed"; Stop(); return status;
    }
    local_ = local;
    service_.dwSize = sizeof(service_); service_.lpszServiceInstanceName = name_;
    service_.lpServiceClassId = const_cast<GUID*>(&kUuid); service_.dwNameSpace = NS_BTH;
    service_.dwNumberOfCsAddrs = 1; service_.lpcsaBuffer = &address_;
    address_.LocalAddr.lpSockaddr = reinterpret_cast<sockaddr*>(&local_);
    address_.LocalAddr.iSockaddrLength = sizeof(local_);
    address_.iSocketType = SOCK_STREAM; address_.iProtocol = BTHPROTO_RFCOMM;
    if (WSASetServiceW(&service_, RNRSERVICE_REGISTER, 0)) {
      status.error = "bluetooth_sdp_failed"; Stop(); return status;
    }
    registered_ = true; port_ = port;
    char text[18]{};
    sprintf_s(text, "%02X:%02X:%02X:%02X:%02X:%02X",
        static_cast<unsigned>((local_.btAddr >> 40) & 255), static_cast<unsigned>((local_.btAddr >> 32) & 255),
        static_cast<unsigned>((local_.btAddr >> 24) & 255), static_cast<unsigned>((local_.btAddr >> 16) & 255),
        static_cast<unsigned>((local_.btAddr >> 8) & 255), static_cast<unsigned>(local_.btAddr & 255));
    status.address = text; status.ready = true; return status;
  }
  void Tick() {
    if (listener_ == INVALID_SOCKET) return;
    // Always consume excess accepts, but never allocate more than four sessions.
    SOCKET peer = accept(listener_, nullptr, nullptr);
    if (peer != INVALID_SOCKET) {
      if (sessions_.size() < kMaxSessions) sessions_.push_back(std::make_unique<Session>(peer, port_));
      else CloseSocket(peer);
    }
    for (auto it = sessions_.begin(); it != sessions_.end();) {
      if (!(*it)->Tick()) it = sessions_.erase(it); else ++it;
    }
  }
  bool Stop() {
    CloseSocket(listener_); sessions_.clear();
    if (registered_) {
      if (WSASetServiceW(&service_, RNRSERVICE_DELETE, 0)) return false;
      registered_ = false;
    }
    return true;
  }
 private:
  SOCKET listener_ = INVALID_SOCKET;
  uint16_t port_ = 0;
  bool registered_ = false;
  wchar_t name_[32] = L"Sumoer secure application data";
  SOCKADDR_BTH local_{};
  CSADDR_INFO address_{};
  WSAQUERYSETW service_{};
  std::vector<std::unique_ptr<Session>> sessions_;
};

#ifndef SUMOER_BLUETOOTH_TEST
using Value = flutter::EncodableValue;
using Result = flutter::MethodResult<Value>;
constexpr UINT kComplete = WM_APP + 82;
class Bridge {
 public:
  explicit Bridge(flutter::BinaryMessenger* messenger) {
    WNDCLASSW type{}; type.lpfnWndProc = WindowProc; type.hInstance = GetModuleHandleW(nullptr);
    type.lpszClassName = L"SumoerBluetoothCompletion";
    RegisterClassW(&type);
    window_ = CreateWindowExW(0, type.lpszClassName, L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, type.hInstance, this);
    channel_ = std::make_unique<flutter::MethodChannel<Value>>(messenger, "sumoer/bluetooth_host", &flutter::StandardMethodCodec::GetInstance());
    channel_->SetMethodCallHandler([this](const auto& call, auto result) {
      if (call.method_name() == "status") { Reply(*result, Status()); return; }
      if (call.method_name() != "start" && call.method_name() != "stop") { result->NotImplemented(); return; }
      if (!window_) { result->Error("bluetooth_dispatch_failed", "Unable to create completion dispatcher"); return; }
      int64_t port = 0;
      if (call.method_name() == "start") {
        const auto* args = call.arguments() ? std::get_if<flutter::EncodableMap>(call.arguments()) : nullptr;
        if (args) {
          const auto value = args->find(Value("port"));
          if (value != args->end()) {
            if (const auto* port32 = std::get_if<int32_t>(&value->second)) port = *port32;
            else if (const auto* port64 = std::get_if<int64_t>(&value->second)) port = *port64;
          }
        }
        if (port < 1 || port > 65535) { result->Error("invalid_port", "Expected application's HTTPS port"); return; }
      }
      if (pending_) { result->Error("bluetooth_busy", "A host lifecycle operation is pending"); return; }
      pending_ = std::move(result);
      { std::lock_guard<std::mutex> lock(mutex_); requested_port_ = static_cast<int>(port); command_ = true; }
    });
    worker_ = std::thread([this] { Run(); });
  }
  ~Bridge() {
    channel_->SetMethodCallHandler(nullptr);
    exit_ = true;
    if (worker_.joinable()) worker_.join();
    if (pending_) { pending_->Error("bluetooth_stopped", "Host disposed"); pending_.reset(); }
    if (window_) DestroyWindow(window_);
  }
 private:
  static LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    Bridge* bridge = reinterpret_cast<Bridge*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
      bridge = static_cast<Bridge*>(reinterpret_cast<CREATESTRUCTW*>(lparam)->lpCreateParams);
      SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(bridge));
    }
    if (bridge && message == kComplete) {
      if (bridge->pending_) { auto result = std::move(bridge->pending_); Reply(*result, bridge->Status()); }
      return 0;
    }
    return DefWindowProcW(window, message, wparam, lparam);
  }
  static void Reply(Result& result, const HostStatus& status) {
    if (!status.error.empty()) { result.Error(status.error, "Bluetooth host is unavailable; use LAN or EasyTier"); return; }
    result.Success(Value(flutter::EncodableMap{{Value("ready"), Value(status.ready)}, {Value("address"), Value(status.address)},
        {Value("serviceUuid"), Value(kUuidText)}, {Value("protocolVersion"), Value(int32_t{1})}}));
  }
  HostStatus Status() { std::lock_guard<std::mutex> lock(mutex_); return status_; }
  void Run() {
    WSADATA data{};
    const bool winsock = WSAStartup(MAKEWORD(2, 2), &data) == 0;
    BluetoothHost host;
    while (!exit_) {
      int port = -1;
      { std::lock_guard<std::mutex> lock(mutex_); if (command_) { port = requested_port_; command_ = false; } }
      if (port >= 0) {
        HostStatus status;
        if (!winsock) status.error = "bluetooth_winsock_failed";
        else if (port) status = host.Start(static_cast<uint16_t>(port));
        else if (!host.Stop()) status.error = "bluetooth_sdp_cleanup_failed";
        { std::lock_guard<std::mutex> lock(mutex_); status_ = status; }
        PostMessageW(window_, kComplete, 0, 0);
      }
      host.Tick();
      std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    host.Stop();
    if (winsock) WSACleanup();
  }
  HWND window_ = nullptr;
  std::unique_ptr<flutter::MethodChannel<Value>> channel_;
  std::unique_ptr<Result> pending_;
  std::thread worker_;
  std::atomic<bool> exit_{false};
  std::mutex mutex_;
  bool command_ = false;
  int requested_port_ = 0;
  HostStatus status_;
};
std::unique_ptr<Bridge> bridge;
#endif
}  // namespace
#ifndef SUMOER_BLUETOOTH_TEST
void RegisterBluetoothBridge(flutter::BinaryMessenger* messenger) { bridge = std::make_unique<Bridge>(messenger); }
void DisposeBluetoothBridge() { bridge.reset(); }
#endif
}  // namespace sumoer
