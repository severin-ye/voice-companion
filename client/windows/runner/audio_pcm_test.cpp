// Hardware-free native tests. Build/run with audio_native_check.ps1.
#include "audio_pcm.h"
#include "audio_playback.h"
#include "sumoer_audio.h"
#include <flutter/standard_method_codec.h>
#include <cstdio>
#include <limits>
#include <chrono>
#include <thread>

namespace {
WAVEFORMATEX Format(WORD tag, WORD channels, DWORD rate, WORD bits) {
  WAVEFORMATEX result{};
  result.wFormatTag = tag;
  result.nChannels = channels;
  result.nSamplesPerSec = rate;
  result.wBitsPerSample = bits;
  result.nBlockAlign = channels * bits / 8;
  result.nAvgBytesPerSec = rate * result.nBlockAlign;
  return result;
}
bool Check(bool condition, const char* name) {
  std::printf("%s %s\n", condition ? "PASS" : "FAIL", name);
  return condition;
}
int16_t Sample(const std::vector<uint8_t>& data, size_t frame) {
  int16_t value;
  std::memcpy(&value, data.data() + frame * 2, sizeof(value));
  return value;
}
std::shared_ptr<sumoer::audio::PlaybackChunk> Chunk(int64_t sequence, int16_t sample,
                                                size_t frames = 100) {
  auto chunk = std::make_shared<sumoer::audio::PlaybackChunk>();
  chunk->response = "reply";
  chunk->sequence = sequence;
  chunk->pcm.resize(frames * 2);
  for (size_t i = 0; i < frames; ++i)
    std::memcpy(chunk->pcm.data() + i * 2, &sample, sizeof(sample));
  return chunk;
}
class TestMessenger final : public flutter::BinaryMessenger {
 public:
  void Send(const std::string&, const uint8_t*, size_t, flutter::BinaryReply) const override {}
  void SetMessageHandler(const std::string& channel, flutter::BinaryMessageHandler callback) override {
    correct_channel = channel == "sumoer/audio";
    handler = std::move(callback);
  }
  std::shared_ptr<int> BeginCall(const std::string& method,
      std::unique_ptr<flutter::EncodableValue> arguments = nullptr) {
    const auto encoded = flutter::StandardMethodCodec::GetInstance().EncodeMethodCall(
        flutter::MethodCall<flutter::EncodableValue>(method, std::move(arguments)));
    auto envelope = std::make_shared<int>(-2);
    handler(encoded->data(), encoded->size(), [envelope](const uint8_t* bytes, size_t length) {
      *envelope = length ? bytes[0] : -1;
    });
    return envelope;
  }
  int Call(const std::string& method, std::unique_ptr<flutter::EncodableValue> arguments = nullptr) {
    auto envelope = BeginCall(method, std::move(arguments));
    for (int i = 0; i < 2000 && *envelope == -2; ++i) {
      sumoer::HandleAudioBridgeMessage(WM_APP + 0x3a7, 0, 0);
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    return *envelope;
  }
  bool correct_channel = false;
  flutter::BinaryMessageHandler handler;
};
}  // namespace

int main() {
  bool passed = true;
  struct Receipt { int64_t sequence; size_t frames; };
  std::vector<Receipt> receipts;
  sumoer::audio::PlaybackQueue playback([&receipts](const auto& chunk) {
    receipts.push_back({chunk.sequence, chunk.played});
  });
  auto first = Chunk(0, 1000);
  playback.Enqueue(first);
  playback.Enqueue(Chunk(1, 2000));
  playback.Enqueue(Chunk(2, 3000));
  std::vector<int16_t> output(300);
  playback.Render(output.data(), output.size(), 0);
  playback.Advance(40);
  playback.Reset(false, true);  // Same rewind used by WASAPI pause/stopCue.
  playback.Pause();
  playback.Cue({700, 800}, 1, 0);
  playback.Render(output.data(), output.size(), 0);
  playback.Advance(300);
  passed &= Check(output[0] == 700 && output[1] == 800 && output[2] == 0,
                  "end cue plays while reply is paused");
  passed &= Check(first->played == 40 && first->submitted == 40,
                  "paused cue does not advance retained reply cursor");
  playback.Reset(false, true);
  playback.Resume();
  playback.Render(output.data(), 20, 0);
  passed &= Check(output[0] == 1000 && first->submitted == 60,
                  "abandoned interruption resumes exact unplayed reply");
  playback.Advance(10);
  receipts.clear();
  playback.Pause();
  playback.Reset(true, true);
  passed &= Check(receipts.size() == 1 && receipts[0].sequence == 0 && receipts[0].frames == 50,
                  "cancel reports only continuous heard prefix without later zero receipts");
  passed &= Check(!playback.paused(), "confirmed cancellation exits reply pause");
  auto next = Chunk(0, 4000);
  next->response = "next-reply";
  playback.Enqueue(next);
  playback.Render(output.data(), 20, 0);
  passed &= Check(output[0] == 4000 && next->submitted == 20,
                  "next response plays immediately after paused cancellation");
  receipts.clear();
  playback.Reset(true, true);
  passed &= Check(receipts.empty(), "shutdown or cancel never receipts unplayed queued audio");
  playback.Enqueue(Chunk(0, 1000));
  playback.Enqueue(Chunk(1, 2000));
  playback.Enqueue(Chunk(2, 3000));
  playback.Render(output.data(), output.size(), 0);
  playback.Advance(125);
  receipts.clear();
  playback.Flush();
  passed &= Check(receipts.size() == 1 && receipts[0].sequence == 1 && receipts[0].frames == 25,
                  "final receipt ends at partial heard chunk after completed prefix");
  playback.End("reply");
  passed &= Check(!playback.Enqueue(Chunk(3, 4000)).empty(), "ended response rejects late audio");

  // Speech gain changes only samples submitted to the device, never queued PCM
  // or clock receipts. Rewind must therefore not apply a second gain.
  receipts.clear();
  playback.Reset(true, true);
  auto volume_chunk = Chunk(0, 10000, 100);
  playback.Enqueue(volume_chunk);
  playback.Render(output.data(), 20, 0, 1.0);
  passed &= Check(output[0] == 10000, "unity speech gain is bit exact");
  playback.Render(output.data(), 20, 20, 2.0);
  passed &= Check(output[0] == 20000 && Sample(volume_chunk->pcm, 0) == 10000,
                  "live gain changes queued speech without rewriting source");
  playback.Advance(25);
  playback.Reset(false, true);
  playback.Render(output.data(), 20, 0, 2.0);
  passed &= Check(output[0] == 20000 && volume_chunk->submitted == 45,
                  "partial rewind does not compound gain");
  playback.Cue({700}, 1, 0);
  playback.Render(output.data(), 20, 20, 0.0);
  passed &= Check(output[0] == 700 && output[1] == 0,
                  "muted speech still renders cue independently");
  playback.Advance(40);
  passed &= Check(volume_chunk->played == 65 && receipts.back().frames == 65,
                  "muted frames retain clock progress receipts");
  playback.Reset(true, true);
  playback.Enqueue(Chunk(0, -32768, 1));
  playback.Enqueue(Chunk(1, 32767, 1));
  playback.Render(output.data(), 2, 0, 3.0);
  passed &= Check(output[0] < -32000 && output[0] > -32768 &&
                  output[1] > 32000 && output[1] < 32767,
                  "high gain softly limits both signed peaks without clipping");
  playback.Reset(true, true);
  playback.Enqueue(Chunk(0, -32768, 1));
  playback.Render(output.data(), 1, 0, 1.0);
  passed &= Check(output[0] == -32768, "unity preserves full negative PCM range");

  WAVEFORMATEX wave = Format(WAVE_FORMAT_IEEE_FLOAT, 2, 48000, 32);
  std::vector<float> input(48000 * 2);
  for (size_t i = 0; i < 48000; ++i) {
    const float value = static_cast<float>(0.4 * std::sin(2 * 3.141592653589793 * 440 * i / 48000));
    input[i * 2] = value;
    input[i * 2 + 1] = value * 0.5f;
  }
  sumoer::audio::CaptureConverter whole;
  sumoer::audio::CaptureConverter packets;
  passed &= Check(whole.Configure(&wave) && packets.Configure(&wave), "float stereo accepted");
  const auto expected = whole.Convert(reinterpret_cast<const BYTE*>(input.data()), 48000, false);
  std::vector<uint8_t> actual;
  size_t offset = 0;
  while (offset < 48000) {
    const auto count = static_cast<UINT32>((std::min)(size_t{137}, 48000 - offset));
    auto packet = packets.Convert(reinterpret_cast<const BYTE*>(input.data() + offset * 2), count, false);
    actual.insert(actual.end(), packet.begin(), packet.end());
    offset += count;
  }
  passed &= Check(expected == actual, "resampler packet-boundary invariance");
  passed &= Check(actual.size() >= 31980 && actual.size() <= 32000, "48k to 16k duration");
  passed &= Check(std::abs(Sample(actual, 1000)) <= 10000, "stereo downmix amplitude bounded");

  sumoer::audio::CaptureConverter silence;
  passed &= Check(silence.Configure(&wave), "silence converter configured");
  const auto zeros = silence.Convert(nullptr, 4800, true);
  passed &= Check(!zeros.empty() && std::all_of(zeros.begin(), zeros.end(),
      [](uint8_t value) { return value == 0; }), "WASAPI silent packet with null pointer");

  WAVEFORMATEXTENSIBLE extended{};
  extended.Format = Format(WAVE_FORMAT_EXTENSIBLE, 2, 44100, 32);
  extended.Format.cbSize = sizeof(extended) - sizeof(WAVEFORMATEX);
  extended.Samples.wValidBitsPerSample = 32;
  extended.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
  sumoer::audio::CaptureConverter ext;
  passed &= Check(ext.Configure(&extended.Format), "extensible float mix accepted");
  std::vector<float> invalid(1024, std::numeric_limits<float>::quiet_NaN());
  const auto finite = ext.Convert(reinterpret_cast<const BYTE*>(invalid.data()), 512, false);
  passed &= Check(std::all_of(finite.begin(), finite.end(), [](uint8_t value) { return value == 0; }),
                  "nonfinite device samples sanitized");

  wave = Format(WAVE_FORMAT_PCM, 1, 16000, 24);
  sumoer::audio::CaptureConverter pcm24;
  passed &= Check(pcm24.Configure(&wave), "packed 24-bit PCM accepted");
  std::vector<uint8_t> negative(1024 * 3);
  for (size_t i = 0; i < 1024; ++i) negative[i * 3 + 2] = 0xc0;
  const auto signed_pcm = pcm24.Convert(negative.data(), 1024, false);
  passed &= Check(Sample(signed_pcm, 500) < -16000 && Sample(signed_pcm, 500) > -16500,
                  "packed PCM sign extension");

  // Downsampling must attenuate a 12 kHz device tone above the 16 kHz Nyquist limit.
  wave = Format(WAVE_FORMAT_IEEE_FLOAT, 1, 48000, 32);
  sumoer::audio::CaptureConverter filter;
  passed &= Check(filter.Configure(&wave), "antialias converter configured");
  std::vector<float> high(4800);
  for (size_t i = 0; i < high.size(); ++i)
    high[i] = static_cast<float>(0.5 * std::sin(2 * 3.141592653589793 * 12000 * i / 48000));
  const auto filtered = filter.Convert(reinterpret_cast<const BYTE*>(high.data()), 4800, false);
  int peak = 0;
  for (size_t i = 50; i < filtered.size() / 2; ++i)
    peak = (std::max)(peak, std::abs(static_cast<int>(Sample(filtered, i))));
  passed &= Check(peak < 1500, "downsample antialias rejection");
  wave.wBitsPerSample = 20;
  passed &= Check(!filter.Configure(&wave), "unsupported device format rejected");

  // Exercise the real StandardMethodCodec and native method handler without
  // calling start: no microphone, speaker, COM activation or file write occurs.
  TestMessenger messenger;
  sumoer::RegisterAudioBridge(&messenger, nullptr);
  passed &= Check(messenger.correct_channel && static_cast<bool>(messenger.handler), "channel registered");
  passed &= Check(messenger.Call("setSpeechVolume", std::make_unique<flutter::EncodableValue>(
      flutter::EncodableMap{{flutter::EncodableValue("volume"), flutter::EncodableValue(2.5)}})) == 0,
                  "speech volume accepts change before hardware starts");
  passed &= Check(messenger.Call("setSpeechVolume", std::make_unique<flutter::EncodableValue>(
      flutter::EncodableMap{{flutter::EncodableValue("volume"), flutter::EncodableValue(
          std::numeric_limits<double>::quiet_NaN())}})) == 0,
                  "nonfinite native speech volume safely defaults without hardware");
  passed &= Check(messenger.Call("enqueue") == 1, "malformed enqueue returns error envelope");
  passed &= Check(messenger.Call("pause") == 1, "pause before start rejected");
  passed &= Check(messenger.Call("unknown") == -1, "unknown method not implemented");
  passed &= Check(messenger.Call("stop") == 0 && messenger.Call("stop") == 0, "stop is idempotent");
  passed &= Check(!sumoer::HandleAudioBridgeMessage(WM_NULL, 0, 0), "unrelated window messages preserved");
  const auto before = std::chrono::steady_clock::now();
  auto blocked = messenger.BeginCall("__testBlock");
  const auto dispatch_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now() - before).count();
  passed &= Check(*blocked == -2 && dispatch_ms < 40,
                  "slow native control returns immediately to platform heartbeat");
  passed &= Check(messenger.Call("stop") == 0 && *blocked == 0,
                  "stop serializes behind pending control and replies on window thread");
  auto cancellation_barrier = messenger.BeginCall("__testBlock");
  auto cancelled_start = messenger.BeginCall("start");
  auto stop_after_start = messenger.BeginCall("stop");
  passed &= Check(messenger.Call("stop") == 0 && *cancelled_start == 1 &&
                  *stop_after_start == 0 && *cancellation_barrier == 0,
                  "queued startup cancelled before hardware activation");
  auto overflow_barrier = messenger.BeginCall("__testBlock");
  std::vector<std::shared_ptr<int>> queued;
  for (int i = 0; i < 63; ++i) queued.push_back(messenger.BeginCall("pause"));
  auto overflow = messenger.BeginCall("pause");
  passed &= Check(*overflow == 1, "native outstanding controls have a hard 64-request bound");
  for (int i = 0; i < 2000 && *queued.back() == -2; ++i) {
    sumoer::HandleAudioBridgeMessage(WM_APP + 0x3a7, 0, 0);
    std::this_thread::sleep_for(std::chrono::milliseconds(1));
  }
  passed &= Check(*overflow_barrier == 0 && *queued.back() == 1,
                  "bounded controls drain and reply without accessing hardware");
  sumoer::DisposeAudioBridge();
  passed &= Check(!messenger.handler, "channel unregistered on disposal");
  return passed ? 0 : 1;
}
