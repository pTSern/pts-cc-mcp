import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript, queryAssetDb } from '../utils/ipc-bridge';
import { AssetResolver } from '../utils/asset-resolver';
import { PrefabHeadlessTools } from './prefab-headless-tools';
import { HeadlessEditTools } from './headless-edit-tools';

export class PrefabTools implements ToolExecutor {
    private headless = new PrefabHeadlessTools();

    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Prefab lifecycle & editing for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();

        if (action === 'diff' || action === 'inspect_headless' || action === 'batch_edit_headless') {
            return await this.headless.execute(action, args);
        }
        if (action === 'edit_headless') {
            return await HeadlessEditTools.getInstance().executeChain(args);
        }

        try {
            switch (action) {
                case 'list': {
                    const prefabs = await AssetResolver.queryAssets(args?.folder ? `${AssetResolver.toDbUrl(args.folder)}/**/*.prefab` : 'db://assets/**/*.prefab', 'prefab');
                    return {
                        success: true,
                        data: {
                            count: prefabs.length,
                            prefabs: prefabs.map((p: any) => ({ name: path.basename(p.url || p.path || ''), uuid: p.uuid, url: p.url, path: p.path }))
                        }
                    };
                }
                case 'info': {
                    const target = args?.prefabPath || args?.url || args?.uuid;
                    if (!target) return { success: false, error: 'prefabPath or uuid is required' };
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved) return { success: false, error: `Prefab not found: ${target}` };
                    const headlessInfo = await HeadlessEditTools.getInstance().inspectHeadless({ targetFile: resolved.fspath || resolved.url, maxDepth: 10 });
                    return {
                        success: true,
                        data: { ...resolved, tree: headlessInfo.data?.tree }
                    };
                }
                case 'validate': {
                    const target = args?.prefabPath || args?.targetFile;
                    if (!target) return { success: false, error: 'prefabPath is required' };
                    const fsPath = AssetResolver.toFsPath(target);
                    const raw = JSON.parse(fs.readFileSync(fsPath, 'utf8'));
                    const valid = Array.isArray(raw) && raw.length >= 2 && raw[0]?.__type__ === 'cc.Prefab';
                    return { success: valid, data: { valid, path: fsPath, objectCount: Array.isArray(raw) ? raw.length : 0 } };
                }
                case 'enter': {
                    const target = args?.prefabPath || args?.uuid;
                    if (!target) return { success: false, error: 'prefabPath or uuid is required' };
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved?.uuid) return { success: false, error: `Prefab not found: ${target}` };
                    const data = await callSceneScript('prefabEnter', { uuid: resolved.uuid });
                    return { success: true, data };
                }
                case 'exit': {
                    const data = await callSceneScript('prefabExit', { save: Boolean(args?.save) });
                    return { success: true, data };
                }
                case 'save': {
                    const data = await callSceneScript('prefabSave');
                    return { success: true, data };
                }
                case 'apply': {
                    const data = await callSceneScript('prefabApply', args);
                    return { success: true, data };
                }
                case 'revert': {
                    const data = await callSceneScript('prefabRevert', args);
                    return { success: true, data };
                }
                case 'unlink': {
                    const data = await callSceneScript('prefabUnlink', args);
                    return { success: true, data };
                }
                case 'instantiate': {
                    const target = args?.prefabPath || args?.uuid;
                    if (!target) return { success: false, error: 'prefabPath or uuid is required' };
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved?.uuid) return { success: false, error: `Prefab not found: ${target}` };
                    const data = await callSceneScript('prefabInstantiate', { ...args, prefabUuid: resolved.uuid });
                    return { success: true, data };
                }
                case 'create': {
                    const nodeRef = args?.nodeUuid || args?.nodePath;
                    const destFolder = AssetResolver.toDbUrl(args?.destFolder || args?.folder || 'db://assets');
                    if (!nodeRef) return { success: false, error: 'nodeUuid or nodePath is required to create prefab' };
                    const nodeInfo = await callSceneScript('queryNode', { nodeUuid: args?.nodeUuid, nodePath: args?.nodePath });
                    if (typeof Editor !== 'undefined' && Editor.Ipc) {
                        Editor.Ipc.sendToPanel('scene', 'scene:create-prefab', nodeInfo.uuid, destFolder);
                    }
                    return { success: true, data: { nodeUuid: nodeInfo.uuid, destFolder } };
                }
                case 'delete': {
                    const target = args?.prefabPath || args?.url;
                    if (!target) return { success: false, error: 'prefabPath is required' };
                    const dbUrl = AssetResolver.toDbUrl(target);
                    await queryAssetDb('delete', [dbUrl]);
                    return { success: true, data: { deleted: dbUrl } };
                }
                case 'atomic_edit': {
                    const target = args?.prefabPath || args?.uuid;
                    const ops = Array.isArray(args?.operations) ? args.operations : [];
                    if (!target || ops.length === 0) {
                        return { success: false, error: 'prefabPath and operations[] are required for atomic_edit' };
                    }
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved?.uuid) return { success: false, error: `Prefab not found: ${target}` };

                    await callSceneScript('prefabEnter', { uuid: resolved.uuid });
                    const { MCPServer } = require('../mcp-server');
                    const mcp = MCPServer.getInstance ? MCPServer.getInstance() : null;
                    if (!mcp) {
                        await callSceneScript('prefabExit', { save: false });
                        return { success: false, error: 'MCPServer instance unavailable' };
                    }

                    const stepResults: any[] = [];
                    let failed = false;
                    try {
                        for (const op of ops) {
                            const r = await mcp.executeToolCall(op.tool, op.args || {});
                            stepResults.push({ tool: op.tool, result: r });
                            if (r && r.success === false) {
                                failed = true;
                                break;
                            }
                        }
                        if (!failed && args?.save !== false) {
                            await callSceneScript('prefabSave');
                        }
                    } finally {
                        await callSceneScript('prefabExit', { save: !failed && args?.save !== false }).catch(() => {});
                    }

                    return {
                        success: !failed,
                        data: { prefab: resolved.url, steps: stepResults }
                    };
                }
                default:
                    return { success: false, error: `Unknown prefab_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
