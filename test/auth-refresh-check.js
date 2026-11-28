const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup(request, getTicket = async () => 'ticket') {
    let stored;
    let now = 1800000000000;
    const calls = [];
    const got = async (url, options) => {
        calls.push({ url, options });
        return request(url, options);
    };
    got.post = got;
    const electron = {
        app: { getPath: () => 'test' },
        safeStorage: {
            encryptString: (value) => Buffer.from(value),
            decryptString: (value) => value.toString()
        }
    };
    const mockFs = {
        existsSync: () => !!stored,
        readFileSync: () => stored,
        writeFileSync: (file, value) => { stored = value; }
    };
    class Clock extends Date {
        static now() { return now; }
    }
    const context = {
        module: { exports: {} }, Buffer, Date: Clock, console,
        require(name) {
            if (name === 'electron') return electron;
            if (name === 'fs') return mockFs;
            if (name === 'got') return got;
            if (name === './bilibili_ticket') return { getBiliTicket: getTicket };
            if (name === './buvid3_4_nut') return { refreshBuvidCredentials: async () => ({}) };
            if (name === './http_headers') return require('../modules/http_headers');
            return require(name);
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'modules', 'auth.js'), 'utf8'), context);
    const Auth = context.module.exports;
    const auth = new Auth();
    return { Auth, auth, calls, advance: (ms) => { now += ms; } };
}

function login(auth, token = 'old-token') {
    auth.updateLoginInfo('old-session', 'old-csrf', '123', 'old-md5', token);
}

test('checks once per day, and legacy sessions do not request refresh', async () => {
    const { auth, calls, advance } = setup(async () => ({ body: { code: 0, data: { refresh: false } } }));
    login(auth, '');
    await auth.ensureLoginCookie();
    assert.equal(calls.length, 0);
    login(auth);
    await auth.ensureLoginCookie();
    await auth.ensureLoginCookie();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.searchParams.csrf, 'old-csrf');
    advance(24 * 60 * 60 * 1000);
    await auth.ensureLoginCookie();
    assert.equal(calls.length, 2);
});

test('refreshes once across instances, persists new credentials before confirmation', async () => {
    let env;
    env = setup(async (url, options) => {
        if (url.endsWith('/cookie/info')) return { body: { code: 0, data: { refresh: true, timestamp: 1800000000000 } } };
        if (url.includes('/correspond/1/')) {
            assert.match(url, /\/[0-9a-f]{256}$/);
            return { body: '<div id="1-name">refreshcsrf</div>' };
        }
        if (url.endsWith('/cookie/refresh')) {
            assert.equal(options.form.csrf, 'old-csrf');
            assert.equal(options.form.refresh_csrf, 'refreshcsrf');
            assert.equal(options.form.refresh_token, 'old-token');
            assert.match(options.headers.Cookie, /SESSDATA=old-session/);
            return { body: { code: 0, data: { refresh_token: 'new-token' } }, headers: {
                'set-cookie': ['SESSDATA=new-session%2Cvalue; Path=/', 'bili_jct=new-csrf; Path=/', 'DedeUserID=123; Path=/', 'DedeUserID__ckMd5=new-md5; Path=/']
            } };
        }
        assert.ok(url.endsWith('/confirm/refresh'));
        assert.equal(options.form.refresh_token, 'old-token');
        assert.equal(options.form.csrf, 'new-csrf');
        assert.match(options.headers.Cookie, /SESSDATA=new-session%2Cvalue/);
        assert.equal(env.auth.load().refreshToken, 'new-token');
        assert.equal(env.auth.load().pendingRefreshToken, 'old-token');
        return { body: { code: 0 } };
    });
    login(env.auth);
    await Promise.all([env.auth.ensureLoginCookie(), new env.Auth().ensureLoginCookie()]);
    assert.equal(env.calls.length, 4);
    const saved = env.auth.load();
    assert.equal(saved.SESSDATA, 'new-session%2Cvalue');
    assert.equal(saved.DedeUserID__ckMd5, 'new-md5');
    assert.equal(saved.pendingRefreshToken, '');
    assert.ok(saved.cookieCheckAt > 0);
});

