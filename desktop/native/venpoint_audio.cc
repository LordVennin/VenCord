// Windows process-loopback audio capture (the Discord approach): taps the
// audio engine for every process EXCEPT an excluded tree, upstream of any
// output device — so headset drivers, Bluetooth profiles, and "enhancement"
// software cannot break it, and excluding our own tree keeps the call out
// of the capture (no echo).
//
// N-API (ABI-stable), Windows-only. Exposes:
//   start(excludePid, onData(Int16Array), onError(string)) -> bool
//   stop()
// PCM format: 48000 Hz, 2 channels, 16-bit signed interleaved.
#include <napi.h>

#ifdef _WIN32
#include <audioclientactivationparams.h>
#include <audioclient.h>
#include <mmdeviceapi.h>
#include <mfapi.h>
#include <wrl/implements.h>
#include <wrl/client.h>
#include <atomic>
#include <thread>
#include <vector>

using Microsoft::WRL::ClassicCom;
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::FtmBase;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;

namespace {

constexpr WORD kChannels = 2;
constexpr DWORD kSampleRate = 48000;
constexpr WORD kBitsPerSample = 16;

class ActivateHandler
    : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
 public:
  HANDLE done = nullptr;
  ComPtr<IAudioClient> client;
  HRESULT activateResult = E_FAIL;

  STDMETHOD(ActivateCompleted)(IActivateAudioInterfaceAsyncOperation* operation) override {
    ComPtr<IUnknown> unknown;
    operation->GetActivateResult(&activateResult, &unknown);

    if (SUCCEEDED(activateResult) && unknown) {
      unknown.As(&client);
    }

    SetEvent(done);
    return S_OK;
  }
};

struct Capture {
  std::thread worker;
  std::atomic<bool> running{false};
  Napi::ThreadSafeFunction onData;
  Napi::ThreadSafeFunction onError;

  void Fail(const char* stage, HRESULT hr) {
    char message[256];
    snprintf(message, sizeof(message), "%s failed (hr=0x%08lx)", stage, static_cast<unsigned long>(hr));
    std::string copy(message);
    onError.BlockingCall([copy](Napi::Env env, Napi::Function callback) {
      callback.Call({Napi::String::New(env, copy)});
    });
  }

