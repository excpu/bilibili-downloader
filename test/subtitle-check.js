'use strict';
/**
 * 字幕解析回归（node --test）。
 *
 * js-media 的字幕解析在弹幕式 ASS 上做过逐行正则 -> 手写解析的性能重写，
 * 这里把语义锁死：BOM / 换行归一化、SRT 时间轴判定、ASS Dialogue 前缀变体、
 * 以及手写时间戳解析与正则参考实现逐值一致。
 *
 * 约定：全部通过时退出码 0，任何一项失败为非 0。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
    parseSrt,
    parseAss,
    decodeText,
    loadSubtitleTrack,
} = require('../modules/js-media/matroska');

// ================== 夹具 ==================

const ASS_HEADER_LINES = [
    '[Script Info]',
    'Title: test title',
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'PlayResX: 1920',
    'PlayResY: 1080',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize',
    'Style: Default,Arial,20',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
];

/** 构造 ASS 文本，可叠加 BOM / CRLF / CR 变体 */
function assDoc(dialogueLines = [], { bom = false, crlf = false, cr = false } = {}) {
    let text = ASS_HEADER_LINES.concat(dialogueLines).join('\n');
    if (bom) text = '\uFEFF' + text;
    if (crlf) text = text.replace(/\n/g, '\r\n');
    else if (cr) text = text.replace(/\n/g, '\r');
    return text;
}

function dialogue(start, end, text = 'hello', prefix = 'Dialogue: ') {
    return `${prefix}0,${start},${end},Default,,0,0,0,,${text}`;
}

/** 正则版 ASS 时间戳解析：手写快速路径的语义基准 */
const ASS_TIME_RE = /^\s*(\d+):(\d{1,2}):(\d{1,2})[.:](\d{1,3})\s*$/;
function referenceAssTimeToMs(value) {
    const m = ASS_TIME_RE.exec(value || '');
    if (!m) return 0;
    const frac = parseFloat('0.' + m[4]);
    return Number(m[1]) * 3600000 + Number(m[2]) * 60000 +
        Number(m[3]) * 1000 + Math.round(frac * 1000);
}

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-subtitle-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function writeSub(dir, name, content) {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, content);
    return filePath;
}

// ================== decodeText ==================

test('decodeText 去掉 UTF-8 / UTF-16LE / UTF-16BE BOM', () => {
    assert.equal(decodeText(Buffer.from('\uFEFF中文', 'utf8')), '中文');

    const le = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('中文', 'utf16le'),
    ]);
    assert.equal(decodeText(le), '中文');

    const beBody = Buffer.from('中文', 'utf16le');
    beBody.swap16();
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
    assert.equal(decodeText(be), '中文');
});

test('decodeText 无 BOM 时保留 UTF-8，非法字节回退 GBK', () => {
    assert.equal(decodeText(Buffer.from('中文文本', 'utf8')), '中文文本');

    // small-icu 构建没有 gbk 解码器，此时只验证不抛错
    let gbkSupported = true;
    try {
        new TextDecoder('gbk');
    } catch (_) {
        gbkSupported = false;
    }
    const gbkBytes = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // “中文” 的 GBK 编码
    if (gbkSupported) {
        assert.equal(decodeText(gbkBytes), '中文');
    } else {
        assert.equal(typeof decodeText(gbkBytes), 'string');
    }
});

// ================== parseSrt ==================

test('parseSrt 解析条目并原样保留文本', () => {
    const parsed = parseSrt([
        '1',
        '00:00:01,500 --> 00:00:03,000',
        '第一行',
        '第二行',
        '',
        '2',
        '00:01:02.250 --> 00:01:03,125',
        '中文文本',
        '',
    ].join('\n'));

    assert.equal(parsed.length, 2);
    assert.deepEqual(
        { startMs: parsed[0].startMs, endMs: parsed[0].endMs },
        { startMs: 1500, endMs: 3000 }
    );
    assert.equal(parsed[0].data.toString('utf8'), '第一行\n第二行');
    assert.deepEqual(
        { startMs: parsed[1].startMs, endMs: parsed[1].endMs },
        { startMs: 62250, endMs: 63125 }
    );
    assert.equal(parsed[1].data.toString('utf8'), '中文文本');
});

