#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const tsconfigPath = path.join(rootDir, 'tsconfig.json');

function collectSearchDirs() {
    const dirs = [rootDir];
    let cur = rootDir;
    for (let i = 0; i < 4; i++) {
        const parent = path.dirname(cur);
        if (!parent || parent === cur) break;
        dirs.push(parent);
        for (const sub of ['extensions', 'packages']) {
            const subDir = path.join(parent, sub);
            try {
                if (fs.existsSync(subDir)) {
                    for (const entry of fs.readdirSync(subDir, { withFileTypes: true })) {
                        if (entry.isDirectory()) {
                            dirs.push(path.join(subDir, entry.name));
                        }
                    }
                }
            } catch {}
        }
        cur = parent;
    }
    return dirs;
}

function resolveTscBin() {
    if (process.env.PTS_TSC_BIN && fs.existsSync(process.env.PTS_TSC_BIN)) {
        return path.resolve(process.env.PTS_TSC_BIN);
    }
    for (const dir of collectSearchDirs()) {
        const candidate = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

function resolveTypeRoots() {
    if (process.env.PTS_TYPE_ROOTS) {
        const envRoots = process.env.PTS_TYPE_ROOTS
            .split(',')
            .map((s) => path.resolve(s.trim()))
            .filter((p) => fs.existsSync(p));
        if (envRoots.length > 0) return envRoots;
    }
    const localTypes = path.join(rootDir, 'node_modules', '@types');
    if (fs.existsSync(path.join(localTypes, 'node'))) {
        return [localTypes];
    }
    const found = [];
    for (const dir of collectSearchDirs()) {
        const candidate = path.join(dir, 'node_modules', '@types');
        if (fs.existsSync(path.join(candidate, 'node')) && !found.includes(candidate)) {
            found.push(candidate);
        }
    }
    return found;
}

function main() {
    const tscBin = resolveTscBin();
    const typeRoots = resolveTypeRoots();
    const args = ['-p', tsconfigPath];
    if (typeRoots.length > 0 && !fs.existsSync(path.join(rootDir, 'node_modules', '@types', 'node'))) {
        args.push('--typeRoots', typeRoots.join(','));
    }

    let res;
    if (tscBin) {
        res = spawnSync(process.execPath, [tscBin, ...args], { cwd: rootDir, stdio: 'inherit' });
    } else {
        const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
        res = spawnSync(npxCmd, ['tsc', ...args], { cwd: rootDir, stdio: 'inherit', shell: process.platform === 'win32' });
    }

    if (res.error) {
        console.error('[build] Failed to invoke tsc:', res.error.message);
        process.exit(1);
    }
    process.exit(res.status === null ? 1 : res.status);
}

main();
