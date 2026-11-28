const $taskCount = document.getElementById('taskCount');
const $downloadDanmuCheckbox = document.getElementById("downloadDanmuCheckbox");
const $downloadCoverCheckbox = document.getElementById("downloadCoverCheckbox");

// 平滑下载速度，alpha 越小越平滑
class SpeedSmoother {
    constructor(alpha = 0.4, digits = 2) {
        this.alpha = alpha;
        this.digits = digits;
        this.smoothedValue = null;
    }

    /**
     * 输入: 速度字符串（如 "1.25", "800", "0.00"）
     * 输出: 平滑后的速度字符串（保留 this.digits 位小数）
     */
    update(speedStr) {
        const current = parseFloat(speedStr);

        // 如果解析失败，直接返回原字符串
        if (isNaN(current)) return speedStr;

        if (this.smoothedValue === null) {
            this.smoothedValue = current;
        } else {
            // 指数平滑
            this.smoothedValue =
                this.alpha * current +
                (1 - this.alpha) * this.smoothedValue;
        }

        // 返回字符串，保留指定小数
        return this.smoothedValue.toFixed(this.digits);
    }

    /**
     * 重置平滑状态
     */
    reset() {
        this.smoothedValue = null;
    }
}

const speedSmoothers = new Map();
const lastAvIdMap = new Map();
const lastTextUpdateTimeMap = new Map();
const TEXT_UPDATE_INTERVAL_MS = 1000; // 文字类信息（大小、速度、百分比、预计时间）节流为每 1 秒更新一次，避免频繁跳动

// 仅用于渲染和右键菜单判断的只读任务视图缓存（真相源在主进程 DownloadManager）
const taskViewMap = new Map();
let lastSnapshotVersion = -1;

function getSpeedSmoother(uid) {
    if (!speedSmoothers.has(uid)) {
        speedSmoothers.set(uid, new SpeedSmoother(0.1));
    }
    return speedSmoothers.get(uid);
}

