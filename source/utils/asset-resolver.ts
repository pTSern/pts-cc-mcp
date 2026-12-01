import * as fs from 'fs';
import * as path from 'path';
import { getProjectRootPath, queryAssetDb } from './ipc-bridge';

export interface ResolvedAssetInfo {
    uuid: string;
    url: string;
    fspath: string;
    type: string;
    isSubAsset?: boolean;
}

/**
 * Creator 2.4.x Asset Resolver.
 * Uses Main-process `Editor.assetdb` synchronously/async (no 3.x @f9941/@6c48a suffixes!).
 * In 2.4.x, SpriteFrames inside textures have their own UUID stored in `.meta` -> `subMetas[subName].uuid`.
 */
export class AssetResolver {
    public static toDbUrl(input: string): string {
        if (!input || typeof input !== 'string') return '';
        const trimmed = input.trim().replace(/\\/g, '/');
        if (trimmed.startsWith('db://')) return trimmed;

        const root = getProjectRootPath().replace(/\\/g, '/').replace(/\/+$/, '');
        const lowerTrimmed = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
        const lowerRoot = process.platform === 'win32' ? root.toLowerCase() : root;

        if (lowerTrimmed.startsWith(lowerRoot + '/assets')) {
            const rel = trimmed.slice(root.length + 1);
            return `db://${rel}`;
        }
        if (trimmed.startsWith('assets/')) {
            return `db://${trimmed}`;
        }
        if (path.isAbsolute(trimmed)) {
            return trimmed;
        }
        return `db://assets/${trimmed.replace(/^\/+/, '')}`;
    }

    public static toFsPath(input: string): string {
        if (!input || typeof input !== 'string') return '';
        const trimmed = input.trim();
        if (trimmed.startsWith('db://')) {
            const db = typeof Editor !== 'undefined' ? Editor.assetdb : null;
            if (db && typeof db.urlToFspath === 'function') {
                const resolved = db.urlToFspath(trimmed);
                if (resolved) return resolved;
            }
            const rel = trimmed.slice('db://'.length);
            return path.join(getProjectRootPath(), rel);
        }
        if (path.isAbsolute(trimmed)) return trimmed;
        return path.join(getProjectRootPath(), trimmed);
    }

    public static async resolveAsset(
        input: string,
        preferredSubType?: 'sprite-frame' | 'texture'
    ): Promise<ResolvedAssetInfo | null> {
        if (!input || typeof input !== 'string') return null;
        const trimmed = input.trim();
        const db = typeof Editor !== 'undefined' ? Editor.assetdb : null;

        // 1. Direct UUID input
        if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(trimmed)) {
            if (db && typeof db.assetInfoByUuid === 'function') {
                const info = db.assetInfoByUuid(trimmed);
                if (info) {
                    return {
                        uuid: info.uuid,
                        url: info.url || db.uuidToUrl(info.uuid) || '',
                        fspath: info.path || db.uuidToFspath(info.uuid) || '',
                        type: info.type || '',
                        isSubAsset: Boolean(info.isSubAsset)
                    };
                }
            }
            return { uuid: trimmed, url: '', fspath: '', type: '' };
        }

        // 2. Handle explicit "/spriteFrame" or "@spriteFrame" convenience suffix from callers
        let cleanInput = trimmed;
        let wantSpriteFrame = preferredSubType === 'sprite-frame';
        if (cleanInput.endsWith('/spriteFrame') || cleanInput.endsWith('@spriteFrame')) {
            cleanInput = cleanInput.replace(/[/ @]spriteFrame$/, '');
            wantSpriteFrame = true;
        } else if (cleanInput.endsWith('/texture') || cleanInput.endsWith('@texture')) {
            cleanInput = cleanInput.replace(/[/ @]texture$/, '');
            wantSpriteFrame = false;
        }

        const dbUrl = this.toDbUrl(cleanInput);
        if (db) {
            const info = typeof db.assetInfo === 'function' ? db.assetInfo(dbUrl) : null;
            if (info && info.uuid) {
                if (wantSpriteFrame && info.type === 'texture' && typeof db.subAssetInfos === 'function') {
                    const subs = db.subAssetInfos(dbUrl);
                    if (Array.isArray(subs)) {
                        const sf = subs.find((s: any) => s.type === 'sprite-frame') || subs[0];
                        if (sf) {
                            return {
                                uuid: sf.uuid,
                                url: sf.url || `${dbUrl}/${path.basename(dbUrl, path.extname(dbUrl))}`,
                                fspath: sf.path || info.path || '',
                                type: sf.type || 'sprite-frame',
                                isSubAsset: true
                            };
                        }
                    }
                }
                return {
                    uuid: info.uuid,
                    url: info.url || dbUrl,
                    fspath: info.path || db.urlToFspath(dbUrl) || '',
                    type: info.type || '',
                    isSubAsset: Boolean(info.isSubAsset)
                };
            }
        }

        // 3. Disk `.meta` fallback (when running headless / in unit tests without Editor)
        const fsPath = this.toFsPath(cleanInput);
        const metaPath = `${fsPath}.meta`;
        if (fs.existsSync(metaPath)) {
            try {
                const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
                if (wantSpriteFrame && meta.subMetas && typeof meta.subMetas === 'object') {
                    const subKeys = Object.keys(meta.subMetas);
                    if (subKeys.length > 0) {
                        const firstSub = meta.subMetas[subKeys[0]];
                        if (firstSub && firstSub.uuid) {
                            return {
                                uuid: firstSub.uuid,
                                url: `${dbUrl}/${subKeys[0]}`,
                                fspath: fsPath,
                                type: 'sprite-frame',
                                isSubAsset: true
                            };
                        }
                    }
                }
                if (meta.uuid) {
                    return {
                        uuid: meta.uuid,
                        url: dbUrl,
                        fspath: fsPath,
                        type: meta.type || ''
                    };
                }
            } catch {}
        }

        return null;
    }

    public static async resolveAssetUuid(
        input: string,
        preferredSubType?: 'sprite-frame' | 'texture'
    ): Promise<string> {
        const info = await this.resolveAsset(input, preferredSubType);
        return info ? info.uuid : '';
    }

    public static async queryAssets(
        urlPattern: string = 'db://assets/**/*',
        assetTypes?: string | string[] | null
    ): Promise<any[]> {
        try {
            const res = await queryAssetDb<any[]>('queryAssets', urlPattern, assetTypes || null);
            return Array.isArray(res) ? res : [];
        } catch {
            return [];
        }
    }
}
