// v_voucher 风控验证码窗口：独立窗口加载本地页面完成极验验证，结果只经受限 IPC 回传主进程
const { BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const theme = require('../modules/theme');
const { setCaptchaPrompt } = require('../modules/gaia_vgate');

const CAPTCHA_THEME = {
    height: 40,
    background: { light: '#f6f7fb', dark: '#141414' },
};
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36 Edg/134.0.0.0';
const MAX_RESULT_LENGTH = 256;

let current = null;

function isCaptchaResult(value) {
    return typeof value === 'string' && value !== '' && value.length <= MAX_RESULT_LENGTH;
}

function finish(entry, error, result) {
    if (entry.settled) return;
    entry.settled = true;
    if (current === entry) current = null;
    if (error) entry.reject(error);
    else entry.resolve(result);
    if (!entry.win.isDestroyed()) entry.win.close();
}

function senderEntry(event) {
    if (!current || current.win.isDestroyed()) return null;
    return event.sender === current.win.webContents ? current : null;
}

function openCaptchaWindow(parent, challenge) {
    if (current) {
        return Promise.reject(new Error('已有正在进行的安全验证'));
    }
    return new Promise((resolve, reject) => {
        const hasParent = parent && !parent.isDestroyed();
        const win = new BrowserWindow({
            width: 400,
            height: 560,
            resizable: false,
            minimizable: false,
            maximizable: false,
            fullscreenable: false,
            show: false,
            title: '安全验证',
            icon: path.join(__dirname, '../assets/icon/icon.png'),
            ...(hasParent ? { parent } : {}),
            ...theme.windowChromeOptions(CAPTCHA_THEME),
            webPreferences: {
                preload: path.join(__dirname, '../web/captcha/preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        const entry = { win, challenge, resolve, reject, settled: false };
        current = entry;

        win.setMenu(null);
        theme.registerThemeAwareWindow(win, CAPTCHA_THEME);
        // 页面会加载极验的远程脚本，禁止其跳转或打开新窗口
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (event) => event.preventDefault());
        win.webContents.setUserAgent(USER_AGENT);
        win.once('ready-to-show', () => {
            if (hasParent && parent.isMinimized()) parent.restore();
            win.show();
            win.focus();
        });
        win.on('closed', () => finish(entry, new Error('已取消安全验证')));
        win.loadFile(path.join(__dirname, '../web/captcha/index.html')).catch((error) => {
            finish(entry, new Error(`验证码窗口加载失败：${error.message}`));
        });
    });
}

module.exports = function registerGaiaCaptchaIpc(mainWindow) {
    setCaptchaPrompt((challenge) => openCaptchaWindow(mainWindow, challenge));

    ipcMain.handle('gaia-captcha:get-challenge', (event) => {
        const entry = senderEntry(event);
        return entry ? { gt: entry.challenge.gt, challenge: entry.challenge.challenge } : null;
    });

    ipcMain.handle('gaia-captcha:submit', (event, result) => {
        const entry = senderEntry(event);
        if (!entry) return false;
        if (!isCaptchaResult(result?.validate) || !isCaptchaResult(result?.seccode)) {
            finish(entry, new Error('验证码结果无效'));
            return false;
        }
        finish(entry, null, { validate: result.validate, seccode: result.seccode });
        return true;
    });

    ipcMain.handle('gaia-captcha:cancel', (event) => {
        const entry = senderEntry(event);
        if (!entry) return false;
        finish(entry, new Error('已取消安全验证'));
        return true;
    });
};
