// The bridge between the shell and the web app: a read-only marker the site
// uses to detect the desktop app, plus a status query so the share hint can
// report exactly why system audio is (or is not) available, plus the native
// process-loopback capture controls (Windows).
const { contextBridge, ipcRenderer } = require("electron");

// The capture worker's MessagePort arrives on the ipc channel and is handed
// to the page via window.postMessage — the documented way to move a port
// across the context-isolation boundary. The page must be listening before
// it invokes startSystemAudioCapture (it is; see calls.ts).
ipcRenderer.on("system-audio:port", (event) => {
  window.postMessage({ venpoint: "system-audio-port" }, "*", event.ports);
});

contextBridge.exposeInMainWorld("venpointDesktop", Object.freeze({
  platform: process.platform,
  systemAudioStatus: () => ipcRenderer.invoke("system-audio:status"),
  startSystemAudioCapture: () => ipcRenderer.invoke("system-audio:start-capture"),
  stopSystemAudioCapture: () => ipcRenderer.invoke("system-audio:stop-capture"),
  // Share-audio diagnostics: the renderer notes what it saw (native live /
  // error, fallback taken), and Settings can collect a full report.
  noteShareAudio: (event, detail) => ipcRenderer.invoke("system-audio:note", String(event), detail ?? {}),
  shareAudioDiagnostics: () => ipcRenderer.invoke("system-audio:diagnose"),
  requestAttention: () => ipcRenderer.send("shell:attention"),
  // Venpoint's own corner popups: show one; hear which one was clicked.
  showToast: (toast) => ipcRenderer.send("notify:show", toast),
  onToastClick: (callback) => {
    ipcRenderer.on("notify:open", (_event, key) => callback(String(key)));
  },
  // Installer download from Settings → Check for updates.
  downloadUpdate: (url) => ipcRenderer.invoke("update:download", String(url)),
  onUpdateProgress: (callback) => {
    ipcRenderer.on("update:progress", (_event, progress) => callback(progress));
  },
  cancelUpdate: () => ipcRenderer.invoke("update:cancel"),
  openUpdate: () => ipcRenderer.invoke("update:open"),
  showUpdate: () => ipcRenderer.invoke("update:show"),
  // Tray: unread dot, bring the window up, and the close-to-tray setting.
  setUnreadCount: (count) => ipcRenderer.send("shell:unread", Number(count) || 0),
  showWindow: () => ipcRenderer.send("shell:show"),
  trayStatus: () => ipcRenderer.invoke("tray:get"),
  setCloseToTray: (enabled) => ipcRenderer.invoke("tray:set-close-to-tray", Boolean(enabled)),
  // Whether auto gain may move the computer's microphone volume.
  agcSystemVolume: () => ipcRenderer.invoke("mic:get-agc-system"),
  setAgcSystemVolume: (enabled) => ipcRenderer.invoke("mic:set-agc-system", Boolean(enabled)),
  setCallActive: (active) => ipcRenderer.invoke("shell:call-active", Boolean(active)),
  setSystemAudioMode: (mode) => ipcRenderer.invoke("system-audio:set-mode", String(mode)),
  // Global push-to-talk: configure the key; receive down/up from the hook.
  setPushToTalkKey: (code) => ipcRenderer.invoke("ptt:set-key", code ? String(code) : null),
  onPushToTalk: (callback) => {
    ipcRenderer.on("ptt", (_event, down) => callback(Boolean(down)));
  },
}));
