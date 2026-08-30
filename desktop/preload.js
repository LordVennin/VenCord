// The one bridge between the shell and the web app: a read-only marker the
// site uses to detect it is running in the desktop app and on which OS
// (Linux uses it to auto-capture monitor audio alongside screen shares).
const { contextBridge } = require("electron");

contextBridge.exposeInMainWorld("venpointDesktop", Object.freeze({
  platform: process.platform,
}));