test('parseSrt 正确处理 1~3 位小数与逗号/点分隔符', () => {
    const parsed = parseSrt([
        '1', '00:00:00,1 --> 00:00:01,000', 'a', '',
        '2', '00:00:02.12 --> 00:00:03.000', 'b', '',
        '3', '00:00:04,123 --> 00:00:05.000', 'c', '',
    ].join('\n'));
    assert.deepEqual(parsed.map((s) => s.startMs), [100, 2120, 4123]);
    assert.deepEqual(parsed.map((s) => s.endMs), [1000, 3000, 5000]);
});

test('parseSrt 归一化 BOM / CRLF / 纯 CR 换行', () => {
    const cues = [
        '1', '00:00:00,000 --> 00:00:01,000', 'hello', '',
        '2', '00:00:01,000 --> 00:00:02,000', 'world', '',
    ];
    for (const [label, input] of [
        ['BOM+CRLF', '\uFEFF' + cues.join('\r\n')],
        ['CRLF', cues.join('\r\n')],
        ['CR', cues.join('\r')],
        ['LF', cues.join('\n')],
    ]) {
        const parsed = parseSrt(input);
        assert.equal(parsed.length, 2, `${label}: 条目数`);
        assert.equal(parsed[0].data.toString('utf8'), 'hello', `${label}: 首条文本`);
        assert.equal(parsed[1].data.toString('utf8'), 'world', `${label}: 第二条文本`);
    }
});

test('parseSrt 正文含 --> 或以数字开头时不被误判为时间轴', () => {
    const parsed = parseSrt([
        '1',
        '00:00:00,000 --> 00:00:02,000',
        'text --> inside body',
        '2024年 数字开头',
        '',
        '2',
        '00:00:02,000 --> 00:00:03,000',
        '  leading space',
        '',
    ].join('\n'));

    assert.equal(parsed.length, 2);
    assert.equal(
        parsed[0].data.toString('utf8'),
        'text --> inside body\n2024年 数字开头'
    );
    assert.equal(parsed[1].data.toString('utf8'), '  leading space');
});

test('parseSrt 跳过空文本条目，无有效条目时返回空数组', () => {
    assert.deepEqual(parseSrt('not a subtitle\n\n'), []);
    const parsed = parseSrt([
        '1', '00:00:00,000 --> 00:00:01,000', '',
        '2', '00:00:01,000 --> 00:00:02,000', '有内容', '',
    ].join('\n'));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].startMs, 1000);
    assert.equal(parsed[0].data.toString('utf8'), '有内容');
});

// ================== parseAss ==================

test('parseAss 生成 CodecPrivate：前 5 行以 NUL 分隔，其余 Header 保留', () => {
    const { header, samples } = parseAss(assDoc([
        dialogue('0:00:00.00', '0:00:01.00'),
    ]));
    const text = header.toString('utf8');
    const parts = text.split('\0');

    assert.equal(parts[0], 'Title: test title');
    assert.equal(parts[1], 'ScriptType: v4.00+');
    assert.equal(parts[2], 'WrapStyle: 0');
    assert.equal(parts[3], 'PlayResX: 1920');
    assert.equal(parts[4].startsWith('PlayResY: 1080'), true);
    assert.match(parts[5], /\[V4\+ Styles\]/);
    assert.match(text, /\[Events\]/);
    assert.equal(text.endsWith('\n'), true);
    assert.equal(samples.length, 1);
});

