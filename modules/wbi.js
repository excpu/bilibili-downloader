// 感谢Bilibili-API-Collect项目提供的wbi签名算法参考
// 地址：https://github.com/SocialSisterYi/bilibili-API-collect
// import md5 from 'md5'
const md5 = require('md5');

const Auth = require('./auth');
const { buildApiHeaders } = require('./http_headers');

let defaultAuth = null;
function getDefaultAuth() {
    if (!defaultAuth) defaultAuth = new Auth();
    return defaultAuth;
}

const mixinKeyEncTab = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52
]

// 对 imgKey 和 subKey 进行字符顺序打乱编码
const getMixinKey = (orig) => mixinKeyEncTab.map(n => orig[n]).join('').slice(0, 32);

// 为请求参数进行 wbi 签名
// params 参数格式
// const params = { foo: '114', bar: '514', baz: 1919810 }
function encWbi(params, img_key, sub_key) {
    const mixin_key = getMixinKey(img_key + sub_key),
        curr_time = Math.round(Date.now() / 1000),
        chr_filter = /[!'()*]/g

    Object.assign(params, { wts: curr_time }) // 添加 wts 字段
    // 按照 key 重排参数
    const query = Object
        .keys(params)
        .sort()
        .map(key => {
            // 过滤 value 中的 "!'()*" 字符
            const value = params[key].toString().replace(chr_filter, '')
            return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`
        })
        .join('&')

    const wbi_sign = md5(query + mixin_key) // 计算 w_rid

    return query + '&w_rid=' + wbi_sign
}

// 获取最新的 img_key 和 sub_key
async function fetchWbiKeys(authInstance, signal) {
    const credentialCookie = authInstance.getConstructedCookie();
    const timeoutController = !signal && typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutTimer = timeoutController ? setTimeout(() => timeoutController.abort(), 10000) : null;
    try {
        const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
            signal: signal || timeoutController?.signal,
            headers: buildApiHeaders({
                cookie: credentialCookie // 登录验证
            })
        });
        if (!res.ok) {
            throw new Error(`获取 WBI 密钥失败 (HTTP ${res.status})`);
        }
        const json = await res.json();
        const img_url = json?.data?.wbi_img?.img_url;
        const sub_url = json?.data?.wbi_img?.sub_url;
        if (!img_url || !sub_url) {
            const codeText = json?.code !== undefined ? ` (${json.code})` : '';
            throw new Error(`获取 WBI 密钥失败${codeText}${json?.message ? `: ${json.message}` : ''}`);
        }

        return {
            img_key: img_url.slice(
                img_url.lastIndexOf('/') + 1,
                img_url.lastIndexOf('.')
            ),
            sub_key: sub_url.slice(
                sub_url.lastIndexOf('/') + 1,
                sub_url.lastIndexOf('.')
            ),
            isLogin: Boolean(json.data.isLogin),
            mid: Number(json.data.mid) || 0,
        };
    } catch (error) {
        if (error?.name === 'AbortError' && timeoutController?.signal.aborted) {
            throw new Error('获取 WBI 密钥超时');
        }
        throw error;
    } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
    }
}

function createWbi({ auth } = {}) {
    const resolveAuth = () => auth || getDefaultAuth();
    return {
        encWbi,
        getWbiKeys: (signal) => fetchWbiKeys(resolveAuth(), signal),
    };
}

function getWbiKeys(signal) {
    return fetchWbiKeys(getDefaultAuth(), signal);
}

module.exports = {
    encWbi,
    getWbiKeys,
    createWbi,
};