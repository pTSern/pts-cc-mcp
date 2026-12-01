import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript } from '../utils/ipc-bridge';
import { HeadlessEditTools } from './headless-edit-tools';

export class UIBuilderTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Declarative UI builder for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    private buildWidgetProperties(args: any): Record<string, any> {
        return args?.properties || args?.widget || {
            isAlignTop: args?.top !== undefined,
            top: args?.top ?? 0,
            isAlignBottom: args?.bottom !== undefined,
            bottom: args?.bottom ?? 0,
            isAlignLeft: args?.left !== undefined,
            left: args?.left ?? 0,
            isAlignRight: args?.right !== undefined,
            right: args?.right ?? 0
        };
    }

    private buildLayoutProperties(args: any): Record<string, any> {
        return args?.properties || args?.layout || {
            type: args?.type ?? 1,
            resizeMode: args?.resizeMode ?? 1,
            spacingX: args?.spacingX ?? 8,
            spacingY: args?.spacingY ?? 8
        };
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'build_tree').toLowerCase();
        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;
        const treeActions = ['build_tree', 'build_tree_headless', 'create_dialog', 'create_button', 'create_list'];

        if (action === 'build_tree_headless' || (targetFile && treeActions.includes(action))) {
            const tree = this.resolvePresetTree(action, args);
            return await HeadlessEditTools.getInstance().execute('build_tree_headless', {
                ...args,
                tree
            });
        }
        if (targetFile && action === 'apply_widget') {
            return await HeadlessEditTools.getInstance().execute('add_headless', {
                ...args,
                componentType: 'cc.Widget',
                properties: this.buildWidgetProperties(args)
            });
        }
        if (targetFile && action === 'apply_layout') {
            return await HeadlessEditTools.getInstance().execute('add_headless', {
                ...args,
                componentType: 'cc.Layout',
                properties: this.buildLayoutProperties(args)
            });
        }

        try {
            switch (action) {
                case 'build_tree':
                case 'create_dialog':
                case 'create_button':
                case 'create_list': {
                    const tree = this.resolvePresetTree(action, args);
                    const data = await callSceneScript('buildUiTree', {
                        parentUuid: args?.parentUuid,
                        parentPath: args?.parentPath || args?.parent || 'Canvas',
                        tree
                    });
                    return { success: true, data };
                }
                case 'apply_widget': {
                    const data = await callSceneScript('addComponent', {
                        nodeUuid: args?.nodeUuid,
                        nodePath: args?.nodePath,
                        componentType: 'cc.Widget',
                        properties: this.buildWidgetProperties(args)
                    });
                    return { success: true, data };
                }
                case 'apply_layout': {
                    const data = await callSceneScript('addComponent', {
                        nodeUuid: args?.nodeUuid,
                        nodePath: args?.nodePath,
                        componentType: 'cc.Layout',
                        properties: this.buildLayoutProperties(args)
                    });
                    return { success: true, data };
                }
                default:
                    return { success: false, error: `Unknown ui_builder action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private resolvePresetTree(action: string, args: any): any {
        if (args?.tree) return args.tree;
        if (action === 'create_button') {
            const name = args?.name || 'Button';
            const text = args?.label || args?.text || 'Button';
            return {
                name,
                size: args?.size || { width: 180, height: 60 },
                components: [{ type: 'cc.Sprite' }, { type: 'cc.Button', properties: { transition: 3 } }],
                children: [
                    {
                        name: 'Label',
                        size: { width: 160, height: 40 },
                        components: [{ type: 'cc.Label', properties: { string: text, fontSize: 24 } }]
                    }
                ]
            };
        }
        if (action === 'create_dialog') {
            const name = args?.name || 'Dialog';
            return {
                name,
                size: args?.size || { width: 520, height: 380 },
                components: [{ type: 'cc.Sprite' }, { type: 'cc.BlockInputEvents' }],
                children: [
                    {
                        name: 'Title',
                        position: { x: 0, y: 140 },
                        size: { width: 420, height: 48 },
                        components: [{ type: 'cc.Label', properties: { string: args?.title || 'Dialog', fontSize: 30 } }]
                    },
                    {
                        name: 'Content',
                        position: { x: 0, y: 0 },
                        size: { width: 440, height: 180 }
                    }
                ]
            };
        }
        if (action === 'create_list') {
            return {
                name: args?.name || 'ScrollList',
                size: args?.size || { width: 400, height: 500 },
                components: [{ type: 'cc.ScrollView' }],
                children: [
                    {
                        name: 'view',
                        size: args?.size || { width: 400, height: 500 },
                        components: [{ type: 'cc.Mask' }],
                        children: [
                            {
                                name: 'content',
                                size: { width: 400, height: 0 },
                                anchor: { x: 0.5, y: 1 },
                                components: [{ type: 'cc.Layout', properties: { type: 2, resizeMode: 1, spacingY: 10 } }]
                            }
                        ]
                    }
                ]
            };
        }
        return { name: args?.name || 'Panel', size: args?.size || { width: 200, height: 200 } };
    }
}