test('parseAss 生成 ASS 帧字段、ReadOrder 并按开始时间排序', () => {
    const { samples } = parseAss(assDoc([
        dialogue('0:00:02.12', '0:00:03.00', '第二条'),
        dialogue('0:00:00.00', '0:00:01.00', '第一条'),
    ]));

    assert.equal(samples.length, 2);
    assert.deepEqual(samples.map((s) => s.startMs), [0, 2120]);
    assert.deepEqual(samples.map((s) => s.endMs), [1000, 3000]);
    // ReadOrder 按文件顺序编号，排序只影响输出顺序
    assert.equal(samples[0].data.toString('utf8'),
        '1,0,Default,,0,0,0,,第一条');
    assert.equal(samples[1].data.toString('utf8'),
        '0,0,Default,,0,0,0,,第二条');
});

test('parseAss 接受冒号前空格与大小写混合的 Dialogue 前缀', () => {
    const { samples } = parseAss(assDoc([
        dialogue('0:00:00.00', '0:00:01.00', 'spaced colon', 'Dialogue : '),
        dialogue('0:00:01.00', '0:00:02.00', 'mixed case', 'dIaLoGuE: '),
        dialogue('0:00:02.00', '0:00:03.00', 'upper case', 'DIALOGUE:'),
        'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ignored',
        'not a dialogue line',
        '',
    ]));
    assert.equal(samples.length, 3);
    assert.deepEqual(
        samples.map((s) => s.data.toString('utf8').split(',').slice(-1)[0]),
        ['spaced colon', 'mixed case', 'upper case']
    );
});

test('parseAss 的 Text 字段含逗号时保留剩余内容', () => {
    const { samples } = parseAss(assDoc([
        dialogue('0:00:00.00', '0:00:01.00', 'a,b,c,d'),
    ]));
    assert.equal(samples.length, 1);
    assert.equal(samples[0].data.toString('utf8'),
        '0,0,Default,,0,0,0,,a,b,c,d');
});

test('parseAss 跳过空文本与结束早于开始的对白', () => {
    const { samples } = parseAss(assDoc([
        dialogue('0:00:00.00', '0:00:01.00', ''),
        dialogue('0:00:05.00', '0:00:04.00', '倒序'),
        dialogue('0:00:01.00', '0:00:02.00', '正常'),
    ]));
    assert.equal(samples.length, 1);
    // ReadOrder 只统计实际产出的帧：被跳过的对白不占号
    assert.equal(samples[0].data.toString('utf8'),
        '0,0,Default,,0,0,0,,正常');
});

test('parseAss 缺少 Format 行时只产出 Header，不产出对白', () => {
    const doc = ASS_HEADER_LINES.slice(0, 11).join('\n') + '\n' +
        dialogue('0:00:00.00', '0:00:01.00');
    const { header, samples } = parseAss(doc);
    assert.equal(samples.length, 0);
    assert.ok(header.length > 0);
    assert.match(header.toString('utf8'), /Title: test title/);
});

test('parseAss 手写时间戳解析与正则参考实现逐值一致', () => {
    const times = [
        '0:00:00.00', '0:00:00.0', '0:00:01.1', '0:00:02.12',
        '0:00:03.123', '1:23:45:67', '12:34:56.789', '100:00:00.001',
        '  0:00:04.50  ', '0:0:0.0', '0:00:09.9', '99:99:99.999',
        'bad', '', '0:00:00.1234', '0:123:00.00', '0:00:00',
        '0:00:00.', '0:00:00-1',
    ];
    for (const time of times) {
        const { samples } = parseAss(assDoc([
            dialogue(time, time, '文本'),
        ]));
        // pick() 会 trim 字段，参考值同样按 trim 后计算
        const expected = referenceAssTimeToMs(time.trim());
        assert.equal(samples.length, 1, `时间戳 ${JSON.stringify(time)} 应产出 1 帧`);
        assert.equal(samples[0].startMs, expected,
            `startMs 不一致: ${JSON.stringify(time)}`);
        assert.equal(samples[0].endMs, expected,
            `endMs 不一致: ${JSON.stringify(time)}`);
    }
});

