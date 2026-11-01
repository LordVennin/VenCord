// Windows process-loopback audio capture (the Discord approach): taps the
// audio engine for every process EXCEPT an excluded tree, upstream of any
// output device — so headset drivers, Bluetooth profiles, and "enhancement"
// software cannot break it, and excluding our own tree keeps the call out
// of the capture (no echo).
//
// N-API (ABI-stable), Windows-only. Exposes:
//   start(target, onData(Int16Array), onError(string)) -> bool
//     target: a number (legacy: exclude that process tree) or
//             { mode: "exclude" | "include", pid } — include captures ONLY
//             that process tree (a single game or browser), the per-app
//             share audio Discord offers.
//   stop()
//   windowPid(hwnd: number) -> pid (0 when unknown)
//   listAudioSessions() -> [{ pid, name, active }]  processes with a
//     playback session on the default output, for the picker's app list.
// PCM format: 48000 Hz, 2 channels, 16-bit signed interleaved.
#include <napi.h>

#ifdef _WIN32
#include <windows.h>
#include <audioclientactivationparams.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <mmdeviceapi.h>
#include <mfapi.h>
#include <wrl/implements.h>
#include <wrl/client.h>
#include <atomic>
#include <string>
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

  void Run(DWORD targetPid, bool includeMode) {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

    AUDIOCLIENT_ACTIVATION_PARAMS params = {};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.ProcessLoopbackMode =
        includeMode ? PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE : PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE;
    params.ProcessLoopbackParams.TargetProcessId = targetPid;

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

  DWORD targetPid = 0;
  bool includeMode = false;

  if (info[0].IsNumber()) {
    targetPid = info[0].As<Napi::Number>().Uint32Value();
  } else if (info[0].IsObject()) {
    Napi::Object target = info[0].As<Napi::Object>();
    Napi::Value pid = target.Get("pid");
    Napi::Value mode = target.Get("mode");
    targetPid = pid.IsNumber() ? pid.As<Napi::Number>().Uint32Value() : 0;
    includeMode = mode.IsString() && mode.As<Napi::String>().Utf8Value() == "include";
  }

  g_capture = new Capture();
  g_capture->onData = Napi::ThreadSafeFunction::New(env, info[1].As<Napi::Function>(), "venpoint-audio-data", 8, 1);
  g_capture->onError = Napi::ThreadSafeFunction::New(env, info[2].As<Napi::Function>(), "venpoint-audio-error", 2, 1);
  g_capture->running = true;
  g_capture->worker = std::thread([targetPid, includeMode] { g_capture->Run(targetPid, includeMode); });
  return Napi::Boolean::New(env, true);
}

// Owning process of a top-level window (the picker's window source id
// carries the HWND). 0 when the handle is stale.
Napi::Value WindowPid(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();

  if (!info[0].IsNumber()) {
    return Napi::Number::New(env, 0);
  }

  const auto handle = static_cast<uintptr_t>(info[0].As<Napi::Number>().DoubleValue());
  DWORD pid = 0;
  GetWindowThreadProcessId(reinterpret_cast<HWND>(handle), &pid);
  return Napi::Number::New(env, static_cast<double>(pid));
}

std::string ProcessBaseName(DWORD pid) {
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);

  if (!process) {
    return "";
  }

  wchar_t path[MAX_PATH * 2];
  DWORD size = static_cast<DWORD>(sizeof(path) / sizeof(path[0]));
  std::string result;

  if (QueryFullProcessImageNameW(process, 0, path, &size)) {
    std::wstring full(path, size);
    const size_t slash = full.find_last_of(L"\\/");
    std::wstring base = slash == std::wstring::npos ? full : full.substr(slash + 1);
    const size_t dot = base.find_last_of(L'.');

    if (dot != std::wstring::npos && _wcsicmp(base.c_str() + dot, L".exe") == 0) {
      base = base.substr(0, dot);
    }

    const int needed = WideCharToMultiByte(CP_UTF8, 0, base.c_str(), static_cast<int>(base.size()), nullptr, 0, nullptr, nullptr);

    if (needed > 0) {
      result.resize(static_cast<size_t>(needed));
      WideCharToMultiByte(CP_UTF8, 0, base.c_str(), static_cast<int>(base.size()), result.data(), needed, nullptr, nullptr);
    }
  }

  CloseHandle(process);
  return result;
}

// Processes with an audio session on the default playback device. System
// sounds (pid 0) and expired sessions are skipped; the caller drops its own.
Napi::Value ListAudioSessions(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  Napi::Array result = Napi::Array::New(env);
  const HRESULT init = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

  {
    ComPtr<IMMDeviceEnumerator> enumerator;
    ComPtr<IMMDevice> device;
    ComPtr<IAudioSessionManager2> manager;
    ComPtr<IAudioSessionEnumerator> sessions;
    int count = 0;
    uint32_t written = 0;

    if (SUCCEEDED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL, IID_PPV_ARGS(&enumerator))) &&
        SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device)) &&
        SUCCEEDED(device->Activate(__uuidof(IAudioSessionManager2), CLSCTX_ALL, nullptr, &manager)) &&
        SUCCEEDED(manager->GetSessionEnumerator(&sessions)) && SUCCEEDED(sessions->GetCount(&count))) {
      for (int i = 0; i < count; i += 1) {
        ComPtr<IAudioSessionControl> control;
        ComPtr<IAudioSessionControl2> control2;
        DWORD pid = 0;
        AudioSessionState state = AudioSessionStateExpired;

        if (FAILED(sessions->GetSession(i, &control)) || FAILED(control.As(&control2)) ||
            FAILED(control2->GetProcessId(&pid)) || pid == 0) {
          continue;
        }

        control->GetState(&state);

        if (state == AudioSessionStateExpired) {
          continue;
        }

        Napi::Object entry = Napi::Object::New(env);
        entry.Set("pid", Napi::Number::New(env, static_cast<double>(pid)));
        entry.Set("name", Napi::String::New(env, ProcessBaseName(pid)));
        entry.Set("active", Napi::Boolean::New(env, state == AudioSessionStateActive));
        result.Set(written, entry);
        written += 1;
      }
    }
  }

  if (SUCCEEDED(init)) {
    CoUninitialize();
  }

  return result;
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
  exports.Set("windowPid", Napi::Function::New(env, WindowPid));
  exports.Set("listAudioSessions", Napi::Function::New(env, ListAudioSessions));
  return exports;
}

NODE_API_MODULE(venpoint_audio, Init)
#else
Napi::Object Init(Napi::Env env, Napi::Object exports) {
  return exports;
}
NODE_API_MODULE(venpoint_audio, Init)
#endif
