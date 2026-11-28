const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const quietConsole = { log() {}, warn() {}, error() {} };

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function loadModuleInVm(relPath, overrides = {}, extraGlobals = {}) {
    const filename = path.join(root, relPath);
    const realRequire = createRequire(filename);
    const sandbox = {
        require(name) {
            if (Object.prototype.hasOwnProperty.call(overrides, name)) {
                return overrides[name];
            }
            return realRequire(name);
        },
        module: { exports: {} },
        exports: {},
        console: quietConsole,
        process,
        Buffer,
        URL,
        URLSearchParams,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        __dirname: path.dirname(filename),
        __filename: filename,
        ...extraGlobals,
    };
    sandbox.exports = sandbox.module.exports;
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    return sandbox.module.exports;
}

function makeElectronStub(userDataDir, downloadsDir = path.join(userDataDir, 'downloads')) {
    return {
        app: {
            getPath(key) {
                if (key === 'userData') return userDataDir;
                if (key === 'downloads') return downloadsDir;
                return userDataDir;
            },
        },
        safeStorage: {
            encryptString: (value) => Buffer.from(String(value), 'utf8'),
            decryptString: (value) => Buffer.from(value).toString('utf8'),
        },
    };
}

test('Setting: 默认值、规范化、目录解析、容器格式判定与重置行为', (t) => {
    const userDataDir = makeTempDir(t, 'bili-setting-base-');
    const downloadsDir = path.join(userDataDir, 'Downloads');
    const Setting = loadModuleInVm('modules/config_setting.js', {
        electron: makeElectronStub(userDataDir, downloadsDir),
    });

    const setting = new Setting();
    const initial = setting.load();
    assert.equal(initial.theme, 'system');
    assert.equal(setting.getTheme(), 'system');
    assert.equal(setting.getDownloadEngine(), 'node-multi');
    assert.equal(setting.getConcurrency(), 2);
    assert.equal(setting.getOutputFormat(), 'mp4');
    assert.equal(setting.getMp4AllowNonStandardAudio(), true);
    assert.equal(setting.getNodeResumeEnabled(), true);
    assert.equal(setting.getDownloadPath(), downloadsDir);
    assert.equal(setting.getDownloadInFolder(), false);
    assert.equal(setting.getDownloadFolderNesting(), false);
    assert.equal(setting.getPreviewMultiThreadEnabled(), true);

    // 遗留配置兼容（aria2 引擎 & aria2Concurrency）
    fs.writeFileSync(setting.settingFilePath, JSON.stringify({
        downloadEngine: 'aria2',
        aria2Concurrency: 16,
    }), 'utf8');
    assert.equal(setting.getDownloadEngine(), 'node-multi');
    assert.equal(setting.getConcurrency(), 16);

    // 合法与非法值规范化
    assert.equal(setting.updateTheme('invalid'), 'system');
    assert.equal(setting.updateTheme('dark'), 'dark');
    assert.equal(setting.updateDownloadEngine('node'), 'node');
    assert.equal(setting.updateDownloadEngine('unknown'), 'node-multi');
    setting.updateConcurrency(999);
    assert.equal(setting.getConcurrency(), 2);
    setting.updateConcurrency(8);
    assert.equal(setting.getConcurrency(), 8);

    // 容器格式解析（FLAC / Dolby 非标封装规则）
    assert.equal(setting.resolveOutputFormat({ audioId: 30251, audioCodec: 'flac' }), 'mp4');
    setting.updateMp4AllowNonStandardAudio(false);
    assert.equal(setting.resolveOutputFormat({ audioId: 30251 }), 'mkv');
    assert.equal(setting.resolveOutputFormat({ audioId: 30250 }), 'mkv');
    assert.equal(setting.resolveOutputFormat({ audioCodec: 'ec-3' }), 'mkv');
    assert.equal(setting.resolveOutputFormat({ audioId: 30280, audioCodec: 'mp4a.40.2' }), 'mp4');
    assert.equal(setting.resolveOutputFormat({ audioId: 30280 }, 'mkv'), 'mkv');

    // 下载目录层级解析
    const customDir = path.join(userDataDir, 'Custom');
    setting.updateDownloadPath(customDir);
    assert.equal(setting.getDownloadPath(), customDir);
    assert.equal(setting.resolveDownloadDir(['合集A', '视频B', 'P1']), customDir);
    setting.updateDownloadInFolder(true);
    assert.equal(setting.resolveDownloadDir(['合集A', '视频B', 'P1']), path.join(customDir, '合集A'));
    setting.updateDownloadFolderNesting(true);
    assert.equal(setting.resolveDownloadDir(['合集A', '视频B', 'P1']), path.join(customDir, '合集A', '视频B', 'P1'));

    // 字幕与弹幕设置规范化（非法正则回退为 null）
    const sub = setting.updateSubtitleSettings({
        format: 'ass',
        appendLanguage: true,
        assOptions: { fontSize: 36, alignment: 8, bold: true },
    });
    assert.equal(sub.format, 'ass');
    assert.equal(sub.appendLanguage, true);
    assert.equal(sub.assOptions.fontSize, 36);
    assert.equal(sub.assOptions.alignment, 8);

    const dmValid = setting.updateDanmakuSettings({
        convertToAss: true,
        keepXml: false,
        assOptions: { blockRegex: '剧透|广告', blockModes: [4, 5, 99] },
    });
    assert.equal(dmValid.convertToAss, true);
    assert.equal(dmValid.keepXml, false);
    assert.equal(dmValid.assOptions.blockRegex, '剧透|广告');
    assert.deepEqual([...dmValid.assOptions.blockModes], [4, 5]);

    const dmInvalid = setting.updateDanmakuSettings({
        assOptions: { blockRegex: '[unclosed' },
    });
    assert.equal(dmInvalid.assOptions.blockRegex, null);

    // OBS 设置归一化与重置
    const obs = setting.updateDanmakujiObsSettings({ port: 19000, autoStart: true, themeMode: 'light' });
    assert.deepEqual({ ...obs }, { port: 19000, autoStart: true, themeMode: 'light', displaySettings: null });
    assert.equal(setting.normalizeDanmakujiObsSettings({ port: 80 }).port, 18390);

    setting.reset();
    assert.equal(setting.getTheme(), 'system');
    assert.equal(setting.getDownloadPath(), downloadsDir);
});

