const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const got = require('got');

const Auth = require('./auth');
const Setting = require('./config_setting');
const defaultWbi = require('./wbi');
const defaultGaia = require('./gaia_vgate');
const { BiliApiClient } = require('./bili_api');
const { SidecarDownloader } = require('./sidecar_downloader');
const defaultDownloadFile = require('./download_without_progress');
const defaultDanmuProtobuf = require('./danmu_protobuf');
const { convertXmlToAss: defaultConvertXmlToAss } = require('./xml2ass');
const { sanitizePath } = require('./sanitize_path');
const { applyCdnHost: applyDownloadCdnHost } = require('./cdn_source');
const { buildCdnHeaders } = require('./http_headers');
const { downloadFileWithGot: defaultDownloadFileWithGot } = require('./stream_download');
const { downloadFileWithGotMulti: defaultDownloadFileWithGotMulti } = require('./multi_thread_stream_download');
const { createCancelError, isCancelError } = require('./download_cancel');
const { isUrlRefreshableError } = require('./download_errors');
const defaultSubtitleJsonConverter = require('./sub_json_converter');
const defaultMedia = require('./js-media/media');

const MAX_URL_REFRESHES = 2;
const TASK_UID_RE = /^[a-zA-Z0-9_-]+$/;
const PERSIST_VERSION = 1;
const PERSIST_FILENAME = 'download-tasks.json';

function getCodecPrefix(codecs) {
    return String(codecs || '').split('.')[0].toLowerCase();
}

// 视频选择策略：优先同清晰度同编码；其次同清晰度其他编码；最后按清晰度降档兜底。
function pickVideoStream(videoList, preferredQualityId, preferredCodec) {
    const normalizedCodec = String(preferredCodec || '').toLowerCase();
    const targetQuality = parseInt(preferredQualityId);

    if (!Array.isArray(videoList) || videoList.length === 0) return null;

    if (Number.isFinite(targetQuality)) {
        if (normalizedCodec) {
            const exactMatch = videoList.find(item =>
                parseInt(item.id) === targetQuality && getCodecPrefix(item.codecs) === normalizedCodec
            );
            if (exactMatch) return exactMatch;
        }

        const sameQualityAnyCodec = videoList.find(item => parseInt(item.id) === targetQuality);
        if (sameQualityAnyCodec) return sameQualityAnyCodec;

        const lowerQualityList = videoList
            .filter(item => parseInt(item.id) < targetQuality)
            .sort((a, b) => parseInt(b.id) - parseInt(a.id));

        if (normalizedCodec) {
            const lowerQualityCodecMatch = lowerQualityList.find(item => getCodecPrefix(item.codecs) === normalizedCodec);
            if (lowerQualityCodecMatch) return lowerQualityCodecMatch;
        }

        if (lowerQualityList.length > 0) return lowerQualityList[0];
    }

    return videoList.slice().sort((a, b) => parseInt(b.id) - parseInt(a.id))[0] || null;
}

function getAudioQualityScore(audioId) {
    const scoreMap = {
        30251: 5100, // FLAC
        30250: 5000, // Dolby
        30280: 2800,
        30232: 2320,
        30216: 2160,
    };
    const id = parseInt(audioId);
    return scoreMap[id] || id;
}

// 音频选择策略与视频一致，但使用质量分值做“降档”排序以兼容 FLAC / Dolby。
function pickAudioStream(audioList, preferredQualityId, preferredCodec) {
    const normalizedCodec = String(preferredCodec || '').toLowerCase();
    const targetQuality = parseInt(preferredQualityId);

    if (!Array.isArray(audioList) || audioList.length === 0) return null;

    if (Number.isFinite(targetQuality)) {
        if (normalizedCodec) {
            const exactMatch = audioList.find(item =>
                parseInt(item.id) === targetQuality && getCodecPrefix(item.codecs) === normalizedCodec
            );
            if (exactMatch) return exactMatch;
        }

        const sameQualityAnyCodec = audioList.find(item => parseInt(item.id) === targetQuality);
        if (sameQualityAnyCodec) return sameQualityAnyCodec;

        const targetScore = getAudioQualityScore(targetQuality);
        const lowerQualityList = audioList
            .filter(item => getAudioQualityScore(item.id) < targetScore)
            .sort((a, b) => getAudioQualityScore(b.id) - getAudioQualityScore(a.id));

        if (normalizedCodec) {
            const lowerQualityCodecMatch = lowerQualityList.find(item => getCodecPrefix(item.codecs) === normalizedCodec);
            if (lowerQualityCodecMatch) return lowerQualityCodecMatch;
        }

        if (lowerQualityList.length > 0) return lowerQualityList[0];
    }

    return audioList.slice().sort((a, b) => getAudioQualityScore(b.id) - getAudioQualityScore(a.id))[0] || null;
}

function saveCheckpoint(filePath, checkpoint) {
    fs.writeFileSync(`${filePath}.tmp`, JSON.stringify(checkpoint), 'utf8');
    fs.renameSync(`${filePath}.tmp`, filePath);
}

function loadCheckpoint(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const checkpoint = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (checkpoint.version !== 1 || !['node', 'node-multi'].includes(checkpoint.engine)) {
        throw new Error('下载断点元数据格式无效，请删除任务后重新添加');
    }
    return checkpoint;
}

function getAvailableOutputPath(dir, title, ext) {
    let outputPath = path.join(dir, `${title}.${ext}`);
    for (let index = 2; fs.existsSync(outputPath); index++) {
        outputPath = path.join(dir, `${title} (${index}).${ext}`);
    }
    return outputPath;
}

// 取消后删除下载残留文件，文件可能被释放得稍慢，失败时短暂重试
async function removeFilesWithRetry(filePaths) {
    for (const filePath of filePaths) {
        if (!filePath) continue;
        for (let attempt = 0; attempt < 10; attempt++) {
            try {
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                break;
            } catch (err) {
                if (attempt === 9) {
                    console.warn(`⚠️ 清理文件失败: ${filePath}`, err.message);
                    throw err;
                }
                await new Promise(res => setTimeout(res, 300));
            }
        }
    }
}

function isValidPersistedTask(task) {
    return Boolean(
        task
        && typeof task === 'object'
        && typeof task.uid === 'string'
        && TASK_UID_RE.test(task.uid)
        && typeof task.title === 'string'
        && typeof task.bvid === 'string'
    );
}

