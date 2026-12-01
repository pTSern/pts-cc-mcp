import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { getProjectRootPath } from './ipc-bridge';

export interface ChromiumInfo {
    installed: boolean;
    executablePath: string | null;
    playwrightPath: string | null;
    nodePath: string | null;
    installCommand: string;
}

export function findSystemNodeBinary(): string | null {
    const candidates: string[] = [];
    if (process.platform === 'win32') {
        const pf = process.env.ProgramFiles || 'C:\\Program Files';
        candidates.push(path.join(pf, 'nodejs', 'node.exe'));
        try {
            const out = execFileSync('where.exe', ['node'], { encoding: 'utf8', timeout: 2000 });
            for (const line of out.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (trimmed) candidates.push(trimmed);
            }
        } catch {}
    } else {
        candidates.push('/usr/local/bin/node', '/usr/bin/node', '/opt/homebrew/bin/node');
        try {
            const out = execFileSync('which', ['node'], { encoding: 'utf8', timeout: 2000 }).trim();
            if (out) candidates.push(out);
        } catch {}
    }

    for (const candidate of candidates) {
        if (!candidate || !fs.existsSync(candidate)) continue;
        try {
            const ver = execFileSync(candidate, ['-p', 'process.versions.node'], {
                encoding: 'utf8',
                timeout: 2000
            }).trim();
            const major = Number(ver.split('.')[0]);
            if (major >= 18) return candidate;
        } catch {}
    }
    return null;
}

export function findPlaywrightCorePath(): string | null {
    const projectRoot = getProjectRootPath();
    const candidates = [
        path.join(projectRoot, 'node_modules', 'playwright-core'),
        path.join(projectRoot, 'packages', 'pts-cc-mcp', 'node_modules', 'playwright-core'),
        path.resolve('E:/__pTSern/ecs-base/extensions/pts-core/node_modules/playwright-core')
    ];
    for (const c of candidates) {
        if (fs.existsSync(path.join(c, 'package.json'))) return c;
    }
    try {
        return path.dirname(require.resolve('playwright-core/package.json'));
    } catch {}
    return null;
}

export function findInstalledChromium(): string | null {
    try {
        const platform = os.platform();
        const candidateRoots: string[] = [];

        if (platform === 'win32') {
            const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
            candidateRoots.push(path.join(localAppData, 'ms-playwright'));
        } else if (platform === 'darwin') {
            candidateRoots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
        } else {
            candidateRoots.push(path.join(os.homedir(), '.cache', 'ms-playwright'));
        }

        for (const root of candidateRoots) {
            if (!fs.existsSync(root)) continue;
            const chromiumDirs = fs.readdirSync(root)
                .filter(name => name.startsWith('chromium-'))
                .sort()
                .reverse();

            for (const dirName of chromiumDirs) {
                const dirPath = path.join(root, dirName);
                if (platform === 'win32') {
                    const c64 = path.join(dirPath, 'chrome-win64', 'chrome.exe');
                    if (fs.existsSync(c64)) return c64;
                    const c32 = path.join(dirPath, 'chrome-win', 'chrome.exe');
                    if (fs.existsSync(c32)) return c32;
                } else if (platform === 'darwin') {
                    const c = path.join(dirPath, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium');
                    if (fs.existsSync(c)) return c;
                } else {
                    const c = path.join(dirPath, 'chrome-linux', 'chrome');
                    if (fs.existsSync(c)) return c;
                }
            }
        }

        if (platform === 'win32') {
            const programFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
            const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
            const sysCandidates = [
                path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
                path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
                path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
                path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
            ];
            for (const sc of sysCandidates) {
                if (fs.existsSync(sc)) return sc;
            }
        }
        return null;
    } catch {
        return null;
    }
}

export function isChromiumAvailable(): boolean {
    return (
        findSystemNodeBinary() !== null &&
        findPlaywrightCorePath() !== null &&
        findInstalledChromium() !== null
    );
}

export function getChromiumInfo(): ChromiumInfo {
    return {
        installed: isChromiumAvailable(),
        executablePath: findInstalledChromium(),
        playwrightPath: findPlaywrightCorePath(),
        nodePath: findSystemNodeBinary(),
        installCommand: 'npm install playwright-core && npx playwright install chromium'
    };
}