test('Auth: 初始化、登录/登出、Cookie 拼接分组校验、buvid 刷新去重与远程注销', async (t) => {
    const userDataDir = makeTempDir(t, 'bili-auth-base-');
    let buvidCalls = 0;
    const gotCalls = [];
    const gotStub = Object.assign(
        async (url, options) => {
            gotCalls.push({ method: 'GET', url, options });
            return { body: { code: 0 } };
        },
        {
            post: async (url, options) => {
                gotCalls.push({ method: 'POST', url, options });
                return { body: { code: 0, message: 'ok' } };
            },
        }
    );
    const Auth = loadModuleInVm('modules/auth.js', {
        electron: makeElectronStub(userDataDir),
        got: gotStub,
        './buvid3_4_nut': {
            refreshBuvidCredentials: async () => {
                buvidCalls += 1;
                return { buvid3: 'B3', buvid4: 'B4', b_nut: 'BNUT' };
            },
        },
        './bilibili_ticket': {
            getBiliTicket: async () => 'TICKET_1',
        },
    });

    const auth = new Auth();
    assert.equal(auth.loadLoginStatus(), false);
    assert.equal(fs.existsSync(auth.authFilePath), true);
    assert.equal(auth.getConstructedCookie(), '');

    // 未完整成组的 buvid3/4/b_nut 和 DedeUserID 不会输出
    const partial = auth.load();
    partial.buvid3 = 'ONLY_B3';
    partial.DedeUserID = '10001';
    partial.DedeUserID__ckMd5 = 'undefined';
    auth.save(partial);
    assert.equal(auth.getConstructedCookie(), '');

    // 并发 ensureBuvidCredentials 去重，只发一次刷新请求并落盘
    const [r1, r2] = await Promise.all([
        auth.ensureBuvidCredentials(),
        auth.ensureBuvidCredentials(),
    ]);
    assert.equal(buvidCalls, 1);
    assert.equal(r1.buvid3, 'B3');
    assert.equal(r2.b_nut, 'BNUT');
    assert.equal(auth.hasFreshBuvid(auth.load()), true);

    // 登录后拼接完整 Cookie，并可更新 ticket、远程注销、本地登出
    auth.updateLoginInfo('SESS_1', 'JCT_1', '10001', 'MD5_1', 'REFRESH_1');
    assert.equal(auth.loadLoginStatus(), true);
    const ticket = await auth.updateTicket();
    assert.equal(ticket, 'TICKET_1');

    const cookie = auth.getConstructedCookie();
    assert.ok(cookie.includes('SESSDATA=SESS_1'));
    assert.ok(cookie.includes('bili_jct=JCT_1'));
    assert.ok(cookie.includes('bili_ticket=TICKET_1'));
    assert.ok(cookie.includes('buvid3=B3; buvid4=B4; b_nut=BNUT'));
    assert.ok(cookie.includes('DedeUserID=10001; DedeUserID__ckMd5=MD5_1'));

    const remoteRes = await auth.logoutRemote();
    assert.equal(remoteRes.success, true);
    assert.equal(gotCalls.some(c => c.url.includes('/login/exit/v2') && c.options.form.biliCSRF === 'JCT_1'), true);

    auth.logout();
    assert.equal(auth.loadLoginStatus(), false);
    assert.equal(auth.load().SESSDATA, '');
    assert.equal(auth.load().ticket, '');
    assert.equal((await auth.logoutRemote()).success, true);
});

