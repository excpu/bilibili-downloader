const got = require('got');
const Auth = require('./auth');
const defaultWbi = require('./wbi');
const defaultGaia = require('./gaia_vgate');
const { buildApiHeaders } = require('./http_headers');

/**
 * 统一的 B 站 Web API 客户端：
 * 集中封装 buvid 凭据保障、WBI 签名、Gaia (-352 v_voucher) 风控重试、
 * 统一浏览器请求头与 Cookie 注入，避免在各 IPC / Service 中重复拼接。
 */
class BiliApiClient {
    constructor(options = {}) {
        this.auth = options.auth || new Auth();
        this.wbi = options.wbi || defaultWbi;
        this.gaia = options.gaia || defaultGaia;
        this.got = options.got || got;
        this.fetchFn = options.fetchFn || ((...args) => fetch(...args));
    }

    async requestJson(url, { bvid, withCookie = true, headers, method = 'GET' } = {}) {
        const reqHeaders = headers || buildApiHeaders({
            bvid,
            cookie: withCookie ? this.auth.getConstructedCookie() : '',
        });
        const response = await this.got(url, {
            method,
            headers: reqHeaders,
            responseType: 'json',
            http2: true,
        });
        return {
            body: response.body,
            headers: response.headers,
        };
    }

    /**
     * 发起支持 Gaia 风控重试的 JSON GET 请求。
     * urlOrBuilder 为字符串时自动追加 gaia_vtoken；为函数时由调用方按 gaiaVtoken 重建 URL（如 WBI 重签）。
     */
    async requestJsonWithGaia(urlOrBuilder, { bvid, ensureBuvid = true, signal } = {}) {
        if (ensureBuvid && typeof this.auth.ensureBuvidCredentials === 'function') {
            await this.auth.ensureBuvidCredentials();
        }
        const cookie = this.auth.getConstructedCookie();
        const buildUrl = typeof urlOrBuilder === 'function'
            ? urlOrBuilder
            : (gaiaVtoken) => this.gaia.withGaiaUrl(urlOrBuilder, gaiaVtoken);
        const response = await this.gaia.requestWithVVoucher((gaiaVtoken) => this.got(buildUrl(gaiaVtoken), {
            method: 'GET',
            headers: buildApiHeaders({
                bvid,
                cookie: this.gaia.withGaiaCookie(cookie, gaiaVtoken),
            }),
            responseType: 'json',
            http2: true,
        }), { signal });
        return response.body;
    }

    /**
     * 发起带 WBI 签名与 Gaia 风控重试的 GET 请求。
     * - transport === 'got'（默认）：使用 got + HTTP/2，返回 { ok: true, body, headers }
     * - transport === 'fetch'：使用 fetch + AbortSignal（供下载链路随时中断），返回 { ok, body, headers }
     */
    async requestWbiJson(baseUrl, params, {
        bvid,
        ensureBuvid = true,
        wbiKeys: providedWbiKeys,
        signal,
        transport = 'got',
    } = {}) {
        if (ensureBuvid && typeof this.auth.ensureBuvidCredentials === 'function') {
            await this.auth.ensureBuvidCredentials();
        }
        const wbiKeys = providedWbiKeys || await this.wbi.getWbiKeys(signal);
        const credentialCookie = this.auth.getConstructedCookie();

        if (transport === 'fetch') {
            return this.gaia.requestWithVVoucher(async (gaiaVtoken) => {
                const wbiQuery = this.wbi.encWbi(
                    this.gaia.withGaiaVtoken(params, gaiaVtoken),
                    wbiKeys.img_key,
                    wbiKeys.sub_key
                );
                const res = await this.fetchFn(`${baseUrl}?${wbiQuery}`, {
                    signal,
                    headers: buildApiHeaders({
                        bvid,
                        cookie: this.gaia.withGaiaCookie(credentialCookie, gaiaVtoken),
                    }),
                });
                return {
                    ok: res.ok,
                    headers: res.headers,
                    body: res.ok ? await res.json() : null,
                };
            }, { signal });
        }

        const response = await this.gaia.requestWithVVoucher((gaiaVtoken) => {
            const wbiQuery = this.wbi.encWbi(
                this.gaia.withGaiaVtoken(params, gaiaVtoken),
                wbiKeys.img_key,
                wbiKeys.sub_key
            );
            return this.got(`${baseUrl}?${wbiQuery}`, {
                headers: buildApiHeaders({
                    bvid,
                    cookie: this.gaia.withGaiaCookie(credentialCookie, gaiaVtoken),
                }),
                responseType: 'json',
                http2: true,
            });
        }, { signal });

        return {
            ok: true,
            headers: response.headers,
            body: response.body,
        };
    }

