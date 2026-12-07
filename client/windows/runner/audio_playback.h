#ifndef RUNNER_AUDIO_PLAYBACK_H_
#define RUNNER_AUDIO_PLAYBACK_H_

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <memory>
#include <set>
#include <string>
#include <vector>

namespace sumoer::audio {
struct PlaybackChunk {
  std::string response;
  int64_t sequence = 0;
  std::vector<uint8_t> pcm;
  size_t submitted = 0;
  size_t played = 0;
  size_t reported = 0;
};

// The WASAPI-independent queue used by the output worker. Only clock-observed
// frames may produce receipts. Pausing retains reply samples while cues play.
class PlaybackQueue {
 public:
  using Receipt = std::function<void(const PlaybackChunk&)>;
  explicit PlaybackQueue(Receipt receipt) : receipt_(std::move(receipt)) {}

  std::string Enqueue(const std::shared_ptr<PlaybackChunk>& chunk) {
    if (ended_.count(chunk->response)) return "Response was already ended";
    size_t bytes = chunk->pcm.size();
    for (const auto& previous : chunks_) {
      bytes += previous->pcm.size();
      if (previous->response == chunk->response && previous->sequence == chunk->sequence)
        return "Duplicate audio sequence";
    }
    if (bytes > 24 * 1024 * 1024 || chunks_.size() >= 512) return "Audio queue limit exceeded";
    chunks_.push_back(chunk);
    return {};
  }
  void End(const std::string& response) {
    if (ended_.size() >= 4096) ended_.erase(ended_.begin());
    ended_.insert(response);
  }
  void Pause() { paused_ = true; }
  void Resume() { paused_ = false; }
  bool paused() const { return paused_; }

  void Cue(std::vector<int16_t> samples, double gain, size_t period) {
    cue_ = std::move(samples);
    cue_gain_ = gain;
    cue_cursor_ = 0;
    cue_period_ = period;
  }
  void Reset(bool cancel, bool clear_cue) {
    if (cancel) {
      Flush();
      chunks_.clear();
      ended_.clear();
      paused_ = false;
    } else {
      for (const auto& chunk : chunks_) chunk->submitted = chunk->played;
    }
    segments_.clear();
    if (clear_cue) { cue_.clear(); cue_cursor_ = 0; cue_period_ = 0; }
  }
  void Flush() {
    // A higher zero-byte sequence falsely acknowledges earlier chunks at the
    // server. Never report a chunk that the audio clock has not reached.
    for (const auto& chunk : chunks_) {
      if (!chunk->played) break;
      Report(chunk, true);
      if (chunk->played * 2 < chunk->pcm.size()) break;
    }
  }
  void Advance(uint64_t played) {
    while (!segments_.empty()) {
      const auto& segment = segments_.front();
      if (played <= segment.device_start) break;
      const size_t frames = static_cast<size_t>((std::min)(
          played - segment.device_start, static_cast<uint64_t>(segment.frames)));
      segment.chunk->played = (std::max)(segment.chunk->played, segment.source_start + frames);
      Report(segment.chunk);
      if (frames < segment.frames) break;
      segments_.pop_front();
    }
    while (!chunks_.empty() && chunks_.front()->played * 2 == chunks_.front()->pcm.size())
      chunks_.pop_front();
  }
  void Render(int16_t* output, size_t frames, uint64_t device_start,
              double speech_gain = 1.0) {
    std::fill(output, output + frames, int16_t{0});
    size_t target = 0;
    if (!paused_) for (const auto& chunk : chunks_) {
      if (target >= frames) break;
      const size_t count = (std::min)(chunk->pcm.size() / 2 - chunk->submitted, frames - target);
      if (!count) continue;
      std::memcpy(output + target, chunk->pcm.data() + chunk->submitted * 2, count * 2);
      segments_.push_back(Segment{chunk, device_start + target, chunk->submitted, count});
      chunk->submitted += count;
      target += count;
    }
    // Apply once at the device write, leaving source PCM and receipt positions
    // untouched. Cue mixing remains independent of the speech slider.
    if (!std::isfinite(speech_gain)) speech_gain = 1.0;
    speech_gain = (std::clamp)(speech_gain, 0.0, 3.0);
    if (speech_gain != 1.0) for (size_t frame = 0; frame < target; ++frame) {
      double sample = output[frame] / 32768.0 * speech_gain;
      const double magnitude = std::abs(sample);
      if (magnitude > 0.9) {
        sample = std::copysign(1.0 - 0.1 / (1.0 + (magnitude - 0.9) / 0.1), sample);
      }
      const long scaled = std::lround(sample * 32768.0);
      output[frame] = static_cast<int16_t>((std::clamp)(scaled, -32768L, 32767L));
    }
    for (size_t frame = 0; frame < frames; ++frame) {
      if (cue_.empty()) break;
      const size_t position = cue_period_ ? cue_cursor_ % cue_period_ : cue_cursor_;
      if (position < cue_.size()) {
        const int mixed = output[frame] + static_cast<int>(std::lround(cue_[position] * cue_gain_));
        output[frame] = static_cast<int16_t>((std::clamp)(mixed, -32768, 32767));
      }
      ++cue_cursor_;
      if (!cue_period_ && cue_cursor_ >= cue_.size()) cue_.clear();
    }
  }

 private:
  struct Segment {
    std::shared_ptr<PlaybackChunk> chunk;
    uint64_t device_start;
    size_t source_start;
    size_t frames;
  };
  void Report(const std::shared_ptr<PlaybackChunk>& chunk, bool force = false) {
    if (!chunk->played || (!force && chunk->reported == chunk->played)) return;
    chunk->reported = chunk->played;
    receipt_(*chunk);
  }
  Receipt receipt_;
  bool paused_ = false;
  std::deque<std::shared_ptr<PlaybackChunk>> chunks_;
  std::deque<Segment> segments_;
  std::set<std::string> ended_;
  std::vector<int16_t> cue_;
  size_t cue_cursor_ = 0, cue_period_ = 0;
  double cue_gain_ = 1;
};
}  // namespace sumoer::audio
#endif  // RUNNER_AUDIO_PLAYBACK_H_