test('ipc/setting: 各项 IPC 通道正确读写设置并同步主题', async (t) => {
    const userDataDir = makeTempDir(t, 'bili-ipc-setting-');
    const downloadsDir = path.join(userDataDir, 'Downloads');
    const electronStub = makeElectronStub(userDataDir, downloadsDir);
    const Setting = loadModuleInVm('modules/config_setting.js', { electron: electronStub });

    const handlers = {};
    const appliedThemes = [];
    const registerSettingIpc = loadModuleInVm('ipc/setting.js', {
        electron: {
            ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
            dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(userDataDir, 'Picked')] }) },
            BrowserWindow: { fromWebContents: () => null },
        },
        '../modules/config_setting': Setting,
        '../modules/theme': { applyThemePreference: (pref) => appliedThemes.push(pref) },
        '../modules/cdn_source': require('../modules/cdn_source'),
    });
    registerSettingIpc({});

    assert.equal(await handlers.getTheme(), 'system');
    assert.equal(await handlers.setTheme({}, 'dark'), 'dark');
    assert.deepEqual(appliedThemes, ['dark']);
    assert.equal(await handlers.getTheme(), 'dark');

    await handlers.setConcurrency({}, 16);
    assert.equal(await handlers.getConcurrency(), 16);

    assert.equal(await handlers.setOutputFormat({}, 'mkv'), 'mkv');
    assert.equal(await handlers.getOutputFormat(), 'mkv');

    assert.equal(await handlers.setCdnHost({}, 'https://upos-sz-mirrorcos.bilivideo.com/path'), 'upos-sz-mirrorcos.bilivideo.com');
    assert.equal(await handlers.getCdnHost(), 'upos-sz-mirrorcos.bilivideo.com');

    assert.equal(await handlers.setPlayCdnHost({}, 'upos-sz-mirrorali.bilivideo.com'), 'upos-sz-mirrorali.bilivideo.com');
    assert.equal(await handlers.getPlayCdnHost(), 'upos-sz-mirrorali.bilivideo.com');

    const picked = await handlers.selectDownloadPath({ sender: {} });
    assert.equal(picked, path.join(userDataDir, 'Picked'));
    assert.equal(await handlers.getDownloadPath(), path.join(userDataDir, 'Picked'));
});

test('ipc/cover & ipc/danmu: 使用 Setting 解析目录并按模式/ASS 设置执行下载', async (t) => {
    const userDataDir = makeTempDir(t, 'bili-ipc-media-');
    const downloadsDir = path.join(userDataDir, 'Downloads');
    const Setting = loadModuleInVm('modules/config_setting.js', {
        electron: makeElectronStub(userDataDir, downloadsDir),
    });
    const seedSetting = new Setting();
    seedSetting.updateDownloadPath(downloadsDir);
    seedSetting.updateDownloadInFolder(true);
    seedSetting.updateDanmakuSettings({ convertToAss: true, convertStandalone: false, keepXml: false });

    // 封面下载
    const coverHandlers = {};
    const coverEvents = [];
    const coverDownloads = [];
    const registerCoverIpc = loadModuleInVm('ipc/cover.js', {
        electron: { ipcMain: { handle: (ch, fn) => { coverHandlers[ch] = fn; } } },
        '../modules/config_setting': Setting,
        '../modules/download_without_progress': async (url, out, cred) => {
            coverDownloads.push({ url, out, cred });
        },
    });
    registerCoverIpc({ webContents: { send: (ch, data) => coverEvents.push({ ch, data }) } });
    await coverHandlers.downloadCover({}, {
        url: 'https://i0.hdslb.com/cover.jpg',
        title: '测试:封面',
        folderNames: ['文件夹A'],
    });
    assert.equal(coverDownloads.length, 1);
    assert.equal(coverDownloads[0].cred, false);
    assert.equal(coverDownloads[0].out, path.join(downloadsDir, '文件夹A', '测试_封面.jpg'));
    assert.equal(coverEvents[0].data.status, 'success');

    // 弹幕下载（传统模式 + 任务下载转 ASS + 删除 XML）
    const danmuHandlers = {};
    const danmuEvents = [];
    const assCalls = [];
    const registerDanmuIpc = loadModuleInVm('ipc/danmu.js', {
        electron: { ipcMain: { handle: (ch, fn) => { danmuHandlers[ch] = fn; } } },
        '../modules/config_setting': Setting,
        '../modules/download_without_progress': async (url, out) => {
            fs.writeFileSync(out, '<i><d p="1,1,25,16777215,1,0,0,1">hi</d></i>', 'utf8');
        },
        '../modules/danmu_protobuf': {
            constructXMLDanmaku: async () => '<i><d p="2,1,25,16777215,1,0,0,2">pb</d></i>',
        },
        '../modules/xml2ass': {
            convertXmlToAss: (xml, opts) => {
                assCalls.push({ xml, opts });
                return { assContent: '[Script Info]\n' };
            },
        },
    });
    registerDanmuIpc({ webContents: { send: (ch, data) => danmuEvents.push({ ch, data }) } });
    await danmuHandlers.downloadDanmu({}, {
        cid: 12345,
        title: '弹幕测试',
        duration: 60,
        standalone: false,
        folderNames: ['文件夹A'],
    });
    const xmlPath = path.join(downloadsDir, '文件夹A', '弹幕测试.xml');
    const assPath = path.join(downloadsDir, '文件夹A', '弹幕测试.ass');
    assert.equal(assCalls.length, 1);
    assert.equal(fs.existsSync(assPath), true);
    assert.equal(fs.existsSync(xmlPath), false);
    assert.equal(danmuEvents.at(-1).data.status, 'success');
});

