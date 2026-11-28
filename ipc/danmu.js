const { ipcMain } = require('electron');

const Setting = require('../modules/config_setting');
const defaultDownloadFile = require('../modules/download_without_progress');
const defaultDanmuProtobuf = require('../modules/danmu_protobuf');
const { convertXmlToAss } = require('../modules/xml2ass');
const { SidecarDownloader } = require('../modules/sidecar_downloader');

module.exports = function registerDanmuIpc(mainWindow, context = {}) {
    const canReuseSidecar = Boolean(
        context.sidecarDownloader
        && (!context.downloadFile || context.sidecarDownloader.downloadFile === context.downloadFile)
        && (!context.danmuProtobuf || context.sidecarDownloader.danmuProtobuf === context.danmuProtobuf)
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
            danmuProtobuf: context.danmuProtobuf || defaultDanmuProtobuf,
            convertXmlToAss,
        });

    const onProgress = (progress) => mainWindow.webContents.send('downloadDanmuProgress', progress);

    ipcMain.handle('downloadDanmu', async (event, payload) => {
        await sidecarDownloader.downloadDanmu(payload, { onProgress });
    });

    ipcMain.handle('downloadDanmuProtobuf', async (event, payload) => {
        await sidecarDownloader.downloadDanmu(payload, { onProgress, forceProtobuf: true });
    });
};
