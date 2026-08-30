const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sharePicker", {
  getSources: () => ipcRenderer.invoke("share-picker:get-sources"),
  choose: (sourceId) => ipcRenderer.send("share-picker:choose", sourceId),
});
