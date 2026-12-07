#ifndef RUNNER_SUMOER_AUDIO_H_
#define RUNNER_SUMOER_AUDIO_H_

#include <windows.h>
#include <flutter/binary_messenger.h>

namespace sumoer {
// All three functions must be called on the Flutter/platform window thread.
// Forward window messages to HandleAudioBridgeMessage before normal handling.
void RegisterAudioBridge(flutter::BinaryMessenger* messenger, HWND window);
bool HandleAudioBridgeMessage(UINT message, WPARAM wparam, LPARAM lparam);
void DisposeAudioBridge();
}  // namespace sumoer

#endif  // RUNNER_SUMOER_AUDIO_H_
