const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sharePicker", {
  // Resolves once the shell has enumerated screens/windows (the picker
  // opens before that finishes, so the user sees a window immediately).
  getSources: () => ipcRenderer.invoke("share-picker:get-sources"),
  // { sourceId, audio: { mode: "all" | "window" | "apps" | "none", pids } }
  choose: (choice) => ipcRenderer.send("share-picker:choose", choice),
});
