const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const {
    CHROME_MAJOR,
    BROWSER_UA,
    LIVE_ORIGIN,
    buildVideoReferer,
    buildApiHeaders,
    buildPageHeaders,
    buildCdnHeaders,
} = require('../modules/http_headers');

const root = path.join(__dirname, '..');
const quietConsole = { log() {}, warn() {}, error() {} };

test('http_headers: buildCdnHeaders 返回完整浏览器跨站 CORS 请求头且不携带 Cookie', () => {
    const headers = buildCdnHeaders('BV1xx411c7mD');

    assert.equal(headers['User-Agent'], BROWSER_UA);
    assert.equal(headers['Referer'], 'https://www.bilibili.com/video/BV1xx411c7mD/');
    assert.equal(headers['Origin'], 'https://www.bilibili.com');
    assert.equal(headers['Accept'], '*/*');
    assert.equal(headers['Accept-Encoding'], 'gzip, deflate, br, zstd');
    assert.match(headers['Accept-Language'], /^zh-CN,/);
    assert.equal(headers['Priority'], 'u=1, i');
    assert.equal(headers['Sec-Fetch-Site'], 'cross-site');
    assert.equal(headers['Sec-Fetch-Mode'], 'cors');
    assert.equal(headers['Sec-Fetch-Dest'], 'empty');
    assert.equal(headers['Sec-CH-UA-Mobile'], '?0');
    assert.equal(headers['Sec-CH-UA-Platform'], '"Windows"');
    assert.ok(headers['Sec-CH-UA'].includes(`v="${CHROME_MAJOR}"`));
    assert.equal('Cookie' in headers, false);

    // 每次调用返回独立副本，避免外层添加 Range 污染共享对象
    headers.Range = 'bytes=0-100';
    const next = buildCdnHeaders();
    assert.equal(next.Range, undefined);
    assert.equal(next['Referer'], 'https://www.bilibili.com/');
    assert.equal(buildVideoReferer('  '), 'https://www.bilibili.com/');
});

test('http_headers: buildApiHeaders 与 buildPageHeaders 符合浏览器同站 API / 导航特征', () => {
    const api = buildApiHeaders({ bvid: 'BV1xx411c7mD', cookie: 'SESSDATA=abc' });
    assert.equal(api['User-Agent'], BROWSER_UA);
    assert.equal(api['Referer'], 'https://www.bilibili.com/video/BV1xx411c7mD/');
    assert.equal(api['Origin'], 'https://www.bilibili.com');
    assert.equal(api['Accept'], 'application/json, text/plain, */*');
    assert.equal(api['Sec-Fetch-Site'], 'same-site');
    assert.equal(api['Sec-Fetch-Mode'], 'cors');
    assert.equal(api['Sec-Fetch-Dest'], 'empty');
    assert.equal(api['Cookie'], 'SESSDATA=abc');
    // API 头不手写 zstd，避免 got/fetch 无法解压
    assert.equal('Accept-Encoding' in api, false);

    const liveApi = buildApiHeaders({ origin: LIVE_ORIGIN, referer: 'https://live.bilibili.com/14047' });
    assert.equal(liveApi['Origin'], LIVE_ORIGIN);
    assert.equal(liveApi['Referer'], 'https://live.bilibili.com/14047');
    assert.equal('Cookie' in liveApi, false);

    const page = buildPageHeaders({ referer: 'https://www.bilibili.com/', secFetchSite: 'same-origin' });
    assert.equal(page['User-Agent'], BROWSER_UA);
    assert.equal(page['Sec-Fetch-Dest'], 'document');
    assert.equal(page['Sec-Fetch-Mode'], 'navigate');
    assert.equal(page['Sec-Fetch-Site'], 'same-origin');
    assert.equal(page['Upgrade-Insecure-Requests'], '1');
});

