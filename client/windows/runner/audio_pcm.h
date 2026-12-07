#ifndef RUNNER_AUDIO_PCM_H_
#define RUNNER_AUDIO_PCM_H_

#include <windows.h>
#include <mmreg.h>
#include <ks.h>
#include <ksmedia.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace sumoer::audio {
// A streaming, band-limited converter. History and fractional phase survive
// packet boundaries; packet sizes therefore cannot change the captured speech.
class CaptureConverter {
 public:
  bool Configure(const WAVEFORMATEX* format) {
    if (!format || format->nChannels == 0 || format->nSamplesPerSec == 0 ||
        format->nBlockAlign == 0) return false;
    format_ = *format;
    WORD tag = format->wFormatTag;
    if (tag == WAVE_FORMAT_EXTENSIBLE) {
      if (format->cbSize < sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX))
        return false;
      const auto* extended = reinterpret_cast<const WAVEFORMATEXTENSIBLE*>(format);
      if (IsEqualGUID(extended->SubFormat, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT))
        tag = WAVE_FORMAT_IEEE_FLOAT;
      else if (IsEqualGUID(extended->SubFormat, KSDATAFORMAT_SUBTYPE_PCM))
        tag = WAVE_FORMAT_PCM;
      else
        return false;
    }
    floating_ = tag == WAVE_FORMAT_IEEE_FLOAT;
    if (floating_) {
      if (format->wBitsPerSample != 32 && format->wBitsPerSample != 64) return false;
    } else if (tag != WAVE_FORMAT_PCM ||
               (format->wBitsPerSample != 8 && format->wBitsPerSample != 16 &&
                format->wBitsPerSample != 24 && format->wBitsPerSample != 32)) {
      return false;
    }
    sample_bytes_ = format->wBitsPerSample / 8;
    if (format->nBlockAlign < format->nChannels * sample_bytes_) return false;
    step_ = static_cast<double>(format->nSamplesPerSec) / 16000.0;
    cutoff_ = 0.47 * (std::min)(1.0, 16000.0 / format->nSamplesPerSec);
    samples_.assign(kRadius, 0.0f);
    cursor_ = kRadius;
    return true;
  }

  std::vector<uint8_t> Convert(const BYTE* data, UINT32 frames, bool silent) {
    for (UINT32 frame = 0; frame < frames; ++frame) {
      double mono = 0;
      if (!silent && data) {
        for (WORD channel = 0; channel < format_.nChannels; ++channel) {
          const BYTE* sample = data + static_cast<size_t>(frame) * format_.nBlockAlign +
                               static_cast<size_t>(channel) * sample_bytes_;
          mono += Decode(sample);
        }
        mono /= format_.nChannels;
      }
      samples_.push_back(static_cast<float>(mono));
    }
    std::vector<uint8_t> output;
    while (cursor_ + kRadius < static_cast<double>(samples_.size())) {
      const int center = static_cast<int>(cursor_);
      double value = 0;
      double weight = 0;
      for (int tap = center - kRadius + 1; tap <= center + kRadius; ++tap) {
        const double distance = static_cast<double>(tap) - cursor_;
        const double x = 2.0 * cutoff_ * distance;
        const double sinc = std::abs(x) < 1e-10 ? 1.0 : std::sin(kPi * x) / (kPi * x);
        const double window = 0.5 + 0.5 * std::cos(kPi * distance / kRadius);
        const double coefficient = 2.0 * cutoff_ * sinc * window;
        value += samples_[static_cast<size_t>(tap)] * coefficient;
        weight += coefficient;
      }
      value = (std::clamp)(value / weight, -1.0, 1.0);
      const int16_t pcm = static_cast<int16_t>(std::lround(value * 32767.0));
      output.push_back(static_cast<uint8_t>(pcm & 0xff));
      output.push_back(static_cast<uint8_t>((static_cast<uint16_t>(pcm) >> 8) & 0xff));
      cursor_ += step_;
    }
    const size_t consumed = static_cast<size_t>((std::max)(0, static_cast<int>(cursor_) - kRadius));
    if (consumed != 0) {
      samples_.erase(samples_.begin(), samples_.begin() + consumed);
      cursor_ -= static_cast<double>(consumed);
    }
    return output;
  }

 private:
  double Decode(const BYTE* sample) const {
    if (floating_) {
      double value = 0;
      if (sample_bytes_ == 4) {
        float temporary;
        std::memcpy(&temporary, sample, sizeof(temporary));
        value = temporary;
      } else {
        std::memcpy(&value, sample, sizeof(value));
      }
      return std::isfinite(value) ? (std::clamp)(value, -1.0, 1.0) : 0.0;
    }
    if (sample_bytes_ == 1) return (static_cast<int>(sample[0]) - 128) / 128.0;
    if (sample_bytes_ == 2) {
      int16_t value;
      std::memcpy(&value, sample, sizeof(value));
      return value / 32768.0;
    }
    if (sample_bytes_ == 3) {
      int32_t value = static_cast<int32_t>(sample[0]) |
                      (static_cast<int32_t>(sample[1]) << 8) |
                      (static_cast<int32_t>(sample[2]) << 16);
      if (value & 0x800000) value |= static_cast<int32_t>(0xff000000);
      return value / 8388608.0;
    }
    int32_t value;
    std::memcpy(&value, sample, sizeof(value));
    return value / 2147483648.0;
  }
  static constexpr int kRadius = 16;
  static constexpr double kPi = 3.14159265358979323846;
  WAVEFORMATEX format_{};
  WORD sample_bytes_ = 0;
  bool floating_ = false;
  double step_ = 1;
  double cutoff_ = 0.47;
  double cursor_ = kRadius;
  std::vector<float> samples_;
};
}  // namespace sumoer::audio
#endif  // RUNNER_AUDIO_PCM_H_
