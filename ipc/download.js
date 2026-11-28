const { ipcMain } = require('electron');

const Auth = require('../modules/auth');
const defaultWbi = require('../modules/wbi');
const defaultGaia = require('../modules/gaia_vgate');
const { downloadFileWithGot } = require('../modules/stream_download');
const { downloadFileWithGotMulti } = require('../modules/multi_thread_stream_download');
const Setting = require('../modules/config_setting');
const subtitleJsonConverter = require('../modules/sub_json_converter');
const media = require('../modules/js-media/media');
const { DownloadManager } = require('../modules/download_manager');

let activeDownloadManager = null;

function createFallbackManager(context = {}) {
    const setting = context.setting || (() => {
        const store = new Setting();
        store.load();
        return store;
    })();
    const auth = context.auth || new Auth();
    return new DownloadManager({
        setting,
        auth,
        wbi: context.wbi || defaultWbi,
        gaia: context.gaia || defaultGaia,
        downloadFile: context.downloadFile,
        danmuProtobuf: context.danmuProtobuf,
        downloadFileWithGot,
        downloadFileWithGotMulti,
        subtitleJsonConverter,
        media,
        fetchFn: typeof fetch === 'function' ? fetch : globalThis.fetch,
        persist: false,
    });
}

module.exports = function registerDownloadIpc(mainWindow, context = {}) {
    const manager = context.downloadManager || createFallbackManager(context);
    activeDownloadManager = manager;

    const sendToWindow = (channel, ...args) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send(channel, ...args);
        }
    };

    // 将 DownloadManager 事件桥接到主窗口（避免重复绑定）
    if (manager._boundWindowCleanup) {
        manager._boundWindowCleanup();
    }
    const onProgress = (info) => sendToWindow('download-progress', info);
    const onFinished = (uid) => sendToWindow('download-finished', uid);
    const onTaskAdded = (task, snapshot) => sendToWindow('download:task-added', task, snapshot);
    const onTaskUpdated = (task, snapshot) => sendToWindow('download:task-updated', task, snapshot);
    const onTaskRemoved = (info, snapshot) => sendToWindow('download:task-removed', info, snapshot);
    const onStateChanged = (snapshot) => sendToWindow('download:state-changed', snapshot);
    const onNotify = (payload) => {
        if (payload?.channel) {
            sendToWindow(payload.channel, { status: payload.type, message: payload.message });
        } else {
            sendToWindow('download:notify', payload);
        }
    };

    manager.on('progress', onProgress);
    manager.on('finished', onFinished);
    manager.on('task-added', onTaskAdded);
    manager.on('task-updated', onTaskUpdated);
    manager.on('task-removed', onTaskRemoved);
    manager.on('state-changed', onStateChanged);
    manager.on('notify', onNotify);
    manager._boundWindowCleanup = () => {
        manager.off('progress', onProgress);
        manager.off('finished', onFinished);
        manager.off('task-added', onTaskAdded);
        manager.off('task-updated', onTaskUpdated);
        manager.off('task-removed', onTaskRemoved);
        manager.off('state-changed', onStateChanged);
        manager.off('notify', onNotify);
    };

    // 新任务管理器 IPC（前端只发指令与订阅状态，不再维护队列调度）
    ipcMain.handle('download:list', () => manager.loadPersistedTasks());
    ipcMain.handle('download:migrateLegacy', (event, rawJson) => manager.migrateLegacyTasks(rawJson));
    ipcMain.handle('download:enqueue', (event, tasks) => manager.enqueue(tasks));
    ipcMain.handle('download:pause', (event, uid) => manager.pauseTask(uid));
    ipcMain.handle('download:resume', (event, uid) => manager.resumeTask(uid));
    ipcMain.handle('download:cancel', (event, uid) => manager.cancelTask(uid));
    ipcMain.handle('download:retry', (event, uid) => manager.retryTask(uid));
    ipcMain.handle('download:delete', (event, uid) => manager.deleteFailedTask(uid));

    // 保留底层 IPC 通道，兼容单任务直调与既有测试
    const cleanupDownload = async (event, payload) => manager.cleanupDownload(payload);
    ipcMain.handle('cleanupFailedDownload', cleanupDownload);
    ipcMain.handle('completeDownload', cleanupDownload);
    ipcMain.handle('cancelDownload', (event, uid) => manager.cancelDownload(uid));
    ipcMain.handle('pauseDownload', (event, uid) => manager.pauseDownload(uid));
    ipcMain.handle('downloadSubtitle', (event, payload) => manager.downloadSubtitle(payload));
    ipcMain.handle('downloadTarget', (event, payload) => manager.runDownloadTarget(payload));
};

module.exports.hasActiveDownloads = () => Boolean(activeDownloadManager?.hasActiveDownloads());
module.exports.pauseAllDownloads = (timeoutMs = 5000) => (
    activeDownloadManager ? activeDownloadManager.pauseAllDownloads(timeoutMs) : Promise.resolve()
);
