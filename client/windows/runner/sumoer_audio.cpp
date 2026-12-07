#include "sumoer_audio.h"
#include "audio_pcm.h"
#include "audio_playback.h"

#include <audioclient.h>
#include <mediaobj.h>
#include <dmort.h>
#include <mmdeviceapi.h>
#include <propsys.h>
#include <propvarutil.h>
#include <wmcodecdsp.h>
#include <uuids.h>
#include <wrl/client.h>
#include <flutter/encodable_value.h>
#include <flutter/method_channel.h>
#include <flutter/standard_method_codec.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace sumoer {
namespace {
using Microsoft::WRL::ComPtr;
using Value = flutter::EncodableValue;
using Map = flutter::EncodableMap;
constexpr UINT kAudioMessage = WM_APP + 0x3a7;
constexpr UINT32 kOutputRate = 24000;
constexpr size_t kMaxQueuedBytes = 24 * 1024 * 1024;
int64_t MonotonicMilliseconds() {
  return std::chrono::duration_cast<std::chrono::milliseconds>(
      std::chrono::steady_clock::now().time_since_epoch()).count();
}

std::string Failure(const char* action, HRESULT hr) {
  char code[32]{};
  std::snprintf(code, sizeof(code), " (HRESULT 0x%08lX)", static_cast<unsigned long>(hr));
  return std::string(action) + code;
}

WAVEFORMATEX PcmFormat(DWORD rate) {
  WAVEFORMATEX format{};
  format.wFormatTag = WAVE_FORMAT_PCM;
  format.nChannels = 1;
  format.nSamplesPerSec = rate;
  format.wBitsPerSample = 16;
  format.nBlockAlign = 2;
  format.nAvgBytesPerSec = rate * 2;
  return format;
}

struct ComScope {
  HRESULT status = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  ~ComScope() { if (SUCCEEDED(status)) CoUninitialize(); }
};

struct Completion {
  std::mutex mutex;
  std::condition_variable changed;
  bool done = false;
  std::string error;
  void Finish(std::string value = {}) {
    std::lock_guard<std::mutex> lock(mutex);
    error = std::move(value);
    done = true;
    changed.notify_all();
  }
  std::string Wait() {
    std::unique_lock<std::mutex> lock(mutex);
    changed.wait(lock, [this] { return done; });
    return error;
  }
};

using Chunk = audio::PlaybackChunk;
enum class Operation { kEnqueue, kPause, kResume, kCancel, kEnd, kCue, kStopCue };
struct Command {
  Operation operation = Operation::kCancel;
  std::shared_ptr<Chunk> chunk;
  std::string text;
  double gain = 1;
  std::shared_ptr<Completion> completion;
};

// Source-mode Voice Capture DSP supplies its own microphone and speaker
// reference streams. It does not use an energy gate as an echo canceller.
class DmoBuffer final : public IMediaBuffer {
 public:
  explicit DmoBuffer(DWORD capacity) : bytes_(capacity) {}
  STDMETHODIMP QueryInterface(REFIID iid, void** result) override {
    if (!result) return E_POINTER;
    if (iid == IID_IUnknown || iid == IID_IMediaBuffer) {
      *result = static_cast<IMediaBuffer*>(this);
      AddRef();
      return S_OK;
    }
    *result = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return ++references_; }
  STDMETHODIMP_(ULONG) Release() override {
    const ULONG remaining = --references_;
    if (!remaining) delete this;
    return remaining;
  }
  STDMETHODIMP SetLength(DWORD length) override {
    if (length > bytes_.size()) return E_INVALIDARG;
    length_ = length;
    return S_OK;
  }
  STDMETHODIMP GetMaxLength(DWORD* length) override {
    if (!length) return E_POINTER;
    *length = static_cast<DWORD>(bytes_.size());
    return S_OK;
  }
  STDMETHODIMP GetBufferAndLength(BYTE** data, DWORD* length) override {
    if (data) *data = bytes_.data();
    if (length) *length = length_;
    return S_OK;
  }
 private:
  std::atomic<ULONG> references_{1};
  std::vector<BYTE> bytes_;
  DWORD length_ = 0;
};

HRESULT DefaultIndex(IMMDeviceEnumerator* enumerator, EDataFlow flow, UINT* index) {
  ComPtr<IMMDevice> selected;
  HRESULT hr = enumerator->GetDefaultAudioEndpoint(flow, eMultimedia, &selected);
  if (FAILED(hr)) return hr;
  LPWSTR selected_id = nullptr;
  hr = selected->GetId(&selected_id);
  if (FAILED(hr)) return hr;
  ComPtr<IMMDeviceCollection> devices;
  hr = enumerator->EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE, &devices);
  UINT count = 0;
  if (SUCCEEDED(hr)) hr = devices->GetCount(&count);
  bool found = false;
  for (UINT i = 0; SUCCEEDED(hr) && i < count; ++i) {
    ComPtr<IMMDevice> device;
    LPWSTR id = nullptr;
    hr = devices->Item(i, &device);
    if (SUCCEEDED(hr)) hr = device->GetId(&id);
    if (SUCCEEDED(hr) && wcscmp(id, selected_id) == 0) {
      *index = i;
      found = true;
    }
    CoTaskMemFree(id);
    if (found) break;
  }
  CoTaskMemFree(selected_id);
  return FAILED(hr) ? hr : (found ? S_OK : E_NOTFOUND);
}

