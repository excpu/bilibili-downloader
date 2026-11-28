const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VOUCHER = 'voucher_8a3c0e7a-1b2c-4d5e-9f00-0123456789ab';
const RISK_BODY = { code: -352, message: '风控校验失败', data: { v_voucher: VOUCHER } };
const OK_BODY = { code: 0, data: { ok: true } };

function loadGaia({ register, validate } = {}) {
    const posts = [];
    const got = {
        post: async (url, options) => {
            posts.push({ url, options });
            if (url.endsWith('/register')) {
                return { body: register || { code: 0, data: { type: 'geetest', token: 'tok-1', geetest: { gt: 'gt-1', challenge: 'ch-1' } } } };
            }
            return { body: validate || { code: 0, data: { is_valid: 1, grisk_id: 'grisk_1' } } };
        },
    };
    class Auth {
        load() { return { bili_jct: 'csrf-1' }; }
        getConstructedCookie() { return 'SESSDATA=s; bili_jct=csrf-1'; }
    }
    const requireStub = (name) => {
        if (name === 'got') return got;
        if (name === './auth') return Auth;
        if (name === './http_headers') return require('../modules/http_headers');
        throw new Error(`unexpected module ${name}`);
    };
    const context = { require: requireStub, module: { exports: {} }, URL };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'modules', 'gaia_vgate.js'), 'utf8'), context);
    return { gaia: context.module.exports, posts };
}

function sender(responses) {
    const calls = [];
    const send = async (gaiaVtoken) => {
        calls.push(gaiaVtoken);
        const next = responses[Math.min(calls.length - 1, responses.length - 1)];
        if (next instanceof Error) throw next;
        return next;
    };
    return { send, calls };
}

test('requests without a voucher pass through without a captcha', async () => {
    const { gaia, posts } = loadGaia();
    let prompted = false;
    gaia.setCaptchaPrompt(async () => { prompted = true; });
    const { send, calls } = sender([{ body: OK_BODY }]);
    const response = await gaia.requestWithVVoucher(send);
    assert.equal(response.body, OK_BODY);
    assert.deepEqual(calls, [null]);
    assert.equal(posts.length, 0);
    assert.equal(prompted, false);
});

test('v_voucher is registered, validated with the register challenge and retried with grisk_id', async () => {
    const { gaia, posts } = loadGaia();
    const prompts = [];
    gaia.setCaptchaPrompt(async (challenge) => {
        prompts.push(challenge);
        return { validate: 'val-1', seccode: 'val-1|jordan' };
    });
    const { send, calls } = sender([{ body: RISK_BODY }, { body: OK_BODY }]);
    const response = await gaia.requestWithVVoucher(send);

    assert.equal(response.body, OK_BODY);
    assert.deepEqual(calls, [null, 'grisk_1']);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].gt, 'gt-1');
    assert.equal(prompts[0].challenge, 'ch-1');
    assert.equal(posts[0].url, 'https://api.bilibili.com/x/gaia-vgate/v1/register');
    assert.deepEqual({ ...posts[0].options.form }, { v_voucher: VOUCHER, csrf: 'csrf-1' });
    assert.equal(posts[0].options.headers.Cookie, 'SESSDATA=s; bili_jct=csrf-1');
    assert.equal(posts[1].url, 'https://api.bilibili.com/x/gaia-vgate/v1/validate');
    assert.deepEqual({ ...posts[1].options.form }, {
        challenge: 'ch-1',
        token: 'tok-1',
        validate: 'val-1',
        seccode: 'val-1|jordan',
        csrf: 'csrf-1',
    });
});