test('ipc/bilibili_library & ipc/multi_part & ipc/information: 鉴权拦截与 Cookie 透传一致', async () => {
    let loggedIn = false;
    let buvidCalls = 0;
    let remoteLogoutCalls = 0;
    let localLogoutCalls = 0;
    class FakeAuth {
        load() { return { DedeUserID: loggedIn ? '10086' : '' }; }
        loadLoginStatus() { return loggedIn; }
        updateLoginStatus(v) { loggedIn = v; }
        async ensureLoginCookie() {}
        async ensureBuvidCredentials() { buvidCalls += 1; }
        async updateTicket() {}
        getConstructedCookie() { return loggedIn ? 'SESSDATA=ok; buvid3=b3' : 'buvid3=b3'; }
        async logoutRemote() { remoteLogoutCalls += 1; return { success: true }; }
        logout() { localLogoutCalls += 1; loggedIn = false; }
    }
    const wbiStub = {
        getWbiKeys: async () => ({ img_key: 'i', sub_key: 's' }),
        encWbi: (params) => new URLSearchParams(params).toString(),
    };
    const gaiaStub = {
        requestWithVVoucher: async (send) => send(null),
        withGaiaVtoken: (p) => p,
        withGaiaUrl: (u) => u,
        withGaiaCookie: (c) => c,
    };

    // bilibili_library
    const libHandlers = {};
    const libRequests = [];
    const registerLibraryIpc = loadModuleInVm('ipc/bilibili_library.js', {
        electron: { ipcMain: { handle: (ch, fn) => { libHandlers[ch] = fn; } } },
        '../modules/auth': FakeAuth,
        '../modules/wbi': wbiStub,
        '../modules/gaia_vgate': gaiaStub,
        got: async (url, options) => {
            libRequests.push({ url, cookie: options.headers.Cookie });
            return { body: { code: 0, data: { list: [{ history: { business: 'archive', bvid: 'BV1xx' } }], cursor: { max: 1 } } } };
        },
    });
    registerLibraryIpc();
    assert.equal((await libHandlers.getWatchHistory()).code, -101);
    loggedIn = true;
    const hist = await libHandlers.getWatchHistory();
    assert.equal(hist.success, true);
    assert.equal(hist.list.length, 1);
    assert.equal(libRequests[0].cookie, 'SESSDATA=ok; buvid3=b3');

    // multi_part
    const mpHandlers = {};
    const mpRequests = [];
    const registerMultiPartIpc = loadModuleInVm('ipc/multi_part.js', {
        electron: { ipcMain: { handle: (ch, fn) => { mpHandlers[ch] = fn; } } },
        '../modules/auth': FakeAuth,
        '../modules/wbi': wbiStub,
        '../modules/gaia_vgate': gaiaStub,
        '../modules/multi_part': {
            resolveBvid: async () => 'BV1test12345',
            buildTimeline: (d) => ({ bvid: d.bvid, title: d.title }),
        },
        got: async (url, options) => {
            mpRequests.push({ url, cookie: options.headers.Cookie });
            return { body: { code: 0, data: { title: '分P标题', pages: [] } } };
        },
    });
    registerMultiPartIpc();
    const mpRes = await mpHandlers.resolveMultiPartVideo({}, 'BV1test12345');
    assert.equal(mpRes.success, true);
    assert.equal(mpRes.data.title, '分P标题');
    assert.equal(mpRequests[0].cookie, 'SESSDATA=ok; buvid3=b3');

    // information
    const infoHandlers = {};
    const registerInfoIpc = loadModuleInVm('ipc/information.js', {
        electron: { ipcMain: { handle: (ch, fn) => { infoHandlers[ch] = fn; } } },
        '../modules/auth': FakeAuth,
        '../modules/wbi': wbiStub,
        '../modules/gaia_vgate': gaiaStub,
        got: async (url) => {
            if (url.includes('/x/web-interface/nav')) {
                return { body: { code: 0, data: { isLogin: true, uname: 'UP测试' } } };
            }
            return { body: { code: 0, data: { title: '视频A' } } };
        },
    });
    registerInfoIpc({});
    assert.equal(await infoHandlers.loginStatus(), true);
    const userInfo = await infoHandlers.getUserInfo();
    assert.equal(userInfo.status, true);
    assert.equal(userInfo.data.uname, 'UP测试');
    const videoInfo = await infoHandlers.getVideoInfo({}, 'BV1test12345');
    assert.equal(videoInfo.success, true);
    assert.equal(videoInfo.data.title, '视频A');
    const out = await infoHandlers.logout();
    assert.equal(out.success, true);
    assert.equal(remoteLogoutCalls, 1);
    assert.equal(localLogoutCalls, 1);
    assert.equal(await infoHandlers.loginStatus(), false);
    assert.ok(buvidCalls >= 4);
});

test('modules/wbi & modules/download_without_progress: 正确携带 Auth Cookie', async (t) => {
    const dir = makeTempDir(t, 'bili-mod-base-');
    class FakeAuth {
        getConstructedCookie() { return 'SESSDATA=wbi_cookie'; }
    }

    // wbi
    const fetchCalls = [];
    const wbi = loadModuleInVm('modules/wbi.js', {
        './auth': FakeAuth,
    }, {
        fetch: async (url, init) => {
            fetchCalls.push({ url, headers: init.headers });
            return {
                ok: true,
                json: async () => ({
                    code: 0,
                    data: {
                        isLogin: true,
                        mid: 42,
                        wbi_img: {
                            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                        },
                    },
                }),
            };
        },
    });
    const keys = await wbi.getWbiKeys();
    assert.equal(keys.img_key, '7cd084941338484aae1ad9425b84077c');
    assert.equal(keys.sub_key, '4932caff0ff746eab6f01bf08b70ac45');
    assert.equal(keys.isLogin, true);
    assert.equal(keys.mid, 42);
    assert.equal(fetchCalls[0].headers.Cookie, 'SESSDATA=wbi_cookie');

    // download_without_progress
    const streamCalls = [];
    const downloadFile = loadModuleInVm('modules/download_without_progress.js', {
        '../modules/auth': FakeAuth,
        './auth': FakeAuth,
        got: {
            stream(url, options) {
                streamCalls.push({ url, headers: options.headers });
                const pt = new PassThrough();
                queueMicrotask(() => {
                    pt.emit('response', { headers: {} });
                    pt.end('hello-world');
                });
                return pt;
            },
        },
    });
    const out1 = path.join(dir, 'with-cred.txt');
    const out2 = path.join(dir, 'no-cred.txt');
    await downloadFile('https://api.bilibili.com/x/v1/dm/list.so?oid=1', out1, true);
    await downloadFile('https://i0.hdslb.com/pic.jpg', out2, false);
    assert.equal(fs.readFileSync(out1, 'utf8'), 'hello-world');
    assert.equal(streamCalls[0].headers.Cookie, 'SESSDATA=wbi_cookie');
    assert.equal('Cookie' in streamCalls[1].headers, false);
});