function extractPersistedFields(task) {
    const {
        status,
        statusText,
        statusColor,
        isActive,
        downloading,
        finishing,
        pauseRequested,
        cancelled,
        error,
        filePath,
        progress,
        stage,
        ...persisted
    } = task;
    return persisted;
}

class DownloadManager extends EventEmitter {
    constructor(options = {}) {
        super();
        this.setting = options.setting || (() => {
            const store = new Setting();
            store.load();
            return store;
        })();
        this.auth = options.auth || new Auth();
        this.wbi = options.wbi || defaultWbi;
        this.gaia = options.gaia || defaultGaia;
        this.downloadFile = options.downloadFile || defaultDownloadFile;
        this.danmuProtobuf = options.danmuProtobuf || defaultDanmuProtobuf;
        this.convertXmlToAss = options.convertXmlToAss || defaultConvertXmlToAss;
        this.subtitleJsonConverter = options.subtitleJsonConverter || defaultSubtitleJsonConverter;
        this.downloadFileWithGot = options.downloadFileWithGot || defaultDownloadFileWithGot;
        this.downloadFileWithGotMulti = options.downloadFileWithGotMulti || defaultDownloadFileWithGotMulti;
        this.media = options.media || defaultMedia;
        this.got = options.got || got;
        this.fetchFn = options.fetchFn || ((...args) => fetch(...args));
        this.biliApi = options.biliApi || new BiliApiClient({
            auth: this.auth,
            wbi: this.wbi,
            gaia: this.gaia,
            got: this.got,
            fetchFn: this.fetchFn,
        });
        this.sidecarDownloader = options.sidecarDownloader || new SidecarDownloader({
            setting: this.setting,
            downloadFile: this.downloadFile,
            danmuProtobuf: this.danmuProtobuf,
            convertXmlToAss: this.convertXmlToAss,
            subtitleJsonConverter: this.subtitleJsonConverter,
            fetchFn: this.fetchFn,
        });

        // 可注入的外部操作（便于单元测试及后续服务拆分）
        this._fetchVideoInfo = options.fetchVideoInfo || null;
        this._fetchPlayerConfig = options.fetchPlayerConfig || null;
        this._downloadSubtitle = options.downloadSubtitle || null;
        this._downloadDanmu = options.downloadDanmu || null;
        this._downloadCover = options.downloadCover || null;
        this._runDownloadTarget = options.runDownloadTarget || null;

        // 任务列表持久化路径（默认与 config.json 同目录；无路径或显式关闭则不落盘）
        const resolvedUserDataDir = options.userDataDir
            || (typeof this.setting?.settingFilePath === 'string' ? path.dirname(this.setting.settingFilePath) : null);
        this.tasksFilePath = options.persist === false || !resolvedUserDataDir
            ? null
            : path.join(resolvedUserDataDir, PERSIST_FILENAME);

        this.tasks = new Map(); // uid -> task record (保持 UI 展示顺序)
        this.recentHistory = new Map(); // uid -> 近期已完成/已取消任务摘要（供 MCP 按 uid 查询进度）
        this.queue = []; // 待执行/执行中 uid 队列（FIFO）
        this.activeUid = null;
        this.activeDownloadCount = 0;
        this.downloadControllers = new Map(); // uid -> AbortController
        this.preparationInterrupts = new Map(); // uid -> () => void
        this.activeDownloadPromises = new Set();
        this.shuttingDown = false;
        this._loadedPersisted = false;
        this._version = 0;
    }

    _recordHistory(task, status, statusText) {
        if (!task?.uid) return;
        this.recentHistory.delete(task.uid);
        this.recentHistory.set(task.uid, {
            uid: task.uid,
            bvid: task.bvid || '',
            cid: task.cid || null,
            title: task.title || '',
            status,
            statusText,
            stage: status === 'completed' ? 'completed' : null,
            progress: status === 'completed' ? 100 : (Number(task.progress) || 0),
            speed: '0.00',
            downloadedBytes: Number(task.downloadedBytes) || 0,
            totalBytes: Number(task.totalBytes) || 0,
            destDir: this.resolveTaskDir(task),
            filePath: status === 'completed' ? (task.filePath || null) : null,
            error: task.error || null,
            updatedAt: Date.now(),
        });
        while (this.recentHistory.size > 100) {
            const oldestKey = this.recentHistory.keys().next().value;
            this.recentHistory.delete(oldestKey);
        }
    }

    _formatTaskProgress(task) {
        return {
            uid: task.uid,
            bvid: task.bvid || '',
            cid: task.cid || null,
            title: task.title || '',
            status: task.status,
            statusText: task.statusText || '',
            stage: task.stage || null,
            progress: Number(task.progress) || 0,
            speed: task.speed || '0.00',
            downloadedBytes: Number(task.downloadedBytes) || 0,
            totalBytes: Number(task.totalBytes) || 0,
            destDir: this.resolveTaskDir(task),
            filePath: task.filePath || null,
            error: task.error || null,
            isActive: this.activeUid === task.uid,
        };
    }

    getTaskProgress(uid) {
        if (typeof uid !== 'string' || !uid) return null;
        const active = this.tasks.get(uid);
        if (active) return this._formatTaskProgress(active);
        const archived = this.recentHistory.get(uid);
        return archived ? { ...archived, isActive: false } : null;
    }

    getAllProgress() {
        const list = [];
        const summary = {
            total: 0,
            active: 0,
            queued: 0,
            paused: 0,
            failed: 0,
            completed: 0,
            cancelled: 0,
        };

        for (const task of this.tasks.values()) {
            const item = this._formatTaskProgress(task);
            list.push(item);
            if (item.isActive || ['fetching_cid', 'preparing', 'downloading', 'finishing', 'pausing', 'cancelling'].includes(item.status)) {
                summary.active += 1;
            } else if (item.status === 'queued') {
                summary.queued += 1;
            } else if (item.status === 'paused') {
                summary.paused += 1;
            } else if (item.status === 'failed') {
                summary.failed += 1;
            }
        }

        for (const item of this.recentHistory.values()) {
            list.push({ ...item, isActive: false });
            if (item.status === 'completed') summary.completed += 1;
            else if (item.status === 'cancelled') summary.cancelled += 1;
        }

        summary.total = list.length;
        return {
            summary,
            activeUid: this.activeUid,
            tasks: list,
        };
    }

