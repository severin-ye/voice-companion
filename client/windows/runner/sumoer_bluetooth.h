#ifndef SUMOER_BLUETOOTH_H_
#define SUMOER_BLUETOOTH_H_
#include <flutter/binary_messenger.h>
namespace sumoer {
void RegisterBluetoothBridge(flutter::BinaryMessenger* messenger);
void DisposeBluetoothBridge();
}
#endif
