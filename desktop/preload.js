// The bridge between the shell and the web app: a read-only marker the site
// uses to detect the desktop app, plus a status query so the share hint can
// report exactly why system audio is (or is not) available.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("venpointDesktop", Object.freeze({
  platform: process.platform,
  systemAudioStatus: () => ipcRenderer.invoke("system-audio:status"),
}));