test('ipc/download: playurl API 与 CDN 下载均使用统一浏览器请求头且分工正确', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cdn-headers-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const capturedCdn = [];
    const capturedApi = [];
    const filename = path.join(root, 'ipc', 'download.js');
    const realRequire = createRequire(filename);
    const handlers = {};

    const sandbox = {
        require(name) {
            if (name === 'electron') return { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } };
            if (name === '../modules/auth') return class { getConstructedCookie() { return 'SESSDATA=secret_token'; } };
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
                    downloadFileWithGotMulti: async (url, dest, headers) => {
                        capturedCdn.push({ url, headers: { ...headers } });
                        fs.writeFileSync(dest, 'fake-media');
                    },
                };
            }
            if (name === '../modules/js-media/media') return {
                mergeBiliM4sToFile: async (video, audio, output) => {
                    fs.writeFileSync(output, Buffer.concat([fs.readFileSync(audio), fs.readFileSync(video)]));
                },
            };
            return realRequire(name);
        },
        module: { exports: {} },
        console: quietConsole,
        fetch: async (url, init) => {
            capturedApi.push({ url: String(url), headers: { ...(init?.headers || {}) } });
            return {
                ok: true,
                json: async () => ({
                    code: 0,
                    data: {
                        dash: {
                            audio: [{ id: 30280, codecs: 'mp4a.40.2', baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/audio.m4s' }],
                            video: [{ id: 80, codecs: 'avc1.640028', baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/video.m4s' }],
                        },
                    },
                }),
            };
        },
        AbortController,
        URL,
        setTimeout,
    };

    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    sandbox.module.exports({ isDestroyed: () => false, webContents: { send() {} } });

    const result = await handlers.downloadTarget({}, {
        uid: 'hdr1',
        title: 'header-test',
        cid: 1,
        bvid: 'BV1Ab4y1x7Yz',
        videoIndex: 0,
        audioIndex: 30280,
    });

    assert.equal(result.success, true, result.message);

    assert.equal(capturedApi.length, 1);
    assert.equal(capturedApi[0].headers['User-Agent'], BROWSER_UA);
    assert.equal(capturedApi[0].headers['Referer'], 'https://www.bilibili.com/video/BV1Ab4y1x7Yz/');
    assert.equal(capturedApi[0].headers['Origin'], 'https://www.bilibili.com');
    assert.equal(capturedApi[0].headers['Sec-Fetch-Site'], 'same-site');
    assert.equal(capturedApi[0].headers['Sec-Fetch-Mode'], 'cors');
    assert.equal(capturedApi[0].headers['Sec-Fetch-Dest'], 'empty');
    assert.equal(capturedApi[0].headers['Cookie'], 'SESSDATA=secret_token');
    assert.ok(capturedApi[0].headers['Sec-CH-UA'].includes(`v="${CHROME_MAJOR}"`));

    assert.equal(capturedCdn.length, 2);
    for (const call of capturedCdn) {
        assert.equal(call.headers['User-Agent'], BROWSER_UA);
        assert.equal(call.headers['Referer'], 'https://www.bilibili.com/video/BV1Ab4y1x7Yz/');
        assert.equal(call.headers['Origin'], 'https://www.bilibili.com');
        assert.equal(call.headers['Accept'], '*/*');
        assert.equal(call.headers['Accept-Encoding'], 'gzip, deflate, br, zstd');
        assert.equal(call.headers['Priority'], 'u=1, i');
        assert.equal(call.headers['Sec-Fetch-Site'], 'cross-site');
        assert.equal(call.headers['Sec-Fetch-Mode'], 'cors');
        assert.equal(call.headers['Sec-Fetch-Dest'], 'empty');
        assert.equal(call.headers['Sec-CH-UA-Mobile'], '?0');
        assert.equal(call.headers['Sec-CH-UA-Platform'], '"Windows"');
        assert.ok(call.headers['Sec-CH-UA'].includes(`v="${CHROME_MAJOR}"`));
        assert.equal('Cookie' in call.headers, false);
    }
});
