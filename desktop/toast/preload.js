const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("venpointToast", {
  onAdd: (callback) => ipcRenderer.on("toast:add", (_event, toast) => callback(toast)),
  // Height of the stack in px (0 = nothing showing) so the shell can size
  // and show or hide the window around it.
  resize: (height) => ipcRenderer.send("toast:resize", Number(height) || 0),
  click: (key) => ipcRenderer.send("toast:click", String(key)),
});
