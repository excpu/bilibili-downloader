const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');

function settingsHarness(t, overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-settings-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const filename = path.join(root, 'modules', 'config_setting.js');
    const realRequire = createRequire(filename);
    const errors = [];
    const context = {
        module: { exports: {} },
        console: { error: (...args) => errors.push(args) },
        require(name) {
            if (name === 'electron') return { app: { getPath: () => dir } };
            if (name === 'fs') return { ...fs, ...overrides };
            return realRequire(name);
        },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return { setting: new context.module.exports(), errors };
}

test('settings initialize and replace atomically, preserving unrelated settings', t => {
    let renames = 0;
    const env = settingsHarness(t, {
        renameSync(from, to) {
            const next = JSON.parse(fs.readFileSync(from, 'utf8'));
            if (fs.existsSync(to)) {
                assert.equal(JSON.parse(fs.readFileSync(to, 'utf8')).theme, 'system');
                assert.equal(next.theme, 'dark');
            }
            fs.renameSync(from, to);
            renames += 1;
        },
    });
    const setting = env.setting;
    setting.load();
    const original = fs.readFileSync(setting.settingFilePath, 'utf8');
    assert.equal(setting.updateTheme('dark'), 'dark');
    const expected = JSON.parse(original);
    expected.theme = 'dark';
    assert.deepEqual(JSON.parse(fs.readFileSync(setting.settingFilePath, 'utf8')), expected);
    assert.equal(renames, 2);
    assert.equal(fs.existsSync(`${setting.settingFilePath}.tmp`), false);
    assert.equal(env.errors.length, 0);
});

for (const operation of ['writeFileSync', 'fsyncSync', 'renameSync']) {
    test(`settings ${operation} failure preserves the original and reports failure`, t => {
        const error = Object.assign(new Error('simulated disk failure'), { code: 'EIO' });
        const env = settingsHarness(t, {
            [operation](...args) {
                if (operation === 'writeFileSync') fs.writeFileSync(args[0], '{"partial":', 'utf8');
                throw error;
            },
        });
        const file = env.setting.settingFilePath;
        const original = '{"theme":"system","concurrency":8}';
        fs.writeFileSync(file, original);
        assert.throws(() => env.setting.updateTheme('dark'), e => e === error);
        assert.equal(fs.readFileSync(file, 'utf8'), original);
        assert.equal(fs.existsSync(`${file}.tmp`), false);
        assert.equal(env.errors.length, 1);
    });
}

test('corrupt settings are reported and are not overwritten by an update', t => {
    const env = settingsHarness(t);
    const original = '{"theme":';
    fs.writeFileSync(env.setting.settingFilePath, original);
    assert.throws(() => env.setting.updateTheme('dark'), { name: 'SyntaxError' });
    assert.equal(fs.readFileSync(env.setting.settingFilePath, 'utf8'), original);
    assert.equal(fs.existsSync(`${env.setting.settingFilePath}.tmp`), false);
    assert.equal(env.errors.length, 1);
});

function startupHarness(hasLock) {
    const app = new EventEmitter();
    const calls = [];
    const windows = [];
    let ready;
    app.requestSingleInstanceLock = () => { calls.push('lock'); return hasLock; };
    app.quit = () => calls.push('quit');
    app.commandLine = { appendSwitch() {} };
    app.whenReady = () => ({ then(fn) { ready = fn; } });
    class Window extends EventEmitter {
        constructor() {
            super();
            windows.push(this);
            this.minimized = true;
            this.destroyed = false;
            this.webContents = { setUserAgent() {} };
        }
        setMenuBarVisibility() {}
        loadFile() {}
        isDestroyed() { return this.destroyed; }
        isMinimized() { return this.minimized; }
        restore() { calls.push('restore'); this.minimized = false; }
        show() { calls.push('show'); }
        focus() { calls.push('focus'); }
    }
    app.isPackaged = true;
    const filename = path.join(root, 'main.js');
    const context = {
        process: { env: {} }, __dirname: root, console,
        require(name) {
            if (name === 'electron') return {
                app, BrowserWindow: Window, dialog: {},
                session: { defaultSession: { setCertificateVerifyProc() {}, webRequest: { onBeforeSendHeaders() {} } } },
            };
            calls.push(`require:${name}`);
            if (name === './ipc') return () => calls.push('ipc');
            if (name === './ipc/download') return { hasActiveDownloads: () => false };
            if (name === './ipc/danmakuji') return {
                initObsServer: () => calls.push('obs'),
                stopObsServer: () => calls.push('stop-obs'),
            };
            if (name === './ipc/mcp') return {
                initMcpServer: () => calls.push('mcp'),
                stopMcpServer: () => calls.push('stop-mcp'),
            };
            if (name === './modules/theme') return {
                watchThemeChange() {}, applyThemePreference() {},
                windowChromeOptions: () => ({}), registerThemeAwareWindow() {},
            };
            if (name === './modules/app_context') return {
                createAppContext: () => {
                    calls.push('app-context');
                    return { setting: { getTheme: () => 'system' } };
                },
            };
            if (name === './modules/config_setting') return class { getTheme() { return 'system'; } };
            if (name === './modules/http_headers') return require('../modules/http_headers');
            return require(name);
        },
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    return { app, calls, windows, ready };
}

test('secondary instance quits before loading modules or starting services', () => {
    const env = startupHarness(false);
    assert.deepEqual(env.calls, ['lock', 'quit']);
    assert.equal(env.ready, undefined);
    assert.equal(env.windows.length, 0);
    assert.equal(env.app.eventNames().length, 0);
});

test('primary instance initializes once and focuses its main window on repeated launches', () => {
    const env = startupHarness(true);
    env.app.emit('second-instance');
    env.ready();
    env.app.emit('second-instance');
    env.app.emit('second-instance');
    assert.deepEqual(env.calls.filter(c => ['restore', 'show', 'focus'].includes(c)),
        ['restore', 'show', 'focus', 'show', 'focus']);
    assert.equal(env.windows.length, 1);
    assert.equal(env.calls.filter(c => c === 'ipc').length, 1);
    assert.equal(env.calls.filter(c => c === 'obs').length, 1);
    env.windows[0].destroyed = true;
    assert.doesNotThrow(() => env.app.emit('second-instance'));
    env.windows[0].emit('closed');
    assert.doesNotThrow(() => env.app.emit('second-instance'));
    env.app.emit('before-quit');
    assert.equal(env.calls.filter(c => c === 'stop-obs').length, 1);
});
