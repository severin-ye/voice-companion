#define SUMOER_BLUETOOTH_TEST
#include "../runner/sumoer_bluetooth.cpp"
#include <iostream>
#include <stdexcept>

namespace {
using namespace sumoer;
void Require(bool condition, const char* reason) {
  if (!condition) throw std::runtime_error(reason);
}
SOCKET Listen(uint16_t& port) {
  SOCKET socket = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  Require(socket != INVALID_SOCKET, "socket");
  sockaddr_in address{}; address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  Require(bind(socket, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0, "bind");
  int size = sizeof(address);
  Require(getsockname(socket, reinterpret_cast<sockaddr*>(&address), &size) == 0, "getsockname");
  port = ntohs(address.sin_port);
  Require(listen(socket, 32) == 0, "listen");
  return socket;
}
SOCKET Connect(uint16_t port) {
  SOCKET socket = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  sockaddr_in address{}; address.sin_family = AF_INET; address.sin_addr.s_addr = htonl(INADDR_LOOPBACK); address.sin_port = htons(port);
  Require(connect(socket, reinterpret_cast<sockaddr*>(&address), sizeof(address)) == 0, "connect");
  return socket;
}
std::vector<uint8_t> Frame(uint8_t type, uint32_t id, const std::vector<uint8_t>& data = {}) {
  std::vector<uint8_t> bytes(9 + data.size()); bytes[0] = type;
  Write32(bytes.data() + 1, id); Write32(bytes.data() + 5, static_cast<uint32_t>(data.size()));
  std::copy(data.begin(), data.end(), bytes.begin() + 9); return bytes;
}
class Harness {
 public:
  explicit Harness(bool echo = true) {
    backend = Listen(port); Nonblocking(backend);
    uint16_t transport_port = 0; SOCKET transport = Listen(transport_port);
    client = Connect(transport_port); SOCKET server = accept(transport, nullptr, nullptr); CloseSocket(transport);
    Nonblocking(client); session = std::make_unique<Session>(server, port);
    if (!echo) CloseSocket(backend);
  }
  ~Harness() { session.reset(); CloseSocket(client); CloseSocket(backend); for (auto& peer : peers) CloseSocket(peer.socket); }
  void Pump() {
    if (alive) alive = session->Tick();
    if (backend != INVALID_SOCKET) {
      SOCKET socket = accept(backend, nullptr, nullptr);
      if (socket != INVALID_SOCKET) { Nonblocking(socket); Peer peer; peer.socket = socket; peers.push_back(std::move(peer)); }
    }
    std::array<uint8_t, 16384> buffer{};
    for (auto& peer : peers) {
      if (peer.socket == INVALID_SOCKET) continue;
      const int count = recv(peer.socket, reinterpret_cast<char*>(buffer.data()), static_cast<int>(buffer.size()), 0);
      if (count > 0) { Chunk chunk; chunk.bytes.assign(buffer.begin(), buffer.begin() + count); peer.pending.push_back(std::move(chunk)); }
      if (count == 0) peer.eof = true;
      if (!peer.pending.empty()) {
        Chunk& chunk = peer.pending.front();
        const int sent = send(peer.socket, reinterpret_cast<const char*>(chunk.bytes.data() + chunk.offset), static_cast<int>(chunk.bytes.size() - chunk.offset), 0);
        if (sent > 0) { chunk.offset += static_cast<size_t>(sent); if (chunk.offset == chunk.bytes.size()) peer.pending.pop_front(); }
      }
      if (peer.eof && peer.pending.empty()) CloseSocket(peer.socket);
    }
    const int count = recv(client, reinterpret_cast<char*>(buffer.data()), static_cast<int>(buffer.size()), 0);
    if (count > 0) received.insert(received.end(), buffer.begin(), buffer.begin() + count);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  void Send(const std::vector<uint8_t>& bytes, size_t fragment = 16384) {
    size_t offset = 0; const auto until = Clock::now() + std::chrono::seconds(5);
    while (offset < bytes.size() && Clock::now() < until) {
      const int count = send(client, reinterpret_cast<const char*>(bytes.data() + offset), static_cast<int>((std::min)(fragment, bytes.size() - offset)), 0);
      if (count > 0) offset += static_cast<size_t>(count);
      else Require(WouldBlock(), "send failed");
      Pump();
    }
    Require(offset == bytes.size(), "send timeout");
  }
  template<class Predicate> void Until(Predicate predicate) {
    const auto until = Clock::now() + std::chrono::seconds(5);
    while (!predicate() && Clock::now() < until) Pump();
    Require(predicate(), "pump timeout");
  }
  void Hello() {
    Send(std::vector<uint8_t>(kHello.begin(), kHello.end()), 1);
    Until([&] { return received.size() >= 8; });
    Require(std::equal(kHello.begin(), kHello.end(), received.begin()), "handshake mismatch"); received.clear();
  }
  struct Peer { SOCKET socket = INVALID_SOCKET; bool eof = false; std::deque<Chunk> pending; };
  SOCKET backend = INVALID_SOCKET;
  SOCKET client = INVALID_SOCKET;
  uint16_t port = 0;
  bool alive = true;
  std::unique_ptr<Session> session;
  std::vector<Peer> peers;
  std::vector<uint8_t> received;
};
void ProtocolTests() {
  // Force successful short sends on the real loopback sockets as well as
  // fragmented receives; production builds contain no transport override.
  test_send_limit = 257;
  {
    Harness test; test.Hello();
    test.Send(Frame(1, 1), 1); test.Send(Frame(1, 3), 2);
    std::vector<uint8_t> first(16384), second(8193);
    for (size_t i = 0; i < first.size(); ++i) first[i] = static_cast<uint8_t>(i);
    for (size_t i = 0; i < second.size(); ++i) second[i] = static_cast<uint8_t>(255 - (i % 256));
    test.Send(Frame(2, 1, first), 257); test.Send(Frame(2, 3, second), 997);
    test.Send(Frame(3, 1)); test.Send(Frame(3, 3));
    std::map<uint32_t, std::vector<uint8_t>> output; size_t parsed = 0; int closes = 0;
    test.Until([&] {
      while (test.received.size() - parsed >= 9) {
        const auto* header = test.received.data() + parsed;
        const uint32_t length = Read32(header + 5); if (test.received.size() - parsed < 9 + length) break;
        const uint32_t id = Read32(header + 1);
        if (header[0] == 2) output[id].insert(output[id].end(), header + 9, header + 9 + length);
        else if (header[0] == 3) ++closes;
        else Require(false, "unexpected echo frame");
        parsed += 9 + length;
      }
      return closes == 2;
    });
    Require(test.alive && output[1] == first && output[3] == second, "multiplex bytes/partial I/O");
    test.session.reset(); // active transport close is bounded and owned.
    std::cout << "PASS multi-stream binary/partial-handshake/partial-frame/EOF/termination\n";
  }
  const std::vector<std::vector<uint8_t>> bad = {
      Frame(0, 1), Frame(5, 1), Frame(1, 0), Frame(2, 1), Frame(2, 1, std::vector<uint8_t>(16385)), Frame(1, 1, {1}), Frame(3, 99)};
  for (const auto& frame : bad) { Harness test; test.Hello(); test.Send(frame); Require(!test.alive, "bad frame accepted"); }
  { Harness test; auto magic = std::vector<uint8_t>(kHello.begin(), kHello.end()); magic[4] = 2; test.Send(magic); Require(!test.alive, "bad version accepted"); }
  { Harness test; auto magic = std::vector<uint8_t>(kHello.begin(), kHello.end()); magic[0] = 0; test.Send(magic); Require(!test.alive, "bad magic accepted"); }
  { Harness test; test.Hello(); test.Send(Frame(1, 1)); test.Send(Frame(1, 1)); Require(!test.alive, "duplicate open accepted"); }
  { Harness test; test.Hello(); test.Send(Frame(1, 2)); test.Send(Frame(1, 1)); Require(!test.alive, "decreasing ID accepted"); }
  { Harness test; test.Hello(); for (uint32_t id = 1; id <= 33; ++id) test.Send(Frame(1, id)); Require(!test.alive, "stream limit accepted"); }
  { Harness test(false); test.Hello(); test.Send(Frame(1, 1)); test.Until([&] { return test.received.size() >= 9; }); Require(test.received[0] == 4 && test.alive, "connect failure did not reset stream");
    test.Send(Frame(2, 1, {1, 2, 3})); test.Send(Frame(3, 1)); Require(test.alive, "in-flight data after reset killed mux"); }
  { Harness test; test.Hello(); test.Send(Frame(1, 1)); test.Send(Frame(4, 1)); test.Send(Frame(1, 2)); test.Send(Frame(2, 2, {9, 8, 7})); test.Until([&] { return test.received.size() >= 12; }); Require(test.alive && test.received[0] == 2, "reset blocked another stream"); }
  std::cout << "PASS malformed magic/version/type/length/ID/duplicate/capacity; stream reset isolation\n";
}
}
int main(int argc, char** argv) {
  WSADATA data{}; if (WSAStartup(MAKEWORD(2, 2), &data)) return 2;
  int result = 0;
  try {
    if (argc > 1 && std::string(argv[1]) == "--probe") {
      uint16_t port = 0; SOCKET backend = Listen(port);
      sumoer::BluetoothHost host;
      for (int cycle = 0; cycle < 2; ++cycle) {
        const auto status = host.Start(port);
        std::cout << "probe cycle=" << cycle << " ready=" << status.ready << " address=" << status.address << " error=" << status.error << "\n";
        host.Tick(); Require(host.Stop(), "SDP delete failed");
      }
      CloseSocket(backend); std::cout << "probe stopped; SDP delete succeeded for every registered service\n";
    } else ProtocolTests();
  } catch (const std::exception& error) { std::cerr << "FAIL " << error.what() << "\n"; result = 1; }
  WSACleanup(); return result;
}
