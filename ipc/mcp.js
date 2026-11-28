const { ipcMain, dialog, BrowserWindow } = require('electron');
const path = require('path');

const Setting = require('../modules/config_setting');
const { LocalMcpServer } = require('../modules/mcp_server');
const {
    validateMcpPort,
    validateAllowedDirCandidate,
    normalizeComparable,
} = require('../modules/mcp_path_guard');

let activeServer = null;
let activeSetting = null;
let boundWindow = null;

function getSettingStore() {
    if (!activeSetting) {
        activeSetting = new Setting();
        activeSetting.load();
    }
    return activeSetting;
}

function getGuardOptions() {
    const store = getSettingStore();
    return {
        userDataDir: typeof store.settingFilePath === 'string' ? path.dirname(store.settingFilePath) : null,
        appDir: path.resolve(__dirname, '..'),
        ...(store.pathGuardOptions || {}),
    };
}

function notifyMcpStatus(status) {
    if (boundWindow && !boundWindow.isDestroyed()) {
        try {
            boundWindow.webContents.send('mcp:status', status);
        } catch {}
    }
}

function bindContext(mainWindow, context = {}) {
    if (mainWindow) boundWindow = mainWindow;
    if (context.setting) activeSetting = context.setting;
    if (context.mcpServer) {
        activeServer = context.mcpServer;
        activeServer.onStatusChange = notifyMcpStatus;
    } else if (!activeServer) {
        activeServer = new LocalMcpServer({
            setting: getSettingStore(),
            biliApi: context.biliApi,
            downloadManager: context.downloadManager,
            onStatusChange: notifyMcpStatus,
        });
    }
    return activeServer;
}

async function initMcpServer(context = {}) {
    const server = bindContext(null, context);
    const saved = getSettingStore().getMcpSettings();
    if (!saved.autoStart || server.running) {
        return server.getStatus();
    }
    try {
        return await server.start(saved.port);
    } catch (error) {
        console.warn('自动启动本地 MCP 服务失败:', error.message);
        return server.getStatus();
    }
}

async function stopMcpServer() {
    if (!activeServer) return;
    try {
        await activeServer.stop();
    } catch (error) {
        console.warn('停止本地 MCP 服务失败:', error.message);
    }
}

module.exports = function registerMcpIpc(mainWindow, context = {}) {
    const server = bindContext(mainWindow, context);

    ipcMain.handle('mcp:status', () => ({
        success: true,
        data: server.getStatus(),
    }));

    ipcMain.handle('mcp:start', async (event, payload = {}) => {
        try {
            const store = getSettingStore();
            const patch = {};
            if (payload.port !== undefined) patch.port = validateMcpPort(payload.port);
            if (typeof payload.autoStart === 'boolean') patch.autoStart = payload.autoStart;
            const saved = Object.keys(patch).length
                ? store.updateMcpSettings(patch)
                : store.getMcpSettings();
            server.configure(saved);
            const status = await server.start(saved.port);
            return { success: true, data: status };
        } catch (error) {
            return {
                success: false,
                message: error.message || '启动 MCP 服务失败',
                data: server.getStatus(),
            };
        }
    });

    ipcMain.handle('mcp:stop', async () => {
        try {
            const status = await server.stop();
            return { success: true, data: status };
        } catch (error) {
            return {
                success: false,
                message: error.message || '停止 MCP 服务失败',
                data: server.getStatus(),
            };
        }
    });

    ipcMain.handle('mcp:updateConfig', async (event, payload = {}) => {
        const store = getSettingStore();
        const prev = store.getMcpSettings();
        try {
            const patch = {};
            if (payload.port !== undefined) patch.port = validateMcpPort(payload.port);
            if (typeof payload.autoStart === 'boolean') patch.autoStart = payload.autoStart;
            const next = store.updateMcpSettings(patch);
            const portChanged = next.port !== prev.port;

            server.configure({ autoStart: next.autoStart });
            if (server.running && portChanged) {
                await server.start(next.port);
            } else {
                server.configure({ port: next.port });
                notifyMcpStatus(server.getStatus());
            }
            return { success: true, data: server.getStatus() };
        } catch (error) {
            if (server.running) {
                store.updateMcpSettings({ port: server.port });
            } else {
                store.updateMcpSettings({ port: prev.port });
            }
            return {
                success: false,
                message: error.message || '更新 MCP 配置失败',
                data: server.getStatus(),
            };
        }
    });

    ipcMain.handle('mcp:addAllowedDir', async (event, payload = {}) => {
        const store = getSettingStore();
        let candidate = typeof payload?.dirPath === 'string' ? payload.dirPath.trim() : '';

        if (!candidate) {
            const senderWindow = BrowserWindow.fromWebContents(event.sender) || boundWindow;
            const result = await dialog.showOpenDialog(senderWindow, {
                properties: ['openDirectory'],
                title: '选择允许 MCP 保存视频的目录',
                defaultPath: store.getDownloadPath(),
            });
            if (result.canceled || result.filePaths.length === 0) {
                return { success: true, canceled: true, data: server.getStatus() };
            }
            candidate = result.filePaths[0];
        }

        const check = validateAllowedDirCandidate(candidate, getGuardOptions());
        if (!check.ok) {
            return {
                success: false,
                message: check.reason,
                data: server.getStatus(),
            };
        }

        const current = store.getMcpSettings();
        const nextDirs = [...current.allowedDirs, check.normalized];
        store.updateMcpSettings({ allowedDirs: nextDirs });
        const status = server.getStatus();
        notifyMcpStatus(status);
        return { success: true, added: check.normalized, data: status };
    });

    ipcMain.handle('mcp:removeAllowedDir', (event, dirPath) => {
        const store = getSettingStore();
        const current = store.getMcpSettings();
        if (typeof dirPath !== 'string' || !dirPath.trim()) {
            return { success: false, message: '目录路径为空', data: server.getStatus() };
        }
        const targetKey = normalizeComparable(dirPath.trim(), process.platform);
        const nextDirs = current.allowedDirs.filter(
            item => normalizeComparable(item, process.platform) !== targetKey
        );
        store.updateMcpSettings({ allowedDirs: nextDirs });
        const status = server.getStatus();
        notifyMcpStatus(status);
        return { success: true, data: status };
    });
};

module.exports.initMcpServer = initMcpServer;
module.exports.stopMcpServer = stopMcpServer;
