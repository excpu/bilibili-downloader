const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const quietConsole = { log() {}, warn() {}, error() {} };

function loadWithMockedGot(relPath, gotMock) {
    const filename = path.join(root, relPath);
    const realRequire = createRequire(filename);
    const sandbox = {
        require(name) {
            if (name === 'got') return gotMock;
            return realRequire(name);
        },
        module: { exports: {} },
        exports: {},
        console: quietConsole,
        process,
        Buffer,
        URL,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
    };
    sandbox.exports = sandbox.module.exports;
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    return sandbox.module.exports;
}

function createFakeStreamResponse(statusCode, headers = {}) {
    const stream = new PassThrough();
    stream.destroy = function (err) {
        if (err) {
            queueMicrotask(() => this.emit('error', err));
        }
        PassThrough.prototype.destroy.call(this);
        return this;
    };
    queueMicrotask(() => {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.headers = headers;
        stream.emit('response', res);
        stream.end();
    });
    return stream;
}

test('stream_download: HTTP 567 立即失败且不重试', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-567-single-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let streamCalls = 0;
    const gotMock = Object.assign(
        async () => { throw new Error('unexpected got() call'); },
        {
            stream() {
                streamCalls += 1;
                return createFakeStreamResponse(567);
            }
        }
    );

    const { downloadFileWithGot } = loadWithMockedGot('modules/stream_download.js', gotMock);
    const dest = path.join(dir, 'video.m4s');

    await assert.rejects(
        () => downloadFileWithGot('https://cdn.example.com/video.m4s', dest, {}, null, 4),
        (err) => {
            assert.equal(err.statusCode, 567);
            assert.match(err.message, /567/);
            return true;
        }
    );
    assert.equal(streamCalls, 1);
});

test('multi_thread_stream_download: 探测阶段返回 HTTP 567 立即失败且不重试', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-567-probe-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let probeCalls = 0;
    const gotMock = Object.assign(
        async () => {
            probeCalls += 1;
            return { statusCode: 567, headers: {} };
        },
        {
            stream() {
                throw new Error('unexpected got.stream() call');
            }
        }
    );

    const { downloadFileWithGotMulti } = loadWithMockedGot('modules/multi_thread_stream_download.js', gotMock);
    const dest = path.join(dir, 'video.m4s');

    await assert.rejects(
        () => downloadFileWithGotMulti('https://cdn.example.com/video.m4s', dest, {}, null, 5, 4),
        (err) => {
            assert.equal(err.statusCode, 567);
            assert.equal(err.unrecoverable, true);
            assert.match(err.message, /567/);
            return true;
        }
    );
    assert.equal(probeCalls, 1);
});

test('multi_thread_stream_download: 单流降级阶段返回 HTTP 567 立即失败且不重试', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-567-single-fallback-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let probeCalls = 0;
    let streamCalls = 0;
    const gotMock = Object.assign(
        async () => {
            probeCalls += 1;
            return { statusCode: 200, headers: { 'content-length': '1024' } };
        },
        {
            stream() {
                streamCalls += 1;
                return createFakeStreamResponse(567);
            }
        }
    );

    const { downloadFileWithGotMulti } = loadWithMockedGot('modules/multi_thread_stream_download.js', gotMock);
    const dest = path.join(dir, 'video.m4s');

    await assert.rejects(
        () => downloadFileWithGotMulti('https://cdn.example.com/video.m4s', dest, {}, null, 5, 4),
        (err) => {
            assert.equal(err.statusCode, 567);
            assert.equal(err.unrecoverable, true);
            assert.match(err.message, /567/);
            return true;
        }
    );
    assert.equal(probeCalls, 1);
    assert.equal(streamCalls, 1);
});

test('multi_thread_stream_download: 多线程分片阶段返回 HTTP 567 立即失败且不重试', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-567-chunk-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    let probeCalls = 0;
    let streamCalls = 0;
    const totalLength = 8 * 1024 * 1024;
    const gotMock = Object.assign(
        async () => {
            probeCalls += 1;
            return { statusCode: 206, headers: { 'content-range': `bytes 0-0/${totalLength}` } };
        },
        {
            stream() {
                streamCalls += 1;
                return createFakeStreamResponse(567);
            }
        }
    );

    const { downloadFileWithGotMulti } = loadWithMockedGot('modules/multi_thread_stream_download.js', gotMock);
    const dest = path.join(dir, 'video.m4s');

    await assert.rejects(
        () => downloadFileWithGotMulti('https://cdn.example.com/video.m4s', dest, {}, null, 5, 2),
        (err) => {
            assert.equal(err.statusCode, 567);
            assert.equal(err.unrecoverable, true);
            assert.match(err.message, /567/);
            return true;
        }
    );
    assert.equal(probeCalls, 1);
    assert.ok(streamCalls >= 1 && streamCalls <= 2);
});

test('ipc/download: CDN 返回 HTTP 567 时不刷新链接并直接返回错误给前端', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-567-ipc-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const filename = path.join(root, 'ipc', 'download.js');
    const realRequire = createRequire(filename);
    const handlers = {};
    let playurlCalls = 0;
    let downloadCalls = 0;

    const sandbox = {
        require(name) {
            if (name === 'electron') return { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } };
            if (name === '../modules/auth') return class { getConstructedCookie() { return ''; } };
            if (name === '../modules/wbi') return {
                getWbiKeys: async () => ({ img_key: '', sub_key: '' }),
                encWbi: () => '',
            };
            if (name === '../modules/config_setting') return class {
                load() {}
                resolveDownloadDir() { return dir; }
                getDownloadEngine() { return 'node-multi'; }
                getNodeResumeEnabled() { return false; }
                getConcurrency() { return 2; }
                getCdnHost() { return ''; }
                resolveOutputFormat() { return 'mp4'; }
            };
            if (name === '../modules/multi_thread_stream_download') {
                return {
                    downloadFileWithGotMulti: async () => {
                        downloadCalls += 1;
                        const err = new Error('下载失败：HTTP 567（触发风控，已停止重试）');
                        err.statusCode = 567;
                        err.unrecoverable = true;
                        throw err;
                    }
                };
            }
            return realRequire(name);
        },
        module: { exports: {} },
        console: quietConsole,
        fetch: async () => {
            playurlCalls += 1;
            return {
                ok: true,
                json: async () => ({
                    code: 0,
                    data: {
                        dash: {
                            audio: [{ id: 30280, codecs: 'mp4a.40.2', baseUrl: 'https://cdn.example.com/audio.m4s' }],
                            video: [{ id: 80, codecs: 'avc1.640028', baseUrl: 'https://cdn.example.com/video.m4s' }],
                        }
                    }
                })
            };
        },
        AbortController,
        URL,
        setTimeout,
    };

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    sandbox.module.exports({ isDestroyed: () => false, webContents: { send() {} } });

    const result = await handlers.downloadTarget({}, {
        uid: 'task567',
        title: 'test-567',
        cid: 1,
        bvid: 'BVtest567',
        videoIndex: 0,
        audioIndex: 30280,
    });

    assert.equal(result.success, false);
    assert.match(result.message, /567/);
    assert.equal(playurlCalls, 1);
    assert.equal(downloadCalls, 1);
});
