import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript } from '../utils/ipc-bridge';
import { AssetResolver } from '../utils/asset-resolver';
import { HeadlessEditTools } from './headless-edit-tools';

export class ComponentTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Component operations for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();
        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;

        if (targetFile || action.endsWith('_headless')) {
            let headlessAction: string;
            if (action === 'set_property' || action === 'set_property_headless') {
                headlessAction = 'update_headless';
            } else if (action === 'get_components' || action === 'get_components_headless') {
                headlessAction = 'get_headless';
            } else if (action === 'edit_headless') {
                headlessAction = 'edit_headless';
            } else {
                headlessAction = action.endsWith('_headless') ? action : `${action}_headless`;
            }
            return await HeadlessEditTools.getInstance().execute(headlessAction, args);
        }

        try {
            switch (action) {
                case 'add': {
                    const data = await callSceneScript('addComponent', args);
                    return { success: true, data };
                }
                case 'remove': {
                    const data = await callSceneScript('removeComponent', args);
                    return { success: true, data };
                }
                case 'get':
                case 'get_components': {
                    const data = await callSceneScript('getComponents', args);
                    return { success: true, data };
                }
                case 'set_property':
                case 'update': {
                    const data = await callSceneScript('setComponentProperty', args);
                    return { success: true, data };
                }
                case 'bind_event': {
                    const handler = {
                        target: args?.targetNodeUuid || args?.target || args?.nodeUuid,
                        component: args?.handlerComponent || args?.component || '',
                        handler: args?.handlerMethod || args?.handler || '',
                        customEventData: args?.customEventData ?? ''
                    };
                    const data = await callSceneScript('setComponentProperty', {
                        nodeUuid: args?.nodeUuid,
                        nodePath: args?.nodePath,
                        componentType: args?.componentType || 'cc.Button',
                        properties: { clickEvents: [handler] }
                    });
                    return { success: true, data };
                }
                case 'list_types': {
                    const classes = await callSceneScript('queryClasses', {
                        filter: args?.filter,
                        componentsOnly: args?.componentsOnly !== false
                    });
                    return { success: true, data: { count: classes.length, classes } };
                }
                case 'query_class_info': {
                    const info = await callSceneScript('queryClassInfo', args);
                    return { success: true, data: info };
                }
                case 'invoke_method': {
                    const data = await callSceneScript('invokeComponentMethod', args);
                    return { success: true, data };
                }
                case 'simulate_click': {
                    const data = await callSceneScript('simulateButtonClick', args);
                    return { success: true, data };
                }
                case 'regenerate_polygon_2d': {
                    const data = await callSceneScript('regeneratePolygon2DPoints', args);
                    return { success: true, data };
                }
                case 'particle_control': {
                    const data = await callSceneScript('particleControl', args);
                    return { success: true, data };
                }
                case 'spine_setup':
                case 'setup_rig':
                case 'query_animations':
                case 'set_animation':
                case 'set_skin': {
                    let spineUuid = args?.spineUuid;
                    if (!spineUuid && args?.spineAssetPath) {
                        const resolved = await AssetResolver.resolveAsset(args.spineAssetPath);
                        if (!resolved?.uuid) {
                            return { success: false, error: `Spine asset not found: ${args.spineAssetPath}` };
                        }
                        spineUuid = resolved.uuid;
                    }
                    const data = await callSceneScript('spineControl', { ...args, action, spineUuid });
                    return { success: true, data };
                }
                default:
                    return { success: false, error: `Unknown component_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
