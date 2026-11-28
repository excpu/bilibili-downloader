const { ipcMain, dialog, BrowserWindow } = require('electron');
const Setting = require('../modules/config_setting');
const { fetchCdnList, normalizeCdnHost } = require('../modules/cdn_source');
const theme = require('../modules/theme');

module.exports = function registerSettingIpc(mainWindow, context = {}) {
    const setting = context.setting || (() => {
        const store = new Setting();
        store.load();
        return store;
    })();

    ipcMain.handle('getTheme', () => setting.getTheme());

    ipcMain.handle('setTheme', (event, pref) => {
        // 写盘后交给 nativeTheme，渲染进程的 light-dark() 会自动重新取色
        const saved = setting.updateTheme(pref);
        theme.applyThemePreference(saved);
        return saved;
    });

    ipcMain.handle('getModalMorphEnabled', () => setting.getModalMorphEnabled());

    ipcMain.handle('setModalMorphEnabled', (event, enabled) => setting.updateModalMorphEnabled(enabled));

    ipcMain.handle('getDownloadEngine', () => {
        return setting.getDownloadEngine();
    });

    ipcMain.handle('setDownloadEngine', (event, engine) => {
        setting.updateDownloadEngine(engine);
    });

    ipcMain.handle('getOutputFormat', () => setting.getOutputFormat());

    ipcMain.handle('setOutputFormat', (event, format) => setting.updateOutputFormat(format));

    ipcMain.handle('getMp4AllowNonStandardAudio', () => setting.getMp4AllowNonStandardAudio());

    ipcMain.handle('setMp4AllowNonStandardAudio', (event, enabled) =>
        setting.updateMp4AllowNonStandardAudio(enabled)
    );

    ipcMain.handle('getNodeResumeEnabled', () => setting.getNodeResumeEnabled());
    ipcMain.handle('setNodeResumeEnabled', (event, enabled) => {
        setting.updateNodeResumeEnabled(enabled);
    });
    ipcMain.handle('getConcurrency', () => {
        return setting.getConcurrency();
    });

    ipcMain.handle('setConcurrency', (event, concurrency) => {
        setting.updateConcurrency(concurrency);
    });

    ipcMain.handle('getDanmuDownloadMethod', () => {
        return setting.getDanmuDownloadMethod();
    });

    ipcMain.handle('setDanmuDownloadMethod', (event, method) => {
        setting.updateDanmuDownloadMethod(method);
    });

    ipcMain.handle('getDownloadPath', () => {
        return setting.getDownloadPath();
    });

    ipcMain.handle('setDownloadPath', (event, downloadPath) => {
        setting.updateDownloadPath(downloadPath);
        return setting.getDownloadPath();
    });

    ipcMain.handle('getDownloadInFolder', () => setting.getDownloadInFolder());
    ipcMain.handle('setDownloadInFolder', (event, enabled) => {
        setting.updateDownloadInFolder(enabled);
    });

    ipcMain.handle('getDownloadFolderNesting', () => setting.getDownloadFolderNesting());
    ipcMain.handle('setDownloadFolderNesting', (event, enabled) => {
        setting.updateDownloadFolderNesting(enabled);
    });

    ipcMain.handle('selectDownloadPath', async (event) => {
        const senderWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        const result = await dialog.showOpenDialog(senderWindow, {
            properties: ['openDirectory'],
            title: '请选择下载目录',
            defaultPath: setting.getDownloadPath(),
        });

        if (result.canceled || result.filePaths.length === 0) {
            return null;
        }

        const selectedPath = result.filePaths[0];
        setting.updateDownloadPath(selectedPath);
        return selectedPath;
    });

    ipcMain.handle('getCdnList', async () => {
        return fetchCdnList();
    });

    ipcMain.handle('getCdnHost', () => {
        return setting.getCdnHost();
    });

    ipcMain.handle('setCdnHost', (event, cdnHost) => {
        setting.updateCdnHost(cdnHost);
        // 返回规范化后的值，渲染进程据此回填输入框并提示非法输入
        return setting.getCdnHost();
    });

    ipcMain.handle('normalizeCdnHost', (event, cdnHost) => normalizeCdnHost(cdnHost));

    ipcMain.handle('getPlayCdnHost', () => setting.getPlayCdnHost());

    ipcMain.handle('setPlayCdnHost', (event, cdnHost) => {
        setting.updatePlayCdnHost(cdnHost);
        // 返回规范化后的值，渲染进程据此回填输入框并提示非法输入
        return setting.getPlayCdnHost();
    });

    ipcMain.handle('getPreviewMultiThreadEnabled', () => setting.getPreviewMultiThreadEnabled());

    ipcMain.handle('setPreviewMultiThreadEnabled', (event, enabled) =>
        setting.updatePreviewMultiThreadEnabled(enabled)
    );

    ipcMain.handle('getSubtitleSettings', () => setting.getSubtitleSettings());

    ipcMain.handle('setSubtitleSettings', (event, subtitleSettings) =>
        setting.updateSubtitleSettings(subtitleSettings)
    );

    ipcMain.handle('getDanmakuSettings', () => setting.getDanmakuSettings());

    ipcMain.handle('setDanmakuSettings', (event, danmakuSettings) =>
        setting.updateDanmakuSettings(danmakuSettings)
    );
};