HRESULT ConfigureAec(IMediaObject** result) {
  ComPtr<IMMDeviceEnumerator> enumerator;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                IID_PPV_ARGS(&enumerator));
  UINT capture_index = 0;
  UINT render_index = 0;
  if (SUCCEEDED(hr)) hr = DefaultIndex(enumerator.Get(), eCapture, &capture_index);
  if (SUCCEEDED(hr)) hr = DefaultIndex(enumerator.Get(), eRender, &render_index);
  if (FAILED(hr)) return hr;
  if (capture_index > 0xffff || render_index > 0xffff) return E_INVALIDARG;
  ComPtr<IMediaObject> dmo;
  hr = CoCreateInstance(CLSID_CWMAudioAEC, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dmo));
  ComPtr<IPropertyStore> properties;
  if (SUCCEEDED(hr)) hr = dmo.As(&properties);
  PROPVARIANT value{};
  value.vt = VT_I4;
  value.lVal = SINGLE_CHANNEL_AEC;
  if (SUCCEEDED(hr)) hr = properties->SetValue(MFPKEY_WMAAECMA_SYSTEM_MODE, value);
  value.vt = VT_BOOL;
  value.boolVal = VARIANT_TRUE;
  if (SUCCEEDED(hr)) hr = properties->SetValue(MFPKEY_WMAAECMA_DMO_SOURCE_MODE, value);
  value.vt = VT_I4;
  value.lVal = static_cast<LONG>((render_index << 16) | capture_index);
  if (SUCCEEDED(hr)) hr = properties->SetValue(MFPKEY_WMAAECMA_DEVICE_INDEXES, value);
  if (FAILED(hr)) return hr;
  WAVEFORMATEX wave = PcmFormat(16000);
  DMO_MEDIA_TYPE type{};
  type.majortype = MEDIATYPE_Audio;
  type.subtype = MEDIASUBTYPE_PCM;
  type.bFixedSizeSamples = TRUE;
  type.lSampleSize = wave.nBlockAlign;
  type.formattype = FORMAT_WaveFormatEx;
  type.cbFormat = sizeof(wave);
  type.pbFormat = reinterpret_cast<BYTE*>(&wave);
  hr = dmo->SetOutputType(0, &type, 0);
  if (SUCCEEDED(hr)) hr = dmo->AllocateStreamingResources();
  if (SUCCEEDED(hr)) *result = dmo.Detach();
  return hr;
}

class Bridge {
 public:
  Bridge(flutter::BinaryMessenger* messenger, HWND window) : window_(window) {
    channel_ = std::make_unique<flutter::MethodChannel<Value>>(
        messenger, "sumoer/audio", &flutter::StandardMethodCodec::GetInstance());
    channel_->SetMethodCallHandler([this](const auto& call, auto result) {
      Handle(call, std::move(result));
    });
    control_thread_ = std::thread([this] { ControlLoop(); });
  }
  ~Bridge() {
    channel_->SetMethodCallHandler(nullptr);
    {
      std::lock_guard<std::mutex> lock(control_mutex_);
      control_stopping_ = true;
    }
    control_changed_.notify_all();
    if (control_thread_.joinable()) control_thread_.join();
    Drain(true);
  }

  void Drain(bool progress_only = false) {
    std::deque<Map> events;
    {
      std::lock_guard<std::mutex> lock(event_mutex_);
      events.swap(events_);
      event_posted_ = false;
    }
    for (auto& event : events) {
      if (!progress_only || std::get<std::string>(event.at(Value("type"))) == "progress")
        channel_->InvokeMethod("event", std::make_unique<Value>(std::move(event)));
    }
    std::deque<Reply> replies;
    {
      std::lock_guard<std::mutex> lock(reply_mutex_);
      replies.swap(replies_);
    }
    for (auto& reply : replies) {
      --outstanding_controls_;
      if (reply.error.empty()) reply.result->Success();
      else reply.result->Error("audio_error", reply.error);
    }
  }

