const { ipcMain } = require('electron');
const got = require('got');

const Auth = require('../modules/auth');
const defaultWbi = require('../modules/wbi');
const defaultGaia = require('../modules/gaia_vgate');
const { BiliApiClient } = require('../modules/bili_api');
const { resolveBvid, buildTimeline } = require('../modules/multi_part');

module.exports = function registerMultiPartIpc(context = {}) {
    const auth = context.auth || new Auth();
    const biliApi = context.biliApi || new BiliApiClient({
        auth,
        wbi: context.wbi || defaultWbi,
        gaia: context.gaia || defaultGaia,
        got,
    });

    ipcMain.handle('resolveMultiPartVideo', async (event, input) => {
        try {
            const bvid = await resolveBvid(input);
            const result = await biliApi.getVideoInfo(bvid);
            if (!result.success || !result.data) {
                throw new Error(result.message || '获取视频信息失败');
            }
            return { success: true, data: buildTimeline({ ...result.data, bvid }) };
        } catch (error) {
            console.error('解析分P视频失败:', error);
            return { success: false, message: error.message || '解析视频失败' };
        }
    });
};
