// 这里用于处理所有用户获取账号与视频信息的 IPC 路由，底层请求统一委托给 BiliApiClient
const { ipcMain } = require('electron');
const got = require('got');

const Auth = require('../modules/auth');
const defaultWbi = require('../modules/wbi');
const defaultGaia = require('../modules/gaia_vgate');
const { BiliApiClient } = require('../modules/bili_api');

module.exports = function registerInformationIpc(mainWindow, context = {}) {
    const auth = context.auth || new Auth();
    const biliApi = context.biliApi || new BiliApiClient({
        auth,
        wbi: context.wbi || defaultWbi,
        gaia: context.gaia || defaultGaia,
        got,
    });

    // 获取登录状态
    ipcMain.handle('loginStatus', async () => {
        return auth.loadLoginStatus();
    });

    ipcMain.handle('logout', async () => {
        await auth.logoutRemote(); // 先调用官方接口注销凭据
        auth.logout(); // 再清除本地登录凭据
        return { success: true };
    });

    // 获取用户信息
    ipcMain.handle('getUserInfo', async () => {
        if (auth.loadLoginStatus()) {
            try {
                await auth.ensureLoginCookie();
            } catch (error) {
                console.error('Cookie 自动刷新失败:', error.message);
            }
            await auth.ensureBuvidCredentials();
            await auth.updateTicket(); // 尝试更新票据
            try {
                const json = await biliApi.getUserNav();
                if (json.code === 0 && json.data.isLogin === true) {
                    return {
                        status: true,
                        data: json.data,
                    };
                }
                auth.updateLoginStatus(false); // 更新登录状态为未登录
                return {
                    status: false,
                    message: '登录信息验证失败或登录已经过期',
                };
            } catch (error) {
                return {
                    status: false,
                    message: '网络请求失败: ' + error.message,
                };
            }
        }
        await auth.updateTicket().catch(() => { }); // 尝试更新票据（未登录时忽略缺失凭据的错误）
        return {
            status: false,
            message: '用户未登录',
        };
    });

    // 获取导航卡片所需的关系数和动态数
    ipcMain.handle('getUserNavStats', async (event, mid) => {
        return biliApi.getUserNavStats(mid);
    });

    // 请求登录二维码
    ipcMain.handle('requestLoginQr', async () => {
        return biliApi.requestLoginQr();
    });

    // 轮询二维码登录状态
    ipcMain.handle('pollQrLoginStatus', async (event, oauthKey) => {
        return biliApi.pollLoginQr(oauthKey);
    });

    // 获取视频信息
    ipcMain.handle('getVideoInfo', async (event, bvid) => {
        return biliApi.getVideoInfo(bvid);
    });

    // 获取视频流以及分辨率编码信息
    ipcMain.handle('getVideoStreams', async (event, payload) => {
        const { bvid, cid } = payload;
        return biliApi.getVideoStreams(bvid, cid);
    });

    // 获取合集信息
    ipcMain.handle('searchCollection', async (event, ugc_season_id, mid, ep_count) => {
        return biliApi.searchCollection(ugc_season_id, mid, ep_count);
    });

    // 播放器配置信息接口 (获取字幕)
    ipcMain.handle('getPlayerConfig', async (event, bvid, cid) => {
        return biliApi.getPlayerConfig(bvid, cid);
    });
};
