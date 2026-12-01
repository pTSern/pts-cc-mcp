import * as fs from 'fs';
import * as path from 'path';
import { getProjectRootPath } from './ipc-bridge';
import { randomUuidV4 } from './compat-uuid';

const BASE64_KEYS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_VALUES: number[] = new Array(128).fill(0);
for (let i = 0; i < 64; i++) {
    BASE64_VALUES[BASE64_KEYS.charCodeAt(i)] = i;
}

const REG_UUID_DASHED = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const REG_UUID_CLEAN = /^[0-9a-fA-F]{32}$/;
const REG_COMPRESSED = /^[0-9a-zA-Z+/]{22,23}$/;

/**
 * Compress a standard 36-char (or 32-hex) UUID into Cocos Creator 2.4 compressed UUID.
 * - min = false -> 23 chars (5-hex prefix + 18 Base64 chars) used for script `__type__` CIDs
 * - min = true  -> 22 chars (2-hex prefix + 20 Base64 chars) used for `fileId` / `_id`
 */
export function compressUuid(uuid: string, min: boolean = false): string {
    if (!uuid || typeof uuid !== 'string') return '';
    let clean = uuid.trim();
    if (REG_UUID_DASHED.test(clean)) {
        clean = clean.replace(/-/g, '');
    } else if (!REG_UUID_CLEAN.test(clean)) {
        return uuid;
    }

    const headerLen = min ? 2 : 5;
    let out = clean.slice(0, headerLen);
    for (let i = headerLen; i < clean.length; i += 3) {
        const hexTriplet = clean.slice(i, i + 3);
        const val = parseInt(hexTriplet, 16);
        const lhs = (val >> 6) & 0x3f;
        const rhs = val & 0x3f;
        out += BASE64_KEYS[lhs] + BASE64_KEYS[rhs];
    }
    return out;
}

/**
 * Decompress Cocos Creator 2.4 22-char or 23-char compressed UUID into standard 36-char UUID.
 */
export function decompressUuid(str: string): string {
    if (!str || typeof str !== 'string') return '';
    const trimmed = str.trim();
    if (REG_UUID_DASHED.test(trimmed)) return trimmed.toLowerCase();
    if (REG_UUID_CLEAN.test(trimmed)) {
        const c = trimmed.toLowerCase();
        return `${c.slice(0, 8)}-${c.slice(8, 12)}-${c.slice(12, 16)}-${c.slice(16, 20)}-${c.slice(20)}`;
    }

    if (trimmed.length !== 22 && trimmed.length !== 23) return str;

    const prefixLen = trimmed.length === 23 ? 5 : 2;
    let hex = trimmed.slice(0, prefixLen);

    for (let i = prefixLen; i < trimmed.length; i += 2) {
        const c1 = trimmed.charCodeAt(i);
        const c2 = trimmed.charCodeAt(i + 1);
        if (c1 >= 128 || c2 >= 128) return str;
        const lhs = BASE64_VALUES[c1];
        const rhs = BASE64_VALUES[c2];
        // Validate exact character presence
        if (BASE64_KEYS[lhs] !== trimmed[i] || BASE64_KEYS[rhs] !== trimmed[i + 1]) {
            return str;
        }
        const val = (lhs << 6) | rhs;
        hex += ((val >> 8) & 0xf).toString(16);
        hex += ((val >> 4) & 0xf).toString(16);
        hex += (val & 0xf).toString(16);
    }

    if (hex.length !== 32) return str;
    return [
        hex.slice(0, 8),
        hex.slice(8, 12),
        hex.slice(12, 16),
        hex.slice(16, 20),
        hex.slice(20, 32)
    ].join('-').toLowerCase();
}

export function isUuid(str: string): boolean {
    if (!str || typeof str !== 'string') return false;
    return REG_COMPRESSED.test(str) || REG_UUID_CLEAN.test(str) || REG_UUID_DASHED.test(str);
}

/**
 * Generate a 22-char compressed UUID suitable for Creator 2.4 node `_id` and `fileId`.
 */
export function generateShortId(): string {
    return compressUuid(randomUuidV4(), true);
}

export interface ScriptClassInfo {
    uuid: string;
    cid: string;
    className: string;
    filePath: string;
}

/**
 * Registry scanning Creator 2.4 `.ts.meta` / `.js.meta` files (flat JSON format)
 * to resolve custom script CIDs (23-char compressed UUIDs) <-> script class names.
 */