test('voucher is read from the x-bili-gaia-vvoucher header, including on HTTP errors', async () => {
    const { gaia } = loadGaia();
    assert.equal(gaia.extractVVoucher('', new Headers({ 'x-bili-gaia-vvoucher': VOUCHER })), VOUCHER);
    assert.equal(gaia.extractVVoucher(JSON.stringify(RISK_BODY), undefined), VOUCHER);
    assert.equal(gaia.extractVVoucher({ code: -352, data: { v_voucher: 'bad;value' } }, {}), null);

    gaia.setCaptchaPrompt(async () => ({ validate: 'v', seccode: 's' }));
    const httpError = Object.assign(new Error('Response code 412'), {
        response: { body: '', headers: { 'x-bili-gaia-vvoucher': VOUCHER } },
    });
    const { send, calls } = sender([httpError, { body: OK_BODY }]);
    const response = await gaia.requestWithVVoucher(send);
    assert.equal(response.body, OK_BODY);
    assert.deepEqual(calls, [null, 'grisk_1']);
});

test('a request is retried at most once after verification', async () => {
    const { gaia, posts } = loadGaia();
    let prompts = 0;
    gaia.setCaptchaPrompt(async () => { prompts++; return { validate: 'v', seccode: 's' }; });
    const { send, calls } = sender([{ body: RISK_BODY }]);
    const response = await gaia.requestWithVVoucher(send);
    assert.equal(response.body, RISK_BODY);
    assert.deepEqual(calls, [null, 'grisk_1']);
    assert.equal(prompts, 1);
    assert.equal(posts.length, 2);
});

test('register without geetest data fails without prompting or retrying', async () => {
    const { gaia } = loadGaia({ register: { code: 0, data: { type: '', token: 'tok', geetest: null } } });
    let prompted = false;
    gaia.setCaptchaPrompt(async () => { prompted = true; });
    const { send, calls } = sender([{ body: RISK_BODY }]);
    await assert.rejects(gaia.requestWithVVoucher(send), /风控校验失败：该风控无法通过验证码解除/);
    assert.deepEqual(calls, [null]);
    assert.equal(prompted, false);
});

test('concurrent risk-controlled requests share one captcha', async () => {
    const { gaia, posts } = loadGaia();
    let prompts = 0;
    let finishPrompt;
    gaia.setCaptchaPrompt(() => {
        prompts++;
        return new Promise((resolve) => { finishPrompt = resolve; });
    });
    const a = sender([{ body: RISK_BODY }, { body: OK_BODY }]);
    const b = sender([{ body: RISK_BODY }, { body: OK_BODY }]);
    const pending = Promise.all([gaia.requestWithVVoucher(a.send), gaia.requestWithVVoucher(b.send)]);
    await new Promise((resolve) => setImmediate(resolve));
    finishPrompt({ validate: 'v', seccode: 's' });
    await pending;
    assert.equal(prompts, 1);
    assert.equal(posts.filter((post) => post.url.endsWith('/register')).length, 1);
    assert.deepEqual(a.calls, [null, 'grisk_1']);
    assert.deepEqual(b.calls, [null, 'grisk_1']);
});

test('cancelled or rejected captcha results do not retry the request', async () => {
    const cancelled = loadGaia();
    cancelled.gaia.setCaptchaPrompt(async () => { throw new Error('已取消安全验证'); });
    const first = sender([{ body: RISK_BODY }]);
    await assert.rejects(cancelled.gaia.requestWithVVoucher(first.send), /风控校验失败：已取消安全验证/);
    assert.deepEqual(first.calls, [null]);
    assert.equal(cancelled.posts.length, 1);

    const invalid = loadGaia({ validate: { code: 0, data: { is_valid: 0 } } });
    invalid.gaia.setCaptchaPrompt(async () => ({ validate: 'v', seccode: 's' }));
    const second = sender([{ body: RISK_BODY }]);
    await assert.rejects(invalid.gaia.requestWithVVoucher(second.send), /验证码校验未通过/);
    assert.deepEqual(second.calls, [null]);

    const expired = loadGaia({ validate: { code: 100003, message: '验证码过期' } });
    expired.gaia.setCaptchaPrompt(async () => ({ validate: 'v', seccode: 's' }));
    await assert.rejects(expired.gaia.requestWithVVoucher(sender([{ body: RISK_BODY }]).send), /验证码已过期/);
});