test('confirmation failures keep new credentials and retry confirmation', async () => {
    let confirmations = 0;
    const env = setup(async (url) => {
        if (url.endsWith('/cookie/info')) return { body: { code: 0, data: { refresh: true, timestamp: 1800000000000 } } };
        if (url.includes('/correspond/')) return { body: '<div id="1-name">csrf</div>' };
        if (url.endsWith('/cookie/refresh')) return { body: { code: 0, data: { refresh_token: 'new-token' } }, headers: {
            'set-cookie': ['SESSDATA=new-session', 'bili_jct=new-csrf']
        } };
        confirmations++;
        return { body: confirmations === 1 ? { code: -400, message: 'failed' } : { code: 0 } };
    });
    login(env.auth);
    await assert.rejects(env.auth.ensureLoginCookie(), /failed/);
    assert.equal(env.auth.load().SESSDATA, 'new-session');
    assert.equal(env.auth.load().pendingRefreshToken, 'old-token');
    await env.auth.ensureLoginCookie();
    assert.equal(confirmations, 1);
    env.advance(5 * 60 * 1000);
    await env.auth.ensureLoginCookie();
    assert.equal(confirmations, 2);
    assert.equal(env.auth.load().pendingRefreshToken, '');
    assert.equal(env.calls.filter((call) => call.url.endsWith('/cookie/refresh')).length, 1);
});

test('logout while a refresh request is pending does not restore credentials', async () => {
    let release;
    let requested;
    const started = new Promise((resolve) => { requested = resolve; });
    const env = setup(async (url) => {
        if (url.endsWith('/cookie/info')) return { body: { code: 0, data: { refresh: true, timestamp: 1800000000000 } } };
        if (url.includes('/correspond/')) return { body: '<div id="1-name">csrf</div>' };
        if (url.endsWith('/cookie/refresh')) {
            requested();
            await new Promise((resolve) => { release = resolve; });
            return { body: { code: 0, data: { refresh_token: 'new-token' } }, headers: {
                'set-cookie': ['SESSDATA=new-session', 'bili_jct=new-csrf']
            } };
        }
        throw new Error('unexpected confirmation');
    });
    login(env.auth);
    const refresh = env.auth.ensureLoginCookie();
    await started;
    env.auth.logout();
    release();
    await refresh;
    assert.equal(env.auth.load().loginStatus, false);
    assert.equal(env.auth.load().SESSDATA, '');
    assert.equal(env.auth.load().refreshToken, '');
});

test('invalid refresh responses leave the old credentials intact', async () => {
    const env = setup(async (url) => {
        if (url.endsWith('/cookie/info')) return { body: { code: 0, data: { refresh: true, timestamp: 1800000000000 } } };
        if (url.includes('/correspond/')) return { body: '<div id="1-name">csrf</div>' };
        return { body: { code: 0, data: { refresh_token: 'new-token' } }, headers: {
            'set-cookie': ['SESSDATA=new-session']
        } };
    });
    login(env.auth);
    await assert.rejects(env.auth.ensureLoginCookie(), /响应缺少新凭据/);
    assert.equal(env.auth.load().SESSDATA, 'old-session');
    assert.equal(env.auth.load().refreshToken, 'old-token');
});

test('QR login saves its refresh token with the issued cookies', async () => {
    const env = setup(async () => { throw new Error('unexpected auth request'); });
    env.Auth.prototype.ensureBuvidCredentials = async () => {};
    env.Auth.prototype.updateTicket = async () => {};
    const handlers = {};
    const context = {
        module: { exports: {} }, console,
        require(name) {
            if (name === 'electron') return { ipcMain: { handle: (channel, handler) => { handlers[channel] = handler; } } };
            if (name === '../modules/auth') return env.Auth;
            if (name === '../modules/wbi') return {};
            if (name === 'got') return async () => ({
                body: { data: { code: 0, refresh_token: 'qr-token' } },
                headers: { 'set-cookie': ['SESSDATA=qr-session; Path=/', 'bili_jct=qr-csrf; Path=/', 'DedeUserID=123; Path=/', 'DedeUserID__ckMd5=md5; Path=/'] }
            });
            return require(name);
        }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'ipc', 'information.js'), 'utf8'), context);
    context.module.exports({});
    const result = await handlers.pollQrLoginStatus(null, 'qr-key');
    assert.equal(result.success, true);
    const saved = env.auth.load();
    assert.equal(saved.refreshToken, 'qr-token');
    assert.equal(saved.SESSDATA, 'qr-session');
    assert.equal(saved.bili_jct, 'qr-csrf');
});

test('a ticket request cannot overwrite a newer login', async () => {
    let release;
    const ticketResponse = new Promise((resolve) => { release = resolve; });
    const env = setup(async () => { throw new Error('unexpected auth request'); }, () => ticketResponse);
    login(env.auth);
    const ticket = env.auth.updateTicket();
    env.auth.updateLoginInfo('different-session', 'different-csrf', '456', 'md5', 'different-token');
    release('old-ticket');
    await assert.rejects(ticket, /登录凭据已更改/);
    assert.equal(env.auth.load().SESSDATA, 'different-session');
    assert.equal(env.auth.load().refreshToken, 'different-token');
    assert.equal(env.auth.load().ticket, '');
});
