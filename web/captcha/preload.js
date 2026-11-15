const { contextBridge, ipcRenderer } = require('electron');

// 验证码页面会运行极验的远程脚本，只暴露完成验证所需的三个操作
contextBridge.exposeInMainWorld('gaiaCaptcha', {
    getChallenge: () => ipcRenderer.invoke('gaia-captcha:get-challenge'),
    submit: (result) => ipcRenderer.invoke('gaia-captcha:submit', result),
    cancel: () => ipcRenderer.invoke('gaia-captcha:cancel'),
});

window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.platform = process.platform;
});
