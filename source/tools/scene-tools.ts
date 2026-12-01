import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript, queryAssetDb, sendToPanel } from '../utils/ipc-bridge';
import { AssetResolver } from '../utils/asset-resolver';
import { FireAstDocument } from '../utils/fire-ast-parser';
import { HeadlessEditTools } from './headless-edit-tools';

export class SceneTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Scene management for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();
        try {
            switch (action) {
                case 'get_current':
                case 'current': {
                    const info = await callSceneScript('getCurrentSceneInfo');
                    return { success: true, data: info };
                }
                case 'get_list':
                case 'list': {
                    const scenes = await AssetResolver.queryAssets('db://assets/**/*.fire', 'scene');
                    return {
                        success: true,
                        data: {
                            count: scenes.length,
                            scenes: scenes.map((s: any) => ({ name: path.basename(s.url || s.path || ''), uuid: s.uuid, url: s.url, path: s.path }))
                        }
                    };
                }
                case 'open': {
                    const target = args?.scenePath || args?.url || args?.uuid;
                    if (!target) return { success: false, error: 'scenePath or uuid is required' };
                    const resolved = await AssetResolver.resolveAsset(target);
                    if (!resolved?.uuid) return { success: false, error: `Scene not found: ${target}` };
                    const res = await callSceneScript('openSceneByUuid', { uuid: resolved.uuid, forceDiscard: Boolean(args?.forceDiscard) });
                    return { success: true, data: res };
                }
                case 'save': {
                    const res = await callSceneScript('saveCurrentEditMode');
                    return { success: true, data: res };
                }
                case 'save_as': {
                    const destPath = args?.scenePath || args?.path;
                    if (!destPath) return { success: false, error: 'scenePath is required for save_as' };
                    const url = AssetResolver.toDbUrl(destPath.endsWith('.fire') ? destPath : `${destPath}.fire`);
                    await callSceneScript('saveCurrentEditMode');
                    const cur = await callSceneScript('getCurrentSceneInfo');
                    if (cur?.url && cur.url !== url) {
                        const srcFs = AssetResolver.toFsPath(cur.url);
                        const dstFs = AssetResolver.toFsPath(url);
                        const data = fs.readFileSync(srcFs, 'utf8');
                        await queryAssetDb('create', url, data);
                        return { success: true, data: { savedAs: url, path: dstFs } };
                    }
                    return { success: true, data: cur };
                }
                case 'create': {
                    const scenePath = args?.scenePath || args?.path || args?.name;
                    if (!scenePath) {
                        const res = await callSceneScript('createNewScene');
                        return { success: true, data: res };
                    }
                    const normalized = scenePath.endsWith('.fire') ? scenePath : `${scenePath}.fire`;
                    const dbUrl = AssetResolver.toDbUrl(normalized);
                    const sceneName = path.basename(dbUrl, '.fire');
                    const sceneJson = JSON.stringify(FireAstDocument.createEmptyFireScene(sceneName), null, 2);
                    const created = await queryAssetDb('create', dbUrl, sceneJson);
                    if (args?.openAfterCreate !== false && created?.[0]?.uuid) {
                        await callSceneScript('openSceneByUuid', { uuid: created[0].uuid, forceDiscard: Boolean(args?.forceDiscard) });
                    }
                    return { success: true, data: { url: dbUrl, created } };
                }
                case 'close': {
                    const res = await callSceneScript('closeSceneSilent', { save: Boolean(args?.save) });
                    return { success: true, data: res };
                }
                case 'hierarchy':
                case 'inspect': {
                    if (args?.targetFile || args?.scenePath || args?.file) {
                        const target = args.targetFile || args.scenePath || args.file;
                        return await HeadlessEditTools.getInstance().inspectHeadless({ ...args, targetFile: target });
                    }
                    const tree = await callSceneScript('getSceneHierarchy', {
                        maxDepth: args?.maxDepth,
                        includeComponents: args?.includeComponents,
                        rootUuid: args?.rootUuid
                    });
                    return { success: true, data: tree };
                }
                case 'stats': {
                    const info = await callSceneScript('getCurrentSceneInfo');
                    return { success: true, data: info };
                }
                case 'execute_script':
                case 'eval_script': {
                    const code = args?.code || args?.script;
                    if (!code) return { success: false, error: 'code is required' };
                    const res = await callSceneScript('evalSceneScript', { code });
                    return { success: true, data: res };
                }
                case 'execute_component_method': {
                    const res = await callSceneScript('invokeComponentMethod', args);
                    return { success: true, data: res };
                }
                case 'soft_reload': {
                    if (typeof Editor === 'undefined' || !Editor.Ipc || typeof Editor.Ipc.sendToPanel !== 'function') {
                        return { success: false, error: 'Editor.Ipc.sendToPanel unavailable' };
                    }
                    Editor.Ipc.sendToPanel('scene', 'scene:soft-reload', true);
                    return { success: true, message: 'Triggered scene soft reload' };
                }
                case 'inspect_headless':
                    return await HeadlessEditTools.getInstance().inspectHeadless(args);
                case 'edit_headless':
                case 'batch_edit_headless':
                    return await HeadlessEditTools.getInstance().executeChain(args);
                default:
                    return { success: false, error: `Unknown scene_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
