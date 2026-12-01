import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript } from '../utils/ipc-bridge';
import { HeadlessEditTools } from './headless-edit-tools';

export class NodeTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Node lifecycle & transform operations for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();
        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;

        if (targetFile || action.endsWith('_headless')) {
            const headlessAction = action.endsWith('_headless') ? action : `${action}_headless`;
            return await HeadlessEditTools.getInstance().execute(headlessAction, args);
        }

        try {
            switch (action) {
                case 'query': {
                    const data = await callSceneScript('queryNode', args);
                    return { success: true, data };
                }
                case 'find_nodes': {
                    const nodes = await callSceneScript('findNodes', args);
                    return { success: true, data: { count: Array.isArray(nodes) ? nodes.length : 0, nodes } };
                }
                case 'node_tree': {
                    const tree = await callSceneScript('getSceneHierarchy', {
                        maxDepth: args?.maxDepth ?? 10,
                        includeComponents: args?.includeComponents !== false,
                        rootUuid: args?.nodeUuid || args?.rootUuid
                    });
                    return { success: true, data: tree };
                }
                case 'create': {
                    const data = await callSceneScript('createNode', args);
                    return { success: true, data };
                }
                case 'delete': {
                    const data = await callSceneScript('deleteNodes', args);
                    return { success: true, data };
                }
                case 'duplicate': {
                    const data = await callSceneScript('duplicateNodes', args);
                    return { success: true, data };
                }
                case 'transform': {
                    const data = await callSceneScript('transformNode', args);
                    return { success: true, data };
                }
                case 'reparent': {
                    const data = await callSceneScript('reparentNode', args);
                    return { success: true, data };
                }
                case 'set_active': {
                    const data = await callSceneScript('transformNode', {
                        nodeUuid: args?.nodeUuid,
                        nodePath: args?.nodePath,
                        active: Boolean(args?.active)
                    });
                    return { success: true, data };
                }
                case 'emit_event': {
                    const data = await callSceneScript('emitNodeEvent', args);
                    return { success: true, data };
                }
                case 'simulate_click': {
                    const data = await callSceneScript('simulateButtonClick', args);
                    return { success: true, data };
                }
                case 'clipboard': {
                    const op = String(args?.subAction || args?.operation || 'copy').toLowerCase();
                    if (op === 'copy') {
                        const uuids = Array.isArray(args?.nodeUuids) ? args.nodeUuids : [args?.nodeUuid];
                        if (typeof Editor !== 'undefined' && Editor.Ipc) {
                            Editor.Ipc.sendToPanel('scene', 'scene:copy-nodes', uuids.filter(Boolean));
                        }
                        return { success: true, message: 'Copied nodes to scene clipboard' };
                    }
                    if (op === 'paste') {
                        if (typeof Editor !== 'undefined' && Editor.Ipc) {
                            Editor.Ipc.sendToPanel('scene', 'scene:paste-nodes', args?.parentUuid || args?.nodeUuid || '');
                        }
                        return { success: true, message: 'Pasted nodes from scene clipboard' };
                    }
                    return { success: false, error: `Unknown clipboard operation: ${op}` };
                }
                default:
                    return { success: false, error: `Unknown node_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