test('aborting while the captcha is open rejects without retrying', async () => {
    const { gaia } = loadGaia();
    gaia.setCaptchaPrompt(() => new Promise(() => {}));
    const controller = new AbortController();
    const { send, calls } = sender([{ body: RISK_BODY }, { body: OK_BODY }]);
    const pending = gaia.requestWithVVoucher(send, { signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort('pause');
    await assert.rejects(pending, (error) => error.name === 'AbortError');
    assert.deepEqual(calls, [null]);
});

function loadCaptchaIpc() {
    const handlers = {};
    const windows = [];
    let prompt = null;
    class BrowserWindow {
        constructor(options) {
            this.options = options;
            this.destroyed = false;
            this.listeners = {};
            this.webContents = { setWindowOpenHandler() {}, on() {}, setUserAgent() {} };
            windows.push(this);
        }
        setMenu() {}
        once() {}
        on(event, listener) { this.listeners[event] = listener; }
        isDestroyed() { return this.destroyed; }
        loadFile() { return Promise.resolve(); }
        close() {
            if (this.destroyed) return;
            this.destroyed = true;
            this.listeners.closed?.();
        }
    }
    const requireStub = (name) => {
        if (name === 'electron') return { BrowserWindow, ipcMain: { handle: (channel, handler) => { handlers[channel] = handler; } } };
        if (name === 'path') return path;
        if (name === '../modules/theme') return { windowChromeOptions: () => ({}), registerThemeAwareWindow() {} };
        if (name === '../modules/gaia_vgate') return { setCaptchaPrompt: (fn) => { prompt = fn; } };
        if (name === '../modules/http_headers') return require('../modules/http_headers');
        throw new Error(`unexpected module ${name}`);
    };
    const context = { require: requireStub, module: { exports: {} }, __dirname: path.join(__dirname, '..', 'ipc') };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'ipc', 'gaia_captcha.js'), 'utf8'), context);
    context.module.exports(null);
    return { handlers, windows, prompt: (challenge) => prompt(challenge) };
}

test('captcha window IPC only answers its own window and validates results', async () => {
    const { handlers, windows, prompt } = loadCaptchaIpc();
    const pending = prompt({ gt: 'gt-1', challenge: 'ch-1' });
    const win = windows[0];
    const own = { sender: win.webContents };
    const other = { sender: {} };

    assert.equal(win.options.webPreferences.contextIsolation, true);
    assert.equal(win.options.webPreferences.nodeIntegration, false);
    assert.equal(win.options.webPreferences.sandbox, true);
    await assert.rejects(prompt({ gt: 'gt-2', challenge: 'ch-2' }), /已有正在进行的安全验证/);

    assert.equal(await handlers['gaia-captcha:get-challenge'](other), null);
    assert.deepEqual({ ...(await handlers['gaia-captcha:get-challenge'](own)) }, { gt: 'gt-1', challenge: 'ch-1' });
    assert.equal(await handlers['gaia-captcha:submit'](other, { validate: 'v', seccode: 's' }), false);
    assert.equal(await handlers['gaia-captcha:cancel'](other), false);
    assert.equal(win.destroyed, false);

    assert.equal(await handlers['gaia-captcha:submit'](own, { validate: 'val-1', seccode: 'val-1|jordan' }), true);
    assert.deepEqual({ ...(await pending) }, { validate: 'val-1', seccode: 'val-1|jordan' });
    assert.equal(win.destroyed, true);
});

test('closing the captcha window or submitting malformed results rejects the prompt', async () => {
    const { handlers, windows, prompt } = loadCaptchaIpc();
    const closed = prompt({ gt: 'gt-1', challenge: 'ch-1' });
    windows[0].close();
    await assert.rejects(closed, /已取消安全验证/);

    const malformed = prompt({ gt: 'gt-2', challenge: 'ch-2' });
    const result = await handlers['gaia-captcha:submit']({ sender: windows[1].webContents }, { validate: 'x'.repeat(300), seccode: 's' });
    assert.equal(result, false);
    await assert.rejects(malformed, /验证码结果无效/);
    assert.equal(windows[1].destroyed, true);
});