    _serializeTask(task) {
        return {
            ...extractPersistedFields(task),
            status: task.status,
            statusText: task.statusText,
            statusColor: task.statusColor || '',
            isActive: this.activeUid === task.uid,
            pauseRequested: Boolean(task.pauseRequested),
            cancelled: Boolean(task.cancelled),
            finishing: Boolean(task.finishing),
            downloading: Boolean(task.downloading),
            error: task.error || null,
            filePath: task.filePath || null,
        };
    }

    getTaskCount() {
        let count = 0;
        for (const task of this.tasks.values()) {
            if (task.status !== 'failed') count += 1;
        }
        return count;
    }

    getSnapshot() {
        const tasks = [];
        for (const task of this.tasks.values()) {
            tasks.push(this._serializeTask(task));
        }
        return {
            version: this._version,
            tasks,
            activeUid: this.activeUid,
            taskCount: this.getTaskCount(),
        };
    }

    _emitStateChanged() {
        this._version += 1;
        this.emit('state-changed', this.getSnapshot());
    }

    _emitTaskUpdated(task) {
        this._version += 1;
        const snapshot = this._serializeTask(task);
        this.emit('task-updated', snapshot, this.getSnapshot());
    }

    _emitTaskAdded(task) {
        this._version += 1;
        const snapshot = this._serializeTask(task);
        this.emit('task-added', snapshot, this.getSnapshot());
    }

    _emitTaskRemoved(uid, extra = {}) {
        this._version += 1;
        this.emit('task-removed', { uid, ...extra }, this.getSnapshot());
    }

    _emitNotify(type, message, channel = null) {
        this.emit('notify', { type, message, channel });
    }

    savePersistedTasks() {
        if (!this.tasksFilePath) return;
        const tempPath = `${this.tasksFilePath}.tmp`;
        try {
            const list = [];
            for (const task of this.tasks.values()) {
                if (task.cancelled || task.status === 'cancelling') continue;
                list.push(extractPersistedFields(task));
            }
            const dir = path.dirname(this.tasksFilePath);
            if (!fs.existsSync(dir)) {
                fs.mkdirSync(dir, { recursive: true });
            }
            const json = JSON.stringify({ version: PERSIST_VERSION, tasks: list }, null, 2);
            const fd = fs.openSync(tempPath, 'w', 0o600);
            try {
                fs.writeFileSync(fd, json, 'utf8');
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tempPath, this.tasksFilePath);
        } catch (error) {
            console.error('保存下载任务失败:', error);
            try {
                fs.rmSync(tempPath, { force: true });
            } catch {}
            this._emitNotify('error', `保存下载任务失败，重启后可能无法恢复：${error.message}`);
        }
    }

    loadPersistedTasks() {
        if (this._loadedPersisted) return this.getSnapshot();
        this._loadedPersisted = true;
        if (!this.tasksFilePath || !fs.existsSync(this.tasksFilePath)) {
            return this.getSnapshot();
        }
        try {
            const raw = fs.readFileSync(this.tasksFilePath, 'utf8');
            if (!raw) return this.getSnapshot();
            const saved = JSON.parse(raw);
            if (saved.version !== PERSIST_VERSION || !Array.isArray(saved.tasks)
                || saved.tasks.some(task => !isValidPersistedTask(task))) {
                throw new Error('保存的下载任务格式无效');
            }
            this._restoreTaskRecords(saved.tasks);
        } catch (error) {
            console.error('恢复下载任务失败:', error);
            this._emitNotify('error', `恢复下载任务失败：${error.message}`);
        }
        return this.getSnapshot();
    }

    _restoreTaskRecords(taskList) {
        let added = 0;
        for (const rawTask of taskList) {
            if (this.tasks.has(rawTask.uid)) continue;
            const task = {
                ...extractPersistedFields(rawTask),
                resume: true,
                cancelled: false,
                pauseRequested: false,
                finishing: false,
                downloading: false,
                status: 'paused',
                statusText: '已恢复，等待继续',
                statusColor: '',
                error: null,
                filePath: null,
            };
            this.tasks.set(task.uid, task);
            added += 1;
        }
        return added;
    }

    // 兼容从旧版本渲染进程 localStorage 迁移未完成任务
    migrateLegacyTasks(rawJson) {
        this.loadPersistedTasks();
        if (!rawJson) return { success: true, restored: 0, snapshot: this.getSnapshot() };
        try {
            const saved = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
            if (saved?.version !== PERSIST_VERSION || !Array.isArray(saved.tasks)
                || saved.tasks.some(task => !isValidPersistedTask(task))) {
                throw new Error('保存的下载任务格式无效');
            }
            const restored = this._restoreTaskRecords(saved.tasks);
            if (restored > 0) {
                this.savePersistedTasks();
                this._emitStateChanged();
            }
            return { success: true, restored, snapshot: this.getSnapshot() };
        } catch (error) {
            console.error('恢复下载任务失败:', error);
            this._emitNotify('error', `恢复下载任务失败：${error.message}`);
            return { success: false, message: error.message, snapshot: this.getSnapshot() };
        }
    }