 private:
  void Emit(Map event) {
    if (!accepting_) return;
    std::lock_guard<std::mutex> lock(event_mutex_);
    if (!accepting_) return;
    if (std::get<std::string>(event.at(Value("type"))) == "progress") {
      for (auto previous = events_.rbegin(); previous != events_.rend(); ++previous) {
        if (previous->at(Value("type")) == Value("progress") &&
            previous->at(Value("responseId")) == event.at(Value("responseId")) &&
            previous->at(Value("sequence")) == event.at(Value("sequence"))) {
          *previous = std::move(event);
          return;
        }
      }
    }
    // A blocked UI must not create an unbounded microphone recording in memory.
    // Fail capture explicitly rather than silently lose speech or grow forever.
    if (events_.size() >= 256 && std::get<std::string>(event.at(Value("type"))) == "capture") {
      if (!capture_overflow_) {
        capture_overflow_ = true;
        events_.push_back(Map{{Value("type"), Value("error")},
                             {Value("message"), Value("Audio event consumer stalled; capture stopped")}});
      }
      capture_failed_ = true;
    } else {
      events_.push_back(std::move(event));
    }
    if (!event_posted_) {
      event_posted_ = true;
      if (!PostMessage(window_, kAudioMessage, 0, 0)) {
        event_posted_ = false;
        running_ = false;
      }
    }
  }
  void Error(std::string message) {
    Emit(Map{{Value("type"), Value("error")}, {Value("message"), Value(std::move(message))}});
  }
  void Diagnostics(bool aec, const std::string& backend, const std::string& reason = {}) {
    Emit(Map{{Value("type"), Value("diagnostics")},
             {Value("echoCancellation"), Value(aec)},
             {Value("captureBackend"), Value(backend)},
             {Value("aecFallbackReason"), Value(reason)},
             {Value("audioCategory"), Value("multimedia")},
             {Value("captureSampleRate"), Value(int32_t{16000})},
             {Value("outputSampleRate"), Value(int32_t{24000})},
             {Value("aecEffectivenessVerified"), Value(false)}});
  }
  void Capture(std::vector<uint8_t> bytes) {
    if (!bytes.empty()) Emit(Map{{Value("type"), Value("capture")},
                                 {Value("monotonicMs"), Value(MonotonicMilliseconds())},
                                 {Value("pcm"), Value(std::move(bytes))}});
  }
  std::string Start(bool capture, uint64_t epoch) {
    if (epoch != native_epoch_) return "Audio start cancelled";
    if (started_ && capture && !capture_started_) Stop();
    if (started_) return running_ ? std::string{} : "Audio failed; call stop before restarting";
    running_ = true;
    if (epoch != native_epoch_) { running_ = false; return "Audio start cancelled"; }
    accepting_ = true;
    capture_failed_ = false;
    capture_overflow_ = false;
    started_ = true;
    capture_started_ = capture;
    capture_running_ = capture;
    auto output_ready = std::make_shared<Completion>();
    auto capture_ready = std::make_shared<Completion>();
    render_thread_ = std::thread([this, output_ready] { RenderLoop(output_ready); });
    if (capture) capture_thread_ = std::thread([this, capture_ready] { CaptureLoop(capture_ready); });
    else capture_ready->Finish();
    const std::string output_error = output_ready->Wait();
    const std::string capture_error = capture_ready->Wait();
    if (!output_error.empty() || !capture_error.empty()) {
      Stop();
      return !output_error.empty() ? output_error : capture_error;
    }
    return {};
  }
  void SuspendCapture(){capture_running_=false;if(capture_thread_.joinable())capture_thread_.join();capture_started_=false;}
  void Stop() {
    running_ = false;
    command_changed_.notify_all();
    if (capture_thread_.joinable()) capture_thread_.join();
    if (render_thread_.joinable()) render_thread_.join();
    // Hardware has stopped and both producers have exited. Deliver cancellation
    // receipts before success, discard stale capture and leave no late events.
    accepting_ = false;
    started_ = false;
    capture_started_ = false;
  }
  std::string Submit(Command command) {
    if (!started_ || !running_) return "Audio is not running";
    auto completion = std::make_shared<Completion>();
    command.completion = completion;
    {
      std::lock_guard<std::mutex> lock(command_mutex_);
      if (!running_) return "Audio is not running";
      commands_.push_back(std::move(command));
    }
    command_changed_.notify_one();
    return completion->Wait();
  }

