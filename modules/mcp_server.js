// 本地 MCP 服务（仅监听 127.0.0.1，基于 Node 原生 http 模块实现 Streamable HTTP / JSON-RPC 2.0）
// 不依赖外部 SDK，无需 Token；目标保存目录强制受「设置 → MCP」白名单与系统敏感目录守卫限制。
const http = require('http');
const crypto = require('crypto');
const path = require('path');

const { resolveBvid } = require('./multi_part');
const {
    DEFAULT_MCP_PORT,
    validateMcpPort,
    validateDestinationDir,
} = require('./mcp_path_guard');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

// 与前端 web/select_card.js 保持一致的清晰度、音质与编码文案
const VIDEO_QUALITY_LABELS = {
    6: '240P 极速',
    16: '360P 流畅',
    32: '480P 清晰',
    64: '720P 标清',
    74: '720P60 高帧率',
    80: '1080P 高清',
    112: '1080P+ 高码率',
    116: '1080P60 高帧率',
    120: '超清 4K',
    125: 'HDR 真彩色',
    126: '杜比视界',
    127: '8K 超高清',
    129: 'HDR Vivid',
};

const AUDIO_QUALITY_LABELS = {
    30216: '64K',
    30232: '132K',
    30280: '192K',
    30250: '杜比全景声',
    30251: 'FLAC 无损',
};

const CODEC_LABELS = {
    avc1: 'H.264 AVC 编码',
    hev1: 'H.265 HEVC 编码',
    hvc1: 'H.265 HEVC 编码',
    av01: 'AV1 编码',
};

