const Setting = require('./config_setting');
const Auth = require('./auth');
const { createWbi } = require('./wbi');
const { createGaiaVgate } = require('./gaia_vgate');
const { createDownloadFile } = require('./download_without_progress');
const { createDanmuProtobuf } = require('./danmu_protobuf');
const { createBilibiliLive } = require('./bilibili_live');
const { createLiveRoomHub } = require('./live_room_hub');
const { BiliApiClient } = require('./bili_api');
const { SidecarDownloader } = require('./sidecar_downloader');
const { DownloadManager } = require('./download_manager');
const { LocalMcpServer } = require('./mcp_server');

/**
 * 应用核心依赖容器（组合根）：
 * 在主进程入口统一实例化唯一的 Setting、Auth 及其派生服务，
 * 避免各模块顶层重复实例化与隐式全局状态。
 */
function createAppContext(options = {}) {
    const setting = options.setting || new Setting({
        userDataDir: options.userDataDir,
        defaultDownloadPath: options.defaultDownloadPath,
    });
    if (options.loadSetting !== false && typeof setting.load === 'function') {
        setting.load();
    }

    const auth = options.auth || new Auth({
        userDataDir: options.userDataDir,
        safeStorage: options.safeStorage,
    });

    const wbi = options.wbi || createWbi({ auth });
    const gaia = options.gaia || createGaiaVgate({ auth });
    const biliApi = options.biliApi || new BiliApiClient({ auth, wbi, gaia });
    const downloadFile = options.downloadFile || createDownloadFile({ auth });
    const danmuProtobuf = options.danmuProtobuf || createDanmuProtobuf({ auth, wbi });
    const sidecarDownloader = options.sidecarDownloader || new SidecarDownloader({
        setting,
        downloadFile,
        danmuProtobuf,
    });
    const bilibiliLive = options.bilibiliLive || createBilibiliLive({ auth, wbi });
    const liveRoomHub = options.liveRoomHub || createLiveRoomHub({
        LiveDanmakuClient: bilibiliLive.LiveDanmakuClient,
        webContents: options.webContents,
    });
    const downloadManager = options.downloadManager || new DownloadManager({
        setting,
        auth,
        wbi,
        gaia,
        biliApi,
        downloadFile,
        danmuProtobuf,
        sidecarDownloader,
        userDataDir: options.userDataDir,
    });
    const mcpServer = options.mcpServer || new LocalMcpServer({
        setting,
        biliApi,
        downloadManager,
        userDataDir: options.userDataDir,
    });

    return {
        setting,
        auth,
        wbi,
        gaia,
        biliApi,
        downloadFile,
        danmuProtobuf,
        sidecarDownloader,
        bilibiliLive,
        liveRoomHub,
        downloadManager,
        mcpServer,
    };
}

module.exports = {
    createAppContext,
};
