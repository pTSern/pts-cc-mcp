const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EXT_NAME = 'pts-cc-mcp';
const rootDir = __dirname;
const coreDir = path.resolve(rootDir, '..', 'pts-core');
const coreNodeModulesPath = path.join(coreDir, 'node_modules');
const nodeModulesPath = path.join(rootDir, 'node_modules');
const mainJsPath = path.join(rootDir, 'dist/main.js');

function runCmd(cmd, args, cwd = rootDir) {
    const isWin = process.platform === 'win32';
    const resolvedCmd = isWin ? `${cmd}.cmd` : cmd;
    console.log(`[${EXT_NAME} Bootstrap] Running: ${cmd} ${args.join(' ')}`);
    const result = spawnSync(resolvedCmd, args, { cwd, shell: true, stdio: 'inherit' });
    return result.status === 0;
}

function ensureCoreNodeModules() {
    if (!fs.existsSync(coreDir)) {
        console.error(
            `[${EXT_NAME} Bootstrap] ERROR: Required dependency "pts-core" not found at "${coreDir}". ` +
            'Please install "pts-core" in your project extensions/ folder.'
        );
        return false;
    }

    if (!fs.existsSync(coreNodeModulesPath)) {
        console.log(`[${EXT_NAME} Bootstrap] pts-core/node_modules not found. Auto-running npm install in pts-core...`);
        runCmd('npm', ['install'], coreDir);
    }

    if (!fs.existsSync(coreNodeModulesPath)) {
        console.error(`[${EXT_NAME} Bootstrap] ERROR: Failed to initialize pts-core/node_modules at "${coreNodeModulesPath}".`);
        return false;
    }

    try {
        const stat = fs.lstatSync(nodeModulesPath);
        if (stat.isSymbolicLink()) {
            const target = fs.realpathSync(nodeModulesPath);
            const expected = fs.realpathSync(coreNodeModulesPath);
            if (target === expected) {
                return true;
            }
            fs.unlinkSync(nodeModulesPath);
        } else {
            return true;
        }
    } catch (e) {
        try {
            if (fs.lstatSync(nodeModulesPath).isSymbolicLink()) {
                fs.unlinkSync(nodeModulesPath);
            }
        } catch (_) {}
    }

    try {
        fs.symlinkSync(coreNodeModulesPath, nodeModulesPath, process.platform === 'win32' ? 'junction' : 'dir');
        console.log(`[${EXT_NAME} Bootstrap] Linked node_modules -> ../pts-core/node_modules`);
        return true;
    } catch (err) {
        console.error(`[${EXT_NAME} Bootstrap] ERROR: Failed to link node_modules to pts-core:`, err);
        return false;
    }
}

// dist/ is not committed, so it must be rebuilt whenever the sources are newer than the last build
// (after a `git pull` of this extension, or a local edit). Returns a reason, or null when dist is current.
function findBuildReason() {
    if (!fs.existsSync(mainJsPath)) return 'dist/main.js not found';
    try {
        const builtAt = fs.statSync(mainJsPath).mtimeMs;
        const inputs = ['tsconfig.json', 'base.tsconfig.json', 'package.json'].map(name => path.join(rootDir, name));
        const walk = dir => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (entry.name.endsWith('.ts')) inputs.push(full);
            }
        };
        walk(path.join(rootDir, 'source'));
        for (const file of inputs) {
            if (fs.existsSync(file) && fs.statSync(file).mtimeMs > builtAt) {
                return `${path.relative(rootDir, file).split(path.sep).join('/')} is newer than dist/main.js`;
            }
        }
    } catch (err) {
        console.warn(`[${EXT_NAME} Bootstrap] Could not compare source and dist timestamps:`, err);
    }
    return null;
}

const coreReady = ensureCoreNodeModules();

const buildReason = coreReady ? findBuildReason() : null;
if (buildReason) {
    // Synchronous on purpose: the editor needs `methods` as soon as this file has been required.
    console.log(`[${EXT_NAME} Bootstrap] ${buildReason}. Building (this blocks the editor for a few seconds)...`);
    const tscBin = path.join(nodeModulesPath, 'typescript', 'bin', 'tsc');
    const built = fs.existsSync(tscBin)
        ? spawnSync(process.execPath, [tscBin, '--project', 'tsconfig.json'], { cwd: rootDir, stdio: 'inherit' }).status === 0
        : runCmd('npm', ['run', 'build']);
    if (!built) {
        console.error(
            `[${EXT_NAME} Bootstrap] Build reported errors. ` +
            (fs.existsSync(mainJsPath) ? 'Loading whatever is in dist/.' : 'dist/main.js is missing, the extension cannot load.')
        );
    } else if (fs.existsSync(mainJsPath)) {
        // tsc leaves unchanged outputs untouched; mark the build as current so it is not repeated next start
        const now = new Date();
        try { fs.utimesSync(mainJsPath, now, now); } catch (_) {}
    }
}

let mainModule = null;
if (coreReady && fs.existsSync(mainJsPath)) {
    try {
        mainModule = require(mainJsPath);
    } catch (err) {
        console.error(`[${EXT_NAME} Bootstrap] Failed to require dist/main.js:`, err);
    }
}

exports.load = function() {
    if (mainModule && typeof mainModule.load === 'function') {
        return mainModule.load();
    }
};

exports.unload = function() {
    if (mainModule && typeof mainModule.unload === 'function') {
        return mainModule.unload();
    }
};

// dist/main.js is required synchronously above, so its methods can be exposed as they are.
exports.methods = (mainModule && mainModule.methods) || {};