    // ------------------ 账号 / 登录 ------------------

    async getUserNav() {
        const { body } = await this.requestJson('https://api.bilibili.com/x/web-interface/nav');
        return body;
    }

    async getUserNavStats(mid) {
        if (!this.auth.loadLoginStatus() || !Number.isSafeInteger(mid) || mid <= 0) {
            return { success: false, message: '用户未登录或用户 ID 无效' };
        }

        const headers = buildApiHeaders({
            cookie: this.auth.getConstructedCookie(),
        });
        const requestStats = async (url) => {
            const response = await this.got(url, { headers, responseType: 'json', http2: true });
            if (response.body.code !== 0 || !response.body.data) {
                throw new Error(response.body.message || `接口错误 ${response.body.code}`);
            }
            return response.body.data;
        };
        const [relation, navnum] = await Promise.allSettled([
            requestStats(`https://api.bilibili.com/x/relation/stat?vmid=${mid}`),
            requestStats(`https://api.bilibili.com/x/space/navnum?mid=${mid}`),
        ]);
        return {
            success: true,
            relation: relation.status === 'fulfilled' ? relation.value : null,
            navnum: navnum.status === 'fulfilled' ? navnum.value : null,
            errors: [
                ...(relation.status === 'rejected' ? [`关注和粉丝: ${relation.reason.message}`] : []),
                ...(navnum.status === 'rejected' ? [`动态: ${navnum.reason.message}`] : []),
            ],
        };
    }

    async requestLoginQr() {
        try {
            const { body } = await this.requestJson(
                'https://passport.bilibili.com/x/passport-login/web/qrcode/generate',
                { withCookie: false }
            );
            return { success: true, data: body.data };
        } catch {
            return { success: false, message: '网络请求失败' };
        }
    }

    async pollLoginQr(oauthKey) {
        if (!oauthKey) {
            return { success: false, message: '缺少 oauthKey 参数' };
        }
        try {
            const { body: json, headers } = await this.requestJson(
                `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${oauthKey}`,
                { withCookie: false }
            );
            if (json.data.code === 0) {
                const cookieData = Auth.parseSetCookies(headers['set-cookie']);
                const sessdata = cookieData['SESSDATA'] || '';
                const biliJct = cookieData['bili_jct'] || '';
                const DedeUserID = cookieData['DedeUserID'] || '';
                const DedeUserID__ckMd5 = cookieData['DedeUserID__ckMd5'] || '';
                const refreshToken = json.data.refresh_token || '';
                if (!refreshToken) console.warn('登录响应未提供 refresh_token，Cookie 无法自动刷新');
                this.auth.updateLoginInfo(sessdata, biliJct, DedeUserID, DedeUserID__ckMd5, refreshToken);
                await this.auth.ensureBuvidCredentials(true);
                await this.auth.updateTicket().catch(() => { });
                return { success: true };
            }
            if (json.data.code === 86038) {
                return { success: false, message: '二维码过期' };
            }
            return { success: false, message: '登录未完成' };
        } catch {
            return { success: false, message: '网络请求失败' };
        }
    }

    // ------------------ 视频 / 播放流 / 字幕配置 ------------------

