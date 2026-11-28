// v_voucher 风控验证：接口返回 -352 并携带 v_voucher 时，用极验验证码换取 grisk_id 后重试原接口。
// 流程与接口参考 bilibili-API-collect：docs/misc/sign/v_voucher.md
const got = require('got');
const Auth = require('./auth');
const { buildApiHeaders } = require('./http_headers');

const REGISTER_URL = 'https://api.bilibili.com/x/gaia-vgate/v1/register';
const VALIDATE_URL = 'https://api.bilibili.com/x/gaia-vgate/v1/validate';
const VOUCHER_HEADER = 'x-bili-gaia-vvoucher';
const VALIDATE_ERRORS = {
    [-111]: 'csrf 校验失败',
    100003: '验证码已过期',
};

function createGaiaVgate({ auth: injectedAuth } = {}) {
    let auth = injectedAuth || null;
    let captchaPrompt = null;
    let activeVerification = null;

    // Auth 构造时会读取 userData 路径，延迟到真正需要时再创建
    function getAuth() {
        if (!auth) auth = new Auth();
        return auth;
    }

    function setCaptchaPrompt(prompt) {
        captchaPrompt = prompt;
    }

    async function postGaia(url, form) {
        const current = getAuth();
        const csrf = current.load()?.bili_jct;
        const response = await got.post(url, {
            headers: buildApiHeaders({
                cookie: current.getConstructedCookie(),
            }),
            form: isNonEmptyString(csrf) && csrf !== 'undefined' ? { ...form, csrf } : form,
            responseType: 'json',
            http2: true,
            retry: 0,
            timeout: { request: 10000 },
        });
        return response.body || {};
    }

    async function registerVVoucher(voucher) {
        const body = await postGaia(REGISTER_URL, { v_voucher: voucher });
        if (body.code !== 0) {
            throw new Error(`申请验证码失败：${body.message || `code ${body.code}`}`);
        }
        const { type, token, geetest } = body.data || {};
        if (!geetest) {
            throw new Error('该风控无法通过验证码解除');
        }
        if (type !== 'geetest') {
            throw new Error(`不支持的验证方式：${type}`);
        }
        if (!isNonEmptyString(token) || !isNonEmptyString(geetest.gt) || !isNonEmptyString(geetest.challenge)) {
            throw new Error('申请验证码失败：响应缺少验证码参数');
        }
        return { token, gt: geetest.gt, challenge: geetest.challenge };
    }

    async function validateCaptcha({ challenge, token, validate, seccode }) {
        const body = await postGaia(VALIDATE_URL, { challenge, token, validate, seccode });
        if (body.code !== 0) {
            throw new Error(`验证码校验失败：${VALIDATE_ERRORS[body.code] || body.message || `code ${body.code}`}`);
        }
        if (body.data?.is_valid !== 1 || !isSafeToken(body.data.grisk_id)) {
            throw new Error('验证码校验未通过');
        }
        return body.data.grisk_id;
    }

    async function verifyVVoucher(voucher) {
        if (!captchaPrompt) throw new Error('验证码窗口不可用');
        const captcha = await registerVVoucher(voucher);
        const result = await captchaPrompt({ gt: captcha.gt, challenge: captcha.challenge });
        return validateCaptcha({
            challenge: captcha.challenge,
            token: captcha.token,
            validate: result.validate,
            seccode: result.seccode,
        });
    }

    // 同一时间只弹一个验证码；并发触发风控的请求共用这次验证结果，不再各自申请
    function sharedVerification(voucher) {
        if (!activeVerification) {
            activeVerification = verifyVVoucher(voucher).finally(() => {
                activeVerification = null;
            });
        }
        return activeVerification;
    }

    // send(gaiaVtoken) 发起原请求并返回带 body / headers 的响应；
    // gaiaVtoken 非空时需加入 URL 参数 gaia_vtoken（WBI 接口需重新签名）与 Cookie x-bili-gaia-vtoken。
    // 每个请求最多因验证码重试一次，重试后仍被风控则原样返回响应。
    async function requestWithVVoucher(send, { signal } = {}) {
        const first = await attempt(send, null);
        const voucher = extractVVoucher(first.response?.body, first.response?.headers);
        if (!voucher) return settle(first);

        let griskId;
        try {
            griskId = await abortable(sharedVerification(voucher), signal);
        } catch (error) {
            if (signal?.aborted) throw error;
            throw new Error(`风控校验失败：${error.message}`);
        }
        return settle(await attempt(send, griskId));
    }

    return {
        extractVVoucher,
        registerVVoucher,
        validateCaptcha,
        requestWithVVoucher,
        setCaptchaPrompt,
        withGaiaVtoken,
        withGaiaUrl,
        withGaiaCookie,
    };
}

function isNonEmptyString(value) {
    return typeof value === 'string' && value !== '';
}

// grisk_id 会写进 URL 与 Cookie，只接受不含分隔符的安全字符
function isSafeToken(value) {
    return isNonEmptyString(value) && /^[\w-]+$/.test(value);
}

function isVoucher(value) {
    return isNonEmptyString(value) && /^voucher_[\w-]+$/.test(value);
}

function readHeader(headers, name) {
    const value = typeof headers?.get === 'function' ? headers.get(name) : headers?.[name];
    return Array.isArray(value) ? value[0] : value;
}

function parseBody(body) {
    if (typeof body !== 'string') return body;
    try {
        return JSON.parse(body);
    } catch {
        return null;
    }
}

// 优先取 data.v_voucher，没有时再检查响应头 x-bili-gaia-vvoucher
function extractVVoucher(body, headers) {
    const fromBody = parseBody(body)?.data?.v_voucher;
    if (isVoucher(fromBody)) return fromBody;
    const fromHeader = readHeader(headers, VOUCHER_HEADER);
    return isVoucher(fromHeader) ? fromHeader : null;
}

function withGaiaVtoken(params, gaiaVtoken) {
    return gaiaVtoken ? { ...params, gaia_vtoken: gaiaVtoken } : params;
}

function withGaiaUrl(url, gaiaVtoken) {
    if (!gaiaVtoken) return url;
    const parsed = new URL(url);
    parsed.searchParams.set('gaia_vtoken', gaiaVtoken);
    return parsed.toString();
}

function withGaiaCookie(cookie, gaiaVtoken) {
    if (!gaiaVtoken) return cookie;
    const part = `x-bili-gaia-vtoken=${gaiaVtoken}`;
    return cookie ? `${cookie}; ${part}` : part;
}

function createAbortError() {
    const error = new Error('请求已取消');
    error.name = 'AbortError';
    return error;
}

function abortable(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(createAbortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

// got 在非 2xx 时抛错，但响应里仍可能带有 v_voucher，需要一并识别
async function attempt(send, gaiaVtoken) {
    try {
        return { response: await send(gaiaVtoken) };
    } catch (error) {
        const response = error?.response;
        if (response && extractVVoucher(response.body, response.headers)) {
            return { response, error };
        }
        throw error;
    }
}

function settle(result) {
    if (result.error) throw result.error;
    return result.response;
}

const defaultGaia = createGaiaVgate();

module.exports = {
    ...defaultGaia,
    createGaiaVgate,
};