const TOOL_DEFINITIONS = [
    {
        name: 'query_video',
        description: '查询 B 站视频信息，返回视频标题、UP主、分P列表、所有可选清晰度/编码、所有可选音质，以及当前设置允许保存的目录白名单。创建下载任务前请先调用此工具。',
        inputSchema: {
            type: 'object',
            required: ['urlOrBvid'],
            properties: {
                urlOrBvid: {
                    type: 'string',
                    description: 'B 站视频链接、BV 号（如 BV1xx411c7mD）、AV 号或 b23.tv 短链',
                },
                page: {
                    type: 'integer',
                    minimum: 1,
                    description: '分P序号（从 1 开始，默认 1）',
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'create_download_task',
        description: '创建 B 站视频/音频下载任务并加入应用下载队列（任务会实时显示在应用界面）。必须显式传入 bvid、videoQualityId、audioQualityId 和 destDir，缺少任何必填参数都会返回明确错误原因。',
        inputSchema: {
            type: 'object',
            required: ['bvid', 'videoQualityId', 'audioQualityId', 'destDir'],
            properties: {
                bvid: {
                    type: 'string',
                    description: '视频 BV 号（请先通过 query_video 获取）',
                },
                videoQualityId: {
                    type: 'integer',
                    description: '所选视频清晰度 ID（如 80、116、120；仅下载音频传 -1）',
                },
                audioQualityId: {
                    type: 'integer',
                    description: '所选音质 ID（如 30280、30251、30250）',
                },
                destDir: {
                    type: 'string',
                    description: '目标保存目录（绝对路径，必须位于「设置 → MCP」允许的目录或其子目录内，系统敏感目录永远禁止）',
                },
                videoCodec: {
                    type: 'string',
                    description: '可选，视频编码前缀（如 avc1、hev1、av01），用于精确匹配编码',
                },
                audioCodec: {
                    type: 'string',
                    description: '可选，音频编码前缀（如 mp4a、fLaC、ec-3）',
                },
                cid: {
                    type: 'integer',
                    description: '可选，分P CID；不传时按 page 自动获取',
                },
                page: {
                    type: 'integer',
                    minimum: 1,
                    description: '可选，分P序号（从 1 开始，未传 cid 时生效，默认 1）',
                },
                title: {
                    type: 'string',
                    description: '可选，自定义保存标题（不传时使用视频原标题）',
                },
                danmu: {
                    type: 'boolean',
                    description: '可选，是否同时下载弹幕（默认 false）',
                },
                cover: {
                    type: 'boolean',
                    description: '可选，是否同时下载封面（默认 false）',
                },
                subtitleLanguage: {
                    type: 'string',
                    description: '可选，同时下载的字幕语言代码（如 zh-CN）',
                },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'get_download_progress',
        description: '查询整个应用当前所有下载任务的总体进度与统计信息（包含下载中、排队中、已暂停、失败及近期已完成/已取消任务）。',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: 'get_task_progress',
        description: '使用任务 uid 查询某一个下载任务的详细进度、状态、下载速度、字节数及输出文件路径。',
        inputSchema: {
            type: 'object',
            required: ['uid'],
            properties: {
                uid: {
                    type: 'string',
                    description: '下载任务 UID（由 create_download_task 或 get_download_progress 返回）',
                },
            },
            additionalProperties: false,
        },
    },
];

function formatDashOptions(dash) {
    const videoQualities = [];
    const videos = Array.isArray(dash?.video) ? dash.video : [];
    for (let i = 0; i < videos.length; i++) {
        const item = videos[i];
        const codecPrefix = String(item.codecs || '').split('.')[0] || '';
        const label = VIDEO_QUALITY_LABELS[item.id] || String(item.id);
        const codecLabel = CODEC_LABELS[codecPrefix] || item.codecs || '';
        videoQualities.push({
            index: i,
            videoQualityId: Number(item.id),
            label,
            codec: codecPrefix,
            codecLabel,
            displayName: `${label} - ${codecLabel}`,
            width: Number(item.width) || 0,
            height: Number(item.height) || 0,
            frameRate: item.frameRate || item.frame_rate || '',
            bandwidth: Number(item.bandwidth) || 0,
        });
    }
    // 暴露给用户的“无视频（仅音频）”选项，与前端一致
    videoQualities.push({
        index: -1,
        videoQualityId: -1,
        label: '无视频',
        codec: '',
        codecLabel: '',
        displayName: '无视频（仅下载音频）',
        width: 0,
        height: 0,
        frameRate: '',
        bandwidth: 0,
    });

    const audioQualities = [];
    const audios = Array.isArray(dash?.audio) ? dash.audio : [];
    for (const audio of audios) {
        const codecPrefix = String(audio.codecs || '').split('.')[0] || '';
        const label = AUDIO_QUALITY_LABELS[audio.id] || String(audio.id);
        audioQualities.push({
            audioQualityId: Number(audio.id),
            label,
            codec: codecPrefix,
            displayName: `${label} - ${codecPrefix.toUpperCase()}`,
            bandwidth: Number(audio.bandwidth) || 0,
        });
    }
    if (dash?.flac && dash.flac.audio) {
        const flac = dash.flac.audio;
        const codecPrefix = String(flac.codecs || '').split('.')[0] || '';
        audioQualities.push({
            audioQualityId: Number(flac.id),
            label: 'FLAC 无损',
            codec: codecPrefix,
            displayName: 'FLAC 无损',
            bandwidth: Number(flac.bandwidth) || 0,
        });
    }
    if (dash?.dolby && Array.isArray(dash.dolby.audio) && dash.dolby.audio.length > 0) {
        const dolby = dash.dolby.audio[0];
        const codecPrefix = String(dolby.codecs || '').split('.')[0] || '';
        audioQualities.push({
            audioQualityId: Number(dolby.id),
            label: '杜比全景声',
            codec: codecPrefix,
            displayName: '杜比全景声',
            bandwidth: Number(dolby.bandwidth) || 0,
        });
    }

    return { videoQualities, audioQualities };
}

function isAllowedLocalOrigin(origin) {
    if (!origin || origin === 'null') return true;
    try {
        const parsed = new URL(origin);
        return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    } catch {
        return false;
    }
}

function makeToolResult(data, isError = false) {
    return {
        content: [
            {
                type: 'text',
                text: JSON.stringify(data, null, 2),
            },
        ],
        structuredContent: data,
        isError,
    };
}

function makeJsonRpcSuccess(id, result) {
    return { jsonrpc: '2.0', id, result };
}

function makeJsonRpcError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    return { jsonrpc: '2.0', id: id ?? null, error };
}

class LocalMcpServer {
    constructor(options = {}) {
        this.setting = options.setting;
        this.biliApi = options.biliApi;
        this.downloadManager = options.downloadManager;
        this.resolveBvid = options.resolveBvid || resolveBvid;
        this.serverVersion = options.serverVersion || '2.0.1';
        this.userDataDir = options.userDataDir
            || (typeof this.setting?.settingFilePath === 'string' ? path.dirname(this.setting.settingFilePath) : null);
        this.appDir = options.appDir || path.resolve(__dirname, '..');
        this.pathGuardOptions = options.pathGuardOptions || this.setting?.pathGuardOptions || null;
        this.onStatusChange = options.onStatusChange || (() => {});

        const saved = this.setting?.getMcpSettings?.() || {};
        this.port = Number.isInteger(options.port) ? options.port : (saved.port || DEFAULT_MCP_PORT);
        this.autoStart = typeof options.autoStart === 'boolean' ? options.autoStart : Boolean(saved.autoStart);
        this.server = null;
        this.running = false;
        this.lastError = '';
        this.sockets = new Set();
        this.sessions = new Set();
    }

    getStatus() {
        let saved = {};
        try {
            saved = this.setting?.getMcpSettings?.() || {};
        } catch {}
        return {
            running: this.running,
            port: this.port,
            autoStart: typeof saved.autoStart === 'boolean' ? saved.autoStart : this.autoStart,
            allowedDirs: Array.isArray(saved.allowedDirs) ? [...saved.allowedDirs] : [],
            endpoint: `http://127.0.0.1:${this.port}/mcp`,
            lastError: this.lastError,
        };
    }

    emitStatus() {
        try {
            this.onStatusChange(this.getStatus());
        } catch {}
    }

    configure(patch = {}) {
        if (patch.port !== undefined) this.port = validateMcpPort(patch.port);
        if (typeof patch.autoStart === 'boolean') this.autoStart = patch.autoStart;
        return this.getStatus();
    }

    async start(port = this.port) {
        const targetPort = validateMcpPort(port);
        if (this.running && this.port === targetPort) {
            return this.getStatus();
        }
        if (this.running) {
            await this.stop();
        }

        const server = http.createServer((req, res) => this.handleRequest(req, res));
        server.on('connection', (socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
        });

        try {
            await new Promise((resolve, reject) => {
                const onError = (err) => {
                    server.off('listening', onListening);
                    reject(err);
                };
                const onListening = () => {
                    server.off('error', onError);
                    resolve();
                };
                server.once('error', onError);
                server.once('listening', onListening);
                server.listen(targetPort, '127.0.0.1');
            });
        } catch (error) {
            const message = error?.code === 'EADDRINUSE'
                ? `端口 ${targetPort} 已被其他程序占用，请更换端口`
                : `启动 MCP 服务失败：${error.message}`;
            this.lastError = message;
            this.emitStatus();
            throw new Error(message);
        }

        this.server = server;
        this.port = server.address()?.port || targetPort;
        this.running = true;
        this.lastError = '';
        this.emitStatus();
        return this.getStatus();
    }

    async stop() {
        const server = this.server;
        this.server = null;
        this.running = false;
        this.sessions.clear();
        for (const socket of [...this.sockets]) {
            try { socket.destroy(); } catch {}
        }
        this.sockets.clear();
        if (server) {
            await new Promise(resolve => server.close(() => resolve()));
        }
        this.emitStatus();
        return this.getStatus();
    }

    _sendJson(res, statusCode, payload, extraHeaders = {}) {
        const body = JSON.stringify(payload);
        res.writeHead(statusCode, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            ...extraHeaders,
        });
        res.end(body);
    }

    _readJsonBody(req) {
        return new Promise((resolve, reject) => {
            let size = 0;
            const chunks = [];
            req.on('data', (chunk) => {
                size += chunk.length;
                if (size > MAX_BODY_BYTES) {
                    const err = new Error('请求体超过 1MB 限制');
                    err.statusCode = 413;
                    reject(err);
                    req.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            req.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8').trim();
                if (!text) {
                    const err = new Error('请求体为空');
                    err.parseError = true;
                    reject(err);
                    return;
                }
                try {
                    resolve(JSON.parse(text));
                } catch {
                    const err = new Error('JSON 解析失败');
                    err.parseError = true;
                    reject(err);
                }
            });
            req.on('error', reject);
        });
    }

    async handleRequest(req, res) {
        const origin = req.headers.origin;
        if (!isAllowedLocalOrigin(origin)) {
            this._sendJson(res, 403, { error: '禁止来自非本地来源的请求' });
            return;
        }

        const corsHeaders = origin ? {
            'Access-Control-Allow-Origin': origin,
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
            'Access-Control-Expose-Headers': 'Mcp-Session-Id',
        } : {};

        let urlObj;
        try {
            urlObj = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
        } catch {
            this._sendJson(res, 400, { error: '无效请求地址' }, corsHeaders);
            return;
        }

        if (req.method === 'OPTIONS') {
            res.writeHead(204, corsHeaders);
            res.end();
            return;
        }

        if (urlObj.pathname === '/health' && req.method === 'GET') {
            this._sendJson(res, 200, {
                ok: true,
                name: 'bilibili-downloader',
                version: this.serverVersion,
                ...this.getStatus(),
            }, corsHeaders);
            return;
        }

        if (urlObj.pathname !== '/mcp' && urlObj.pathname !== '/') {
            this._sendJson(res, 404, { error: 'Not Found' }, corsHeaders);
            return;
        }

        if (req.method === 'DELETE') {
            const sessionId = req.headers['mcp-session-id'];
            if (sessionId) this.sessions.delete(String(sessionId));
            res.writeHead(200, corsHeaders);
            res.end();
            return;
        }

        if (req.method === 'GET') {
            res.writeHead(405, { ...corsHeaders, Allow: 'POST, DELETE, OPTIONS' });
            res.end('Method Not Allowed');
            return;
        }

        if (req.method !== 'POST') {
            res.writeHead(405, { ...corsHeaders, Allow: 'POST, DELETE, OPTIONS' });
            res.end('Method Not Allowed');
            return;
        }

        let body;
        try {
            body = await this._readJsonBody(req);
        } catch (error) {
            if (error.statusCode === 413) {
                this._sendJson(res, 413, makeJsonRpcError(null, -32000, error.message), corsHeaders);
            } else {
                this._sendJson(res, 400, makeJsonRpcError(null, -32700, error.message || 'Parse error'), corsHeaders);
            }
            return;
        }

        const isBatch = Array.isArray(body);
        const messages = isBatch ? body : [body];
        if (messages.length === 0) {
            this._sendJson(res, 400, makeJsonRpcError(null, -32600, 'Invalid Request'), corsHeaders);
            return;
        }

        const extraHeaders = { ...corsHeaders };
        const responses = [];
        for (const msg of messages) {
            const response = await this.handleJsonRpcMessage(msg, extraHeaders);
            if (response !== null) {
                responses.push(response);
            }
        }

        if (responses.length === 0) {
            res.writeHead(202, extraHeaders);
            res.end();
            return;
        }

        this._sendJson(res, 200, isBatch ? responses : responses[0], extraHeaders);
    }

    async handleJsonRpcMessage(msg, extraHeaders = {}) {
        if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
            return makeJsonRpcError(msg?.id ?? null, -32600, 'Invalid Request');
        }

        const isNotification = msg.id === undefined;
        const id = msg.id;
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

        try {
            if (msg.method === 'initialize') {
                const requested = params.protocolVersion;
                const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
                    ? requested
                    : DEFAULT_PROTOCOL_VERSION;
                const sessionId = crypto.randomUUID();
                this.sessions.add(sessionId);
                extraHeaders['Mcp-Session-Id'] = sessionId;
                return makeJsonRpcSuccess(id, {
                    protocolVersion,
                    capabilities: {
                        tools: { listChanged: false },
                    },
                    serverInfo: {
                        name: 'bilibili-downloader',
                        version: this.serverVersion,
                    },
                });
            }

            if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
                return null;
            }

            if (msg.method === 'ping') {
                return isNotification ? null : makeJsonRpcSuccess(id, {});
            }

            if (msg.method === 'tools/list') {
                return isNotification ? null : makeJsonRpcSuccess(id, { tools: TOOL_DEFINITIONS });
            }

            if (msg.method === 'tools/call') {
                const toolName = params.name;
                const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
                const result = await this.callTool(toolName, args);
                return isNotification ? null : makeJsonRpcSuccess(id, result);
            }

            if (isNotification) return null;
            return makeJsonRpcError(id, -32601, `Method not found: ${msg.method}`);
        } catch (error) {
            if (isNotification) return null;
            return makeJsonRpcError(id, -32603, error.message || 'Internal error');
        }
    }

    async callTool(name, args = {}) {
        if (name === 'query_video') return this.toolQueryVideo(args);
        if (name === 'create_download_task') return this.toolCreateDownloadTask(args);
        if (name === 'get_download_progress') return this.toolGetDownloadProgress();
        if (name === 'get_task_progress') return this.toolGetTaskProgress(args);
        return makeToolResult({ error: `未知工具: ${name}` }, true);
    }

    async toolQueryVideo(args = {}) {
        const rawInput = typeof args.urlOrBvid === 'string' ? args.urlOrBvid.trim() : '';
        if (!rawInput) {
            return makeToolResult({
                error: '缺少必填参数: urlOrBvid（请提供 B 站视频链接、BV 号或 AV 号）',
            }, true);
        }

        let bvid;
        try {
            bvid = await this.resolveBvid(rawInput);
        } catch (error) {
            return makeToolResult({
                error: `无法识别视频链接或 BV 号: ${error.message}`,
            }, true);
        }

        const infoRes = await this.biliApi.getVideoInfo(bvid);
        if (!infoRes?.success || !infoRes.data) {
            return makeToolResult({
                error: `获取视频信息失败: ${infoRes?.message || '未知错误'}`,
            }, true);
        }

        const data = infoRes.data;
        if (data.need_jump_bv) {
            return makeToolResult({
                error: '该视频需要跳转，当前版本暂不支持此类视频的下载',
            }, true);
        }

        const pages = Array.isArray(data.pages) && data.pages.length > 0
            ? data.pages.map(p => ({
                page: Number(p.page) || 1,
                cid: Number(p.cid),
                part: p.part || '',
                duration: Number(p.duration) || 0,
            }))
            : [{ page: 1, cid: Number(data.cid), part: data.title || '', duration: Number(data.duration) || 0 }];

        const requestedPage = args.page === undefined ? 1 : Number(args.page);
        if (!Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > pages.length) {
            return makeToolResult({
                error: `参数 page 无效：当前视频共有 ${pages.length} 个分P，请传入 1 ~ ${pages.length} 之间的整数`,
            }, true);
        }

        const selectedPageInfo = pages[requestedPage - 1];
        const streamRes = await this.biliApi.getVideoStreams(bvid, selectedPageInfo.cid);
        if (!streamRes?.success || !streamRes.data?.dash) {
            return makeToolResult({
                error: `获取视频清晰度/流信息失败: ${streamRes?.message || '未找到 DASH 流'}`,
            }, true);
        }

        const { videoQualities, audioQualities } = formatDashOptions(streamRes.data.dash);
        const mcpSettings = this.setting?.getMcpSettings?.() || { allowedDirs: [] };

        return makeToolResult({
            bvid: data.bvid || bvid,
            title: data.title || '',
            owner: data.owner?.name || '',
            duration: Number(selectedPageInfo.duration || data.duration) || 0,
            pic: data.pic || '',
            selectedPage: selectedPageInfo.page,
            selectedCid: selectedPageInfo.cid,
            pages,
            videoQualities,
            audioQualities,
            allowedDirs: mcpSettings.allowedDirs || [],
        });
    }

    async toolCreateDownloadTask(args = {}) {
        const missing = [];
        const rawBvid = typeof args.bvid === 'string' ? args.bvid.trim() : '';
        if (!rawBvid) {
            missing.push('bvid（视频 BV 号，可先调用 query_video 获取）');
        }
        if (args.videoQualityId === undefined || args.videoQualityId === null || args.videoQualityId === '') {
            missing.push('videoQualityId（清晰度 ID，如 80、116；仅音频请传 -1，请先调用 query_video 查看可用清晰度）');
        }
        if (args.audioQualityId === undefined || args.audioQualityId === null || args.audioQualityId === '') {
            missing.push('audioQualityId（音质 ID，如 30280、30251，请先调用 query_video 查看可用音质）');
        }
        if (typeof args.destDir !== 'string' || !args.destDir.trim()) {
            missing.push('destDir（目标保存目录，必须位于「设置 → MCP」配置的允许目录内）');
        }
        if (missing.length > 0) {
            return makeToolResult({
                error: `缺少必填参数：${missing.join('；')}`,
                missingParams: missing,
            }, true);
        }

        let bvid;
        try {
            bvid = await this.resolveBvid(rawBvid);
        } catch (error) {
            return makeToolResult({
                error: `参数 bvid 无效：${error.message}`,
            }, true);
        }

        const videoQualityId = Number(args.videoQualityId);
        if (!Number.isInteger(videoQualityId) || (videoQualityId !== -1 && videoQualityId <= 0)) {
            return makeToolResult({
                error: '参数 videoQualityId 无效：必须是大于 0 的清晰度 ID，或 -1（仅下载音频）',
            }, true);
        }

        const audioQualityId = Number(args.audioQualityId);
        if (!Number.isInteger(audioQualityId) || audioQualityId <= 0) {
            return makeToolResult({
                error: '参数 audioQualityId 无效：必须是大于 0 的音质 ID（例如 30280、30251、30250）',
            }, true);
        }

        const mcpSettings = this.setting?.getMcpSettings?.() || { allowedDirs: [] };
        const dirCheck = validateDestinationDir(args.destDir, mcpSettings.allowedDirs, {
            userDataDir: this.userDataDir,
            appDir: this.appDir,
            ...(this.pathGuardOptions || {}),
        });
        if (!dirCheck.ok) {
            return makeToolResult({
                error: dirCheck.reason,
                allowedDirs: mcpSettings.allowedDirs || [],
            }, true);
        }

        let cid = args.cid !== undefined && args.cid !== null ? Number(args.cid) : null;
        if (cid !== null && (!Number.isInteger(cid) || cid <= 0)) {
            return makeToolResult({
                error: '参数 cid 无效：必须是正整数',
            }, true);
        }

        let title = typeof args.title === 'string' ? args.title.trim() : '';
        let duration = 0;
        let coverUrl = '';

        // 当未传 cid、title，或需要下载弹幕/封面时，补全视频元数据
        if (!cid || !title || args.danmu || args.cover) {
            const infoRes = await this.biliApi.getVideoInfo(bvid);
            if (!infoRes?.success || !infoRes.data) {
                return makeToolResult({
                    error: `获取视频信息失败: ${infoRes?.message || '未知错误'}`,
                }, true);
            }
            const data = infoRes.data;
            if (data.need_jump_bv) {
                return makeToolResult({
                    error: '该视频需要跳转，当前版本暂不支持此类视频的下载',
                }, true);
            }

            const pages = Array.isArray(data.pages) ? data.pages : [];
            let matchedPage = null;
            if (cid) {
                matchedPage = pages.find(p => Number(p.cid) === cid) || null;
            } else {
                const requestedPage = args.page === undefined ? 1 : Number(args.page);
                if (pages.length > 0 && (!Number.isInteger(requestedPage) || requestedPage < 1 || requestedPage > pages.length)) {
                    return makeToolResult({
                        error: `参数 page 无效：当前视频共有 ${pages.length} 个分P，请传入 1 ~ ${pages.length} 之间的整数`,
                    }, true);
                }
                matchedPage = pages.length > 0 ? pages[requestedPage - 1] : null;
                cid = matchedPage ? Number(matchedPage.cid) : Number(data.cid);
            }

            if (!title) {
                title = pages.length > 1 && matchedPage
                    ? `P${matchedPage.page} - ${data.title} - ${matchedPage.part}`
                    : (data.title || bvid);
            }
            duration = Number(matchedPage?.duration || data.duration) || 0;
            coverUrl = data.pic || '';
        }

        const uid = `mcp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const videoCodec = typeof args.videoCodec === 'string' ? args.videoCodec.trim().toLowerCase() : '';
        const audioCodec = typeof args.audioCodec === 'string' ? args.audioCodec.trim().toLowerCase() : '';

        const created = this.downloadManager.enqueue({
            uid,
            bvid,
            cid,
            title,
            destDir: dirCheck.resolvedDir,
            folderNames: [],
            duration,
            videoIndex: videoQualityId === -1 ? -1 : 0,
            audioIndex: audioQualityId,
            videoQualityId,
            videoCodec,
            audioQualityId,
            audioCodec,
            subtitleLanguage: typeof args.subtitleLanguage === 'string' ? args.subtitleLanguage.trim() : '',
            danmu: Boolean(args.danmu),
            cover: Boolean(args.cover),
            coverUrl,
            needFetchCid: false,
        });

        const task = created[0];
        return makeToolResult({
            success: true,
            uid: task.uid,
            bvid: task.bvid,
            cid: task.cid,
            title: task.title,
            destDir: dirCheck.resolvedDir,
            videoQualityId,
            videoCodec,
            audioQualityId,
            audioCodec,
            status: task.status,
            statusText: task.statusText,
        });
    }

    toolGetDownloadProgress() {
        return makeToolResult(this.downloadManager.getAllProgress());
    }

    toolGetTaskProgress(args = {}) {
        const uid = typeof args.uid === 'string' ? args.uid.trim() : '';
        if (!uid) {
            return makeToolResult({
                error: '缺少必填参数: uid（任务 ID，可从 create_download_task 或 get_download_progress 获取）',
            }, true);
        }
        const progress = this.downloadManager.getTaskProgress(uid);
        if (!progress) {
            return makeToolResult({
                error: `未找到 UID 为 "${uid}" 的下载任务`,
            }, true);
        }
        return makeToolResult(progress);
    }
}

module.exports = {
    LocalMcpServer,
    TOOL_DEFINITIONS,
    formatDashOptions,
};
