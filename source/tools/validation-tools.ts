import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript, getProjectRootPath } from '../utils/ipc-bridge';
import { AssetResolver } from '../utils/asset-resolver';
import { FireAstDocument } from '../utils/fire-ast-parser';
import { readSettings } from '../settings';
import { fixCommonJsonIssues } from '../utils/json-utils';

export class ValidationTools implements ToolExecutor {
    private snapshotsDir(): string {
        return path.join(getProjectRootPath(), 'temp', 'pts-mcp-snapshots');
    }

    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Scene, asset, physics validation & snapshots for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'check_scene').toLowerCase();
        try {
            switch (action) {
                case 'check_scene':
                    return await this.checkScene();
                case 'check_assets':
                    return await this.checkAssets(args);
                case 'check_viewport':
                    return await this.checkViewport();
                case 'check_physics':
                    return await this.checkPhysics(args);
                case 'validate_json':
                    return this.validateJson(args);
                case 'capture_snapshot':
                    return await this.captureSnapshot(args);
                case 'diff_snapshot':
                    return await this.diffSnapshot(args);
                case 'list_snapshots':
                    return this.listSnapshots();
                case 'restore_snapshot':
                    return await this.restoreSnapshot(args);
                default:
                    return { success: false, error: `Unknown validation_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private async checkScene(): Promise<ToolResponse> {
        const tree = await callSceneScript('getSceneHierarchy', { maxDepth: -1, includeComponents: true });
        const issues: any[] = [];
        const walk = (node: any) => {
            if (!node) return;
            const comps: any[] = node.components || [];
            const hasRender = comps.some(c => c.type === 'cc.Sprite' || c.type === 'cc.Label');
            if (hasRender && (node.size?.width === 0 || node.size?.height === 0)) {
                issues.push({ type: 'warning', category: 'layout', message: `Node '${node.path}' has zero size with render component`, uuid: node.uuid });
            }
            for (const c of (node.children || [])) walk(c);
        };
        walk(tree);
        return { success: true, data: { valid: issues.length === 0, issueCount: issues.length, issues } };
    }

    private async checkAssets(args: any): Promise<ToolResponse> {
        const scanDir = args?.folder ? AssetResolver.toFsPath(args.folder) : path.join(getProjectRootPath(), 'assets');
        const files: string[] = [];
        const collect = (d: string) => {
            if (!fs.existsSync(d)) return;
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const full = path.join(d, e.name);
                if (e.isDirectory()) collect(full);
                else if (e.isFile() && (e.name.endsWith('.fire') || e.name.endsWith('.prefab'))) files.push(full);
            }
        };
        collect(scanDir);

        const issues: any[] = [];
        const db = typeof Editor !== 'undefined' ? Editor.assetdb : null;
        for (const f of files) {
            const raw = fs.readFileSync(f, 'utf8');
            const uuids = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
            for (const u of Array.from(new Set(uuids))) {
                if (db && typeof db.existsByUuid === 'function' && !db.existsByUuid(u)) {
                    issues.push({ type: 'error', category: 'broken_uuid', file: AssetResolver.toDbUrl(f), missingUuid: u });
                }
            }
        }
        return { success: true, data: { scannedFiles: files.length, issueCount: issues.length, issues } };
    }

    private async checkViewport(): Promise<ToolResponse> {
        const tree = await callSceneScript('getSceneHierarchy', { maxDepth: -1, includeComponents: true });
        let designW = 960, designH = 640;
        const canvas = (tree.children || []).find((n: any) => n.name === 'Canvas');
        if (canvas && canvas.size) {
            designW = canvas.size.width || designW;
            designH = canvas.size.height || designH;
        }
        return { success: true, data: { designResolution: { width: designW, height: designH }, canvasFound: Boolean(canvas) } };
    }

    private async checkPhysics(args: any): Promise<ToolResponse> {
        const scanDir = args?.target ? AssetResolver.toFsPath(args.target) : path.join(getProjectRootPath(), 'assets');
        const files: string[] = [];
        const collect = (d: string) => {
            if (!fs.existsSync(d)) return;
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const full = path.join(d, e.name);
                if (e.isDirectory()) collect(full);
                else if (e.isFile() && (e.name.endsWith('.fire') || e.name.endsWith('.prefab'))) files.push(full);
            }
        };
        collect(scanDir);

        const issues: any[] = [];
        for (const f of files) {
            try {
                const doc = new FireAstDocument(f);
                doc.load();
                for (const node of doc.flattenNodes()) {
                    const rb = node.components.find(c => c.type === 'cc.RigidBody');
                    const hasPhysicsCollider = node.components.some(c => c.type.startsWith('cc.Physics'));
                    if (hasPhysicsCollider && !rb) {
                        issues.push({
                            type: 'warning',
                            category: 'physics_2x',
                            file: AssetResolver.toDbUrl(f),
                            node: node.path,
                            message: 'Node has cc.Physics*Collider without cc.RigidBody'
                        });
                    }
                    if (rb) {
                        const rbObj = doc.objects[rb.index];
                        if (rbObj && rbObj.enabledContactListener === false) {
                            issues.push({
                                type: 'info',
                                category: 'physics_2x',
                                file: AssetResolver.toDbUrl(f),
                                node: node.path,
                                message: 'cc.RigidBody has enabledContactListener=false'
                            });
                        }
                    }
                }
            } catch {}
        }
        return { success: true, data: { scannedFiles: files.length, issueCount: issues.length, issues } };
    }

    private validateJson(args: any): ToolResponse {
        const raw = String(args?.jsonString || args?.json || '');
        try {
            const parsed = JSON.parse(raw);
            return { success: true, data: { valid: true, parsed } };
        } catch (err: any) {
            const fixed = fixCommonJsonIssues(raw);
            const settings = readSettings();
            return {
                success: false,
                error: err?.message,
                data: { valid: false, suggestedFixed: fixed, curlExample: `curl -X POST http://127.0.0.1:${settings.port || 3122}/mcp` }
            };
        }
    }

    private async captureSnapshot(args: any): Promise<ToolResponse> {
        const tag = String(args?.tag || `snap-${Date.now()}`).replace(/[^a-zA-Z0-9._-]+/g, '-');
        const tree = await callSceneScript('getSceneHierarchy', { maxDepth: -1, includeComponents: true });
        fs.mkdirSync(this.snapshotsDir(), { recursive: true });
        const snapPath = path.join(this.snapshotsDir(), `${tag}.json`);
        fs.writeFileSync(snapPath, JSON.stringify({ tag, createdAt: new Date().toISOString(), tree }, null, 2), 'utf8');
        return { success: true, data: { tag, path: snapPath } };
    }

    private listSnapshots(): ToolResponse {
        if (!fs.existsSync(this.snapshotsDir())) return { success: true, data: { snapshots: [] } };
        const files = fs.readdirSync(this.snapshotsDir()).filter(f => f.endsWith('.json'));
        return { success: true, data: { snapshots: files.map(f => f.replace(/\.json$/, '')) } };
    }

    private async diffSnapshot(args: any): Promise<ToolResponse> {
        const tag = String(args?.tag || '');
        const files = fs.existsSync(this.snapshotsDir()) ? fs.readdirSync(this.snapshotsDir()).filter(f => f.endsWith('.json')) : [];
        const fileName = tag ? `${tag}.json` : files.sort().pop();
        if (!fileName) return { success: false, error: 'No snapshot found to diff against' };
        const snap = JSON.parse(fs.readFileSync(path.join(this.snapshotsDir(), fileName), 'utf8'));
        const curTree = await callSceneScript('getSceneHierarchy', { maxDepth: -1, includeComponents: true });

        const flatten = (n: any, map: Map<string, any> = new Map()) => {
            if (!n) return map;
            map.set(n.path || n.name, n);
            for (const c of (n.children || [])) flatten(c, map);
            return map;
        };
        const oldMap = flatten(snap.tree);
        const newMap = flatten(curTree);
        const added: string[] = [];
        const removed: string[] = [];
        for (const k of newMap.keys()) if (!oldMap.has(k)) added.push(k);
        for (const k of oldMap.keys()) if (!newMap.has(k)) removed.push(k);
        return { success: true, data: { tag: snap.tag, added, removed } };
    }

    private async restoreSnapshot(args: any): Promise<ToolResponse> {
        const tag = String(args?.tag || '');
        if (!tag) return { success: false, error: 'tag is required' };
        const snapPath = path.join(this.snapshotsDir(), `${tag}.json`);
        if (!fs.existsSync(snapPath)) return { success: false, error: `Snapshot '${tag}' not found` };
        return { success: true, data: JSON.parse(fs.readFileSync(snapPath, 'utf8')) };
    }
}
