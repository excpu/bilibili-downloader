const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const Setting = require('../modules/config_setting');
const { DownloadManager } = require('../modules/download_manager');
const { LocalMcpServer } = require('../modules/mcp_server');
const {
    validateMcpPort,
    checkSystemSensitiveDir,
    validateAllowedDirCandidate,
    validateDestinationDir,
} = require('../modules/mcp_path_guard');

const root = path.join(__dirname, '..');

// 测试在 os.tmpdir() 下创建临时目录；Windows 上 os.tmpdir() 位于 AppData\Local\Temp，
// 真实运行时会被敏感目录守卫拦截，因此测试沙箱中将模拟的 homeDir / AppData 指向隔离路径。
const TEST_GUARD_ENV = process.platform === 'win32'
    ? {
        homeDir: 'C:\\__test_home__',
        env: {
            SystemDrive: 'C:',
            WINDIR: 'C:\\Windows',
            ProgramFiles: 'C:\\Program Files',
            'ProgramFiles(x86)': 'C:\\Program Files (x86)',
            ProgramData: 'C:\\ProgramData',
            APPDATA: 'C:\\__test_home__\\AppData\\Roaming',
            LOCALAPPDATA: 'C:\\__test_home__\\AppData\\Local',
        },
    }
    : {
        homeDir: '/__test_home__',
        env: {},
    };

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

async function getFreePort() {
    const probe = net.createServer();
    await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = probe.address().port;
    await new Promise(resolve => probe.close(resolve));
    return port;
}

function httpRequest({ port, method = 'POST', pathname = '/mcp', headers = {}, body = null }) {
    return new Promise((resolve, reject) => {
        const rawBody = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: pathname,
            method,
            headers: {
                ...(rawBody !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) } : {}),
                ...headers,
            },
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = text ? JSON.parse(text) : null; } catch {}
                resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (rawBody !== null) req.write(rawBody);
        req.end();
    });
}