test('ipc/merge: 读取 Setting 中的输出格式与非标音频开关', async (t) => {
    const dir = makeTempDir(t, 'bili-merge-base-');
    const logs = [];
    let doneCount = 0;
    const listeners = {};
    const registerMergeIpc = loadModuleInVm('ipc/merge/merge.js', {
        electron: {
            ipcMain: {
                handle() {},
                on(ch, fn) { listeners[ch] = fn; },
            },
            dialog: {},
            BrowserWindow: {},
        },
        '../../modules/config_setting': class {
            getOutputFormat() { return 'mp4'; }
            getMp4AllowNonStandardAudio() { return false; }
        },
        '../../modules/js-media/media': {
            mergeBiliM4sToFile: async () => {},
            probeAudioCodec: async () => 'aac',
        },
    });
    registerMergeIpc();
    await listeners['start-merge']({
        sender: {
            send(ch, payload) {
                if (ch === 'log') logs.push(payload);
                if (ch === 'merge-done') doneCount += 1;
            },
        },
    }, {
        inputDir: dir,
        outputDir: path.join(dir, 'out'),
    });
    assert.equal(doneCount, 1);
    assert.ok(logs.some(line => line.includes('输出格式: MP4（遇到 FLAC / 杜比全景声将改用 MKV）')));
});

test('ipc/preview & modules/danmu_protobuf: 正确使用 Auth 与 Setting', async () => {
    // ipc/preview getPreviewDanmu
    const previewHandlers = {};
    const previewStreamCalls = [];
    const registerPreviewIpc = loadModuleInVm('ipc/preview.js', {
        electron: {
            ipcMain: { handle: (ch, fn) => { previewHandlers[ch] = fn; } },
            BrowserWindow: class {},
            app: { on() {} },
        },
        '../modules/auth': class {
            async ensureBuvidCredentials() {}
            getConstructedCookie() { return 'SESSDATA=preview_cookie'; }
        },
        '../modules/config_setting': class {
            load() {}
            getPlayCdnHost() { return ''; }
            getPreviewMultiThreadEnabled() { return true; }
        },
        '../modules/wbi': {
            getWbiKeys: async () => ({ img_key: 'i', sub_key: 's' }),
            encWbi: () => 'q=1',
        },
        '../modules/gaia_vgate': {
            requestWithVVoucher: async (send) => send(null),
            withGaiaVtoken: (p) => p,
            withGaiaCookie: (c) => c,
        },
        got: {
            stream(url, options) {
                previewStreamCalls.push({ url, headers: options.headers });
                const pt = new PassThrough();
                queueMicrotask(() => {
                    pt.emit('response', { headers: {} });
                    pt.end('<i><d p="1,1,25,16777215,1,0,0,1">preview</d></i>');
                });
                return pt;
            },
        },
    });
    registerPreviewIpc({});
    const previewRes = await previewHandlers.getPreviewDanmu({}, { cid: 999 });
    assert.equal(previewRes.success, true);
    assert.ok(previewRes.data.includes('preview'));
    assert.equal(previewStreamCalls[0].headers.Cookie, 'SESSDATA=preview_cookie');

    // modules/danmu_protobuf
    const pbCalls = [];
    const danmuPb = loadModuleInVm('modules/danmu_protobuf.js', {
        './auth': class {
            getConstructedCookie() { return 'SESSDATA=pb_cookie'; }
        },
        './wbi': {
            getWbiKeys: async () => ({ img_key: 'i', sub_key: 's' }),
            encWbi: () => 'oid=999&segment_index=1&type=1',
        },
        protobufjs: {
            load: async () => ({
                lookupType: () => ({
                    decode: () => ({ elems: [{ progress: 1500, content: 'a<b' }] }),
                    toObject: (m) => m,
                }),
            }),
        },
        got: async (url, options) => {
            pbCalls.push({ url, headers: options.headers });
            return { body: Buffer.from([1, 2, 3]) };
        },
    });
    const xml = await danmuPb.constructXMLDanmaku(999, 100);
    assert.ok(xml.includes('a&lt;b'));
    assert.equal(pbCalls[0].headers.Cookie, 'SESSDATA=pb_cookie');
});

