const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("tray", {
  onData: (fn) => ipcRenderer.on("data", (e, d) => fn(d)),
  onNewTask: (fn) => ipcRenderer.on("new-task-event", (e, d) => fn(d)),
  onDashboard: (fn) => ipcRenderer.on("dashboard-data", (e, d) => fn(d)),
  onBubble: (fn) => ipcRenderer.on("bubble", (e, d) => fn(d)),
  send: (action, value) => ipcRenderer.send("action", action, value),
  dash: (method, payload) => ipcRenderer.invoke("dash", method, payload),
});