test('mcp_path_guard: 永久拦截 Windows/POSIX 系统敏感目录，严格执行白名单与越界检查', (t) => {
    const baseDir = makeTempDir(t, 'bili-mcp-guard-');
    const allowedA = path.join(baseDir, 'videos');
    const allowedSub = path.join(allowedA, 'anime');
    const outsideDir = path.join(baseDir, 'other');
    const userDataDir = path.join(baseDir, 'userdata');
    const appDir = path.join(baseDir, 'app');
    fs.mkdirSync(allowedSub, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    // 端口校验
    assert.equal(validateMcpPort(18391), 18391);
    assert.throws(() => validateMcpPort(80), /1024/);
    assert.throws(() => validateMcpPort(70000), /1024/);

    // Windows 系统敏感目录（跨平台模拟测试）
    const winOpts = {
        platform: 'win32',
        skipRealpath: true,
        homeDir: 'C:\\Users\\alice',
        env: {
            SystemDrive: 'C:',
            WINDIR: 'C:\\Windows',
            ProgramFiles: 'C:\\Program Files',
            'ProgramFiles(x86)': 'C:\\Program Files (x86)',
            ProgramData: 'C:\\ProgramData',
            APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
            LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
        },
        userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\bilibili-downloader',
        appDir: 'D:\\Apps\\bilibili-downloader',
    };
    for (const bad of [
        'C:\\',
        'D:\\',
        'C:\\Windows',
        'C:\\Windows\\System32\\drivers',
        'c:\\windows\\temp',
        'C:\\Program Files\\MyApp',
        'C:\\Program Files (x86)\\Test',
        'C:\\ProgramData\\Secret',
        'C:\\Users\\alice\\AppData\\Roaming\\foo',
        'C:\\Users\\alice\\AppData\\Local\\Temp',
        'C:\\Users\\alice\\.ssh',
        'C:\\Users\\alice\\.aws\\credentials',
        'C:\\$Recycle.Bin',
        'C:\\Users',
        'D:\\Apps\\bilibili-downloader\\modules',
        'relative\\path',
    ]) {
        assert.equal(checkSystemSensitiveDir(bad, winOpts).blocked, true, `应拦截 Windows 路径: ${bad}`);
    }
    assert.equal(checkSystemSensitiveDir('D:\\Media\\Bilibili', winOpts).blocked, false);

    // POSIX 系统敏感目录（跨平台模拟测试）
    const posixOpts = {
        platform: 'linux',
        skipRealpath: true,
        homeDir: '/home/alice',
        env: {},
        userDataDir: '/home/alice/.config/bilibili-downloader',
        appDir: '/opt/bilibili-downloader',
    };
    for (const bad of ['/', '/etc', '/etc/nginx', '/System', '/usr/bin', '/var/log', '/home', '/home/alice/.ssh', '/Volumes']) {
        assert.equal(checkSystemSensitiveDir(bad, posixOpts).blocked, true, `应拦截 POSIX 路径: ${bad}`);
    }
    assert.equal(checkSystemSensitiveDir('/home/alice/Videos', posixOpts).blocked, false);

    // 白名单校验：未配置目录、不在白名单、路径穿越、手改塞入敏感目录全部拦截
    const guardOpts = { userDataDir, appDir, ...TEST_GUARD_ENV };
    assert.equal(validateDestinationDir(allowedA, [], guardOpts).ok, false);
    assert.equal(validateDestinationDir(outsideDir, [allowedA], guardOpts).ok, false);
    assert.equal(validateDestinationDir(path.join(allowedA, '..', 'other'), [allowedA], guardOpts).ok, false);
    assert.equal(validateDestinationDir(userDataDir, [userDataDir, allowedA], guardOpts).ok, false);
    assert.equal(validateDestinationDir(appDir, [appDir, allowedA], guardOpts).ok, false);
    assert.equal(validateAllowedDirCandidate(userDataDir, guardOpts).ok, false);

    // 白名单自身及其子目录（含尚未创建的子目录）允许通过
    const okRoot = validateDestinationDir(allowedA, [allowedA], guardOpts);
    assert.equal(okRoot.ok, true);
    assert.equal(okRoot.resolvedDir, path.resolve(allowedA));

    const okNested = validateDestinationDir(path.join(allowedSub, 'ep1'), [allowedA], guardOpts);
    assert.equal(okNested.ok, true);
    assert.equal(okNested.resolvedDir, path.resolve(path.join(allowedSub, 'ep1')));
});

test('LocalMcpServer: 原生 HTTP MCP 协议、4 个工具端到端调用、参数校验与进度追踪', async (t) => {
    const dir = makeTempDir(t, 'bili-mcp-e2e-');
    const userDataDir = path.join(dir, 'userData');
    const allowedDir = path.join(dir, 'allowed-videos');
    const forbiddenDir = path.join(dir, 'forbidden-videos');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(forbiddenDir, { recursive: true });

    const setting = new Setting({
        userDataDir,
        defaultDownloadPath: path.join(dir, 'default-dl'),
        pathGuardOptions: TEST_GUARD_ENV,
    });
    setting.load();
    setting.updateMcpSettings({ allowedDirs: [allowedDir] });

    let releaseDownload;
    let downloadStartedResolve;
    const downloadStarted = new Promise(resolve => { downloadStartedResolve = resolve; });
    const receivedTasks = [];

    const downloadManager = new DownloadManager({
        setting,
        auth: { getConstructedCookie: () => '' },
        wbi: { getWbiKeys: async () => ({ img_key: '', sub_key: '' }), encWbi: () => '' },
        gaia: { requestWithVVoucher: async (fn) => fn(null), withGaiaVtoken: (p) => p, withGaiaCookie: (c) => c },
        downloadSubtitle: async () => ({ success: true }),
        downloadDanmu: async () => {},
        downloadCover: async () => {},
        userDataDir,
        runDownloadTarget: async (task) => {
            receivedTasks.push(task);
            const record = downloadManager.tasks.get(task.uid);
            if (record) {
                record.status = 'downloading';
                record.statusText = '下载视频中';
                record.stage = 'video';
                record.progress = 55.5;
                record.speed = '8.50';
                record.downloadedBytes = 5500000;
                record.totalBytes = 10000000;
            }
            downloadStartedResolve();
            await new Promise(resolve => { releaseDownload = resolve; });
            return { success: true, filePath: path.join(task.destDir, `${task.title}.mp4`) };
        },
    });
    downloadManager.cleanupDownload = async () => ({ success: true });

    const addedEvents = [];
    downloadManager.on('task-added', (task) => addedEvents.push(task));

    const biliApi = {
        getVideoInfo: async (bvid) => ({
            success: true,
            data: {
                bvid,
                cid: 10001,
                title: '测试视频标题',
                duration: 240,
                pic: 'https://i0.hdslb.com/cover.jpg',
                owner: { name: '测试UP主' },
                pages: [
                    { page: 1, cid: 10001, part: '第一集', duration: 240 },
                    { page: 2, cid: 10002, part: '第二集', duration: 180 },
                ],
            },
        }),
        getVideoStreams: async () => ({
            success: true,
            data: {
                dash: {
                    video: [
                        { id: 120, codecs: 'hev1.1.6.L150.90', width: 3840, height: 2160, frameRate: '60', bandwidth: 12000000 },
                        { id: 80, codecs: 'avc1.640032', width: 1920, height: 1080, frameRate: '30', bandwidth: 4000000 },
                    ],
                    audio: [
                        { id: 30280, codecs: 'mp4a.40.2', bandwidth: 192000 },
                    ],
                    flac: { audio: { id: 30251, codecs: 'fLaC', bandwidth: 1400000 } },
                    dolby: { audio: [{ id: 30250, codecs: 'ec-3', bandwidth: 384000 }] },
                },
            },
        }),
    };

    const port = await getFreePort();
    const mcpServer = new LocalMcpServer({
        setting,
        biliApi,
        downloadManager,
        resolveBvid: async (input) => {
            const m = String(input).match(/BV[0-9A-Za-z]+/i);
            if (!m) throw new Error('无效 BV 号');
            return m[0];
        },
        port,
        userDataDir,
    });

    await mcpServer.start(port);
    try {

    // 1. /health 与非本地 Origin 拦截、HTTP 方法与错误码检查
    const health = await httpRequest({ port, method: 'GET', pathname: '/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.json.running, true);
    assert.equal(health.json.endpoint, `http://127.0.0.1:${port}/mcp`);

    const evilOrigin = await httpRequest({
        port,
        headers: { Origin: 'https://evil.example' },
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(evilOrigin.statusCode, 403);

    const badJson = await httpRequest({ port, body: '{broken' });
    assert.equal(badJson.statusCode, 400);
    assert.equal(badJson.json.error.code, -32700);

    // 2. initialize + notifications/initialized + tools/list
    const initRes = await httpRequest({
        port,
        body: {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        },
    });
    assert.equal(initRes.statusCode, 200);
    assert.equal(initRes.json.result.protocolVersion, '2025-03-26');
    assert.equal(initRes.json.result.serverInfo.name, 'bilibili-downloader');
    assert.ok(initRes.headers['mcp-session-id']);

    const notifRes = await httpRequest({
        port,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    assert.equal(notifRes.statusCode, 202);

    const listRes = await httpRequest({
        port,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    assert.deepEqual(
        listRes.json.result.tools.map(tool => tool.name),
        ['query_video', 'create_download_task', 'get_download_progress', 'get_task_progress']
    );

    const callTool = async (id, name, args = {}) => {
        const res = await httpRequest({
            port,
            body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
        });
        assert.equal(res.statusCode, 200);
        return res.json.result;
    };

    // 3. query_video 返回视频名、UP主、全部暴露给用户的清晰度/音质和白名单目录
    const qBad = await callTool(3, 'query_video', {});
    assert.equal(qBad.isError, true);
    assert.match(qBad.structuredContent.error, /urlOrBvid/);

    const qOk = await callTool(4, 'query_video', { urlOrBvid: 'https://www.bilibili.com/video/BV1xx411c7mD' });
    assert.equal(qOk.isError, false);
    assert.equal(qOk.structuredContent.title, '测试视频标题');
    assert.equal(qOk.structuredContent.owner, '测试UP主');
    assert.equal(qOk.structuredContent.pages.length, 2);
    assert.deepEqual(qOk.structuredContent.videoQualities.map(v => v.videoQualityId), [120, 80, -1]);
    assert.deepEqual(qOk.structuredContent.audioQualities.map(a => a.audioQualityId), [30280, 30251, 30250]);
    assert.deepEqual(qOk.structuredContent.allowedDirs, [path.resolve(allowedDir)]);

    // 4. create_download_task 缺少必填参数明确报错原因
    const missingRes = await callTool(5, 'create_download_task', { bvid: 'BV1xx411c7mD' });
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.structuredContent.error, /videoQualityId/);
    assert.match(missingRes.structuredContent.error, /audioQualityId/);
    assert.match(missingRes.structuredContent.error, /destDir/);

    // 5. create_download_task 拒绝非白名单目录与系统敏感目录
    const outOfWhitelist = await callTool(6, 'create_download_task', {
        bvid: 'BV1xx411c7mD',
        videoQualityId: 80,
        audioQualityId: 30280,
        destDir: forbiddenDir,
    });
    assert.equal(outOfWhitelist.isError, true);
    assert.match(outOfWhitelist.structuredContent.error, /白名单/);

    const sysDir = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/etc';
    const sysBlocked = await callTool(7, 'create_download_task', {
        bvid: 'BV1xx411c7mD',
        videoQualityId: 80,
        audioQualityId: 30280,
        destDir: sysDir,
    });
    assert.equal(sysBlocked.isError, true);
    assert.match(sysBlocked.structuredContent.error, /系统敏感目录/);

    // 6. 合法创建任务 -> 自动触发 task-added（同步前端）+ 下载中查询总体与单任务进度
    const targetSubDir = path.join(allowedDir, 'sub');
    const created = await callTool(8, 'create_download_task', {
        bvid: 'BV1xx411c7mD',
        videoQualityId: 80,
        videoCodec: 'avc1',
        audioQualityId: 30280,
        destDir: targetSubDir,
        page: 2,
    });
    assert.equal(created.isError, false);
    const uid = created.structuredContent.uid;
    assert.equal(created.structuredContent.cid, 10002);
    assert.equal(created.structuredContent.title, 'P2 - 测试视频标题 - 第二集');
    assert.equal(addedEvents.length, 1);
    assert.equal(addedEvents[0].uid, uid);

    await downloadStarted;
    assert.equal(receivedTasks[0].destDir, path.resolve(targetSubDir));

    const allMid = await callTool(9, 'get_download_progress', {});
    assert.equal(allMid.isError, false);
    assert.equal(allMid.structuredContent.summary.active, 1);
    assert.equal(allMid.structuredContent.tasks[0].progress, 55.5);

    const oneMid = await callTool(10, 'get_task_progress', { uid });
    assert.equal(oneMid.isError, false);
    assert.equal(oneMid.structuredContent.uid, uid);
    assert.equal(oneMid.structuredContent.progress, 55.5);
    assert.equal(oneMid.structuredContent.speed, '8.50');

    // 7. 下载完成后仍可按 uid 查到 completed 状态与最终文件路径
    releaseDownload();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    const oneDone = await callTool(11, 'get_task_progress', { uid });
    assert.equal(oneDone.isError, false);
    assert.equal(oneDone.structuredContent.status, 'completed');
    assert.equal(oneDone.structuredContent.progress, 100);
    assert.equal(oneDone.structuredContent.filePath, path.join(path.resolve(targetSubDir), 'P2 - 测试视频标题 - 第二集.mp4'));

    const allDone = await callTool(12, 'get_download_progress', {});
    assert.equal(allDone.structuredContent.summary.completed, 1);

    // 8. get_task_progress 缺少 uid 或未找到 uid 明确报错
    const noUid = await callTool(13, 'get_task_progress', {});
    assert.equal(noUid.isError, true);
    assert.match(noUid.structuredContent.error, /uid/);

    const missingUid = await callTool(14, 'get_task_progress', { uid: 'not_exist_uid' });
    assert.equal(missingUid.isError, true);
    assert.match(missingUid.structuredContent.error, /未找到/);

    // 9. 端口占用明确提示
    const conflict = new LocalMcpServer({ setting, biliApi, downloadManager, userDataDir });
    await assert.rejects(() => conflict.start(port), /已被其他程序占用/);
    } finally {
        await mcpServer.stop();
    }
});

test('ipc/mcp 与设置页 MCP 选项卡接线校验：白名单增删、端口校验与 DOM ID 完整', async (t) => {
    const dir = makeTempDir(t, 'bili-mcp-ipc-');
    const userDataDir = path.join(dir, 'userData');
    const safeDir = path.join(dir, 'my-downloads');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(safeDir, { recursive: true });

    const setting = new Setting({
        userDataDir,
        defaultDownloadPath: safeDir,
        pathGuardOptions: TEST_GUARD_ENV,
    });
    setting.load();
    const handlers = {};
    const sentEvents = [];
    const filename = path.join(root, 'ipc', 'mcp.js');
    const realRequire = createRequire(filename);
    const sandbox = {
        require(name) {
            if (name === 'electron') {
                return {
                    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
                    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [safeDir] }) },
                    BrowserWindow: { fromWebContents: () => null },
                };
            }
            return realRequire(name);
        },
        module: { exports: {} },
        exports: {},
        console,
        process,
        __dirname: path.dirname(filename),
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    const mcpServer = new LocalMcpServer({ setting, userDataDir });
    sandbox.module.exports(
        { isDestroyed: () => false, webContents: { send: (ch, data) => sentEvents.push({ ch, data }) } },
        { setting, mcpServer }
    );

    // 禁止添加系统敏感目录（如 userDataDir 自身）
    const badDir = await handlers['mcp:addAllowedDir']({ sender: {} }, { dirPath: userDataDir });
    assert.equal(badDir.success, false);
    assert.match(badDir.message, /敏感目录/);

    // 允许通过文件夹弹窗添加合法目录并持久化
    const okAdd = await handlers['mcp:addAllowedDir']({ sender: {} }, {});
    assert.equal(okAdd.success, true);
    assert.deepEqual(okAdd.data.allowedDirs, [path.resolve(safeDir)]);

    // 端口校验与回滚
    const badPort = await handlers['mcp:updateConfig']({}, { port: 80 });
    assert.equal(badPort.success, false);
    assert.equal(setting.getMcpSettings().port, 18391);

    const okConfig = await handlers['mcp:updateConfig']({}, { port: 19450, autoStart: true });
    assert.equal(okConfig.success, true);
    assert.equal(okConfig.data.port, 19450);
    assert.equal(okConfig.data.autoStart, true);

    // 移除白名单目录
    const okRemove = await handlers['mcp:removeAllowedDir']({}, safeDir);
    assert.equal(okRemove.success, true);
    assert.deepEqual(okRemove.data.allowedDirs, []);

    // 验证 web/index.html 与 web/script/setting_web.js 的 MCP 元素 ID 完整匹配
    const indexHtml = fs.readFileSync(path.join(root, 'web', 'index.html'), 'utf8');
    const settingJs = fs.readFileSync(path.join(root, 'web', 'script', 'setting_web.js'), 'utf8');
    const htmlIds = new Set([...indexHtml.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
    for (const match of settingJs.matchAll(/getElementById\('(mcp[^']+)'\)/g)) {
        assert.ok(htmlIds.has(match[1]), `index.html 缺少 MCP 元素 #${match[1]}`);
    }
    assert.ok(htmlIds.has('mcpSettingsTab'));
    assert.ok(htmlIds.has('mcpSettingsTabButton'));
    assert.ok(sentEvents.some(e => e.ch === 'mcp:status'));
});