test('AppContext: 无 Electron 环境下直接实例化 Setting/Auth/AppContext，且不触发顶层副作用', async (t) => {
    const userDataDir = makeTempDir(t, 'bili-appctx-');
    const downloadsDir = path.join(userDataDir, 'Downloads');
    const safeStorage = {
        encryptString: (value) => Buffer.from(String(value), 'utf8'),
        decryptString: (value) => Buffer.from(value).toString('utf8'),
    };

    // 直接通过真实 require 加载核心模块，不应在加载期触发 electron 依赖
    const Setting = require('../modules/config_setting');
    const Auth = require('../modules/auth');
    const { createAppContext } = require('../modules/app_context');

    const ctx = createAppContext({
        userDataDir,
        defaultDownloadPath: downloadsDir,
        safeStorage,
    });

    assert.ok(ctx.setting instanceof Setting);
    assert.ok(ctx.auth instanceof Auth);
    assert.equal(ctx.setting.getDownloadPath(), downloadsDir);
    assert.equal(ctx.auth.loadLoginStatus(), false);

    // 通过 AppContext 注入到多个 IPC 模块时，共享同一份 setting / auth / gaia 实例
    const handlers = {};
    const electronStub = {
        ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on() {} },
        BrowserWindow: { fromWebContents: () => null },
        dialog: {},
        app: { on() {} },
        shell: {},
        nativeTheme: { on() {} },
    };

    const registerSettingIpc = loadModuleInVm('ipc/setting.js', {
        electron: electronStub,
        '../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../modules/theme': { applyThemePreference() {} },
        '../modules/cdn_source': require('../modules/cdn_source'),
    });
    const registerCoverIpc = loadModuleInVm('ipc/cover.js', {
        electron: electronStub,
        '../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../modules/download_without_progress': () => { throw new Error('不应绕过注入的 downloadFile'); },
    });
    const registerInfoIpc = loadModuleInVm('ipc/information.js', {
        electron: electronStub,
        '../modules/auth': class { constructor() { throw new Error('不应重复实例化 Auth'); } },
        '../modules/wbi': { getWbiKeys() { throw new Error('不应绕过注入的 wbi'); } },
        '../modules/gaia_vgate': { requestWithVVoucher() { throw new Error('不应绕过注入的 gaia'); } },
    });
    const registerLibraryIpc = loadModuleInVm('ipc/bilibili_library.js', {
        electron: electronStub,
        '../modules/auth': class { constructor() { throw new Error('不应重复实例化 Auth'); } },
        '../modules/wbi': {},
        '../modules/gaia_vgate': {},
    });
    const registerMultiPartIpc = loadModuleInVm('ipc/multi_part.js', {
        electron: electronStub,
        '../modules/auth': class { constructor() { throw new Error('不应重复实例化 Auth'); } },
        '../modules/wbi': {},
        '../modules/gaia_vgate': {},
    });
    const registerDanmuIpc = loadModuleInVm('ipc/danmu.js', {
        electron: electronStub,
        '../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../modules/download_without_progress': () => { throw new Error('不应绕过注入的 downloadFile'); },
        '../modules/danmu_protobuf': { constructXMLDanmaku() { throw new Error('不应绕过注入的 danmuProtobuf'); } },
    });
    const registerDownloadIpc = loadModuleInVm('ipc/download.js', {
        electron: electronStub,
        '../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../modules/auth': class { constructor() { throw new Error('不应重复实例化 Auth'); } },
        '../modules/wbi': {},
        '../modules/gaia_vgate': {},
    });
    const registerPreviewIpc = loadModuleInVm('ipc/preview.js', {
        electron: electronStub,
        '../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../modules/auth': class { constructor() { throw new Error('不应重复实例化 Auth'); } },
        '../modules/wbi': {},
        '../modules/gaia_vgate': {},
    });
    const registerMergeIpc = loadModuleInVm('ipc/merge/merge.js', {
        electron: electronStub,
        '../../modules/config_setting': class { constructor() { throw new Error('不应重复实例化 Setting'); } },
        '../../modules/js-media/media': { mergeBiliM4sToFile: async () => {}, probeAudioCodec: async () => 'aac' },
    });

    const coverWritten = [];
    const customCtx = {
        ...ctx,
        downloadFile: async (url, out) => { coverWritten.push({ url, out }); },
    };

    registerSettingIpc({}, customCtx);
    registerCoverIpc({ webContents: { send() {} } }, customCtx);
    registerInfoIpc({}, customCtx);
    registerLibraryIpc(customCtx);
    registerMultiPartIpc(customCtx);
    registerDanmuIpc({ webContents: { send() {} } }, customCtx);
    registerDownloadIpc({ isDestroyed: () => false, webContents: { send() {} } }, customCtx);
    registerPreviewIpc({}, customCtx);
    registerMergeIpc(customCtx);

    // 通过 setting IPC 修改下载目录，cover IPC 立即读取到同一份 setting 的变更
    const nextDir = path.join(userDataDir, 'SharedDownloads');
    await handlers.setDownloadPath({}, nextDir);
    await handlers.downloadCover({}, { url: 'https://i0.hdslb.com/a.jpg', title: '共享测试' });
    assert.equal(coverWritten.length, 1);
    assert.equal(coverWritten[0].out, path.join(nextDir, '共享测试.jpg'));

    // 通过 ctx.auth 更新登录态，information 和 bilibili_library IPC 立即同步感知
    assert.equal(await handlers.loginStatus(), false);
    assert.equal((await handlers.getWatchHistory()).code, -101);
    ctx.auth.updateLoginInfo('S1', 'J1', '9527', 'M1', 'R1');
    assert.equal(await handlers.loginStatus(), true);
});

