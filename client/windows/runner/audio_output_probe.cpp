// Test-only default speaker loopback meter. Emits 100ms RMS aggregates, never
// microphone data or output waveforms. Requires the normal Windows SDK only.
#include <windows.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <ksmedia.h>
#include <wrl/client.h>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <iostream>
#include <string>
#include <thread>
using Microsoft::WRL::ComPtr;
static std::atomic<bool> stopping{false};
static int64_t Now() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }
int main() {
  CoInitializeEx(nullptr,COINIT_MULTITHREADED);
  ComPtr<IMMDeviceEnumerator> devices;ComPtr<IMMDevice> device;ComPtr<IAudioClient> client;ComPtr<IAudioCaptureClient> capture;
  WAVEFORMATEX* mix=nullptr;
  HRESULT hr=CoCreateInstance(__uuidof(MMDeviceEnumerator),nullptr,CLSCTX_ALL,IID_PPV_ARGS(&devices));
  if(SUCCEEDED(hr))hr=devices->GetDefaultAudioEndpoint(eRender,eMultimedia,&device);
  if(SUCCEEDED(hr))hr=device->Activate(__uuidof(IAudioClient),CLSCTX_ALL,nullptr,&client);
  if(SUCCEEDED(hr))hr=client->GetMixFormat(&mix);
  if(SUCCEEDED(hr))hr=client->Initialize(AUDCLNT_SHAREMODE_SHARED,AUDCLNT_STREAMFLAGS_LOOPBACK,1000000,0,mix,nullptr);
  if(SUCCEEDED(hr))hr=client->GetService(IID_PPV_ARGS(&capture));
  if(SUCCEEDED(hr))hr=client->Start();
  if(FAILED(hr)){std::cerr<<"Loopback startup failed: "<<std::hex<<hr;return 1;}
  bool floating=mix->wFormatTag==WAVE_FORMAT_IEEE_FLOAT;
  if(mix->wFormatTag==WAVE_FORMAT_EXTENSIBLE)floating=IsEqualGUID(reinterpret_cast<WAVEFORMATEXTENSIBLE*>(mix)->SubFormat,KSDATAFORMAT_SUBTYPE_IEEE_FLOAT);
  std::cout<<"{\"ready\":true}"<<std::endl;
  std::thread([]{std::string command;std::getline(std::cin,command);stopping=true;}).detach();
  double energy=0;uint64_t count=0;int64_t next=Now()+100,deadline=Now()+45000;
  while(!stopping&&Now()<deadline){
    UINT32 available=0;hr=capture->GetNextPacketSize(&available);if(FAILED(hr))break;
    while(available){
      BYTE* data=nullptr;UINT32 frames=0;DWORD flags=0;
      hr=capture->GetBuffer(&data,&frames,&flags,nullptr,nullptr);if(FAILED(hr))break;
      const auto samples=static_cast<size_t>(frames)*mix->nChannels;
      for(size_t i=0;i<samples;++i){double sample=0;
        if(!(flags&AUDCLNT_BUFFERFLAGS_SILENT)){
          if(floating&&mix->wBitsPerSample==32){float value;std::memcpy(&value,data+i*4,4);sample=value;}
          else if(mix->wBitsPerSample==16){int16_t value;std::memcpy(&value,data+i*2,2);sample=value/32768.0;}
          else if(mix->wBitsPerSample==32){int32_t value;std::memcpy(&value,data+i*4,4);sample=value/2147483648.0;}
          else {capture->ReleaseBuffer(frames);return 2;}
        }
        energy+=sample*sample;++count;
      }
      capture->ReleaseBuffer(frames);hr=capture->GetNextPacketSize(&available);if(FAILED(hr))break;
    }
    if(Now()>=next){std::cout<<"{\"ms\":"<<Now()<<",\"rmsDb\":"<<(count&&energy>0?10*std::log10(energy/count):-120)<<"}"<<std::endl;energy=0;count=0;next=Now()+100;}
    Sleep(3);
  }
  client->Stop();CoTaskMemFree(mix);capture.Reset();client.Reset();device.Reset();devices.Reset();CoUninitialize();return FAILED(hr)?3:0;
}