export class ScriptMetaRegistry {
    private static instance: ScriptMetaRegistry | null = null;
    private uuidToInfo: Map<string, ScriptClassInfo> = new Map();
    private cidToInfo: Map<string, ScriptClassInfo> = new Map();
    private nameToInfo: Map<string, ScriptClassInfo> = new Map();
    private lastScanTime: number = 0;
    private readonly CACHE_TTL_MS = 30 * 1000;

    public static getInstance(): ScriptMetaRegistry {
        if (!ScriptMetaRegistry.instance) {
            ScriptMetaRegistry.instance = new ScriptMetaRegistry();
        }
        return ScriptMetaRegistry.instance;
    }

    public getProjectRoot(): string {
        return getProjectRootPath();
    }

    public refresh(force: boolean = false): void {
        const now = Date.now();
        if (!force && this.uuidToInfo.size > 0 && (now - this.lastScanTime) < this.CACHE_TTL_MS) {
            return;
        }
        this.uuidToInfo.clear();
        this.cidToInfo.clear();
        this.nameToInfo.clear();

        const assetsDir = path.join(this.getProjectRoot(), 'assets');
        if (fs.existsSync(assetsDir)) {
            this.scanDir(assetsDir);
        }
        this.lastScanTime = now;
    }

    private scanDir(dir: string): void {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                this.scanDir(fullPath);
                continue;
            }
            if (!entry.isFile() || (!entry.name.endsWith('.ts.meta') && !entry.name.endsWith('.js.meta'))) {
                continue;
            }
            try {
                const meta = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
                if (!meta || !meta.uuid) continue;
                const scriptPath = fullPath.slice(0, -5); // strip .meta
                const className = this.extractClassName(scriptPath);
                if (!className) continue;

                const cid = compressUuid(meta.uuid, false); // 23-char CID used in 2.4 __type__
                const info: ScriptClassInfo = {
                    uuid: meta.uuid,
                    cid,
                    className,
                    filePath: scriptPath
                };
                this.uuidToInfo.set(meta.uuid, info);
                this.cidToInfo.set(cid, info);
                this.nameToInfo.set(className, info);
                // Also register 22-char variant just in case
                const cid22 = compressUuid(meta.uuid, true);
                if (!this.cidToInfo.has(cid22)) {
                    this.cidToInfo.set(cid22, info);
                }
            } catch {}
        }
    }

    private extractClassName(scriptPath: string): string {
        const fallback = path.basename(scriptPath).replace(/\.(ts|js)$/i, '');
        if (!fs.existsSync(scriptPath)) return fallback;
        try {
            const code = fs.readFileSync(scriptPath, 'utf8');
            // 1. TypeScript @ccclass('Name') or @ccclass
            const ccclassArg = code.match(/@ccclass\s*\(\s*['"]([^'"]+)['"]\s*\)/);
            if (ccclassArg && ccclassArg[1]) return ccclassArg[1];

            const exportClass = code.match(/export\s+(?:default\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
            if (exportClass && exportClass[1]) return exportClass[1];

            // 2. Cocos 2.x cc.Class({ extends: cc.Component, ... })
            const namedClass = code.match(/\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+extends\b/);
            if (namedClass && namedClass[1]) return namedClass[1];

            return fallback;
        } catch {
            return fallback;
        }
    }

    public resolveTypeToName(typeStr: string): string {
        if (!typeStr) return '';
        if (typeStr.startsWith('cc.') || typeStr.startsWith('sp.') || typeStr.startsWith('dragonBones.')) {
            return typeStr;
        }
        this.refresh();
        const byCid = this.cidToInfo.get(typeStr);
        if (byCid) return byCid.className;
        const decompressed = decompressUuid(typeStr);
        const byUuid = this.uuidToInfo.get(decompressed);
        if (byUuid) return byUuid.className;
        return typeStr;
    }

    public resolveNameToCid(nameOrCid: string): string {
        if (!nameOrCid) return '';
        if (nameOrCid.startsWith('cc.') || nameOrCid.startsWith('sp.') || nameOrCid.startsWith('dragonBones.')) {
            return nameOrCid;
        }
        if (REG_COMPRESSED.test(nameOrCid)) return nameOrCid;
        if (REG_UUID_DASHED.test(nameOrCid)) return compressUuid(nameOrCid, false);

        this.refresh();
        const byName = this.nameToInfo.get(nameOrCid);
        if (byName) return byName.cid;
        this.refresh(true);
        const retry = this.nameToInfo.get(nameOrCid);
        return retry ? retry.cid : nameOrCid;
    }

    public getByName(name: string): ScriptClassInfo | undefined {
        this.refresh();
        return this.nameToInfo.get(name);
    }

    public getAllScripts(): ScriptClassInfo[] {
        this.refresh();
        return Array.from(this.uuidToInfo.values());
    }
}