test('BiliApiClient: WBI + Gaia 重试重签、got/fetch 双传输、合集分页去重与 AppContext 共享实例', async () => {
    const { BiliApiClient } = require('../modules/bili_api');
    const { createAppContext } = require('../modules/app_context');
    const { createGaiaVgate } = require('../modules/gaia_vgate');

    let buvidCalls = 0;
    let wbiCalls = 0;
    const gotRequests = [];
    const fetchRequests = [];
    const authStub = {
        async ensureBuvidCredentials() { buvidCalls += 1; },
        getConstructedCookie() { return 'SESSDATA=s1; buvid3=b3'; },
        loadLoginStatus() { return true; },
        load() { return { bili_jct: 'csrf1' }; },
        updateLoginInfo() {},
        async updateTicket() {},
    };
    const wbiStub = {
        async getWbiKeys() { wbiCalls += 1; return { img_key: 'img', sub_key: 'sub' }; },
        encWbi(params) { return new URLSearchParams(params).toString(); },
    };
    // 模拟一次 Gaia -352 重试，验证 URL 参数与 Cookie 都带上了 grisk_id
    const gaiaStub = {
        withGaiaVtoken: (params, token) => (token ? { ...params, gaia_vtoken: token } : params),
        withGaiaUrl: (url, token) => {
            if (!token) return url;
            const parsed = new URL(url);
            parsed.searchParams.set('gaia_vtoken', token);
            return parsed.toString();
        },
        withGaiaCookie: (cookie, token) => (token ? `${cookie}; x-bili-gaia-vtoken=${token}` : cookie),
        async requestWithVVoucher(send) {
            const first = await send(null);
            if (first?.body?.code === -352) {
                return send('grisk_token_99');
            }
            return first;
        },
    };

    let viewAttempt = 0;
    const gotStub = async (url, options) => {
        gotRequests.push({ url, headers: options.headers });
        if (url.includes('/x/web-interface/wbi/view')) {
            viewAttempt += 1;
            if (viewAttempt === 1) return { body: { code: -352, data: { v_voucher: 'voucher_1' } }, headers: {} };
            return { body: { code: 0, data: { bvid: 'BV1abc', title: '测试视频' } }, headers: {} };
        }
        if (url.includes('/seasons_archives_list')) {
            const pageNum = Number(new URL(url).searchParams.get('page_num'));
            if (pageNum === 1) {
                return {
                    body: {
                        code: 0,
                        data: {
                            page: { total: 35 },
                            archives: [{ bvid: 'BV1', aid: 1 }, { bvid: 'BV2', aid: 2 }],
                            aids: [1, 2],
                        },
                    },
                    headers: {},
                };
            }
            return {
                body: {
                    code: 0,
                    data: {
                        page: { total: 35 },
                        archives: [{ bvid: 'BV2', aid: 2 }, { bvid: 'BV3', aid: 3 }],
                        aids: [2, 3],
                    },
                },
                headers: {},
            };
        }
        if (url.includes('/x/web-interface/history/cursor')) {
            return { body: { code: 0, data: { list: [] } }, headers: {} };
        }
        return { body: { code: 0, data: {} }, headers: {} };
    };

    const fetchStub = async (url, init) => {
        fetchRequests.push({ url: String(url), headers: init.headers, signal: init.signal });
        return {
            ok: true,
            headers: {},
            json: async () => ({ code: 0, data: { dash: { video: [], audio: [] } } }),
        };
    };

    const api = new BiliApiClient({
        auth: authStub,
        wbi: wbiStub,
        gaia: gaiaStub,
        got: gotStub,
        fetchFn: fetchStub,
    });

    // 1. getVideoInfo 遇 -352 自动带 gaia_vtoken 重签与重试
    const infoRes = await api.getVideoInfo('BV1abc');
    assert.equal(infoRes.success, true);
    assert.equal(infoRes.data.title, '测试视频');
    assert.equal(gotRequests.length, 2);
    assert.match(gotRequests[1].url, /gaia_vtoken=grisk_token_99/);
    assert.match(gotRequests[1].headers.Cookie, /x-bili-gaia-vtoken=grisk_token_99/);
    assert.equal(gotRequests[1].headers.Referer, 'https://www.bilibili.com/video/BV1abc/');

    // 2. getPlayUrl(fetch 模式 + ensureBuvid: false) 与下载链路行为一致
    const buvidBefore = buvidCalls;
    const ac = new AbortController();
    const playRes = await api.getPlayUrl('BV1abc', 777, {
        ensureBuvid: false,
        includeWebLocation: false,
        signal: ac.signal,
        transport: 'fetch',
    });
    assert.equal(playRes.ok, true);
    assert.equal(buvidCalls, buvidBefore);
    assert.equal(fetchRequests.length, 1);
    assert.equal(fetchRequests[0].signal, ac.signal);
    assert.equal(fetchRequests[0].url.includes('web_location='), false);

    // 3. searchCollection 分页拉取、去重且整次搜索仅取一次 wbiKeys
    const wbiBeforeCollection = wbiCalls;
    const colRes = await api.searchCollection(100, 200, 35);
    assert.equal(colRes.success, true);
    assert.deepEqual(colRes.data.archives.map(a => a.bvid), ['BV1', 'BV2', 'BV3']);
    assert.deepEqual(colRes.data.aids, [1, 2, 3]);
    assert.equal(wbiCalls - wbiBeforeCollection, 1);

    // 4. AppContext 创建并共享同一个 biliApi 实例给 DownloadManager
    const ctx = createAppContext({
        setting: { load() {}, getDownloadPath: () => '/tmp' },
        auth: authStub,
        wbi: wbiStub,
        gaia: createGaiaVgate({ auth: authStub }),
    });
    assert.ok(ctx.biliApi instanceof BiliApiClient);
    assert.equal(ctx.downloadManager.biliApi, ctx.biliApi);
});

