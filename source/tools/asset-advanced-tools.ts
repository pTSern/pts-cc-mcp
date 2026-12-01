import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { AssetResolver } from '../utils/asset-resolver';
import { getProjectRootPath, queryAssetDb } from '../utils/ipc-bridge';

export class AssetAdvancedTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'AssetDB operations for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'query').toLowerCase();
        try {
            switch (action) {
                case 'query': {
                    const folder = args?.folder ? AssetResolver.toDbUrl(args.folder) : 'db://assets';
                    const pattern = folder.endsWith('**/*') ? folder : `${folder.replace(/\/+$/, '')}/**/*`;
                    const assets = await AssetResolver.queryAssets(pattern, args?.assetType || args?.type || null);
                    return { success: true, data: { count: assets.length, assets } };
                }
                case 'resolve': {
                    const target = args?.assetPath || args?.url || args?.target;
                    if (!target) return { success: false, error: 'assetPath is required' };
                    const sub = args?.subType === 'sprite-frame' || args?.subType === 'texture' ? args.subType : undefined;
                    const resolved = await AssetResolver.resolveAsset(target, sub);
                    return resolved ? { success: true, data: resolved } : { success: false, error: `Asset not found: ${target}` };
                }
                case 'uuid_to_url': {
                    const uuid = args?.uuid || args?.target;
                    const url = Editor?.assetdb?.uuidToUrl ? Editor.assetdb.uuidToUrl(uuid) : '';
                    return url ? { success: true, data: { uuid, url } } : { success: false, error: `UUID not found: ${uuid}` };
                }
                case 'url_to_uuid': {
                    const url = AssetResolver.toDbUrl(args?.url || args?.assetPath || args?.target || '');
                    const uuid = Editor?.assetdb?.urlToUuid ? Editor.assetdb.urlToUuid(url) : '';
                    return uuid ? { success: true, data: { url, uuid } } : { success: false, error: `URL not found: ${url}` };
                }
                case 'create': {
                    const dbUrl = AssetResolver.toDbUrl(args?.assetPath || args?.url || '');
                    if (!dbUrl) return { success: false, error: 'assetPath is required' };
                    const content = typeof args?.content === 'string' ? args.content : JSON.stringify(args?.content ?? {}, null, 2);
                    const res = await queryAssetDb('create', dbUrl, content);
                    return { success: true, data: res };
                }
                case 'delete': {
                    const targets = Array.isArray(args?.urls) ? args.urls : [args?.assetPath || args?.url];
                    const dbUrls = targets.filter(Boolean).map((u: string) => AssetResolver.toDbUrl(u));
                    const res = await queryAssetDb('delete', dbUrls);
                    return { success: true, data: res };
                }
                case 'import': {
                    const rawPaths = Array.isArray(args?.rawPaths) ? args.rawPaths : [args?.sourcePath || args?.path];
                    const destUrl = AssetResolver.toDbUrl(args?.destFolder || args?.folder || 'db://assets');
                    const res = await queryAssetDb('import', rawPaths.filter(Boolean), destUrl);
                    return { success: true, data: res };
                }
                case 'reimport':
                case 'refresh': {
                    const dbUrl = AssetResolver.toDbUrl(args?.assetPath || args?.url || 'db://assets');
                    const res = await queryAssetDb('refresh', dbUrl);
                    return { success: true, data: res };
                }
                case 'save_meta': {
                    const target = args?.uuid || args?.assetPath || args?.url;
                    if (!target) return { success: false, error: 'uuid or assetPath is required' };
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved?.uuid) return { success: false, error: `Asset not found: ${target}` };
                    const metaJson = typeof args?.meta === 'string' ? args.meta : JSON.stringify(args?.meta || {}, null, 2);
                    const res = await queryAssetDb('saveMeta', resolved.uuid, metaJson);
                    return { success: true, data: res };
                }
                case 'query_serialized_data': {
                    const target = args?.assetPath || args?.targetFile || args?.url;
                    const fsPath = AssetResolver.toFsPath(target);
                    const data = JSON.parse(fs.readFileSync(fsPath, 'utf8'));
                    return { success: true, data: { path: fsPath, data } };
                }
                case 'save_serialized_data': {
                    if (args?.data === undefined) {
                        return { success: false, error: 'data is required for save_serialized_data' };
                    }
                    const target = args?.assetPath || args?.targetFile || args?.url;
                    const fsPath = AssetResolver.toFsPath(target);
                    const dbUrl = AssetResolver.toDbUrl(target);
                    const content = typeof args.data === 'string' ? args.data : JSON.stringify(args.data, null, 2);
                    fs.writeFileSync(fsPath, content, 'utf8');
                    await queryAssetDb('refresh', dbUrl).catch(() => {});
                    return { success: true, data: { saved: fsPath } };
                }
                case 'dependencies':
                case 'trace_references': {
                    return await this.traceReferences(args);
                }
                case 'repair_broken_references': {
                    return await this.repairBrokenReferences(args);
                }
                case 'query_effects':
                case 'query_effect': {
                    const effects = await AssetResolver.queryAssets('db://**/*', 'effect');
                    return { success: true, data: { count: effects.length, effects } };
                }
                case 'query_material': {
                    const resolved = await AssetResolver.resolveAsset(args?.assetPath || args?.uuid);
                    if (!resolved?.fspath) return { success: false, error: 'Material not found' };
                    return { success: true, data: JSON.parse(fs.readFileSync(resolved.fspath, 'utf8')) };
                }
                case 'save_material': {
                    if (args?.data === undefined) {
                        return { success: false, error: 'data is required for save_material' };
                    }
                    const resolved = await AssetResolver.resolveAsset(args?.assetPath || args?.uuid);
                    if (!resolved?.fspath) return { success: false, error: 'Material not found' };
                    const content = typeof args.data === 'string' ? args.data : JSON.stringify(args.data, null, 2);
                    fs.writeFileSync(resolved.fspath, content, 'utf8');
                    await queryAssetDb('refresh', resolved.url).catch(() => {});
                    return { success: true, data: { saved: resolved.url } };
                }
                default:
                    return { success: false, error: `Unknown asset_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private collectAssetFiles(dir: string, exts: string[]): string[] {
        const out: string[] = [];
        if (!fs.existsSync(dir)) return out;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) out.push(...this.collectAssetFiles(full, exts));
            else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) out.push(full);
        }
        return out;
    }

    private async traceReferences(args: any): Promise<ToolResponse> {
        const target = args?.target || args?.assetPath || args?.uuid;
        if (!target) return { success: false, error: 'target (assetPath or uuid) is required' };
        const resolved = await AssetResolver.resolveAsset(target);
        const uuid = resolved?.uuid || target;

        const assetsRoot = path.join(getProjectRootPath(), 'assets');
        const files = this.collectAssetFiles(assetsRoot, ['.fire', '.prefab', '.anim', '.mtl']);
        const referencedBy: string[] = [];

        for (const f of files) {
            try {
                const raw = fs.readFileSync(f, 'utf8');
                if (raw.includes(uuid)) {
                    referencedBy.push(AssetResolver.toDbUrl(f));
                }
            } catch {}
        }

        let dependencies: string[] = [];
        if (resolved?.fspath && fs.existsSync(resolved.fspath)) {
            try {
                const raw = fs.readFileSync(resolved.fspath, 'utf8');
                const matches = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
                dependencies = Array.from(new Set(matches.filter(m => m !== uuid)));
            } catch {}
        }

        return {
            success: true,
            data: { target: resolved?.url || target, uuid, dependencies, referencedBy }
        };
    }

    private async repairBrokenReferences(args: any): Promise<ToolResponse> {
        const map: Record<string, string> = args?.replacementMap || {};
        const entries = Object.entries(map);
        if (entries.length === 0) {
            return { success: false, error: 'replacementMap ({ oldUuid: newUuid }) is required' };
        }
        const scanDir = args?.targetPath ? AssetResolver.toFsPath(args.targetPath) : path.join(getProjectRootPath(), 'assets');
        const files = this.collectAssetFiles(scanDir, ['.fire', '.prefab', '.anim', '.mtl']);
        const modified: string[] = [];

        for (const f of files) {
            let text = fs.readFileSync(f, 'utf8');
            let changed = false;
            for (const [oldId, newId] of entries) {
                if (text.includes(oldId)) {
                    text = text.split(oldId).join(newId);
                    changed = true;
                }
            }
            if (changed) {
                if (!args?.dryRun) fs.writeFileSync(f, text, 'utf8');
                modified.push(AssetResolver.toDbUrl(f));
            }
        }
        if (!args?.dryRun && modified.length > 0) {
            await queryAssetDb('refresh', 'db://assets').catch(() => {});
        }
        return { success: true, data: { dryRun: Boolean(args?.dryRun), modifiedCount: modified.length, modified } };
    }
}
