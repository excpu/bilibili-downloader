// stream-writer.js
// 顺序写文件的辅助封装：写满内部流缓冲时等待 drain，保证不会把整段媒体堆在内存里。
const fs = require('fs');

// 封装层聚合的 chunk 约 1MB；把流内部缓冲调到同一量级，避免每次 write() 都因为
// 默认的 16KB highWaterMark 返回 false 而多等一轮 drain 事件。
const WRITE_HIGH_WATER_MARK = 1 << 20;

/**
 * 进度回调节流。
 *
 * 封装层每写出约 1MB 就会 report() 一次，批量合并 1GB 文件会产生上千条
 * merge-progress IPC 消息并在渲染进程触发同样多次重绘。
 * 按「最短间隔 + 最小步长」合并上报，末尾的 100% 始终送达。
 * @param {(progress: number) => void} onProgress
 * @param {{minIntervalMs?: number, minStep?: number}} [options]
 */
function createProgressThrottle(onProgress, options = {}) {
    const minIntervalMs = options.minIntervalMs ?? 100;
    const minStep = options.minStep ?? 0.005;
    let lastTime = 0;
    let lastValue = -1;
    return {
        report(value) {
            if (!onProgress) return;
            const p = Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
            const now = Date.now();
            if (p < 1 && now - lastTime < minIntervalMs && p - lastValue < minStep) return;
            lastTime = now;
            lastValue = p;
            onProgress(p);
        },
        finish() {
            if (!onProgress) return;
            lastTime = Date.now();
            lastValue = 1;
            onProgress(1);
        },
    };
}

/**
 * 创建一个带背压处理的顺序文件写入器
 * @param {string} filePath
 * @returns {{
 *   write: (chunk: Buffer|Uint8Array) => Promise<void>,
 *   close: () => Promise<{ filePath: string, size: number, bytesWritten: number }>,
 *   abort: () => void,
 *   bytesWritten: () => number,
 * }}
 */
function createFileWriter(filePath) {
    const stream = fs.createWriteStream(filePath, { highWaterMark: WRITE_HIGH_WATER_MARK });
    let failure = null;
    let written = 0;

    stream.on('error', (err) => {
        if (!failure) failure = err;
    });

    const write = (chunk) => {
        if (failure) return Promise.reject(failure);
        written += chunk.length;
        // 返回 false 表示内部缓冲已满，此时必须等 drain 再继续写
        if (stream.write(chunk)) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const onDrain = () => {
                cleanup();
                resolve();
            };
            const onError = (err) => {
                cleanup();
                reject(err);
            };
            const cleanup = () => {
                stream.removeListener('drain', onDrain);
                stream.removeListener('error', onError);
            };
            stream.once('drain', onDrain);
            stream.once('error', onError);
        });
    };

    const close = async () => {
        if (failure) {
            stream.destroy();
            throw failure;
        }
        await new Promise((resolve, reject) => {
            if (stream.writableFinished) return resolve();
            stream.once('finish', resolve);
            stream.once('error', reject);
            stream.end();
        });
        if (failure) throw failure;
        return { filePath, size: fs.statSync(filePath).size, bytesWritten: written };
    };

    const abort = () => {
        stream.destroy();
    };

    return { write, close, abort, bytesWritten: () => written };
}

module.exports = { createFileWriter, createProgressThrottle };