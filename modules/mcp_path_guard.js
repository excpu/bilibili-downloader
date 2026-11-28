const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_MCP_PORT = 18391;

function validateMcpPort(rawPort) {
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error('MCP 端口必须是 1024 - 65535 之间的整数');
    }
    return port;
}

function getPlatform(options = {}) {
    return options.platform || process.platform;
}

function getPathModule(platform) {
    return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeComparable(p, platform) {
    const pathMod = getPathModule(platform);
    const resolved = pathMod.resolve(p);
    const root = pathMod.parse(resolved).root;
    const trimmed = resolved.length > root.length
        ? resolved.replace(/[\\/]+$/, '')
        : resolved;
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isSameOrSubdir(parentDir, targetDir, platform) {
    const pathMod = getPathModule(platform);
    const parentNorm = normalizeComparable(parentDir, platform);
    const targetNorm = normalizeComparable(targetDir, platform);
    if (parentNorm === targetNorm) return true;
    const rel = pathMod.relative(parentNorm, targetNorm);
    return rel !== '' && !rel.startsWith('..') && !pathMod.isAbsolute(rel);
}

/**
 * 解析目标路径的真实物理路径（对已存在的最近祖先目录做 realpathSync，防止符号链接/目录联接逃逸）。
 */
function resolveRealOrAncestor(targetPath, options = {}) {
    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const normalized = pathMod.resolve(targetPath);
    if (options.skipRealpath || platform !== process.platform) {
        return normalized;
    }

    const tail = [];
    let current = normalized;
    for (;;) {
        try {
            if (fs.existsSync(current)) {
                const real = fs.realpathSync(current);
                return tail.length > 0 ? pathMod.join(real, ...tail.reverse()) : real;
            }
        } catch {
            return normalized;
        }
        const parent = pathMod.dirname(current);
        if (parent === current) return normalized;
        tail.push(pathMod.basename(current));
        current = parent;
    }
}

function collectSensitiveDirs(options = {}) {
    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const env = options.env || process.env;
    const homeDir = options.homeDir ?? (platform === process.platform ? os.homedir() : '');

    const blockedTrees = [];
    const blockedExact = [];

    const addTree = (dir, reason) => {
        if (typeof dir === 'string' && dir.trim()) {
            blockedTrees.push({ dir: pathMod.resolve(dir.trim()), reason });
        }
    };
    const addExact = (dir, reason) => {
        if (typeof dir === 'string' && dir.trim()) {
            blockedExact.push({ dir: pathMod.resolve(dir.trim()), reason });
        }
    };

    if (platform === 'win32') {
        const sysDrive = (env.SystemDrive || 'C:').replace(/[\\/]+$/, '') + '\\';
        addTree(env.WINDIR || env.SystemRoot || pathMod.join(sysDrive, 'Windows'), 'Windows 系统目录');
        addTree(env.ProgramFiles || pathMod.join(sysDrive, 'Program Files'), '系统程序目录 (Program Files)');
        addTree(env['ProgramFiles(x86)'] || pathMod.join(sysDrive, 'Program Files (x86)'), '系统程序目录 (Program Files x86)');
        addTree(env.ProgramData || pathMod.join(sysDrive, 'ProgramData'), '系统数据目录 (ProgramData)');
        addTree(pathMod.join(sysDrive, 'System Volume Information'), '系统卷信息目录');
        addTree(pathMod.join(sysDrive, '$Recycle.Bin'), '回收站目录');
        addTree(pathMod.join(sysDrive, 'Recovery'), '系统恢复目录');
        addTree(pathMod.join(sysDrive, 'Boot'), '系统引导目录');
        addTree(pathMod.join(sysDrive, 'PerfLogs'), '系统日志目录');
        addTree(env.APPDATA, '用户应用配置目录 (AppData\\Roaming)');
        addTree(env.LOCALAPPDATA, '用户本地应用目录 (AppData\\Local)');
        if (homeDir) {
            addTree(pathMod.join(homeDir, 'AppData'), '用户应用数据目录 (AppData)');
            for (const dotDir of ['.ssh', '.gnupg', '.aws', '.kube', '.config', '.gemini']) {
                addTree(pathMod.join(homeDir, dotDir), `用户敏感凭据目录 (${dotDir})`);
            }
        }
    } else {
        for (const [dir, label] of [
            ['/System', 'macOS 系统目录 (/System)'],
            ['/Library', '系统库目录 (/Library)'],
            ['/Applications', '系统应用目录 (/Applications)'],
            ['/bin', '系统二进制目录 (/bin)'],
            ['/sbin', '系统管理二进制目录 (/sbin)'],
            ['/usr', '系统目录 (/usr)'],
            ['/etc', '系统配置目录 (/etc)'],
            ['/var', '系统运行数据目录 (/var)'],
            ['/private', '系统私有目录 (/private)'],
            ['/dev', '设备目录 (/dev)'],
            ['/proc', '进程虚拟文件系统 (/proc)'],
            ['/sys', '内核虚拟文件系统 (/sys)'],
            ['/boot', '系统引导目录 (/boot)'],
            ['/root', 'root 用户目录 (/root)'],
            ['/lib', '系统库目录 (/lib)'],
            ['/lib64', '系统库目录 (/lib64)'],
            ['/opt', '系统软件目录 (/opt)'],
        ]) {
            addTree(dir, label);
        }
        addExact('/Volumes', '卷挂载根目录 (/Volumes)');
        if (homeDir) {
            addTree(pathMod.join(homeDir, 'Library'), '用户库目录 (~/Library)');
            for (const dotDir of ['.ssh', '.gnupg', '.aws', '.kube', '.config', '.gemini']) {
                addTree(pathMod.join(homeDir, dotDir), `用户敏感凭据目录 (${dotDir})`);
            }
        }
    }

    if (options.userDataDir) {
        addTree(options.userDataDir, '本软件用户数据与凭据目录');
    }
    if (options.appDir) {
        addTree(options.appDir, '本软件程序安装目录');
    }

    return { blockedTrees, blockedExact };
}

function checkSinglePathSensitive(candidatePath, options = {}) {
    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const resolved = pathMod.resolve(candidatePath);
    const parsed = pathMod.parse(resolved);

    if (normalizeComparable(resolved, platform) === normalizeComparable(parsed.root, platform)) {
        return { blocked: true, reason: `禁止使用磁盘或系统根目录 (${parsed.root})` };
    }

    // Windows 禁止直接指向系统盘的 Users 根或任意盘符的 Windows / $Recycle.Bin / System Volume Information
    if (platform === 'win32') {
        const lowerRel = pathMod.relative(parsed.root, resolved).toLowerCase();
        const firstSeg = lowerRel.split(/[\\/]/)[0];
        if (firstSeg === '$recycle.bin' || firstSeg === 'system volume information') {
            return { blocked: true, reason: `禁止访问系统目录 (${firstSeg})` };
        }
        if (lowerRel === 'users') {
            return { blocked: true, reason: '禁止直接使用 Users 根目录' };
        }
    } else if (resolved === '/home' || resolved === '/Users') {
        return { blocked: true, reason: `禁止直接使用用户根目录 (${resolved})` };
    }

    const { blockedTrees, blockedExact } = collectSensitiveDirs(options);
    const normCandidate = normalizeComparable(resolved, platform);

    for (const item of blockedExact) {
        if (normCandidate === normalizeComparable(item.dir, platform)) {
            return { blocked: true, reason: `禁止使用系统敏感目录：${item.reason}` };
        }
    }

    for (const item of blockedTrees) {
        if (isSameOrSubdir(item.dir, resolved, platform)) {
            return { blocked: true, reason: `禁止使用系统敏感目录：${item.reason}` };
        }
    }

    return { blocked: false };
}

function checkSystemSensitiveDir(dirPath, options = {}) {
    if (typeof dirPath !== 'string' || !dirPath.trim()) {
        return { blocked: true, reason: '目录路径不能为空' };
    }
    if (dirPath.includes('\0')) {
        return { blocked: true, reason: '目录路径包含非法字符' };
    }
    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const raw = dirPath.trim();
    if (!pathMod.isAbsolute(raw)) {
        return { blocked: true, reason: '目录路径必须是绝对路径' };
    }

    const logicalCheck = checkSinglePathSensitive(raw, options);
    if (logicalCheck.blocked) return logicalCheck;

    const realPath = resolveRealOrAncestor(raw, options);
    if (realPath !== pathMod.resolve(raw)) {
        const realCheck = checkSinglePathSensitive(realPath, options);
        if (realCheck.blocked) return realCheck;
    }

    return { blocked: false };
}

function validateAllowedDirCandidate(dirPath, options = {}) {
    const check = checkSystemSensitiveDir(dirPath, options);
    if (check.blocked) {
        return { ok: false, reason: check.reason };
    }
    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const normalized = pathMod.resolve(dirPath.trim());
    return { ok: true, normalized };
}

function validateDestinationDir(destDir, allowedDirs = [], options = {}) {
    if (typeof destDir !== 'string' || !destDir.trim()) {
        return { ok: false, reason: '缺少必填参数 destDir（目标保存目录）' };
    }
    const sensitive = checkSystemSensitiveDir(destDir, options);
    if (sensitive.blocked) {
        return { ok: false, reason: sensitive.reason };
    }

    const platform = getPlatform(options);
    const pathMod = getPathModule(platform);
    const validAllowed = (Array.isArray(allowedDirs) ? allowedDirs : [])
        .map(dir => validateAllowedDirCandidate(dir, options))
        .filter(res => res.ok)
        .map(res => ({
            logical: res.normalized,
            real: resolveRealOrAncestor(res.normalized, options),
        }));

    if (validAllowed.length === 0) {
        return {
            ok: false,
            reason: '尚未在「设置 → MCP」中配置允许保存的目录，请先添加至少一个允许的目录',
        };
    }

    const targetLogical = pathMod.resolve(destDir.trim());
    const targetReal = resolveRealOrAncestor(targetLogical, options);

    const matched = validAllowed.some(allowed =>
        isSameOrSubdir(allowed.logical, targetLogical, platform)
        && isSameOrSubdir(allowed.real, targetReal, platform)
    );

    if (!matched) {
        return {
            ok: false,
            reason: `目标目录 "${targetLogical}" 不在允许的目录白名单内，请从「设置 → MCP」允许的目录中选择（或使用其子目录）`,
        };
    }

    return { ok: true, resolvedDir: targetLogical };
}

module.exports = {
    DEFAULT_MCP_PORT,
    validateMcpPort,
    normalizeComparable,
    isSameOrSubdir,
    resolveRealOrAncestor,
    checkSystemSensitiveDir,
    validateAllowedDirCandidate,
    validateDestinationDir,
};