  void Run(DWORD excludePid) {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

    AUDIOCLIENT_ACTIVATION_PARAMS params = {};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
    params.ProcessLoopbackParams.TargetProcessId = excludePid;

    PROPVARIANT activateParams = {};
    activateParams.vt = VT_BLOB;
    activateParams.blob.cbSize = sizeof(params);
    activateParams.blob.pBlobData = reinterpret_cast<BYTE*>(&params);

    auto handler = Microsoft::WRL::Make<ActivateHandler>();
    handler->done = CreateEventW(nullptr, TRUE, FALSE, nullptr);

    ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
    hr = ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient),
                                     &activateParams, handler.Get(), &operation);

    if (FAILED(hr)) {
      Fail("ActivateAudioInterfaceAsync", hr);
      CoUninitialize();
      return;
    }

    WaitForSingleObject(handler->done, 5000);
    CloseHandle(handler->done);

    if (FAILED(handler->activateResult) || !handler->client) {
      Fail("process-loopback activation", handler->activateResult);
      CoUninitialize();
      return;
    }

    WAVEFORMATEX format = {};
    format.wFormatTag = WAVE_FORMAT_PCM;
    format.nChannels = kChannels;
    format.nSamplesPerSec = kSampleRate;
    format.wBitsPerSample = kBitsPerSample;
    format.nBlockAlign = kChannels * kBitsPerSample / 8;
    format.nAvgBytesPerSec = kSampleRate * format.nBlockAlign;

    hr = handler->client->Initialize(AUDCLNT_SHAREMODE_SHARED,
                                     AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                     200000 /* 20ms in 100ns units */, 0, &format, nullptr);

    if (FAILED(hr)) {
      Fail("IAudioClient::Initialize", hr);
      CoUninitialize();
      return;
    }

    HANDLE sampleReady = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    handler->client->SetEventHandle(sampleReady);

    ComPtr<IAudioCaptureClient> capture;
    hr = handler->client->GetService(IID_PPV_ARGS(&capture));

    if (FAILED(hr)) {
      Fail("GetService(IAudioCaptureClient)", hr);
      CloseHandle(sampleReady);
      CoUninitialize();
      return;
    }

    hr = handler->client->Start();

    if (FAILED(hr)) {
      Fail("IAudioClient::Start", hr);
      CloseHandle(sampleReady);
      CoUninitialize();
      return;
    }

    // Zero-length chunk = "capture is live". Real packets always carry
    // frames > 0, so the consumer can use emptiness as the ready signal
    // (process loopback emits nothing while target processes are silent,
    // so waiting for the first real packet would stall on a quiet system).
    onData.NonBlockingCall([](Napi::Env env, Napi::Function callback) {
      callback.Call({Napi::Int16Array::New(env, 0)});
    });

    while (running.load()) {
      if (WaitForSingleObject(sampleReady, 200) != WAIT_OBJECT_0) {
        continue;
      }

      UINT32 packet = 0;

      while (SUCCEEDED(capture->GetNextPacketSize(&packet)) && packet > 0) {
        BYTE* data = nullptr;
        UINT32 frames = 0;
        DWORD flags = 0;

        if (FAILED(capture->GetBuffer(&data, &frames, &flags, nullptr, nullptr))) {
          break;
        }

        const size_t bytes = static_cast<size_t>(frames) * kChannels * (kBitsPerSample / 8);
        auto chunk = std::make_shared<std::vector<int16_t>>(frames * kChannels);

        if (flags & AUDCLNT_BUFFERFLAGS_SILENT) {
          // zero-filled by vector construction
        } else {
          memcpy(chunk->data(), data, bytes);
        }

        capture->ReleaseBuffer(frames);
        onData.NonBlockingCall([chunk](Napi::Env env, Napi::Function callback) {
          auto buffer = Napi::Int16Array::New(env, chunk->size());
          memcpy(buffer.Data(), chunk->data(), chunk->size() * sizeof(int16_t));
          callback.Call({buffer});
        });
      }
    }

    handler->client->Stop();
    CloseHandle(sampleReady);
    CoUninitialize();
  }
};

Capture* g_capture = nullptr;

Napi::Value Start(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (g_capture) {
    return Napi::Boolean::New(env, false);
  }

  const DWORD excludePid = info[0].As<Napi::Number>().Uint32Value();
  g_capture = new Capture();
  g_capture->onData = Napi::ThreadSafeFunction::New(env, info[1].As<Napi::Function>(), "venpoint-audio-data", 8, 1);
  g_capture->onError = Napi::ThreadSafeFunction::New(env, info[2].As<Napi::Function>(), "venpoint-audio-error", 2, 1);
  g_capture->running = true;
  g_capture->worker = std::thread([excludePid] { g_capture->Run(excludePid); });
  return Napi::Boolean::New(env, true);
}

Napi::Value Stop(const Napi::CallbackInfo& info) {
  if (g_capture) {
    g_capture->running = false;

    if (g_capture->worker.joinable()) {
      g_capture->worker.join();
    }

    g_capture->onData.Release();
    g_capture->onError.Release();
    delete g_capture;
    g_capture = nullptr;
  }

  return info.Env().Undefined();
}

}  // namespace

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("stop", Napi::Function::New(env, Stop));
  return exports;
}

NODE_API_MODULE(venpoint_audio, Init)
#else
Napi::Object Init(Napi::Env env, Napi::Object exports) {
  return exports;
}
NODE_API_MODULE(venpoint_audio, Init)
#endif