    async getVideoInfo(bvid) {
        try {
            const { body: json } = await this.requestWbiJson(
                'https://api.bilibili.com/x/web-interface/wbi/view',
                { bvid, web_location: 1315873 },
                { bvid }
            );
            if (json.code === 0) {
                return { success: true, data: json.data };
            }
            return { success: false, message: json.message || '获取视频信息失败' };
        } catch (error) {
            return { success: false, message: '发生错误: ' + error.message };
        }
    }

    async getPlayUrl(bvid, cid, {
        ensureBuvid = true,
        includeWebLocation = true,
        signal,
        transport = 'got',
    } = {}) {
        const params = includeWebLocation
            ? {
                bvid,
                cid,
                fnval: 4048,
                fnver: 0,
                fourk: 1,
                web_location: 1315873,
                gaia_source: 'view-card',
            }
            : {
                bvid,
                cid,
                fnval: 4048,
                fourk: 1,
                gaia_source: 'view-card',
            };
        return this.requestWbiJson(
            'https://api.bilibili.com/x/player/wbi/playurl',
            params,
            { bvid, ensureBuvid, signal, transport }
        );
    }

    async getVideoStreams(bvid, cid) {
        try {
            const { body: json } = await this.getPlayUrl(bvid, cid);
            if (json.code === 0) {
                console.log('视频流信息获取成功');
                return { success: true, data: json.data };
            }
            return { success: false, message: json.message || '获取视频流信息失败' };
        } catch (error) {
            if (error.response) {
                console.error(`HTTP Error Code: ${error.response.statusCode}, Cause: ${error.response.statusMessage}`);
            }
            return { success: false, message: '发生错误: ' + error.message };
        }
    }

    async getPlayerConfig(bvid, cid) {
        try {
            const { body } = await this.requestWbiJson(
                'https://api.bilibili.com/x/player/wbi/v2',
                { bvid, cid, web_location: 1315873 },
                { bvid }
            );
            const data = body || {};
            if (data.code !== 0) {
                return {
                    success: false,
                    message: data.message || '获取播放器配置信息失败',
                    data,
                };
            }
            return { success: true, data };
        } catch (error) {
            console.error('获取播放器配置信息失败:', error.message);
            return {
                success: false,
                message: `获取播放器配置信息失败: ${error.message}`,
            };
        }
    }

    // ------------------ 合集 / 收藏夹 / 历史记录 ------------------

    async getSeasonArchivesPage(seasonId, mid, pageNum = 1, pageSize = 20, { wbiKeys, ensureBuvid = true } = {}) {
        const { body } = await this.requestWbiJson(
            'https://api.bilibili.com/x/polymer/web-space/seasons_archives_list',
            {
                mid: String(mid),
                season_id: String(seasonId),
                page_num: String(pageNum),
                page_size: String(pageSize),
            },
            { wbiKeys, ensureBuvid }
        );
        return body;
    }