  const Value* Argument(const Map* args, const char* key) const {
    if (!args) return nullptr;
    const auto found = args->find(Value(key));
    return found == args->end() ? nullptr : &found->second;
  }
  void Handle(const flutter::MethodCall<Value>& call,
              std::unique_ptr<flutter::MethodResult<Value>> result) {
    const auto& name = call.method_name();
    const Map* args = call.arguments() ? std::get_if<Map>(call.arguments()) : nullptr;
    if (name == "setSpeechVolume") {
      double gain = 1.0;
      if (const Value* value = Argument(args, "volume")) {
        if (const auto* number = std::get_if<double>(value)) gain = *number;
        else if (const auto* integer = std::get_if<int32_t>(value)) gain = *integer;
        else if (const auto* long_integer = std::get_if<int64_t>(value)) gain = static_cast<double>(*long_integer);
      }
      speech_volume_.store(std::isfinite(gain) ? (std::clamp)(gain, 0.0, 3.0) : 1.0);
      result->Success();
      return;
    }
    // Cancelling a startup must not wait behind driver initialization on the
    // control worker. Threads check running_ before processing any capture.
    if (name == "stop") {
      ++native_epoch_;
      running_ = false;
      command_changed_.notify_all();
    }
    if(name=="suspendCapture")capture_running_=false;
    Command command;
    if (name != "start" && name != "startPlayback" && name != "suspendCapture" && name != "stop"
#ifdef SUMOER_AUDIO_TESTING
        && name != "__testBlock"
#endif
    ) {
      if (name == "pause") command.operation = Operation::kPause;
      else if (name == "resume") command.operation = Operation::kResume;
      else if (name == "cancel") command.operation = Operation::kCancel;
      else if (name == "stopCue") command.operation = Operation::kStopCue;
      else if (name == "enqueue" || name == "end") {
        const Value* response_value = Argument(args, "responseId");
        const auto* response = response_value ? std::get_if<std::string>(response_value) : nullptr;
        if (!response || response->empty()) {
          result->Error("invalid_argument", "responseId must be a nonempty String");
          return;
        }
        command.text = *response;
        command.operation = name == "end" ? Operation::kEnd : Operation::kEnqueue;
        if (name == "enqueue") {
          const Value* pcm_value = Argument(args, "pcm");
          const auto* pcm = pcm_value ? std::get_if<std::vector<uint8_t>>(pcm_value) : nullptr;
          const Value* sequence = Argument(args, "sequence");
          const bool valid_sequence = sequence &&
              (std::holds_alternative<int32_t>(*sequence) || std::holds_alternative<int64_t>(*sequence));
          if (!pcm || pcm->empty() || pcm->size() % 2 || !valid_sequence || pcm->size() > kMaxQueuedBytes) {
            result->Error("invalid_argument", "pcm must be nonempty mono PCM16; sequence must be an integer");
            return;
          }
          command.chunk = std::make_shared<Chunk>();
          command.chunk->response = *response;
          command.chunk->sequence = std::holds_alternative<int32_t>(*sequence)
              ? std::get<int32_t>(*sequence) : std::get<int64_t>(*sequence);
          command.chunk->pcm = *pcm;
        }
      } else if (name == "cue") {
        command.operation = Operation::kCue;
        const Value* kind_value = Argument(args, "kind");
        const auto* kind = kind_value ? std::get_if<std::string>(kind_value) : nullptr;
        if (!kind || (*kind != "connected" && *kind != "ready" && *kind != "end" &&
                      *kind != "search-quick" && *kind != "search-deep")) {
          result->Error("invalid_argument", "Unknown voice cue");
          return;
        }
        command.text = *kind;
        const Value* gain = Argument(args, "gain");
        if (gain) {
          if (const auto* number = std::get_if<double>(gain)) command.gain = *number;
          else if (const auto* integer = std::get_if<int32_t>(gain)) command.gain = *integer;
          else {
            result->Error("invalid_argument", "gain must be numeric");
            return;
          }
        }
        if (!std::isfinite(command.gain) || command.gain < 0 || command.gain > 4) {
          result->Error("invalid_argument", "gain must be between zero and four");
          return;
        }
      } else {
        result->NotImplemented();
        return;
      }
    }
    {
      std::lock_guard<std::mutex> lock(control_mutex_);
      const size_t bytes = command.chunk ? command.chunk->pcm.size() : 0;
      if (control_stopping_ || outstanding_controls_ >= 64 || control_bytes_ + bytes > kMaxQueuedBytes) {
        result->Error("audio_busy", "Audio control queue is full or closing");
        return;
      }
      control_bytes_ += bytes;
      ++outstanding_controls_;
      controls_.push_back(Control{name, std::move(command), std::move(result), native_epoch_.load()});
    }
    control_changed_.notify_one();
  }

