const fs = require('fs');
const path = require('path');
const got = require('got');
const crypto = require('crypto');
const { getBiliTicket } = require('./bilibili_ticket');
const { refreshBuvidCredentials } = require('./buvid3_4_nut');
const { BILIBILI_REFERER, buildApiHeaders, buildPageHeaders } = require('./http_headers');

const BUVID_REFRESH_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const COOKIE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const COOKIE_RETRY_INTERVAL_MS = 5 * 60 * 1000;
const COOKIE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDLgd2OAkcGVtoE3ThUREbio0Eg
Uc/prcajMKXvkCKFCWhJYJcLkcM2DKKcSeFpD/j6Boy538YXnR6VhcuUJOhH2x71
nzPjfdTcqMz7djHum0qSZA0AyCBDABUqCrfNgCiJ00Ra7GmRj+YCK1NJEuewlb40
JNrRuoEUXpabUzGB8QIDAQAB
-----END PUBLIC KEY-----`;
// 按凭据文件路径隔离刷新去重状态：同文件多实例仍共享去重，不同目录实例互不干扰
const cookieRefreshStates = new Map();

function parseSetCookies(headers) {
    const cookies = {};
    for (const header of headers || []) {
        const match = /^([^=;\s]+)=([^;]*)/.exec(header);
        if (match) cookies[match[1]] = match[2];
    }
    return cookies;
}

function requireApiSuccess(body, operation) {
    if (!body || body.code !== 0) {
        throw new Error(`${operation}: ${body?.message || `code ${body?.code}`}`);
    }
}

function isValidCookieValue(value) {
    return typeof value === 'string' && value !== '' && value !== 'undefined';
}

class Auth {
    constructor({ userDataDir, safeStorage } = {}) {
        if (!userDataDir || !safeStorage) {
            const electron = require('electron');
            userDataDir = userDataDir || electron.app.getPath('userData');
            safeStorage = safeStorage || electron.safeStorage;
        }
        this.authFilePath = path.join(userDataDir, 'auth.dat');
        this._safeStorage = safeStorage;
        this._buvidRefreshPromise = null;
    }

    _getCookieRefreshState() {
        let state = cookieRefreshStates.get(this.authFilePath);
        if (!state) {
            state = { promise: null, retryAt: 0 };
            cookieRefreshStates.set(this.authFilePath, state);
        }
        return state;
    }

    load() {
        try {
            if (fs.existsSync(this.authFilePath)) {
                const encryptedData = fs.readFileSync(this.authFilePath);
                const decryptedData = this._safeStorage.decryptString(encryptedData);
                return JSON.parse(decryptedData);
            } else {
                // 如果不存在文件则初始化为空
                const emptyData = {
                    loginStatus: false,
                    SESSDATA: '',
                    bili_jct: '',
                    ticket: '',
                    buvid3: '',
                    buvid4: '',
                    b_nut: '',
                    DedeUserID: '',
                    DedeUserID__ckMd5: '',
                    buvidRefreshAt: 0,
                    ticketExpiry: Date.now()
                };
                this.save(emptyData);
                return emptyData;
            }
        } catch (error) {
            // 加载失败
            console.error('Failed to load auth data:', error);
        }
    }

    save(data, throwOnError = false) {
        try {
            const jsonData = JSON.stringify(data);
            const encryptedData = this._safeStorage.encryptString(jsonData);
            fs.writeFileSync(this.authFilePath, encryptedData);
        } catch (error) {
            // 保存失败
            console.error('Failed to save auth data:', error);
            if (throwOnError) throw error;
        }
    }

    loadLoginStatus() {
        const data = this.load();
        return data ? data.loginStatus : false;
    }

    updateLoginStatus(status) {
        const data = this.load() || {};
        data.loginStatus = status;
        this.save(data);
    }

    updateLoginInfo(SESSDATA, bili_jct, DedeUserID, DedeUserID__ckMd5, refreshToken = '') {
        const data = this.load() || {};
        data.SESSDATA = SESSDATA;
        data.bili_jct = bili_jct;
        data.DedeUserID = DedeUserID;
        data.DedeUserID__ckMd5 = DedeUserID__ckMd5;
        data.refreshToken = refreshToken;
        data.pendingRefreshToken = '';
        data.cookieCheckAt = 0;
        data.ticket = '';
        data.ticketExpiry = 0;
        data.loginStatus = true;
        this.save(data);
        this._getCookieRefreshState().retryAt = 0;
    }

    async ensureLoginCookie() {
        const data = this.load();
        if (!data?.loginStatus || !isValidCookieValue(data.refreshToken)
            || !isValidCookieValue(data.SESSDATA) || !isValidCookieValue(data.bili_jct)) return;
        const refreshState = this._getCookieRefreshState();
        if (refreshState.promise) return refreshState.promise;
        if (Date.now() < refreshState.retryAt) return;
        if (!data.pendingRefreshToken && Date.now() - (data.cookieCheckAt || 0) < COOKIE_CHECK_INTERVAL_MS) return;

        refreshState.promise = this.refreshLoginCookie(data).catch((error) => {
            refreshState.retryAt = Date.now() + COOKIE_RETRY_INTERVAL_MS;
            throw error;
        }).finally(() => {
            refreshState.promise = null;
        });
        return refreshState.promise;
    }

    async refreshLoginCookie(initial) {
        const initialCookie = `SESSDATA=${initial.SESSDATA}; bili_jct=${initial.bili_jct}`;
        const headers = buildApiHeaders({ cookie: initialCookie });
        const options = { headers, responseType: 'json', http2: true, retry: 0, timeout: { request: 10000 } };
        const isCurrent = (current, expected) => current?.loginStatus
            && current.SESSDATA === expected.SESSDATA
            && current.bili_jct === expected.bili_jct
            && current.refreshToken === expected.refreshToken;
        const confirm = async (current) => {
            const response = await got.post('https://passport.bilibili.com/x/passport-login/web/confirm/refresh', {
                ...options,
                headers: buildApiHeaders({ cookie: `SESSDATA=${current.SESSDATA}; bili_jct=${current.bili_jct}` }),
                form: { csrf: current.bili_jct, refresh_token: current.pendingRefreshToken }
            });
            requireApiSuccess(response.body, '确认 Cookie 刷新失败');
            const latest = this.load();
            if (isCurrent(latest, current) && latest.pendingRefreshToken === current.pendingRefreshToken) {
                latest.pendingRefreshToken = '';
                latest.cookieCheckAt = Date.now();
                this.save(latest, true);
            }
        };

        if (initial.pendingRefreshToken) {
            await confirm(initial);
            return;
        }

        const info = await got('https://passport.bilibili.com/x/passport-login/web/cookie/info', {
            ...options, searchParams: { csrf: initial.bili_jct }
        });
        requireApiSuccess(info.body, '检查 Cookie 刷新失败');
        if (typeof info.body.data?.refresh !== 'boolean') throw new Error('检查 Cookie 刷新失败: 响应无效');
        if (!info.body.data.refresh) {
            const latest = this.load();
            if (isCurrent(latest, initial)) {
                latest.cookieCheckAt = Date.now();
                this.save(latest, true);
            }
            return;
        }
        const timestamp = info.body.data.timestamp;
        if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new Error('检查 Cookie 刷新失败: 时间戳无效');
        const correspondPath = crypto.publicEncrypt({
            key: COOKIE_PUBLIC_KEY, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256'
        }, Buffer.from(`refresh_${timestamp}`)).toString('hex');
        const correspond = await got(`https://www.bilibili.com/correspond/1/${correspondPath}`, {
            ...options,
            headers: buildPageHeaders({ referer: BILIBILI_REFERER, secFetchSite: 'same-origin', cookie: initialCookie }),
            responseType: 'text'
        });
        const match = /<div\b[^>]*\bid\s*=\s*["']1-name["'][^>]*>\s*([a-zA-Z0-9]+)\s*<\/div\s*>/i.exec(correspond.body);
        if (!match) throw new Error('获取 refresh_csrf 失败');
        if (!isCurrent(this.load(), initial)) return;
        const refreshed = await got.post('https://passport.bilibili.com/x/passport-login/web/cookie/refresh', {
            ...options,
            form: { csrf: initial.bili_jct, refresh_csrf: match[1], source: 'main_web', refresh_token: initial.refreshToken }
        });
        requireApiSuccess(refreshed.body, '刷新 Cookie 失败');
        const cookies = parseSetCookies(refreshed.headers['set-cookie']);
        const newToken = refreshed.body.data?.refresh_token;
        if (!isValidCookieValue(cookies.SESSDATA) || !isValidCookieValue(cookies.bili_jct)
            || !isValidCookieValue(newToken)) throw new Error('刷新 Cookie 失败: 响应缺少新凭据');
        const latest = this.load();
        if (!isCurrent(latest, initial)) return;
        latest.SESSDATA = cookies.SESSDATA;
        latest.bili_jct = cookies.bili_jct;
        for (const key of ['DedeUserID', 'DedeUserID__ckMd5']) {
            if (isValidCookieValue(cookies[key])) latest[key] = cookies[key];
        }
        latest.refreshToken = newToken;
        latest.pendingRefreshToken = initial.refreshToken;
        latest.cookieCheckAt = 0;
        latest.ticket = '';
        latest.ticketExpiry = 0;
        this.save(latest, true);
        await confirm(latest);
    }

    hasFreshBuvid(data) {
        const refreshAt = Number(data?.buvidRefreshAt || 0);
        const now = Date.now();

        return (
            isValidCookieValue(data?.buvid3)
            && isValidCookieValue(data?.buvid4)
            && isValidCookieValue(data?.b_nut)
            && refreshAt > 0
            && now - refreshAt < BUVID_REFRESH_INTERVAL_MS
        );
    }

    async ensureBuvidCredentials(force = false) {
        const current = this.load() || {};
        if (!force && this.hasFreshBuvid(current)) {
            return current;
        }

        if (this._buvidRefreshPromise) {
            return this._buvidRefreshPromise;
        }

        this._buvidRefreshPromise = (async () => {
            try {
                const refreshed = await refreshBuvidCredentials();
                const latest = this.load() || {};

                const buvid3 = refreshed.buvid3 || latest.buvid3 || '';
                const buvid4 = refreshed.buvid4 || latest.buvid4 || '';
                const bNut = refreshed.b_nut || latest.b_nut || '';

                const shouldSave = buvid3 !== latest.buvid3 || buvid4 !== latest.buvid4 || bNut !== latest.b_nut;
                if (shouldSave || !latest.buvidRefreshAt) {
                    latest.buvid3 = buvid3;
                    latest.buvid4 = buvid4;
                    latest.b_nut = bNut;
                    latest.buvidRefreshAt = Date.now();
                    this.save(latest);
                }

                return latest;
            } catch (error) {
                console.error('Refresh buvid3/buvid4/b_nut failed:', error.message);
                return this.load() || {};
            } finally {
                this._buvidRefreshPromise = null;
            }
        })();

        return this._buvidRefreshPromise;
    }

    refreshBuvidInBackground() {
        if (this._buvidRefreshPromise) {
            return;
        }

        const current = this.load() || {};
        if (this.hasFreshBuvid(current)) {
            return;
        }

        this.ensureBuvidCredentials().catch((error) => {
            console.error('Background buvid refresh failed:', error.message);
        });
    }

    // 调用官方接口注销凭据（SESSDATA 服务端失效），不影响本地凭据清理流程
    async logoutRemote() {
        const data = this.load() || {};
        if (!isValidCookieValue(data.SESSDATA) || !isValidCookieValue(data.bili_jct)) {
            return { success: true }; // 未登录，无需请求官方接口
        }
        try {
            const response = await got.post('https://passport.bilibili.com/login/exit/v2', {
                headers: buildApiHeaders({
                    cookie: this.getConstructedCookie()
                }),
                form: {
                    biliCSRF: data.bili_jct,
                    gourl: 'https://www.bilibili.com'
                },
                responseType: 'json',
                http2: true,
                throwHttpErrors: false
            });
            const json = response.body || {};
            return { success: json.code === 0, message: json.message };
        } catch (error) {
            console.error('官方注销接口调用失败:', error.message);
            return { success: false, message: error.message };
        }
    }

    logout() {
        const data = this.load() || {};
        data.loginStatus = false;
        data.SESSDATA = '';
        data.bili_jct = '';
        data.ticket = '';
        data.ticketExpiry = 0;
        data.refreshToken = '';
        data.pendingRefreshToken = '';
        data.cookieCheckAt = 0;
        this.save(data);
    }

    // 使用 Ticket 防止API被风控
    async updateTicket() {
        const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
        const data = this.load() || {};
        const currentTime = Date.now();

        // 1. 检查是否真的需要更新
        if (data.ticket && data.ticketExpiry > currentTime) {
            return data.ticket;
        }

        // 2. 检查必要的参数是否存在
        if (!data.bili_jct) {
            throw new Error('Missing bili_jct, cannot update ticket.');
        }

        try {
            const response = await getBiliTicket(data.bili_jct);

            // 3. 这里的逻辑取决于 getBiliTicket 的返回结构
            // 假设成功时 response 为真，失败时可能返回 null 或带 message 的对象
            if (response && !response.error) {
                const latest = this.load();
                if (!latest || latest.bili_jct !== data.bili_jct || latest.SESSDATA !== data.SESSDATA) {
                    throw new Error('登录凭据已更改，无法保存旧票据');
                }
                latest.ticket = response;
                // 提前5分钟过期
                latest.ticketExpiry = Date.now() + THREE_DAYS_MS - 5 * 60 * 1000;

                this.save(latest);
                return latest.ticket;
            } else {
                throw new Error(response?.message || 'Unknown error');
            }
        } catch (error) {
            // 4. 在这里统一捕获网络错误和业务错误
            console.error('Update Ticket Failed:', error.message);
            throw error;
        }
    }

    // 获取构造好的Cookie字符串
    getConstructedCookie() {
        const data = this.load();
        this.refreshBuvidInBackground();
        this.ensureLoginCookie().catch((error) => {
            console.error('Cookie 自动刷新失败:', error.message);
        });

        const cookieParts = [];
        if (isValidCookieValue(data.SESSDATA)) {
            cookieParts.push(`SESSDATA=${data.SESSDATA}`);
        }
        if (isValidCookieValue(data.bili_jct)) {
            cookieParts.push(`bili_jct=${data.bili_jct}`);
        }
        if (isValidCookieValue(data.ticket)) {
            cookieParts.push(`bili_ticket=${data.ticket}`);
        }

        // buvid3 / buvid4 / b_nut 需要成组携带，避免发送不完整 cookie 组合。
        if (isValidCookieValue(data.buvid3) && isValidCookieValue(data.buvid4) && isValidCookieValue(data.b_nut)) {
            cookieParts.push(`buvid3=${data.buvid3}`);
            cookieParts.push(`buvid4=${data.buvid4}`);
            cookieParts.push(`b_nut=${data.b_nut}`);
        }
        // DedeUserID / DedeUserID__ckMd5 也需要携带 (适用于重新登录用户)
        if (isValidCookieValue(data.DedeUserID) && isValidCookieValue(data.DedeUserID__ckMd5)) {
            cookieParts.push(`DedeUserID=${data.DedeUserID}`);
            cookieParts.push(`DedeUserID__ckMd5=${data.DedeUserID__ckMd5}`);
        }

        //console.log('请求拼接:', cookieParts.join('; '));
        return cookieParts.join('; ');
    }
}

module.exports = Auth;
module.exports.parseSetCookies = parseSetCookies;