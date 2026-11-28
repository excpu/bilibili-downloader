const { ipcMain } = require('electron');

const Setting = require('../modules/config_setting');
const defaultDownloadFile = require('../modules/download_without_progress');
const { SidecarDownloader } = require('../modules/sidecar_downloader');

module.exports = function registerCoverIpc(mainWindow, context = {}) {
    const canReuseSidecar = Boolean(
        context.sidecarDownloader
        && (!context.downloadFile || context.sidecarDownloader.downloadFile === context.downloadFile)
    );
    const sidecarDownloader = canReuseSidecar
        ? context.sidecarDownloader
        : new SidecarDownloader({
            setting: context.setting || (() => {
                const store = new Setting();
                store.load();
                return store;
            })(),
            downloadFile: context.downloadFile || defaultDownloadFile,
        });

    ipcMain.handle('downloadCover', async (event, payload) => {
        await sidecarDownloader.downloadCover(payload, {
            onProgress: (progress) => mainWindow.webContents.send('downloadCoverProgress', progress),
        });
    });
};
