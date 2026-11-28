const fs = require('fs');
const path = require('path');

const Setting = require('./config_setting');
const defaultDownloadFile = require('./download_without_progress');
const defaultDanmuProtobuf = require('./danmu_protobuf');
const { convertXmlToAss: defaultConvertXmlToAss } = require('./xml2ass');
const defaultSubtitleJsonConverter = require('./sub_json_converter');
const { sanitizePath } = require('./sanitize_path');
const { buildApiHeaders } = require('./http_headers');

/**
 * 统一的附属资源下载服务（弹幕 / 封面 / 字幕）：
 * 供 DownloadManager（随视频下载）与 ipc/danmu、ipc/cover（独立下载）共用，
 * 消除目录解析、XML 转 ASS、错误处理与进度事件文案的重复实现。
 */
class SidecarDownloader {
    constructor(options = {}) {
        this.setting = options.setting || (() => {
            const store = new Setting();
            store.load();
            return store;
        })();
        this.downloadFile = options.downloadFile || defaultDownloadFile;
        this.danmuProtobuf = options.danmuProtobuf || defaultDanmuProtobuf;
        this.convertXmlToAss = options.convertXmlToAss || defaultConvertXmlToAss;
        this.subtitleJsonConverter = options.subtitleJsonConverter || defaultSubtitleJsonConverter;
        this.fetchFn = options.fetchFn || ((...args) => fetch(...args));
    }

    resolveDir(payload) {
        if (typeof payload?.destDir === 'string' && payload.destDir.trim().length > 0) {
            return payload.destDir.trim();
        }
        return this.setting.resolveDownloadDir(payload?.folderNames);
    }

    ensureDir(dir) {
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    // 按设置把 xml 弹幕转换为同名 ass 文件，并按需保留/删除原始 xml
    // enabled 由调用方根据下载来源（任务下载 / 直接下载）对应的开关决定
    applyDanmakuAssConversion(xmlPath, enabled) {
        if (!enabled) {
            return null;
        }

        const { keepXml, assOptions } = this.setting.getDanmakuSettings();
        const xmlContent = fs.readFileSync(xmlPath, 'utf-8');
        const options = { ...assOptions };
        // 配置中以字符串保存正则，转换前还原为 RegExp
        options.blockRegex = options.blockRegex ? new RegExp(options.blockRegex, 'i') : null;

        const { assContent } = this.convertXmlToAss(xmlContent, options);
        const assPath = xmlPath.replace(/\.xml$/i, '.ass');
        fs.writeFileSync(assPath, assContent, 'utf-8');

        if (!keepXml) {
            fs.unlinkSync(xmlPath);
        }
        return assPath;
    }

    async downloadTraditionalDanmu(cid, title, downloadDir) {
        const url = `https://api.bilibili.com/x/v1/dm/list.so?oid=${cid}`;
        const xmlPath = path.join(downloadDir, `${sanitizePath(title)}.xml`);
        await this.downloadFile(url, xmlPath);
        return xmlPath;
    }

    async downloadProtobufDanmu(cid, title, duration, downloadDir) {
        if (!duration) {
            throw new Error('protobuf 弹幕下载需要视频时长');
        }
        const xmlContent = await this.danmuProtobuf.constructXMLDanmaku(cid, duration);
        const xmlPath = path.join(downloadDir, `${sanitizePath(title)}.xml`);
        fs.writeFileSync(xmlPath, xmlContent, 'utf-8');
        return xmlPath;
    }

    async downloadDanmu(payload, { onProgress, forceProtobuf = false } = {}) {
        const { cid, title, duration, standalone } = payload;
        const downloadDir = this.resolveDir(payload);
        const danmakuSettings = this.setting.getDanmakuSettings();
        const convertEnabled = forceProtobuf
            ? danmakuSettings.convertToAss
            : (standalone ? danmakuSettings.convertStandalone : danmakuSettings.convertToAss);
        const useProtobuf = forceProtobuf || this.setting.getDanmuDownloadMethod() === 'protobuf';

        try {
            this.ensureDir(downloadDir);
            let xmlPath;
            if (useProtobuf) {
                if (!forceProtobuf) {
                    onProgress?.({ status: 'info', message: '开始获取弹幕，请稍候...' });
                }
                xmlPath = await this.downloadProtobufDanmu(cid, title, duration, downloadDir);
            } else {
                xmlPath = await this.downloadTraditionalDanmu(cid, title, downloadDir);
            }

            const assPath = this.applyDanmakuAssConversion(xmlPath, convertEnabled);
            onProgress?.({ status: 'success', message: '弹幕下载完成' });
            return { success: true, xmlPath, assPath };
        } catch (error) {
            console.error('❌ 获取弹幕失败：', error);
            onProgress?.({ status: 'error', message: '弹幕下载失败' });
            return { success: false, message: error.message };
        }
    }

    async downloadCover(payload, { onProgress } = {}) {
        const { url, title } = payload;
        const downloadDir = this.resolveDir(payload);
        this.ensureDir(downloadDir);

        try {
            const filePath = path.join(downloadDir, `${sanitizePath(title)}${path.extname(url)}`);
            await this.downloadFile(url, filePath, false);
            onProgress?.({ status: 'success', message: '封面下载完成' });
            return { success: true, filePath };
        } catch (error) {
            console.error('❌ 获取封面失败：', error);
            onProgress?.({ status: 'error', message: '封面下载失败' });
            return { success: false, message: error.message };
        }
    }

    async downloadSubtitle(payload) {
        try {
            const subtitleUrl = String(payload?.subtitleUrl || '');
            if (!subtitleUrl) {
                return { success: false, message: '字幕下载地址为空' };
            }

            const normalizedUrl = subtitleUrl.startsWith('//')
                ? `https:${subtitleUrl}`
                : subtitleUrl;
            const parsedUrl = new URL(normalizedUrl);
            if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
                return { success: false, message: '字幕下载地址协议无效' };
            }

            const response = await this.fetchFn(parsedUrl, {
                headers: buildApiHeaders({
                    bvid: payload?.bvid,
                    secFetchSite: 'cross-site',
                }),
            });
            if (!response.ok) {
                return { success: false, message: `字幕请求失败：HTTP ${response.status}` };
            }

            const subtitleData = await response.json();
            const subtitleSettings = this.setting.getSubtitleSettings();
            const isAss = subtitleSettings.format === 'ass';
            const subtitleContent = isAss
                ? this.subtitleJsonConverter.jsonToAss(subtitleData, subtitleSettings.assOptions)
                : this.subtitleJsonConverter.jsonToSrt(subtitleData);
            if (!subtitleContent) {
                return { success: false, message: '字幕内容为空或格式无效' };
            }

            const title = sanitizePath(String(payload.title || 'subtitle'));
            const language = sanitizePath(String(payload.language || 'subtitle'));
            const fileName = subtitleSettings.appendLanguage ? `${title}_${language}` : title;
            const saveSubtitle = isAss
                ? this.subtitleJsonConverter.saveAssToFile
                : this.subtitleJsonConverter.saveSrtToFile;
            const filePath = await saveSubtitle(
                subtitleContent,
                this.resolveDir(payload),
                `${fileName}.${isAss ? 'ass' : 'srt'}`
            );
            return { success: true, filePath };
        } catch (error) {
            console.error('下载字幕失败:', error.message);
            return { success: false, message: `下载字幕失败：${error.message}` };
        }
    }
}

module.exports = {
    SidecarDownloader,
};
