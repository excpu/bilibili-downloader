// 统一管理模拟浏览器从 bilibili.com / live.bilibili.com 发起的 HTTP 请求头，
// 避免各模块 UA / Client Hints / Accept-Language / Fetch Metadata 割裂。

const CHROME_MAJOR = '136';

const BROWSER_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36 Edg/${CHROME_MAJOR}.0.0.0`;

const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6';

const BILIBILI_ORIGIN = 'https://www.bilibili.com';
const BILIBILI_REFERER = 'https://www.bilibili.com/';
const LIVE_ORIGIN = 'https://live.bilibili.com';
const LIVE_REFERER = 'https://live.bilibili.com/';

const CLIENT_HINTS = Object.freeze({
    'Sec-CH-UA': `"Chromium";v="${CHROME_MAJOR}", "Not.A/Brand";v="99", "Microsoft Edge";v="${CHROME_MAJOR}"`,
    'Sec-CH-UA-Mobile': '?0',
    'Sec-CH-UA-Platform': '"Windows"',
});

function buildVideoReferer(bvid) {
    const cleaned = typeof bvid === 'string' ? bvid.trim() : '';
    return cleaned ? `${BILIBILI_ORIGIN}/video/${encodeURIComponent(cleaned)}/` : BILIBILI_REFERER;
}

/**
 * 构造模拟浏览器从 bilibili.com（或 live.bilibili.com）向同站 API 发起 fetch()/XHR 的请求头。
 * 不手动注入含 zstd 的 Accept-Encoding，由 got / fetch 按自身支持的解压算法自动协商。
 *
 * @param {Object} [options]
 * @param {string} [options.bvid] - 视频 BV 号，用于构造具体视频页 Referer
 * @param {string} [options.referer] - 显式指定 Referer（优先级高于 bvid）
 * @param {string} [options.origin] - 显式指定 Origin，默认 https://www.bilibili.com
 * @param {string} [options.cookie] - 可选 Cookie 字符串，非空时写入
 * @param {string} [options.accept] - Accept 头，默认 application/json, text/plain, *\/\*
 * @param {string} [options.secFetchSite] - 默认 same-site（api/passport/api.live 与主站同站）
 * @param {string} [options.secFetchMode] - 默认 cors
 * @param {string} [options.secFetchDest] - 默认 empty
 * @param {Record<string, string>} [options.extra] - 附加自定义头
 * @returns {Record<string, string>}
 */
function buildApiHeaders(options = {}) {
    const {
        bvid,
        referer,
        origin = BILIBILI_ORIGIN,
        cookie,
        accept = 'application/json, text/plain, */*',
        secFetchSite = 'same-site',
        secFetchMode = 'cors',
        secFetchDest = 'empty',
        extra,
    } = options;

    const headers = {
        'Accept': accept,
        'Accept-Language': ACCEPT_LANGUAGE,
        'Origin': origin,
        'Priority': 'u=1, i',
        'Referer': referer || buildVideoReferer(bvid),
        ...CLIENT_HINTS,
        'Sec-Fetch-Dest': secFetchDest,
        'Sec-Fetch-Mode': secFetchMode,
        'Sec-Fetch-Site': secFetchSite,
        'User-Agent': BROWSER_UA,
    };

    if (typeof cookie === 'string' && cookie !== '') {
        headers['Cookie'] = cookie;
    }

    if (extra && typeof extra === 'object') {
        Object.assign(headers, extra);
    }

    return headers;
}

/**
 * 构造模拟浏览器文档导航请求的请求头（例如访问主页获取 buvid/b_nut、correspond 页面、b23.tv 短链跳转）。
 *
 * @param {Object} [options]
 * @param {string} [options.referer]
 * @param {string} [options.cookie]
 * @param {string} [options.secFetchSite] - 默认 none
 * @returns {Record<string, string>}
 */
function buildPageHeaders(options = {}) {
    const {
        referer,
        cookie,
        secFetchSite = 'none',
    } = options;

    const headers = {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
        'Accept-Language': ACCEPT_LANGUAGE,
        ...CLIENT_HINTS,
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': secFetchSite,
        'Upgrade-Insecure-Requests': '1',
        'User-Agent': BROWSER_UA,
    };

    if (typeof referer === 'string' && referer !== '') {
        headers['Referer'] = referer;
    }

    if (typeof cookie === 'string' && cookie !== '') {
        headers['Cookie'] = cookie;
    }

    return headers;
}

/**
 * 构造更接近 Chromium/Edge 在 bilibili.com 视频页通过 MSE fetch() 请求 *.bilivideo.com CDN 的请求头。
 * 注意：真实浏览器跨域请求 CDN 不会携带 bilibili.com 的 Cookie，这里同样不附带 Cookie。
 *
 * @param {string|{ bvid?: string, referer?: string }} [bvidOrOptions]
 * @returns {Record<string, string>}
 */
function buildCdnHeaders(bvidOrOptions) {
    const options = typeof bvidOrOptions === 'string'
        ? { bvid: bvidOrOptions }
        : (bvidOrOptions || {});

    const referer = options.referer || buildVideoReferer(options.bvid);

    return {
        'Accept': '*/*',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Accept-Language': ACCEPT_LANGUAGE,
        'Origin': BILIBILI_ORIGIN,
        'Priority': 'u=1, i',
        'Referer': referer,
        ...CLIENT_HINTS,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'cross-site',
        'User-Agent': BROWSER_UA,
    };
}

module.exports = {
    CHROME_MAJOR,
    BROWSER_UA,
    ACCEPT_LANGUAGE,
    BILIBILI_ORIGIN,
    BILIBILI_REFERER,
    LIVE_ORIGIN,
    LIVE_REFERER,
    CLIENT_HINTS,
    buildVideoReferer,
    buildApiHeaders,
    buildPageHeaders,
    buildCdnHeaders,
};
