#include "sumoer_credentials.h"
#include <windows.h>
#include <dpapi.h>
#include <flutter/encodable_value.h>
#include <flutter/method_channel.h>
#include <flutter/standard_method_codec.h>
#include <memory>
#include <string>
#include <vector>

namespace sumoer {
namespace {
using Value=flutter::EncodableValue;
std::unique_ptr<flutter::MethodChannel<Value>> channel;
}
void RegisterCredentials(flutter::BinaryMessenger* messenger) {
  channel=std::make_unique<flutter::MethodChannel<Value>>(messenger,"sumoer/credentials",&flutter::StandardMethodCodec::GetInstance());
  channel->SetMethodCallHandler([](const auto& call,auto result) {
    if(call.method_name()!="encrypt"&&call.method_name()!="decrypt") { result->NotImplemented();return; }
    const auto* args=call.arguments()?std::get_if<flutter::EncodableMap>(call.arguments()):nullptr;
    const auto context=args?args->find(Value("context")):flutter::EncodableMap::const_iterator{};
    const auto bytes=args?args->find(Value("bytes")):flutter::EncodableMap::const_iterator{};
    if(!args||context==args->end()||bytes==args->end()) {result->Error("credentials","Invalid request");return;}
    const auto* name=std::get_if<std::string>(&context->second);
    const auto* input=std::get_if<std::vector<uint8_t>>(&bytes->second);
    if(!name||!input||name->size()>128||input->size()>1024*1024) {result->Error("credentials","Invalid request");return;}
    std::string entropy="sumoer.client.v1:"+*name;
    // DPAPI accepts zero bytes but requires a non-null buffer. Clearing an
    // optional pin/remote credential must not fail the whole HTTPS connection.
    BYTE empty = 0;
    DATA_BLOB source{static_cast<DWORD>(input->size()),input->empty()?&empty:const_cast<BYTE*>(input->data())};
    DATA_BLOB extra{static_cast<DWORD>(entropy.size()),reinterpret_cast<BYTE*>(entropy.data())},output{};
    const bool success=call.method_name()=="encrypt"
      ? CryptProtectData(&source,L"Sumoer client",&extra,nullptr,nullptr,CRYPTPROTECT_UI_FORBIDDEN,&output)
      : CryptUnprotectData(&source,nullptr,&extra,nullptr,nullptr,CRYPTPROTECT_UI_FORBIDDEN,&output);
    if(!success) {result->Error("credentials","Windows could not protect or recover the pairing credential");return;}
    std::vector<uint8_t> value(output.pbData,output.pbData+output.cbData);
    SecureZeroMemory(output.pbData,output.cbData);LocalFree(output.pbData);
    result->Success(Value(std::move(value)));
  });
}
void DisposeCredentials(){if(channel)channel->SetMethodCallHandler(nullptr);channel.reset();}
}
