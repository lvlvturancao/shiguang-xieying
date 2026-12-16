// 渲染进程只拿到这几个受限能力，不开 Node 集成。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shiguangDesktop', {
  // 打开 Windows 原生文件夹选择器（主窗口的模态对话框，不会被压在窗口后面）
  pickFolder: (options) => ipcRenderer.invoke('sgy:pick-folder', options || {}),
  isDesktop: true,
});
