#ifndef SUMOER_CREDENTIALS_H_
#define SUMOER_CREDENTIALS_H_
#include <flutter/binary_messenger.h>
namespace sumoer { void RegisterCredentials(flutter::BinaryMessenger* messenger); void DisposeCredentials(); }
#endif