    enqueue(taskOrTasks) {
        this.loadPersistedTasks();
        const items = Array.isArray(taskOrTasks) ? taskOrTasks : [taskOrTasks];
        const created = [];
        for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const uid = typeof item.uid === 'string' && TASK_UID_RE.test(item.uid)
                ? item.uid
                : `${Date.now()}${Math.round(Math.random() * 1000)}`;
            if (this.tasks.has(uid)) continue;
            const task = {
                ...extractPersistedFields(item),
                uid,
                folderNames: Array.isArray(item.folderNames) ? [...item.folderNames] : [],
                needFetchCid: item.needFetchCid !== undefined ? Boolean(item.needFetchCid) : !item.cid,
                resume: Boolean(item.resume),
                cancelled: false,
                pauseRequested: false,
                finishing: false,
                downloading: false,
                status: 'queued',
                statusText: '排队中',
                statusColor: '',
                error: null,
                filePath: null,
            };
            this.tasks.set(uid, task);
            this.queue.push(uid);
            created.push(this._serializeTask(task));
            this._emitTaskAdded(task);
        }
        this.savePersistedTasks();
        this._emitStateChanged();
        this.processQueue();
        return created;
    }

    async pauseTask(uid) {
        const task = this.tasks.get(uid);
        if (!task || task.pauseRequested || task.cancelled || task.finishing
            || task.status === 'paused' || task.status === 'failed') {
            return { success: false };
        }
        if (this.activeUid !== uid) {
            this.queue = this.queue.filter(id => id !== uid);
            task.status = 'paused';
            task.statusText = '已暂停';
            task.statusColor = '';
            this.savePersistedTasks();
            this._emitTaskUpdated(task);
            this._emitStateChanged();
            this.processQueue();
            return { success: true };
        }

        const prev = {
            status: task.status,
            statusText: task.statusText,
            statusColor: task.statusColor,
        };
        const restoreStatus = () => {
            task.pauseRequested = false;
            if (task.downloading) {
                task.status = prev.status;
                task.statusText = prev.statusText;
                task.statusColor = prev.statusColor;
                this._emitTaskUpdated(task);
                this._emitStateChanged();
            }
        };

        task.pauseRequested = true;
        task.status = 'pausing';
        task.statusText = '正在暂停...';
        task.statusColor = 'var(--warn)';
        this._emitTaskUpdated(task);
        this._emitStateChanged();

        if (task.downloading) {
            try {
                const result = this.pauseDownload(uid);
                if (!result.success && task.pauseRequested) {
                    restoreStatus();
                    this._emitNotify('error', result.message || '任务已经结束，无法暂停');
                }
                return result;
            } catch (error) {
                restoreStatus();
                this._emitNotify('error', `暂停失败：${error.message}`);
                return { success: false, message: error.message };
            }
        } else {
            this.preparationInterrupts.get(uid)?.();
            return { success: true };
        }
    }

    resumeTask(uid) {
        const task = this.tasks.get(uid);
        if (!task || task.status !== 'paused') return { success: false };
        task.pauseRequested = false;
        task.cancelled = false;
        task.status = 'queued';
        task.statusText = '排队中';
        task.statusColor = '';
        this.queue.push(uid);
        this.savePersistedTasks();
        this._emitTaskUpdated(task);
        this._emitStateChanged();
        this.processQueue();
        return { success: true };
    }

    cancelTask(uid) {
        const task = this.tasks.get(uid);
        if (!task || task.status === 'failed') return { success: false };
        const isCurrent = this.activeUid === uid;
        if (!isCurrent) {
            const wasPaused = task.status === 'paused';
            this._recordHistory(task, 'cancelled', '已取消');
            this.queue = this.queue.filter(id => id !== uid);
            this.tasks.delete(uid);
            this.savePersistedTasks();
            this._emitTaskRemoved(uid, { cancelled: true });
            this._emitStateChanged();
            if (wasPaused || task.resume) {
                this.cleanupDownload(task).catch(error => {
                    this._emitNotify('error', `清理下载任务失败：${error.message}`);
                });
            }
            this.processQueue();
            return { success: true };
        }

        task.cancelled = true;
        task.status = 'cancelling';
        task.statusText = '正在取消...';
        task.statusColor = 'var(--warn)';
        this.savePersistedTasks();
        this._emitTaskUpdated(task);
        this._emitStateChanged();
        this.preparationInterrupts.get(uid)?.();
        this.cancelDownload(uid);
        return { success: true };
    }

    retryTask(uid) {
        const task = this.tasks.get(uid);
        if (!task || task.status !== 'failed') return { success: false };
        task.resume = true;
        task.cancelled = false;
        task.pauseRequested = false;
        task.needFetchCid = !task.cid;
        task.error = null;
        task.status = 'queued';
        task.statusText = '等待重试';
        task.statusColor = '';
        this.queue.push(uid);
        this.savePersistedTasks();
        this._emitTaskUpdated(task);
        this._emitStateChanged();
        this.processQueue();
        return { success: true };
    }

    async deleteFailedTask(uid) {
        const task = this.tasks.get(uid);
        if (!task || task.status !== 'failed') return { success: false };
        this.tasks.delete(uid);
        this.savePersistedTasks();
        this._emitTaskRemoved(uid, { deleted: true });
        this._emitStateChanged();
        await this.cleanupDownload({
            uid: task.uid,
            title: task.title,
            folderNames: task.folderNames || [],
            destDir: task.destDir,
        });
        return { success: true };
    }

    _finishPausedTask(task) {
        task.pauseRequested = false;
        task.resume = true;
        task.status = 'paused';
        task.statusText = '已暂停';
        task.statusColor = 'var(--warn)';
        this.queue = this.queue.filter(id => id !== task.uid);
        this._emitTaskUpdated(task);
    }

    _finishCancelledTask(task) {
        this._recordHistory(task, 'cancelled', '已取消');
        this.queue = this.queue.filter(id => id !== task.uid);
        this.tasks.delete(task.uid);
        this._emitTaskRemoved(task.uid, { cancelled: true });
    }

    async processQueue() {
        this.savePersistedTasks();
        this._emitStateChanged();
        if (this.activeUid || this.queue.length < 1 || this.shuttingDown) return;

        const uid = this.queue[0];
        const currentTask = this.tasks.get(uid);
        if (!currentTask) {
            this.queue.shift();
            this.processQueue();
            return;
        }

        this.activeUid = uid;
        let completed = false;
        let paused = false;
        let cancelled = false;

        try {
            if (!currentTask.cid || currentTask.needFetchCid) {
                currentTask.status = 'fetching_cid';
                currentTask.statusText = '获取CID中';
                currentTask.statusColor = 'var(--brand)';
                this._emitTaskUpdated(currentTask);
                this._emitStateChanged();

                const interrupted = new Promise(resolve => {
                    this.preparationInterrupts.set(currentTask.uid, () => resolve(null));
                });
                const videoInfo = await Promise.race([
                    this.fetchVideoInfo(currentTask.bvid),
                    interrupted,
                ]);
                this.preparationInterrupts.delete(currentTask.uid);
                if (currentTask.cancelled) {
                    cancelled = true;
                    this._finishCancelledTask(currentTask);
                    return;
                }
                if (currentTask.pauseRequested) {
                    paused = true;
                    this._finishPausedTask(currentTask);
                    return;
                }
                if (!videoInfo?.success || !videoInfo.data?.cid) {
                    throw new Error(`获取CID失败：${videoInfo?.message || '未知错误'}`);
                }

                currentTask.cid = videoInfo.data.cid;
                if (!currentTask.duration && videoInfo.data.duration) {
                    currentTask.duration = Number(videoInfo.data.duration) || 0;
                }
                currentTask.needFetchCid = false;
            }

            currentTask.status = 'preparing';
            currentTask.statusText = '准备下载中';
            currentTask.statusColor = 'var(--brand)';
            currentTask.downloading = true;
            this._emitTaskUpdated(currentTask);
            this._emitStateChanged();

            const runner = this._runDownloadTarget || ((payload) => this.runDownloadTarget(payload));
            const result = await runner(extractPersistedFields(currentTask));
            currentTask.downloading = false;

            if (result?.paused && !currentTask.cancelled) {
                paused = true;
                this._finishPausedTask(currentTask);
                return;
            }
            currentTask.pauseRequested = false;
            if (!result?.success && (result?.cancelled || currentTask.cancelled)) {
                cancelled = true;
                this._finishCancelledTask(currentTask);
                return;
            }
            if (!result?.success) {
                throw new Error(result?.message || '未知错误');
            }

            currentTask.filePath = result.filePath || null;
            currentTask.finishing = true;
            currentTask.status = 'finishing';
            this._emitTaskUpdated(currentTask);
            this._emitStateChanged();

            await this._runPostDownloadSidecars(currentTask);

            completed = true;
            this._recordHistory(currentTask, 'completed', '下载完成');
            this.tasks.delete(currentTask.uid);
            this._emitTaskRemoved(currentTask.uid, { completed: true, filePath: currentTask.filePath });
        } catch (error) {
            if (currentTask.cancelled) {
                cancelled = true;
                this._finishCancelledTask(currentTask);
                return;
            }
            console.error(`下载 ${currentTask.title} 失败:`, error);
            this._emitNotify('error', `下载 ${currentTask.title} 失败：${error.message}`);
            currentTask.status = 'failed';
            currentTask.statusText = '下载失败';
            currentTask.statusColor = 'var(--err)';
            currentTask.error = error.message;
            this._emitTaskUpdated(currentTask);
        } finally {
            this.preparationInterrupts.delete(currentTask.uid);
            currentTask.downloading = false;
            currentTask.pauseRequested = false;
            currentTask.finishing = false;
            this.queue = this.queue.filter(id => id !== currentTask.uid);
            this.activeUid = null;
            this.processQueue();
            if (completed && !paused && !cancelled) {
                try {
                    await this.cleanupDownload(currentTask);
                } catch (error) {
                    console.error('清理已完成任务失败:', error);
                    this._emitNotify('error', `清理已完成任务失败：${error.message}`);
                }
            }
        }
    }

    async _runPostDownloadSidecars(task) {
        if (task.subtitleLanguage) {
            try {
                const playerConfig = await this.fetchPlayerConfig(task.bvid, task.cid);
                if (!playerConfig?.success) {
                    this._emitNotify('error', `获取 ${task.title} 的字幕信息失败：${playerConfig?.message || '未知错误'}`);
                } else {
                    const subtitles = playerConfig.data?.data?.subtitle?.subtitles || [];
                    const subtitle = subtitles.find(item =>
                        String(item.lan || item.id || '') === task.subtitleLanguage
                    );
                    if (subtitle?.subtitle_url) {
                        const subtitleResult = await this.downloadSubtitle({
                            subtitleUrl: subtitle.subtitle_url,
                            language: subtitle.lan || task.subtitleLanguage,
                            title: task.title,
                            bvid: task.bvid,
                            folderNames: task.folderNames || [],
                            destDir: task.destDir,
                        });
                        if (subtitleResult?.success) {
                            this._emitNotify('success', '字幕下载完成');
                        } else {
                            this._emitNotify('error', `字幕下载失败：${task.title}，${subtitleResult?.message || '未知错误'}`);
                        }
                    } else if (subtitle) {
                        this._emitNotify('error', `字幕下载失败：${task.title}，字幕地址缺失`);
                    }
                }
            } catch (error) {
                this._emitNotify('error', `字幕下载失败：${task.title}，${error.message || '未知错误'}`);
            }
        }

        const sidecars = [
            ['弹幕', () => task.danmu ? this.downloadDanmuSidecar({
                cid: task.cid,
                title: task.title,
                duration: task.duration,
                folderNames: task.folderNames,
                destDir: task.destDir,
            }) : undefined],
            ['封面', () => (task.cover && task.coverUrl) ? this.downloadCoverSidecar({
                url: task.coverUrl,
                title: task.title,
                folderNames: task.folderNames,
                destDir: task.destDir,
            }) : undefined],
        ];
        for (const [label, run] of sidecars) {
            try {
                await run();
            } catch (error) {
                console.error(`${label}下载失败:`, error);
                this._emitNotify('error', `${label}下载失败：${task.title}，${error.message}`);
            }
        }
    }

    // ------------------ 底层业务执行（与原 ipc/download.js 行为保持逐行一致） ------------------

    resolveTaskDir(payload) {
        if (typeof payload?.destDir === 'string' && payload.destDir.trim().length > 0) {
            return payload.destDir.trim();
        }
        return this.setting.resolveDownloadDir(payload?.folderNames);
    }

    getTaskPaths(payload) {
        if (typeof payload?.uid !== 'string' || !TASK_UID_RE.test(payload.uid)) {
            throw new Error('下载任务 UID 无效');
        }
        const title = sanitizePath(String(payload.title || ''));
        if (!title) throw new Error('下载任务标题为空');
        const dir = this.resolveTaskDir(payload);
        const suffix = payload.uid;
        return {
            dir,
            title,
            audio: path.join(dir, `${title}_audio_${suffix}.m4s`),
            video: path.join(dir, `${title}_video_${suffix}.m4s`),
            state: path.join(dir, `${title}_download_${suffix}.json`),
            output: ext => path.join(dir, `${title}_output_${suffix}.${ext}`),
        };
    }

    getDownloadFunction(engine = this.setting.getDownloadEngine() || 'node-multi') {
        if (engine === 'node') {
            return this.downloadFileWithGot;
        }
        return this.downloadFileWithGotMulti;
    }

    applyCdnHost(url) {
        return applyDownloadCdnHost(url, this.setting.getCdnHost());
    }

    async cleanupDownload(payload) {
        const paths = this.getTaskPaths(payload);
        const targets = [paths.video, paths.audio].flatMap(p => [
            p, `${p}.tmp`, `${p}.dstate.json`
        ]);
        targets.push(paths.state, `${paths.state}.tmp`, ...['mp4', 'mkv', 'm4a', 'flac'].map(paths.output));
        await removeFilesWithRetry(targets);
        return { success: true };
    }

    cancelDownload(uid) {
        const controller = this.downloadControllers.get(uid);
        if (!controller) return { success: false };
        controller.abort();
        return { success: true };
    }

    pauseDownload(uid) {
        const controller = this.downloadControllers.get(uid);
        if (!controller) return { success: false, message: '任务已经结束，无法暂停' };
        controller.abort('pause');
        return { success: true };
    }

    async fetchVideoInfo(bvid) {
        if (this._fetchVideoInfo) {
            return this._fetchVideoInfo(bvid);
        }
        return this.biliApi.getVideoInfo(bvid);
    }

    async fetchPlayerConfig(bvid, cid) {
        if (this._fetchPlayerConfig) {
            return this._fetchPlayerConfig(bvid, cid);
        }
        return this.biliApi.getPlayerConfig(bvid, cid);
    }

    async downloadSubtitle(payload) {
        if (this._downloadSubtitle) {
            return this._downloadSubtitle(payload);
        }
        return this.sidecarDownloader.downloadSubtitle(payload);
    }

    async downloadDanmuSidecar(payload) {
        if (this._downloadDanmu) {
            return this._downloadDanmu(payload);
        }
        return this.sidecarDownloader.downloadDanmu(payload, {
            onProgress: ({ status, message }) => this._emitNotify(status, message, 'downloadDanmuProgress'),
        });
    }

    async downloadCoverSidecar(payload) {
        if (this._downloadCover) {
            return this._downloadCover(payload);
        }
        return this.sidecarDownloader.downloadCover(payload, {
            onProgress: ({ status, message }) => this._emitNotify(status, message, 'downloadCoverProgress'),
        });
    }

    async getUpToDateUrl(bvid, cid, options = {}, signal) {
        try {
            // 下载暂停/取消时 signal 会同时中止请求与等待中的验证码
            const response = await this.biliApi.getPlayUrl(bvid, cid, {
                ensureBuvid: false,
                includeWebLocation: false,
                signal,
                transport: 'fetch',
            });

            if (!response.ok) {
                return { success: false, message: '网络请求失败' };
            }

            const json = response.body;
            if (json.code !== 0) {
                return { success: false, message: json.message || '获取视频流信息失败' };
            }

            const dash = json?.data?.dash;
            if (!dash || !Array.isArray(dash.video) || !Array.isArray(dash.audio)) {
                return { success: false, message: '未找到可下载的 DASH 资源' };
            }

            const parsedVideoIndex = parseInt(options.videoIndex);
            const parsedAudioIndex = parseInt(options.audioIndex);

            let preferredVideoQualityId = parseInt(options.videoQualityId);
            let preferredVideoCodec = String(options.videoCodec || '').toLowerCase();

            if (!Number.isFinite(preferredVideoQualityId) && Number.isInteger(parsedVideoIndex) && parsedVideoIndex >= 0 && parsedVideoIndex < dash.video.length) {
                preferredVideoQualityId = parseInt(dash.video[parsedVideoIndex].id);
                if (!preferredVideoCodec) {
                    preferredVideoCodec = getCodecPrefix(dash.video[parsedVideoIndex].codecs);
                }
            }

            let selectedVideo = null;
            if (parsedVideoIndex !== -1) {
                selectedVideo = pickVideoStream(dash.video, preferredVideoQualityId, preferredVideoCodec);
                if (!selectedVideo || !selectedVideo.baseUrl) {
                    return { success: false, message: '未找到可用视频流（已尝试同清晰度与降档）' };
                }
            }

            // 音频候选合并有损/无损/杜比，后续统一按同档与降档规则选择。
            const audioCandidates = Array.isArray(dash.audio) ? [...dash.audio] : [];
            if (dash.flac && dash.flac.audio) {
                audioCandidates.push(dash.flac.audio);
            }
            if (dash.dolby && Array.isArray(dash.dolby.audio) && dash.dolby.audio.length > 0) {
                audioCandidates.push(dash.dolby.audio[0]);
            }

            let preferredAudioQualityId = parseInt(options.audioQualityId);
            let preferredAudioCodec = String(options.audioCodec || '').toLowerCase();

            if (!Number.isFinite(preferredAudioQualityId)) {
                preferredAudioQualityId = parsedAudioIndex;
            }
            if (!preferredAudioCodec) {
                const oldMatched = audioCandidates.find(item => parseInt(item.id) === parsedAudioIndex);
                if (oldMatched) {
                    preferredAudioCodec = getCodecPrefix(oldMatched.codecs);
                }
            }

            const selectedAudio = pickAudioStream(audioCandidates, preferredAudioQualityId, preferredAudioCodec);
            if (!selectedAudio || !selectedAudio.baseUrl) {
                return { success: false, message: '未找到可用音频流（已尝试同音质与降档）' };
            }

            return {
                success: true,
                videoUrl: parsedVideoIndex === -1 ? null : selectedVideo.baseUrl,
                audioUrl: selectedAudio.baseUrl,
                selectedVideoId: selectedVideo ? parseInt(selectedVideo.id) : -1,
                selectedAudioId: parseInt(selectedAudio.id),
                selectedVideoCodec: selectedVideo ? getCodecPrefix(selectedVideo.codecs) : '',
                selectedAudioCodec: getCodecPrefix(selectedAudio.codecs),
            };
        } catch (error) {
            return { success: false, message: '发生错误: ' + error.message };
        }
    }

    runDownloadTarget(payload) {
        if (this.shuttingDown) {
            return Promise.resolve({ success: false, paused: true, message: '应用正在关闭' });
        }
        const taskPromise = (async () => {
            let {
                uid,
                bvid,
                cid,
                title,
                audioIndex,
                videoIndex,
                audioQualityId,
                audioCodec,
                videoQualityId,
                videoCodec,
            } = payload;
            const paths = this.getTaskPaths(payload);
            title = paths.title;
            const downloadDir = paths.dir;
            const controller = new AbortController();
            const signal = controller.signal;
            this.downloadControllers.set(uid, controller);
            const videoPath = paths.video;
            const audioPath = paths.audio;
            let outputPath;
            let m4aOutputPath;
            let outputFormat;
            let finalOutputPath;
            const audioOnly = parseInt(videoIndex) === -1;
            let checkpoint;
            let resumeEnabled = false;
            let mergeStarted = false;
            let keepPartial = payload.resume === true;
            this.activeDownloadCount += 1;

            try {
                if (!fs.existsSync(downloadDir)) {
                    fs.mkdirSync(downloadDir, { recursive: true });
                }
                checkpoint = payload.resume ? loadCheckpoint(paths.state) : null;
                if (checkpoint?.completed && checkpoint.outputPath
                    && path.dirname(checkpoint.outputPath) === downloadDir && fs.existsSync(checkpoint.outputPath)) {
                    finalOutputPath = checkpoint.outputPath;
                    keepPartial = true;
                    return { success: true, filePath: finalOutputPath };
                }
                const engine = checkpoint?.engine || this.setting.getDownloadEngine() || 'node-multi';
                const isMultiEngine = engine !== 'node';
                resumeEnabled = isMultiEngine && this.setting.getNodeResumeEnabled();
                const resuming = payload.resume === true && !!checkpoint;
                const tempPathsToClean = resuming ? [] : [audioPath, `${audioPath}.tmp`, `${audioPath}.dstate.json`];
                if (!audioOnly && !resuming) tempPathsToClean.push(videoPath, `${videoPath}.tmp`, `${videoPath}.dstate.json`);
                await removeFilesWithRetry(tempPathsToClean);
                checkpoint ||= { version: 1, engine };

                // 局部通知函数，绑定当前任务的 uid
                const STAGE_UI = {
                    audio: { text: '下载音频中', color: 'var(--brand)' },
                    video: { text: '下载视频中', color: 'var(--brand)' },
                    converting: { text: '正在转码中...', color: 'var(--warn)' },
                    merging: { text: '正在合并中...', color: 'var(--warn)' },
                    refreshing: { text: '链接失效，正在重新获取...', color: 'var(--warn)' },
                };
                const notifyProgress = (progress, speed, avId, downloadedBytes = 0, totalBytes = 0) => {
                    if (speed === 'NaN' || isNaN(Number(speed))) return;
                    const task = this.tasks.get(uid);
                    if (task && !task.pauseRequested && !task.cancelled) {
                        task.status = 'downloading';
                        task.progress = Number(progress) || 0;
                        task.stage = avId;
                        task.speed = String(speed);
                        task.downloadedBytes = Number(downloadedBytes) || 0;
                        task.totalBytes = Number(totalBytes) || 0;
                        if (STAGE_UI[avId]) {
                            task.statusText = STAGE_UI[avId].text;
                            task.statusColor = STAGE_UI[avId].color;
                        }
                    }
                    this.emit('progress', {
                        progress,
                        speed,
                        currentUid: uid,
                        avId,
                        downloadedBytes: Number(downloadedBytes) || 0,
                        totalBytes: Number(totalBytes) || 0,
                    });
                };

                const downloadHeaders = buildCdnHeaders(bvid);
                const downloadFunc = this.getDownloadFunction(engine);
                let videoStream;
                const refreshStreams = async () => {
                    const fresh = await this.getUpToDateUrl(bvid, cid, {
                        audioIndex, videoIndex, audioQualityId, audioCodec, videoQualityId, videoCodec,
                    }, signal);
                    if (signal.aborted) throw createCancelError();
                    if (!fresh.success) throw new Error(`获取视频流失败：${fresh.message}`);
                    const audioResource = new URL(fresh.audioUrl).pathname;
                    const videoResource = fresh.videoUrl ? new URL(fresh.videoUrl).pathname : null;
                    if (checkpoint.audioResource && (checkpoint.audioResource !== audioResource
                        || checkpoint.videoResource !== videoResource)) {
                        await removeFilesWithRetry([audioPath, videoPath].flatMap(p => [p, `${p}.tmp`, `${p}.dstate.json`]));
                        checkpoint.audioComplete = false;
                        checkpoint.videoComplete = false;
                    }
                    Object.assign(checkpoint, { audioResource, videoResource, completed: false });
                    saveCheckpoint(paths.state, checkpoint);
                    videoStream = fresh;
                    outputFormat = this.setting.resolveOutputFormat({
                        audioId: fresh.selectedAudioId, audioCodec: fresh.selectedAudioCodec,
                    });
                    outputPath = paths.output(outputFormat);
                    const audioExt = fresh.selectedAudioId === 30251 ? 'flac' : fresh.selectedAudioId === 30250 ? 'mkv' : 'm4a';
                    m4aOutputPath = paths.output(audioExt);
                };
                await refreshStreams();
                keepPartial = false;
                let urlRefreshes = 0;
                for (;;) {
                    try {
                        if (signal.aborted) throw createCancelError();
                        if (!checkpoint.audioComplete || !fs.existsSync(audioPath)) {
                            await downloadFunc(
                                this.applyCdnHost(videoStream.audioUrl), audioPath, downloadHeaders,
                                (percent, speed, downloaded, total) => notifyProgress(percent, speed, 'audio', downloaded, total),
                                undefined, this.setting.getConcurrency(), signal, { resume: isMultiEngine }
                            );
                            checkpoint.audioComplete = true;
                            saveCheckpoint(paths.state, checkpoint);
                        }
                        if (signal.aborted) throw createCancelError();
                        if (!audioOnly && (!checkpoint.videoComplete || !fs.existsSync(videoPath))) {
                            notifyProgress(0, '0.00', 'video');
                            await downloadFunc(
                                this.applyCdnHost(videoStream.videoUrl), videoPath, downloadHeaders,
                                (percent, speed, downloaded, total) => notifyProgress(percent, speed, 'video', downloaded, total),
                                undefined, this.setting.getConcurrency(), signal, { resume: isMultiEngine }
                            );
                            checkpoint.videoComplete = true;
                            saveCheckpoint(paths.state, checkpoint);
                        }
                        if (signal.aborted) throw createCancelError();
                        break;
                    } catch (error) {
                        if (signal.aborted || !isUrlRefreshableError(error) || urlRefreshes >= MAX_URL_REFRESHES) throw error;
                        urlRefreshes += 1;
                        console.warn(`⚠️ [${title}] 下载链接失效，刷新地址 (${urlRefreshes}/${MAX_URL_REFRESHES})`);
                        notifyProgress(0, '0.00', 'refreshing');
                        await refreshStreams();
                    }
                }

                if (audioOnly) {
                    const audioExt = path.extname(m4aOutputPath).replace('.', '').toUpperCase();
                    console.log(`⏳ [${title}] 正在转换为 ${audioExt} 格式...`);
                    notifyProgress(100, '0.00', 'converting');
                    mergeStarted = true;

                    const jsAudio = this.media.checkAudioConversion(audioPath, m4aOutputPath);
                    if (!jsAudio.supported) {
                        console.error(`❌ [${title}] js-media 无法转换为 ${audioExt}：${jsAudio.reason}`);
                        return {
                            success: false,
                            message: `无法转换为 ${audioExt}：${jsAudio.reason}`,
                        };
                    }

                    try {
                        await this.media.convertBiliM4sAudio(audioPath, m4aOutputPath, { signal });
                        if (signal.aborted) throw createCancelError();
                        console.log(`✅ [${title}] 转换为 ${audioExt} 完成 (js-media)`);
                    } catch (err) {
                        if (signal.aborted) throw createCancelError();
                        console.error(`❌ [${title}] 转换为 ${audioExt} 出错 (js-media)`);
                        console.error('err.message:', err.message);
                        return {
                            success: false,
                            message: err.message || '音频转换失败',
                        };
                    }
                } else {
                    console.log(`⏳ [${title}] 正在合并...`);
                    notifyProgress(100, '0.00', 'merging');
                    mergeStarted = true;
                    try {
                        await this.media.mergeBiliM4sToFile(videoPath, audioPath, outputPath, { title, signal });
                        if (signal.aborted) throw createCancelError();
                        console.log(`✅ [${title}] 转换完成`);
                    } catch (err) {
                        if (signal.aborted) throw createCancelError();
                        console.error(`❌ [${title}] 合并出错`);
                        console.error('err.message:', err.message);
                        console.error('full err:', err);
                        return {
                            success: false,
                            message: err.message || '音视频合并失败',
                        };
                    }
                }

                const tempOutputPath = audioOnly ? m4aOutputPath : outputPath;
                const ext = path.extname(tempOutputPath).slice(1);
                const destination = getAvailableOutputPath(downloadDir, title, ext);
                Object.assign(checkpoint, { completed: true, outputPath: destination });
                saveCheckpoint(paths.state, checkpoint);
                fs.renameSync(tempOutputPath, destination);
                finalOutputPath = destination;
                keepPartial = true;
            } catch (err) {
                if (isCancelError(err) || signal.aborted) {
                    if (signal.reason === 'pause') {
                        keepPartial = true;
                        if (checkpoint) saveCheckpoint(paths.state, checkpoint);
                        if (mergeStarted) await removeFilesWithRetry([audioOnly ? m4aOutputPath : outputPath]);
                        console.log(`⏸ [${title}] 下载已暂停，保留断点`);
                        return { success: false, paused: true, message: '下载已暂停' };
                    }
                    console.log(`🛑 [${title}] 下载已取消，清理文件`);
                    const partialPaths = [videoPath, audioPath, ...(mergeStarted ? [outputPath, m4aOutputPath] : [])].flatMap(p => [
                        p, `${p}.tmp`, `${p}.dstate.json`,
                    ]);
                    await removeFilesWithRetry(partialPaths);
                    return { success: false, cancelled: true, message: '下载已取消' };
                }
                console.error(`❌ [${title}] 出错：`, err);
                keepPartial = !!checkpoint && (resumeEnabled || payload.resume === true || isUrlRefreshableError(err));
                if (!keepPartial) {
                    await removeFilesWithRetry([videoPath, audioPath].flatMap(p => [`${p}.tmp`, `${p}.dstate.json`]));
                }
                return {
                    success: false,
                    message: err?.message ? `下载或合并出错: ${err.message}` : '下载或合并出错',
                };
            } finally {
                this.downloadControllers.delete(uid);
                this.activeDownloadCount -= 1;
                if (!keepPartial) await removeFilesWithRetry([paths.state, `${paths.state}.tmp`]);
                if (!keepPartial && mergeStarted) {
                    await removeFilesWithRetry([audioOnly ? m4aOutputPath : outputPath]);
                }
                try {
                    if (!keepPartial || finalOutputPath) {
                        if (!audioOnly && fs.existsSync(videoPath)) fs.unlinkSync(videoPath);
                        if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
                    }
                } catch (cleanupErr) {
                    console.warn('⚠️ 清理临时文件失败:', cleanupErr.message);
                }
            }

            this.emit('finished', uid);
            return { success: true, filePath: finalOutputPath };
        })();
        this.activeDownloadPromises.add(taskPromise);
        taskPromise.finally(() => this.activeDownloadPromises.delete(taskPromise));
        return taskPromise;
    }

    hasActiveDownloads() {
        return this.activeDownloadCount > 0 || this.activeUid !== null;
    }

    async pauseAllDownloads(timeoutMs = 5000) {
        this.shuttingDown = true;
        for (const interrupt of this.preparationInterrupts.values()) {
            try { interrupt(); } catch {}
        }
        for (const controller of this.downloadControllers.values()) {
            controller.abort('pause');
        }
        if (this.activeDownloadPromises.size > 0) {
            await Promise.race([
                Promise.allSettled([...this.activeDownloadPromises]),
                new Promise(resolve => setTimeout(resolve, timeoutMs)),
            ]);
        }
        this.savePersistedTasks();
    }
}

module.exports = {
    DownloadManager,
    pickVideoStream,
    pickAudioStream,
    getCodecPrefix,
};