// 格式化字节大小函数
function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / Math.pow(1024, i);
    return `${value.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

// 格式化预计剩余时间（ETA）函数
function formatETA(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds === Infinity) {
        return '--:--';
    }
    const s = Math.round(seconds);
    const hours = Math.floor(s / 3600);
    const minutes = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hours > 0) {
        return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function clearProgressState(uid) {
    speedSmoothers.delete(uid);
    lastAvIdMap.delete(uid);
    lastTextUpdateTimeMap.delete(uid);
}

function removeTaskUi(uid) {
    clearProgressState(uid);
    taskViewMap.delete(uid);
    document.getElementById(`task-${uid}`)?.remove();
}

function updateTaskCount(snapshot) {
    if (snapshot && typeof snapshot.taskCount === 'number') {
        $taskCount.innerText = snapshot.taskCount;
        return;
    }
    let count = 0;
    for (const task of taskViewMap.values()) {
        if (task.status !== 'failed') count += 1;
    }
    $taskCount.innerText = count;
}

// 将主进程下发的任务状态同步到对应 DOM 节点（保持原有视觉样式与文案完全一致）
function applyTaskStateToDom(task, prevStatus = null) {
    if (task.status === 'finishing') {
        return;
    }
    const uid = task.uid;
    if (!document.getElementById(`task-${uid}`)) {
        displayTasks(task);
    }

    const statusEl = document.getElementById(`status-${uid}`);
    const speedEl = document.getElementById(`speed-${uid}`);
    const progressEl = document.getElementById(`progress-${uid}`);
    const etaEl = document.getElementById(`eta-${uid}`);
    const percentEl = document.getElementById(`percent-${uid}`);

    if (task.status === 'failed') {
        if (statusEl) {
            statusEl.textContent = task.statusText || '下载失败';
            statusEl.style.color = task.statusColor || 'var(--err)';
        }
        if (speedEl) speedEl.textContent = '0.00';
        if (progressEl) progressEl.style.background = 'var(--err)';
        if (etaEl) etaEl.textContent = '--:--';
        if (percentEl) {
            percentEl.textContent = '失败';
            percentEl.style.color = 'var(--err)';
        }
        clearProgressState(uid);
        return;
    }

    if (prevStatus === 'failed' && task.status === 'queued') {
        if (progressEl) progressEl.style.background = '';
        if (percentEl) {
            percentEl.style.color = '';
            percentEl.textContent = '0%';
        }
    }

    if (task.status === 'paused') {
        if (statusEl) {
            statusEl.textContent = task.statusText || '已暂停';
            statusEl.style.color = task.statusColor || '';
        }
        if (speedEl) speedEl.textContent = '0.00';
        if (etaEl) etaEl.textContent = '--:--';
        clearProgressState(uid);
        return;
    }

    if (statusEl && task.statusText) {
        statusEl.textContent = task.statusText;
        statusEl.style.color = task.statusColor || '';
    }
}

function syncTasksSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.tasks)) return;
    if (typeof snapshot.version === 'number') {
        if (snapshot.version < lastSnapshotVersion) return;
        lastSnapshotVersion = snapshot.version;
    }
    const activeSet = new Set();
    for (const task of snapshot.tasks) {
        activeSet.add(task.uid);
        const prev = taskViewMap.get(task.uid);
        taskViewMap.set(task.uid, task);
        if (!prev || prev.status !== task.status || prev.statusText !== task.statusText || prev.statusColor !== task.statusColor) {
            applyTaskStateToDom(task, prev?.status || null);
        }
    }
    for (const uid of [...taskViewMap.keys()]) {
        if (!activeSet.has(uid)) {
            removeTaskUi(uid);
        }
    }
    updateTaskCount(snapshot);
}

const unsubscribe = window.electronAPI.on('download-progress', (data) => {
    const task = taskViewMap.get(data.currentUid);
    if (!task || task.pauseRequested || task.cancelled
        || task.status === 'pausing' || task.status === 'paused'
        || task.status === 'cancelling' || task.status === 'failed') {
        return;
    }

    const progressEl = document.getElementById(`progress-${data.currentUid}`);
    const percentEl = document.getElementById(`percent-${data.currentUid}`);
    const statusEl = document.getElementById(`status-${data.currentUid}`);
    const speedEl = document.getElementById(`speed-${data.currentUid}`);
    const sizeEl = document.getElementById(`size-${data.currentUid}`);
    const etaEl = document.getElementById(`eta-${data.currentUid}`);

    if (!progressEl || !statusEl || !speedEl) {
        console.warn(`找不到对应的UI元素，uid: ${data.currentUid}`);
        return;
    }

    // 进度条保持高频实时更新（保留小数精度，平滑动画）
    progressEl.style.width = `${data.progress}%`;

    const avIdChanged = lastAvIdMap.get(data.currentUid) !== data.avId;
    if (avIdChanged) {
        lastAvIdMap.set(data.currentUid, data.avId);
        getSpeedSmoother(data.currentUid).reset();
    }

    if (data.avId === "audio") {
        statusEl.textContent = "下载音频中";
        statusEl.style.color = "var(--brand)";
    } else if (data.avId === "video") {
        statusEl.textContent = "下载视频中";
        statusEl.style.color = "var(--brand)";
    } else if (data.avId === "converting") {
        statusEl.textContent = "正在转码中...";
        statusEl.style.color = "var(--warn)";
    } else if (data.avId === "merging") {
        statusEl.textContent = "正在合并中...";
        statusEl.style.color = "var(--warn)";
    } else if (data.avId === "refreshing") {
        statusEl.textContent = "链接失效，正在重新获取...";
        statusEl.style.color = "var(--warn)";
    }

    // 每次高频数据到达时，持续平滑速度采样
    const smoother = getSpeedSmoother(data.currentUid);
    const smoothedSpeedStr = smoother.update(data.speed);

    // 文字类信息（大小、速度、整数百分比、预计时间）节流更新，避免过快刷新造成视觉疲劳与跳动
    const now = Date.now();
    const lastUpdate = lastTextUpdateTimeMap.get(data.currentUid) || 0;
    const isSpecialState = data.avId === "converting" || data.avId === "merging" || data.progress >= 100;
    const shouldUpdateText = avIdChanged || isSpecialState || (now - lastUpdate >= TEXT_UPDATE_INTERVAL_MS);

    if (shouldUpdateText) {
        lastTextUpdateTimeMap.set(data.currentUid, now);

        if (percentEl) {
            const intPercent = data.progress >= 100 ? 100 : Math.floor(Number(data.progress) || 0);
            percentEl.textContent = `${intPercent}%`;
        }

        speedEl.textContent = smoothedSpeedStr;

        const downloaded = Number(data.downloadedBytes) || 0;
        const total = Number(data.totalBytes) || 0;

        if (sizeEl) {
            if (total > 0) {
                sizeEl.textContent = `${formatBytes(downloaded)} / ${formatBytes(total)}`;
            } else if (downloaded > 0) {
                sizeEl.textContent = `${formatBytes(downloaded)} / --`;
            } else {
                sizeEl.textContent = '-- / --';
            }
        }

        if (etaEl) {
            if (data.avId === "converting" || data.avId === "merging" || data.progress >= 100) {
                etaEl.textContent = "00:00";
            } else if (total > 0 && downloaded > 0) {
                const remainingBytes = Math.max(0, total - downloaded);
                const speedMB = parseFloat(smoothedSpeedStr);
                const speedBytesPerSec = speedMB * 1024 * 1024;
                if (remainingBytes <= 0) {
                    etaEl.textContent = "00:00";
                } else if (speedBytesPerSec > 1024) {
                    const remainingSeconds = remainingBytes / speedBytesPerSec;
                    etaEl.textContent = formatETA(remainingSeconds);
                } else {
                    etaEl.textContent = "--:--";
                }
            } else {
                etaEl.textContent = "--:--";
            }
        }
    }
});

window.electronAPI.on('download-finished', (uid) => {
    console.log('下载完成');
    clearProgressState(uid);
    const taskEle = document.getElementById(`task-${uid}`);
    if (taskEle) {
        taskEle.remove();
    }
});

window.electronAPI.on('download:task-added', (task, snapshot) => {
    if (typeof snapshot?.version === 'number' && snapshot.version >= lastSnapshotVersion) {
        lastSnapshotVersion = snapshot.version;
    }
    taskViewMap.set(task.uid, task);
    applyTaskStateToDom(task, null);
    updateTaskCount(snapshot);
});

window.electronAPI.on('download:task-updated', (task, snapshot) => {
    if (typeof snapshot?.version === 'number' && snapshot.version >= lastSnapshotVersion) {
        lastSnapshotVersion = snapshot.version;
    }
    const prev = taskViewMap.get(task.uid);
    taskViewMap.set(task.uid, task);
    applyTaskStateToDom(task, prev?.status || null);
    updateTaskCount(snapshot);
});

window.electronAPI.on('download:task-removed', (info, snapshot) => {
    if (typeof snapshot?.version === 'number' && snapshot.version >= lastSnapshotVersion) {
        lastSnapshotVersion = snapshot.version;
    }
    if (info?.uid) {
        removeTaskUi(info.uid);
    }
    updateTaskCount(snapshot);
});

window.electronAPI.on('download:state-changed', (snapshot) => {
    syncTasksSnapshot(snapshot);
});

window.electronAPI.on('download:notify', (payload) => {
    if (!payload?.message) return;
    if (payload.type === 'success') {
        model.showSuccessMessage?.(payload.message);
    } else if (payload.type === 'error') {
        model.showErrorMessage?.(payload.message);
    }
});

function manageDownloadStart() {
    if (!currentVideoIdentity) {
        alert('请先获取视频信息');
        return;
    }
    // 文件夹层级依赖设置项，异步读取后再创建任务
    return addTasksToQueue();
}

async function addTasksToQueue() {
    const $qualitySelect = document.getElementById('qualitySelect');
    const videoIndex = parseInt($qualitySelect.value);
    const videoOption = $qualitySelect.options[$qualitySelect.selectedIndex];
    // 记录用户选择的“清晰度ID + 编码”，供主进程执行回退匹配。
    const videoQualityId = videoOption ? parseInt(videoOption.dataset.qualityId || '-1') : -1;
    const videoCodec = videoOption ? (videoOption.dataset.codec || '') : '';
    const $qualitySelectAudio = document.getElementById('qualitySelectAudio');
    const audioIndex = parseInt($qualitySelectAudio.value);
    const audioOption = $qualitySelectAudio.options[$qualitySelectAudio.selectedIndex];
    // 音频同理：避免不同视频返回的可用流不一致时直接失败。
    const audioQualityId = audioOption ? parseInt(audioOption.dataset.qualityId || String(audioIndex)) : audioIndex;
    const audioCodec = audioOption ? (audioOption.dataset.codec || '') : '';
    const subtitleLanguage = document.getElementById('qualitySelectSubtitle')?.value || '';
    // 文件夹设置只需读取一次，多个任务复用
    const folderFlags = await folderStructure.getFolderFlags();
    const layerNames = folderFlags.inFolder
        ? (partInfo) => folderStructure.buildLayerNames(currentVideoIdentity, partInfo)
        : () => [];
    currentVideoIdentity.danmu = $downloadDanmuCheckbox.checked;
    currentVideoIdentity.cover = $downloadCoverCheckbox.checked;
    // 如果是多P视频，生成多个下载任务
    if (currentVideoIdentity.isCollection && currentVideoIdentity.p.length === 0) {
        alert('请先展开合集视频或搜索全部详情');
        return;
    }

    const tasksToEnqueue = [];
    if (currentVideoIdentity.p.length > 0 || currentVideoIdentity.isCollection) {
        const selectedParts = new Set(
            [...document.querySelectorAll('input[name="part[]"]:checked')]
                .map(item => item.value)
        );
        for (let i = 0; i < currentVideoIdentity.p.length; i++) {
            const partInfo = currentVideoIdentity.p[i];
            const uid = `${Date.now()}${Math.round(Math.random() * 1000)}_P${i}`;
            const selectionId = currentVideoIdentity.isCollection ? partInfo.selectionId : String(i);
            if (!selectedParts.has(selectionId)) {
                continue;
            }

            const taskBvid = partInfo.bvid || currentVideoIdentity.bvid;
            const taskCid = partInfo.cid || null;
            const taskTitle = currentVideoIdentity.isCollection
                ? `E${partInfo.episode}P${partInfo.page} - ${partInfo.episodeTitle} - ${partInfo.part}`
                : `P${partInfo.page} - ${currentVideoIdentity.title} - ${partInfo.part}`;
            const folderNames = layerNames(partInfo);

            tasksToEnqueue.push({
                uid,
                bvid: taskBvid,
                cid: taskCid,
                title: taskTitle,
                folderNames,
                duration: Number(partInfo.duration) || Number(currentVideoIdentity.duration) || 0,
                videoIndex,
                audioIndex,
                videoQualityId,
                videoCodec,
                audioQualityId,
                audioCodec,
                subtitleLanguage,
                danmu: currentVideoIdentity.danmu,
                cover: currentVideoIdentity.cover,
                coverUrl: partInfo.coverUrl || currentVideoIdentity.coverUrl,
                needFetchCid: !taskCid,
            });
        }
    } else {
        const uid = `${Date.now()}${Math.round(Math.random() * 1000)}`;
        const folderNames = layerNames(null);
        tasksToEnqueue.push({
            uid,
            bvid: currentVideoIdentity.bvid,
            cid: currentVideoIdentity.cid,
            title: currentVideoIdentity.title,
            folderNames,
            duration: currentVideoIdentity.duration,
            videoIndex,
            audioIndex,
            videoQualityId,
            videoCodec,
            audioQualityId,
            audioCodec,
            subtitleLanguage,
            danmu: currentVideoIdentity.danmu,
            cover: currentVideoIdentity.cover,
            coverUrl: currentVideoIdentity.coverUrl,
            needFetchCid: !currentVideoIdentity.cid,
        });
    }

    if (tasksToEnqueue.length > 0) {
        await window.electronAPI.invoke('download:enqueue', tasksToEnqueue);
    }
}

// DOM 插入HTML元素，显示下载任务
function displayTasks(newTask) {
    const $taskItem = document.createElement("div");
    $taskItem.className = "task";
    $taskItem.id = "task-" + newTask.uid;

    const headerDiv = document.createElement("div");
    headerDiv.className = "task-header";

    const titleSpan = document.createElement("span");
    titleSpan.className = "task-title";
    titleSpan.title = newTask.title;
    titleSpan.textContent = newTask.title;
    headerDiv.appendChild(titleSpan);

    const percentSpan = document.createElement("span");
    percentSpan.className = "task-percent";
    percentSpan.id = "percent-" + newTask.uid;
    percentSpan.textContent = "0%";
    headerDiv.appendChild(percentSpan);

    const progressDiv = document.createElement("div");
    progressDiv.className = "progress";

    const progressBar = document.createElement("i");
    progressBar.id = "progress-" + newTask.uid;
    progressBar.style.width = "0%";
    progressDiv.appendChild(progressBar);

    const metaDiv = document.createElement("div");
    metaDiv.className = "task-meta";

    // 状态项
    const statusItem = document.createElement("div");
    statusItem.className = "task-meta-item";
    const statusLabel = document.createElement("span");
    statusLabel.className = "task-meta-label";
    statusLabel.textContent = "状态：";
    const statusSpan = document.createElement("span");
    statusSpan.className = "task-meta-val";
    statusSpan.id = "status-" + newTask.uid;
    statusSpan.textContent = newTask.statusText || "排队中";
    statusItem.appendChild(statusLabel);
    statusItem.appendChild(statusSpan);

    // 大小项
    const sizeItem = document.createElement("div");
    sizeItem.className = "task-meta-item";
    const sizeLabel = document.createElement("span");
    sizeLabel.className = "task-meta-label";
    sizeLabel.textContent = "大小：";
    const sizeSpan = document.createElement("span");
    sizeSpan.className = "task-meta-val";
    sizeSpan.id = "size-" + newTask.uid;
    sizeSpan.textContent = "-- / --";
    sizeItem.appendChild(sizeLabel);
    sizeItem.appendChild(sizeSpan);

    // 速度项
    const speedItem = document.createElement("div");
    speedItem.className = "task-meta-item";
    const speedLabel = document.createElement("span");
    speedLabel.className = "task-meta-label";
    speedLabel.textContent = "速度：";
    const speedVal = document.createElement("span");
    speedVal.className = "task-meta-val";
    const speedSpan = document.createElement("span");
    speedSpan.id = "speed-" + newTask.uid;
    speedSpan.textContent = "0.00";
    speedVal.appendChild(speedSpan);
    speedVal.append(" MB/s");
    speedItem.appendChild(speedLabel);
    speedItem.appendChild(speedVal);

    // 预计时间项
    const etaItem = document.createElement("div");
    etaItem.className = "task-meta-item";
    const etaLabel = document.createElement("span");
    etaLabel.className = "task-meta-label";
    etaLabel.textContent = "预计时间：";
    const etaSpan = document.createElement("span");
    etaSpan.className = "task-meta-val";
    etaSpan.id = "eta-" + newTask.uid;
    etaSpan.textContent = "--:--";
    etaItem.appendChild(etaLabel);
    etaItem.appendChild(etaSpan);

    metaDiv.appendChild(statusItem);
    metaDiv.appendChild(sizeItem);
    metaDiv.appendChild(speedItem);
    metaDiv.appendChild(etaItem);

    $taskItem.appendChild(headerDiv);
    $taskItem.appendChild(progressDiv);
    $taskItem.appendChild(metaDiv);

    $tasksContainer.appendChild($taskItem);
}

function cancelTask(uid) {
    return window.electronAPI.invoke('download:cancel', uid);
}

function pauseTask(uid) {
    return window.electronAPI.invoke('download:pause', uid);
}

function resumeTask(uid) {
    return window.electronAPI.invoke('download:resume', uid);
}

function retryFailedTask(uid) {
    return window.electronAPI.invoke('download:retry', uid);
}

function deleteFailedTask(uid) {
    return window.electronAPI.invoke('download:delete', uid);
}

// 任务右键菜单
const $taskContextMenu = document.createElement('div');
$taskContextMenu.className = 'task-context-menu';
$taskContextMenu.style.cssText = 'position:fixed;display:none;z-index:9999;min-width:110px;padding:4px;'
    + 'background:var(--panel, #fff);color:var(--text, #222);border:1px solid var(--border, #ccc);'
    + 'border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.25);font-size:13px;';
const $cancelMenuItem = document.createElement('div');
$cancelMenuItem.style.cssText = 'padding:6px 12px;cursor:pointer;border-radius:4px;color:var(--err, #d33);';
$cancelMenuItem.addEventListener('mouseenter', () => { $cancelMenuItem.style.background = 'rgba(128,128,128,.2)'; });
$cancelMenuItem.addEventListener('mouseleave', () => { $cancelMenuItem.style.background = ''; });
const $retryMenuItem = document.createElement('div');
$retryMenuItem.textContent = '重试';
$retryMenuItem.style.cssText = 'padding:6px 12px;cursor:pointer;border-radius:4px;display:none;';
$retryMenuItem.addEventListener('mouseenter', () => { $retryMenuItem.style.background = 'rgba(128,128,128,.2)'; });
$retryMenuItem.addEventListener('mouseleave', () => { $retryMenuItem.style.background = ''; });
const $pauseMenuItem = document.createElement('div');
$pauseMenuItem.style.cssText = 'padding:6px 12px;cursor:pointer;border-radius:4px;';
$pauseMenuItem.addEventListener('mouseenter', () => { $pauseMenuItem.style.background = 'rgba(128,128,128,.2)'; });
$pauseMenuItem.addEventListener('mouseleave', () => { $pauseMenuItem.style.background = ''; });
$taskContextMenu.appendChild($pauseMenuItem);
$taskContextMenu.appendChild($retryMenuItem);
$taskContextMenu.appendChild($cancelMenuItem);
document.body.appendChild($taskContextMenu);

let contextMenuUid = null;
const hideTaskContextMenu = () => {
    $taskContextMenu.style.display = 'none';
    contextMenuUid = null;
};

$retryMenuItem.addEventListener('click', () => {
    const uid = contextMenuUid;
    hideTaskContextMenu();
    if (uid) retryFailedTask(uid);
});

$pauseMenuItem.addEventListener('click', () => {
    const uid = contextMenuUid;
    hideTaskContextMenu();
    if (!uid) return;
    const task = taskViewMap.get(uid);
    if (task?.status === 'paused') resumeTask(uid);
    else pauseTask(uid);
});

$cancelMenuItem.addEventListener('click', () => {
    const uid = contextMenuUid;
    hideTaskContextMenu();
    if (!uid) return;
    const task = taskViewMap.get(uid);
    if (task?.status === 'failed') deleteFailedTask(uid);
    else cancelTask(uid);
});

document.addEventListener('contextmenu', async (event) => {
    const taskEl = event.target.closest?.('.task');
    if (!taskEl || !taskEl.id.startsWith('task-')) {
        hideTaskContextMenu();
        return;
    }
    const uid = taskEl.id.slice('task-'.length);
    const task = taskViewMap.get(uid);
    if (!task || task.cancelled || task.pauseRequested || task.status === 'cancelling' || task.status === 'pausing') {
        hideTaskContextMenu();
        return;
    }
    event.preventDefault();
    const { clientX, clientY } = event;
    const isFailed = task.status === 'failed';
    const isPaused = task.status === 'paused';
    $pauseMenuItem.style.display = isFailed || task.finishing ? 'none' : 'block';
    $pauseMenuItem.textContent = isPaused ? '恢复下载' : '暂停下载';
    if (isFailed) {
        $retryMenuItem.style.display = 'block';
        $cancelMenuItem.textContent = '删除';
    } else {
        $retryMenuItem.style.display = 'none';
        $cancelMenuItem.textContent = task.isActive ? '取消下载' : '取消任务';
    }
    contextMenuUid = uid;
    $taskContextMenu.style.display = 'block';
    const x = Math.min(clientX, window.innerWidth - $taskContextMenu.offsetWidth - 4);
    const y = Math.min(clientY, window.innerHeight - $taskContextMenu.offsetHeight - 4);
    $taskContextMenu.style.left = `${Math.max(0, x)}px`;
    $taskContextMenu.style.top = `${Math.max(0, y)}px`;
});
document.addEventListener('click', hideTaskContextMenu);
window.addEventListener('blur', hideTaskContextMenu);
window.addEventListener('resize', hideTaskContextMenu);

// 右键菜单逻辑结束

const LEGACY_DOWNLOAD_TASK_STORAGE_KEY = 'bilibili-download-tasks-v1';

async function initDownloadTaskView() {
    try {
        const legacyRaw = typeof localStorage !== 'undefined'
            ? localStorage.getItem(LEGACY_DOWNLOAD_TASK_STORAGE_KEY)
            : null;
        if (legacyRaw) {
            const migrated = await window.electronAPI.invoke('download:migrateLegacy', legacyRaw);
            if (migrated?.snapshot) {
                syncTasksSnapshot(migrated.snapshot);
            }
            if (migrated?.success && typeof localStorage.removeItem === 'function') {
                localStorage.removeItem(LEGACY_DOWNLOAD_TASK_STORAGE_KEY);
            }
            return;
        }
        const snapshot = await window.electronAPI.invoke('download:list');
        if (snapshot) {
            syncTasksSnapshot(snapshot);
        }
    } catch (error) {
        console.error('初始化下载任务列表失败:', error);
    }
}

initDownloadTaskView();