    async searchCollection(ugcSeasonId, mid, epCount) {
        try {
            if (typeof this.auth.ensureBuvidCredentials === 'function') {
                await this.auth.ensureBuvidCredentials();
            }
            if (ugcSeasonId === undefined || ugcSeasonId === null || mid === undefined || mid === null) {
                return { success: false, message: '合集参数缺失：ugc_season_id 或 mid 为空' };
            }

            const wbiKeys = await this.wbi.getWbiKeys();
            const pageSize = 30;
            const normalizedEpCount = Number.parseInt(epCount, 10);

            const fetchSeasonPage = async (pageNum) => {
                const json = await this.getSeasonArchivesPage(ugcSeasonId, mid, pageNum, pageSize, {
                    wbiKeys,
                    ensureBuvid: false,
                });
                if (json.code !== 0) {
                    const biliCode = typeof json.code === 'number' ? json.code : 'unknown';
                    const biliMessage = json.message || json.msg || '未知业务错误';
                    return {
                        success: false,
                        message: `第${pageNum}页获取失败: B站返回 code=${biliCode}, message=${biliMessage}`,
                    };
                }
                return { success: true, data: json.data };
            };

            const firstPageResult = await fetchSeasonPage(1);
            if (!firstPageResult.success) {
                return firstPageResult;
            }

            const firstData = firstPageResult.data || {};
            const mergedArchives = Array.isArray(firstData.archives) ? [...firstData.archives] : [];
            const mergedAids = Array.isArray(firstData.aids) ? [...firstData.aids] : [];

            const totalFromResponse = Number.parseInt(firstData?.page?.total, 10);
            const totalCount = Number.isFinite(totalFromResponse) && totalFromResponse > 0
                ? totalFromResponse
                : (Number.isFinite(normalizedEpCount) && normalizedEpCount > 0 ? normalizedEpCount : mergedArchives.length);

            const pagesByTotal = Math.max(1, Math.ceil(totalCount / pageSize));
            const pagesByEpCount = Number.isFinite(normalizedEpCount) && normalizedEpCount > 0
                ? Math.ceil(normalizedEpCount / pageSize)
                : 1;
            const totalPages = Math.max(pagesByTotal, pagesByEpCount);

            for (let pageNum = 2; pageNum <= totalPages; pageNum++) {
                const pageResult = await fetchSeasonPage(pageNum);
                if (!pageResult.success) {
                    return pageResult;
                }
                const pageData = pageResult.data || {};
                if (Array.isArray(pageData.archives)) mergedArchives.push(...pageData.archives);
                if (Array.isArray(pageData.aids)) mergedAids.push(...pageData.aids);
            }

            const uniqueArchives = [];
            const archiveKeySet = new Set();
            for (const item of mergedArchives) {
                const key = item?.bvid || item?.aid;
                if (!key || archiveKeySet.has(key)) continue;
                archiveKeySet.add(key);
                uniqueArchives.push(item);
            }

            return {
                success: true,
                data: {
                    ...firstData,
                    archives: uniqueArchives,
                    aids: [...new Set(mergedAids)],
                    page: {
                        ...(firstData.page || {}),
                        page_num: 1,
                        page_size: pageSize,
                        total: totalCount,
                    },
                },
            };
        } catch (error) {
            const statusCode = error?.response?.statusCode;
            const statusMessage = error?.response?.statusMessage;
            const body = error?.response?.body;

            let remoteCode = null;
            let remoteMessage = null;
            if (body && typeof body === 'object') {
                remoteCode = body.code;
                remoteMessage = body.message || body.msg;
            }

            const detailParts = [];
            if (statusCode) detailParts.push(`HTTP ${statusCode}${statusMessage ? ` ${statusMessage}` : ''}`);
            if (error?.code) detailParts.push(`错误码 ${error.code}`);
            if (remoteCode !== null && remoteCode !== undefined) detailParts.push(`B站code=${remoteCode}`);
            if (remoteMessage) detailParts.push(`B站message=${remoteMessage}`);
            if (error?.message) detailParts.push(`异常=${error.message}`);

            return {
                success: false,
                message: detailParts.length > 0
                    ? `获取合集请求失败: ${detailParts.join(' | ')}`
                    : '获取合集请求失败: 未知错误',
            };
        }
    }

    async getWatchHistoryRaw(cursor = null) {
        const query = new URLSearchParams({
            type: 'archive',
            ps: '20',
            view_at: String(cursor?.view_at ?? 0),
            max: String(cursor?.max ?? 0),
            business: String(cursor?.business ?? ''),
        });
        return this.requestJsonWithGaia(`https://api.bilibili.com/x/web-interface/history/cursor?${query.toString()}`);
    }

    async getCreatedFavFoldersRaw(mid) {
        return this.requestJsonWithGaia(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${mid}&type=2`);
    }

    async getCollectedFavFoldersRaw(mid) {
        return this.requestJsonWithGaia(`https://api.bilibili.com/x/v3/fav/folder/collected/list?up_mid=${mid}&pn=1&ps=70&platform=web`);
    }

    async getFavResourcesRaw(mediaId, pn = 1) {
        return this.requestJsonWithGaia(
            `https://api.bilibili.com/x/v3/fav/resource/list?media_id=${mediaId}&pn=${pn}&ps=20&order=mtime&type=0&rid=0`
        );
    }
}

module.exports = {
    BiliApiClient,
};