test('SidecarDownloader: 弹幕（传统/Protobuf/ASS 转换）、封面、字幕与 AppContext 共享实例', async (t) => {
    const dir = makeTempDir(t, 'bili-sidecar-');
    const Setting = require('../modules/config_setting');
    const { SidecarDownloader } = require('../modules/sidecar_downloader');
    const { createAppContext } = require('../modules/app_context');

    const setting = new Setting({ userDataDir: dir, defaultDownloadPath: path.join(dir, 'dl') });
    setting.load();
    setting.updateDanmuDownloadMethod('protobuf');
    setting.updateDanmakuSettings({
        convertToAss: true,
        convertStandalone: false,
        keepXml: true,
        assOptions: { blockRegex: '剧透' },
    });
    setting.updateSubtitleSettings({ format: 'srt', appendLanguage: true });

    const receivedRegex = [];
    const progressEvents = [];
    const downloader = new SidecarDownloader({
        setting,
        downloadFile: async (url, out, cred) => {
            fs.writeFileSync(out, `downloaded:${url}:cred=${cred}`, 'utf8');
        },
        danmuProtobuf: {
            constructXMLDanmaku: async (cid, duration) => `<i><d p="1,1,25,16777215,1,0,0,1">${cid}-${duration}</d></i>`,
        },
        convertXmlToAss: (xml, opts) => {
            receivedRegex.push(opts.blockRegex);
            return { assContent: `[Script Info]\n;${xml}` };
        },
        fetchFn: async (url) => ({
            ok: true,
            json: async () => ({
                body: [{ from: 0, to: 1.5, content: `sub:${url.protocol}` }],
            }),
        }),
    });

    // 1. Protobuf 弹幕（任务模式开启 ASS 转换并保留 XML，恢复 RegExp）
    const dmRes = await downloader.downloadDanmu(
        { cid: 888, title: '弹幕:A', duration: 120, standalone: false },
        { onProgress: (evt) => progressEvents.push(evt) }
    );
    assert.equal(dmRes.success, true);
    assert.equal(fs.existsSync(dmRes.xmlPath), true);
    assert.equal(fs.existsSync(dmRes.assPath), true);
    assert.ok(receivedRegex[0] instanceof RegExp);
    assert.equal(receivedRegex[0].source, '剧透');
    assert.deepEqual(progressEvents.map(e => e.status), ['info', 'success']);

    // 2. 独立下载弹幕（convertStandalone=false 不转 ASS）+ forceProtobuf 不发 info
    progressEvents.length = 0;
    const standaloneRes = await downloader.downloadDanmu(
        { cid: 889, title: '弹幕独立', duration: 60, standalone: true },
        { onProgress: (evt) => progressEvents.push(evt) }
    );
    assert.equal(standaloneRes.success, true);
    assert.equal(standaloneRes.assPath, null);
    assert.deepEqual(progressEvents.map(e => e.status), ['info', 'success']);

    progressEvents.length = 0;
    const forceRes = await downloader.downloadDanmu(
        { cid: 890, title: '强PB', duration: 60 },
        { onProgress: (evt) => progressEvents.push(evt), forceProtobuf: true }
    );
    assert.equal(forceRes.success, true);
    assert.deepEqual(progressEvents.map(e => e.status), ['success']);

    // 3. 封面支持自定义 destDir 且不带 Cookie（cred=false）
    const customDest = path.join(dir, 'custom-cover');
    const coverEvents = [];
    const coverRes = await downloader.downloadCover(
        { url: 'https://i0.hdslb.com/abc.png', title: '封面A', destDir: customDest },
        { onProgress: (evt) => coverEvents.push(evt) }
    );
    assert.equal(coverRes.success, true);
    assert.equal(coverRes.filePath, path.join(customDest, '封面A.png'));
    assert.match(fs.readFileSync(coverRes.filePath, 'utf8'), /cred=false/);
    assert.equal(coverEvents[0].status, 'success');

    // 4. 字幕 // 协议归一化、appendLanguage 文件名与非法协议拒绝
    const subOk = await downloader.downloadSubtitle({
        subtitleUrl: '//aisubtitle.hdslb.com/test.json',
        language: 'zh-CN',
        title: '字幕A',
        destDir: customDest,
    });
    assert.equal(subOk.success, true);
    assert.equal(path.basename(subOk.filePath), '字幕A_zh-CN.srt');
    const subBad = await downloader.downloadSubtitle({
        subtitleUrl: 'file:///etc/passwd',
        title: '非法',
    });
    assert.equal(subBad.success, false);
    assert.match(subBad.message, /协议无效/);

    // 5. AppContext 共享同一个 sidecarDownloader 给 DownloadManager
    const ctx = createAppContext({
        userDataDir: dir,
        defaultDownloadPath: path.join(dir, 'dl'),
        safeStorage: {
            encryptString: (v) => Buffer.from(String(v)),
            decryptString: (v) => Buffer.from(v).toString(),
        },
    });
    assert.ok(ctx.sidecarDownloader instanceof SidecarDownloader);
    assert.equal(ctx.downloadManager.sidecarDownloader, ctx.sidecarDownloader);
});
