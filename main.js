process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true"; // 禁用安全警告，开发阶段使用
// 多连接下载的文件写入与 DNS 都走 libuv 线程池，默认 4 个线程容易排队；必须在线程池首次使用前设置
if (!process.env.UV_THREADPOOL_SIZE) process.env.UV_THREADPOOL_SIZE = '64';
// main.js
const { app, BrowserWindow, dialog, session } = require('electron');
if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    startPrimaryInstance();
}

function startPrimaryInstance() {
    // 从 Node.js 默认 TLS 信任库中剔除 eMudhra / emSign 根证书（仅启动时执行一次，运行时零开销）
    try {
        const tls = require('tls');
        const crypto = require('crypto');
        if (typeof tls.setDefaultCACertificates === 'function') {
            const baseCerts = typeof tls.getCACertificates === 'function'
                ? tls.getCACertificates('default')
                : tls.rootCertificates;
            const filteredCerts = baseCerts.filter((pem) => {
                try {
                    const cert = new crypto.X509Certificate(pem);
                    return !/emSign|eMudhra/i.test(cert.subject);
                } catch {
                    return true;
                }
            });
            if (filteredCerts.length > 0 && filteredCerts.length < baseCerts.length) {
                tls.setDefaultCACertificates(filteredCerts);
            }
        }
    } catch (err) {
        console.warn('[Security] 更新 Node 默认 CA 信任库失败:', err);
    }

    const path = require('path');
    const registerIpc = require('./ipc');
    const { hasActiveDownloads, pauseAllDownloads } = require('./ipc/download');
    const { initObsServer, stopObsServer } = require('./ipc/danmakuji');
    const { initMcpServer, stopMcpServer } = require('./ipc/mcp');
    const theme = require('./modules/theme');
    const { createAppContext } = require('./modules/app_context');
    const { BROWSER_UA } = require('./modules/http_headers');
    let mainWindow = null;
    let appContext = null;

    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    });

    // // 禁用 User-Agent Client Hints，防止部分请求被拒绝
    // app.commandLine.appendSwitch('disable-features', 'UserAgentClientHint');

    // 下载与音视频转封装全部由纯 JS 实现（Node.js HTTP 多连接下载 + js-media 封装），
    // 不再启动 aria2 子进程，也不再调用 ffmpeg。

    app.commandLine.appendSwitch('log-level', '3') // 只输出错误日志，减少控制台噪音

    // 系统外观变化或 themeSource 改变时，同步所有跟随主题的窗口的原生外观
    theme.watchThemeChange();

    function createWindow() {
        let allowClose = false;
        let isClosing = false;
        if (!appContext) {
            appContext = createAppContext();
        }
        // 先按已保存的偏好确定主题，窗口才能用正确的底色和标题栏符号色创建
        theme.applyThemePreference(appContext.setting.getTheme());
        const themeOptions = { height: 52 };
        const win = new BrowserWindow({
            width: 1000,
            height: 700,
            minWidth: 730,
            minHeight: 520,
            icon: path.join(__dirname, 'assets/icon/icon.png'),
            ...theme.windowChromeOptions(themeOptions),
            webPreferences: {
                preload: path.join(__dirname, 'preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
                spellcheck: false
            },
        });
        mainWindow = win;
        win.on('closed', () => {
            mainWindow = null;
        });
        // 主窗口的 CSS 已支持深浅两套配色，因此让它的原生标题栏与底色跟随主题
        theme.registerThemeAwareWindow(win, themeOptions);
        win.setMenuBarVisibility(false);
        // 设置用户代理以防止头像屏蔽
        win.webContents.setUserAgent(BROWSER_UA);
        win.loadFile('./web/index.html');
        // 开发环境打开检查器
        if (!app.isPackaged) {
            win.webContents.openDevTools();
        }

        // 注册 IPC 处理器
        registerIpc(win, appContext);
        initObsServer(appContext);
        initMcpServer(appContext);

        win.on('close', (event) => {
            const hasActive = appContext?.downloadManager
                ? appContext.downloadManager.hasActiveDownloads()
                : hasActiveDownloads();
            if (allowClose || !hasActive) {
                return;
            }

            event.preventDefault();
            if (isClosing) {
                return;
            }

            const response = dialog.showMessageBoxSync(win, {
                type: 'warning',
                buttons: ['取消', '仍然关闭'],
                defaultId: 0,
                cancelId: 0,
                title: '下载正在进行',
                message: '当前有正在下载的任务',
                detail: '现在关闭将中断下载，是否仍然关闭？'
            });

            if (response === 1) {
                isClosing = true;
                const pauseAll = appContext?.downloadManager
                    ? appContext.downloadManager.pauseAllDownloads()
                    : pauseAllDownloads();
                pauseAll.finally(() => {
                    allowClose = true;
                    isClosing = false;
                    if (!win.isDestroyed()) {
                        win.close();
                    }
                });
            }
        });

        // 拦截全局 Chromium 网络栈的 TLS 握手校验
        session.defaultSession.setCertificateVerifyProc((request, callback) => {
            const { hostname, certificate } = request;

            // 如果握手阶段未收到有效证书，直接回退 Chromium 默认处理
            if (!certificate) {
                callback(-3);
                return;
            }

            // 受损证书的特征关键词
            const BLOCKED_ISSUERS = [
                'EM DV TLS CA - G3B',
                'EM DV TLS CA - G3C',
                'EM OV TLS CA - G3B',
                'EM OV TLS CA - G3C',
                'EM EV TLS CA - G3B',
                'EM EV TLS CA - G3C',
                'emSign Root TLS CA - G3',
                'AAA Certificate Services'
            ];

            // 沿证书链逐级向上遍历核查
            let isCompromised = false;
            let currentCert = certificate;

            while (currentCert) {
                const issuer = currentCert.issuerName || currentCert.issuer?.commonName || '';
                if (BLOCKED_ISSUERS.some(blocked => issuer.includes(blocked))) {
                    isCompromised = true;
                    break;
                }
                currentCert = currentCert.issuerCert;
            }

            if (isCompromised) {
                console.warn(`[Security] 成功拦截受损 eMudhra 证书连接: ${hostname}`);
                // -202 映射至 Chromium 的 net::ERR_CERT_REVOKED (证书已吊销)
                callback(-202);
                return;
            }

            // -3 代表委托 Chromium 内置校验逻辑处理后续结果
            callback(-3);
        });
    }

    app.whenReady().then(createWindow);

    app.on('before-quit', () => {
        stopObsServer();
        stopMcpServer();
    });

    // Referrer 防护，防止部分请求被拒绝
    app.on('ready', () => {
        session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
            details.requestHeaders['Referer'] = 'https://www.bilibili.com/';
            details.requestHeaders['Origin'] = 'https://www.bilibili.com/';
            callback({ requestHeaders: details.requestHeaders });
        });
    });
}