  struct Control {
    std::string name;
    Command command;
    std::unique_ptr<flutter::MethodResult<Value>> result;
    uint64_t epoch = 0;
  };
  struct Reply {
    std::unique_ptr<flutter::MethodResult<Value>> result;
    std::string error;
  };
  // Device startup, shutdown/join and command receipts may wait on drivers.
  // Serialize them here, never in a Flutter platform-window method handler.
  void ControlLoop() {
    while (true) {
      Control control;
      {
        std::unique_lock<std::mutex> lock(control_mutex_);
        control_changed_.wait(lock, [this] { return control_stopping_ || !controls_.empty(); });
        if (controls_.empty()) break;
        control = std::move(controls_.front());
        controls_.pop_front();
        control_bytes_ -= control.command.chunk ? control.command.chunk->pcm.size() : 0;
      }
      std::string error;
      if (control.name == "start") error = Start(true, control.epoch);
      else if (control.name == "startPlayback") error=Start(false,control.epoch);
      else if (control.name == "suspendCapture") SuspendCapture();
      else if (control.name == "stop") Stop();
#ifdef SUMOER_AUDIO_TESTING
      else if (control.name == "__testBlock")
        std::this_thread::sleep_for(std::chrono::milliseconds(120));
#endif
      else {
        if (control.name == "cue" && !started_) error = Start(false, control.epoch);
        if (error.empty()) error = Submit(std::move(control.command));
      }
      {
        std::lock_guard<std::mutex> lock(reply_mutex_);
        replies_.push_back(Reply{std::move(control.result), std::move(error)});
      }
      PostMessage(window_, kAudioMessage, 0, 0);
    }
    Stop();
  }

  void CaptureLoop(const std::shared_ptr<Completion>& ready) {
    ComScope com;
    if (FAILED(com.status)) { ready->Finish(Failure("Capture COM initialization", com.status)); return; }
    if (!running_) { ready->Finish("Audio capture cancelled"); return; }
    ComPtr<IMediaObject> dmo;
    HRESULT hr = ConfigureAec(&dmo);
    std::string reason = FAILED(hr) ? Failure("Voice Capture DSP unavailable", hr) : std::string{};
    if (SUCCEEDED(hr)) {
      ComPtr<IMediaBuffer> buffer;
      buffer.Attach(new DmoBuffer(6400));
      ready->Finish();
      // Configuration is disclosed separately from effectiveness: speakers and
      // microphone still need a real acoustic acceptance test on this device.
      const auto capture_started = std::chrono::steady_clock::now();
      bool aec_reported = false;
      while (running_ && capture_running_ && !capture_failed_) {
        buffer->SetLength(0);
        DMO_OUTPUT_DATA_BUFFER output{};
        output.pBuffer = buffer.Get();
        DWORD status = 0;
        hr = dmo->ProcessOutput(0, 1, &output, &status);
        if (FAILED(hr)) { reason = Failure("Voice Capture DSP processing failed", hr); break; }
        BYTE* data = nullptr;
        DWORD length = 0;
        buffer->GetBufferAndLength(&data, &length);
        if (length) {
          if (!aec_reported) { Diagnostics(true, "voice-capture-dsp"); aec_reported = true; }
          Capture(std::vector<uint8_t>(data, data + (length & ~DWORD{1})));
        } else if (!aec_reported && std::chrono::steady_clock::now() - capture_started >
                   std::chrono::seconds(2)) {
          reason = "Voice Capture DSP produced no microphone frames within two seconds";
          break;
        }
        if (!(output.dwStatus & DMO_OUTPUT_DATA_BUFFERF_INCOMPLETE))
          std::this_thread::sleep_for(std::chrono::milliseconds(5));
      }
      dmo->FreeStreamingResources();
      dmo.Reset();
      if (!running_ || !capture_running_ || capture_failed_) return;
      // Runtime DSP loss must never keep reporting echoCancellation=true.
      Error(reason + "; switching to raw capture without echo cancellation");
    }
    CaptureWasapi(ready, reason);
  }