test('parseAss 归一化 BOM / CRLF / 纯 CR 换行', () => {
    for (const [label, options] of [
        ['BOM+CRLF', { bom: true, crlf: true }],
        ['CRLF', { crlf: true }],
        ['CR', { cr: true }],
        ['LF', {}],
    ]) {
        const { samples } = parseAss(assDoc([
            dialogue('0:00:00.00', '0:00:01.00', '中文文本'),
        ], options));
        assert.equal(samples.length, 1, `${label}: 帧数`);
        assert.equal(samples[0].startMs, 0, `${label}: startMs`);
        assert.match(samples[0].data.toString('utf8'), /中文文本/, `${label}: 文本`);
    }
});

// ================== loadSubtitleTrack ==================

test('loadSubtitleTrack 读取 SRT 并生成字幕轨', async (t) => {
    const dir = tempDir(t);
    const filePath = writeSub(dir, 'sample.srt', [
        '1', '00:00:00,000 --> 00:00:01,500', 'hello', '',
    ].join('\n'));

    const track = await loadSubtitleTrack({
        filePath, title: '字幕', language: 'chi', isDefault: true,
    });
    assert.equal(track.codecId, 'S_TEXT/UTF8');
    assert.equal(track.codecPrivate, null);
    assert.equal(track.name, '字幕');
    assert.equal(track.language, 'chi');
    assert.equal(track.isDefault, true);
    assert.equal(track.samples.length, 1);
    assert.equal(track.samples[0].timeMs, 0);
    assert.equal(track.samples[0].durMs, 1500);
    assert.equal(track.samples[0].keyframe, true);
    assert.equal(track.samples[0].size, track.samples[0].data.length);
    assert.equal(track.samples[0].data.toString('utf8'), 'hello');
});

test('loadSubtitleTrack 读取 ASS / SSA 并带上 CodecPrivate', async (t) => {
    const dir = tempDir(t);
    for (const ext of ['ass', 'ssa']) {
        const filePath = writeSub(dir, `sample.${ext}`, assDoc([
            dialogue('0:00:00.00', '0:00:01.00'),
        ]));
        const track = await loadSubtitleTrack({
            filePath, title: null, language: 'chi', isDefault: false,
        });
        assert.equal(track.codecId, 'S_TEXT/ASS');
        assert.ok(track.codecPrivate && track.codecPrivate.length > 0);
        assert.match(track.codecPrivate.toString('utf8'), /\[Events\]/);
        assert.equal(track.samples.length, 1);
        assert.equal(track.samples[0].durMs, 1000);
    }
});

test('loadSubtitleTrack 识别 UTF-16LE 字幕文件', async (t) => {
    const dir = tempDir(t);
    const body = Buffer.from([
        '1', '00:00:00,000 --> 00:00:01,000', '中文', '',
    ].join('\r\n'), 'utf16le');
    const filePath = path.join(dir, 'utf16.srt');
    fs.writeFileSync(filePath, Buffer.concat([Buffer.from([0xff, 0xfe]), body]));

    const track = await loadSubtitleTrack({
        filePath, title: null, language: 'chi', isDefault: true,
    });
    assert.equal(track.samples.length, 1);
    assert.equal(track.samples[0].data.toString('utf8'), '中文');
});

test('loadSubtitleTrack 拒绝不支持的格式与空字幕', async (t) => {
    const dir = tempDir(t);
    const unsupported = writeSub(dir, 'sample.vtt', 'WEBVTT\n');
    await assert.rejects(
        loadSubtitleTrack({ filePath: unsupported, title: null, language: 'chi', isDefault: true }),
        /不支持的字幕格式/
    );

    const emptySrt = writeSub(dir, 'empty.srt', '没有时间轴\n');
    await assert.rejects(
        loadSubtitleTrack({ filePath: emptySrt, title: null, language: 'chi', isDefault: true }),
        /没有可用条目/
    );

    const emptyAss = writeSub(dir, 'empty.ass', ASS_HEADER_LINES.join('\n'));
    await assert.rejects(
        loadSubtitleTrack({ filePath: emptyAss, title: null, language: 'chi', isDefault: true }),
        /没有可用对白/
    );
});