  void CaptureWasapi(const std::shared_ptr<Completion>& ready, const std::string& reason) {
    ComPtr<IMMDeviceEnumerator> enumerator;
    ComPtr<IMMDevice> device;
    ComPtr<IAudioClient> client;
    ComPtr<IAudioCaptureClient> capture;
    HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                  IID_PPV_ARGS(&enumerator));
    if (SUCCEEDED(hr)) hr = enumerator->GetDefaultAudioEndpoint(eCapture, eMultimedia, &device);
    if (SUCCEEDED(hr)) hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client);
    WAVEFORMATEX* mix = nullptr;
    if (SUCCEEDED(hr)) hr = client->GetMixFormat(&mix);
    audio::CaptureConverter converter;
    if (SUCCEEDED(hr) && !converter.Configure(mix)) hr = AUDCLNT_E_UNSUPPORTED_FORMAT;
    if (SUCCEEDED(hr)) hr = client->Initialize(AUDCLNT_SHAREMODE_SHARED, 0, 400000, 0, mix, nullptr);
    CoTaskMemFree(mix);
    if (SUCCEEDED(hr)) hr = client->GetService(IID_PPV_ARGS(&capture));
    if (SUCCEEDED(hr)) hr = client->Start();
    if (FAILED(hr)) {
      const std::string error = Failure("Microphone capture initialization", hr);
      ready->Finish(error);
      Diagnostics(false, "unavailable", reason);
      Error(error);
      return;
    }
    ready->Finish();
    Diagnostics(false, "wasapi", reason);
    while (running_ && capture_running_ && !capture_failed_) {
      UINT32 frames = 0;
      hr = capture->GetNextPacketSize(&frames);
      if (FAILED(hr)) break;
      while (frames && running_ && capture_running_ && !capture_failed_) {
        BYTE* data = nullptr;
        DWORD flags = 0;
        hr = capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr);
        if (FAILED(hr)) break;
        auto pcm = converter.Convert(data, frames, (flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0);
        const HRESULT release_hr = capture->ReleaseBuffer(frames);
        if (FAILED(release_hr)) { hr = release_hr; break; }
        Capture(std::move(pcm));
        hr = capture->GetNextPacketSize(&frames);
        if (FAILED(hr)) break;
      }
      if (FAILED(hr)) break;
      std::this_thread::sleep_for(std::chrono::milliseconds(4));
    }
    client->Stop();
    if (FAILED(hr) && running_) Error(Failure("Microphone capture failed", hr));
  }

  class Output {
   public:
    explicit Output(Bridge* bridge) : bridge_(bridge), playback_([this](const Chunk& chunk) {
      bridge_->Emit(Map{{Value("type"), Value("progress")},
          {Value("monotonicMs"), Value(MonotonicMilliseconds())},
          {Value("responseId"), Value(chunk.response)},
          {Value("sequence"), Value(chunk.sequence)},
          {Value("playedBytes"), Value(static_cast<int64_t>(chunk.played * 2))},
          {Value("complete"), Value(chunk.played * 2 == chunk.pcm.size())}});
    }) {}
    HRESULT Initialize() {
      ComPtr<IMMDeviceEnumerator> enumerator;
      ComPtr<IMMDevice> device;
      HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                    IID_PPV_ARGS(&enumerator));
      if (SUCCEEDED(hr)) hr = enumerator->GetDefaultAudioEndpoint(eRender, eMultimedia, &device);
      if (SUCCEEDED(hr)) hr = device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr, &client_);
      ComPtr<IAudioClient2> client2;
      if (SUCCEEDED(hr) && SUCCEEDED(client_.As(&client2))) {
        AudioClientProperties properties{};
        properties.cbSize = sizeof(properties);
        properties.eCategory = AudioCategory_Media;
        hr = client2->SetClientProperties(&properties);
      }
      WAVEFORMATEX format = PcmFormat(kOutputRate);
      // Windows' shared audio engine converts the canonical stream to the
      // endpoint mix format (including stereo/float and sample-rate conversion).
      if (SUCCEEDED(hr)) hr = client_->Initialize(AUDCLNT_SHAREMODE_SHARED,
          AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY,
          400000, 0, &format, nullptr);
      if (SUCCEEDED(hr)) hr = client_->GetBufferSize(&capacity_);
      if (SUCCEEDED(hr)) hr = client_->GetService(IID_PPV_ARGS(&render_));
      if (SUCCEEDED(hr)) hr = client_->GetService(IID_PPV_ARGS(&clock_));
      if (SUCCEEDED(hr)) hr = clock_->GetFrequency(&frequency_);
      if (SUCCEEDED(hr) && frequency_ == 0) hr = E_UNEXPECTED;
      if (SUCCEEDED(hr)) hr = clock_->GetPosition(&clock_base_, nullptr);
      if (SUCCEEDED(hr)) hr = client_->Start();
      return hr;
    }
    std::string Execute(const Command& command) {
      HRESULT hr = S_OK;
      switch (command.operation) {
        case Operation::kEnqueue: {
          return playback_.Enqueue(command.chunk);
        }
        case Operation::kPause:
          if (!playback_.paused()) {
            // Rewind unplayed device frames, then pause only reply submission.
            // The output device stays available for the utterance end cue.
            hr = Reset(false, true);
            if (SUCCEEDED(hr)) playback_.Pause();
          }
          break;
        case Operation::kResume:
          playback_.Resume();
          break;
        case Operation::kCancel:
          hr = Reset(true, true);
          break;
        case Operation::kEnd:
          playback_.End(command.text);
          break;
        case Operation::kCue: {
          std::vector<int16_t> samples;
          const std::string error = LoadCue(command.text, &samples);
          if (!error.empty()) return error;
          hr = Reset(false, true);
          if (SUCCEEDED(hr)) {
            playback_.Cue(std::move(samples), command.gain,
                command.text == "search-quick" ? 31200 :
                command.text == "search-deep" ? 67200 : 0);
          }
          break;
        }
        case Operation::kStopCue:
          hr = Reset(false, true);
          break;
      }
      return FAILED(hr) ? Failure("Audio output control", hr) : std::string{};
    }
    HRESULT Pump() {
      HRESULT hr = UpdateProgress();
      if (FAILED(hr)) return hr;
      UINT32 padding = 0;
      hr = client_->GetCurrentPadding(&padding);
      if (FAILED(hr)) return hr;
      const UINT32 available = capacity_ > padding ? capacity_ - padding : 0;
      if (!available) return S_OK;
      // After an underrun, the device clock can advance while the app has no
      // submitted audio. Include that silent gap in future segment positions.
      uint64_t position = 0;
      hr = clock_->GetPosition(&position, nullptr);
      if (FAILED(hr)) return hr;
      const uint64_t elapsed = position >= clock_base_ ? position - clock_base_ : 0;
      const uint64_t current_frame = static_cast<uint64_t>(
          static_cast<long double>(elapsed) * kOutputRate / frequency_);
      submitted_ = (std::max)(submitted_, current_frame + padding);
      BYTE* bytes = nullptr;
      hr = render_->GetBuffer(available, &bytes);
      if (FAILED(hr)) return hr;
      auto* output = reinterpret_cast<int16_t*>(bytes);
      playback_.Render(output, available, submitted_, bridge_->speech_volume_.load());
      hr = render_->ReleaseBuffer(available, 0);
      if (SUCCEEDED(hr)) submitted_ += available;
      // A failed ReleaseBuffer must not produce played receipts for that write.
      return hr;
    }
    void Shutdown() {
      if (!client_) return;
      client_->Stop();
      UpdateProgress();
      client_->Reset();
      playback_.Reset(true, true);
    }

   private:
    HRESULT UpdateProgress() {
      uint64_t position = 0;
      HRESULT hr = clock_->GetPosition(&position, nullptr);
      if (FAILED(hr)) return hr;
      const uint64_t elapsed = position >= clock_base_ ? position - clock_base_ : 0;
      const uint64_t played = (std::min)(submitted_, static_cast<uint64_t>(
          static_cast<long double>(elapsed) * kOutputRate / frequency_));
      playback_.Advance(played);
      return S_OK;
    }
    HRESULT Reset(bool cancel, bool clear_cue) {
      HRESULT hr = client_->Stop();
      if (SUCCEEDED(hr)) hr = UpdateProgress();
      if (FAILED(hr)) return hr;
      playback_.Reset(cancel, clear_cue);
      hr = client_->Reset();
      if (FAILED(hr)) return hr;
      submitted_ = 0;
      hr = clock_->GetPosition(&clock_base_, nullptr);
      if (SUCCEEDED(hr)) hr = client_->Start();
      return hr;
    }
    std::string LoadCue(const std::string& kind, std::vector<int16_t>* samples) {
      wchar_t executable[32768]{};
      const DWORD length = GetModuleFileNameW(nullptr, executable, 32768);
      if (!length || length == 32768) return "Cannot locate bundled voice cues";
      const auto path = std::filesystem::path(executable).parent_path() / L"data" /
          L"flutter_assets" / L"assets" / L"voice-cues" / (kind + ".wav");
      std::ifstream file(path, std::ios::binary);
      if (!file) return "Bundled voice cue is missing: " + kind;
      char header[12]{};
      if (!file.read(header, sizeof(header)) || std::memcmp(header, "RIFF", 4) ||
          std::memcmp(header + 8, "WAVE", 4)) return "Invalid WAV cue: " + kind;
      bool format_valid = false;
      bool data_found = false;
      while (file && (!format_valid || !data_found)) {
        char id[4]{};
        uint32_t size = 0;
        if (!file.read(id, sizeof(id)) || !file.read(reinterpret_cast<char*>(&size), sizeof(size))) break;
        if (size > 1024 * 1024) return "Oversized WAV cue: " + kind;
        std::vector<char> payload(size);
        if (!file.read(payload.data(), size)) return "Truncated WAV cue: " + kind;
        if (size & 1) file.ignore(1);
        if (std::memcmp(id, "fmt ", 4) == 0) {
          if (size < 16) return "Invalid WAV format: " + kind;
          WAVEFORMATEX wave{};
          std::memcpy(&wave, payload.data(), (std::min)(static_cast<size_t>(size), sizeof(wave)));
          format_valid = wave.wFormatTag == WAVE_FORMAT_PCM && wave.nChannels == 1 &&
              wave.nSamplesPerSec == kOutputRate && wave.wBitsPerSample == 16 && wave.nBlockAlign == 2;
          if (!format_valid) return "Voice cue must be mono 24 kHz PCM16: " + kind;
        } else if (std::memcmp(id, "data", 4) == 0) {
          if (!size || size % 2) return "Invalid WAV sample data: " + kind;
          samples->resize(size / 2);
          std::memcpy(samples->data(), payload.data(), size);
          data_found = true;
        }
      }
      return format_valid && data_found ? std::string{} : "Incomplete WAV cue: " + kind;
    }
    Bridge* bridge_;
    ComPtr<IAudioClient> client_;
    ComPtr<IAudioRenderClient> render_;
    ComPtr<IAudioClock> clock_;
    UINT32 capacity_ = 0;
    uint64_t frequency_ = 0;
    uint64_t clock_base_ = 0;
    uint64_t submitted_ = 0;
    audio::PlaybackQueue playback_;
  };

  void RenderLoop(const std::shared_ptr<Completion>& ready) {
    ComScope com;
    if (FAILED(com.status)) { ready->Finish(Failure("Render COM initialization", com.status)); return; }
    Output output(this);
    HRESULT hr = output.Initialize();
    ready->Finish(FAILED(hr) ? Failure("Speaker output initialization", hr) : std::string{});
    if (SUCCEEDED(hr)) {
      while (running_) {
        std::deque<Command> commands;
        {
          std::unique_lock<std::mutex> lock(command_mutex_);
          command_changed_.wait_for(lock, std::chrono::milliseconds(4),
                                    [this] { return !commands_.empty() || !running_; });
          commands.swap(commands_);
        }
        for (auto& command : commands) command.completion->Finish(output.Execute(command));
        if (!running_) break;
        hr = output.Pump();
        if (FAILED(hr)) { Error(Failure("Speaker output failed", hr)); break; }
      }
      output.Shutdown();
    }
    running_ = false;
    std::deque<Command> rejected;
    {
      std::lock_guard<std::mutex> lock(command_mutex_);
      rejected.swap(commands_);
    }
    for (const auto& command : rejected) command.completion->Finish("Audio output stopped");
  }

  std::mutex control_mutex_, reply_mutex_;
  std::condition_variable control_changed_;
  std::deque<Control> controls_;
  std::deque<Reply> replies_;
  size_t control_bytes_ = 0;
  std::atomic<size_t> outstanding_controls_{0};
  std::atomic<uint64_t> native_epoch_{0};
  bool control_stopping_ = false;
  std::thread control_thread_;
  HWND window_;
  std::unique_ptr<flutter::MethodChannel<Value>> channel_;
  std::atomic<double> speech_volume_{1.0};
  std::atomic<bool> running_{false};
  std::atomic<bool> capture_running_{false};
  std::atomic<bool> accepting_{false};
  std::atomic<bool> capture_failed_{false};
  bool capture_overflow_ = false;
  bool started_ = false;
  bool capture_started_ = false;
  std::thread capture_thread_;
  std::thread render_thread_;
  std::mutex event_mutex_;
  std::deque<Map> events_;
  bool event_posted_ = false;
  std::mutex command_mutex_;
  std::condition_variable command_changed_;
  std::deque<Command> commands_;
};

std::unique_ptr<Bridge> bridge;
}  // namespace

void RegisterAudioBridge(flutter::BinaryMessenger* messenger, HWND window) {
  bridge.reset();
  bridge = std::make_unique<Bridge>(messenger, window);
}
bool HandleAudioBridgeMessage(UINT message, WPARAM, LPARAM) {
  if (message != kAudioMessage) return false;
  if (bridge) bridge->Drain();
  return true;
}
void DisposeAudioBridge() { bridge.reset(); }
}  // namespace sumoer
