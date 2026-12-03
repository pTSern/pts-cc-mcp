import { ToolDefinition, ToolResponse, ToolExecutor, SceneInfo } from '../types';
import * as fs from 'fs';
import * as path from 'path';
import { EXTENSION_NAME, SCENE_SCRIPT_TARGET } from '../constants';
import { HeadlessEditTools } from './headless-edit-tools';

declare const Editor: any;

export class SceneTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            // 1. Scene Management - Basic operations
            {
                name: 'scene_management',
                description: 'SCENE MANAGEMENT: Core scene operations for project workflow. COMMON TASKS: get_current for active scene info, get_list to see all scenes, open to switch scenes, save to persist changes, create for new scenes. WORKFLOW: Always save before switching scenes to avoid data loss.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_current', 'get_list', 'open', 'save', 'create', 'save_as', 'close'],
                            description: 'Scene operation: "get_current" = active scene details | "get_list" = all project scenes | "open" = switch to scene (requires scenePath) | "save" = save current changes | "create" = new scene file (requires sceneName+savePath) | "save_as" = copy scene (requires path) | "close" = close active scene'
                        },
                        // For open action
                        scenePath: {
                            type: 'string',
                            description: 'Scene file path to open (REQUIRED for open action). Use Cocos asset URLs. Examples: "db://assets/scenes/Game.scene", "db://assets/levels/Level1.scene". Get paths from get_list action first.'
                        },
                        // For create action
                        sceneName: {
                            type: 'string',
                            description: 'New scene name (REQUIRED for create action). Use descriptive names without extension. Examples: "MainMenu", "GameLevel1", "Settings". System adds .scene extension automatically.'
                        },
                        savePath: {
                            type: 'string',
                            description: 'Save location for new scene (REQUIRED for create action). Must include .scene extension. Examples: "db://assets/scenes/Tutorial.scene", "db://assets/levels/BossLevel.scene".'
                        },
                        // For save_as action
                        path: {
                            type: 'string',
                            description: 'Destination path for scene copy (REQUIRED for save_as action). Creates duplicate of current scene. Examples: "db://assets/scenes/GameBackup.scene", "db://assets/versions/v1_Game.scene".'
                        }
                    },
                    required: ['action']
                }
            },

            // 2. Scene Hierarchy - Get scene structure
            {
                name: 'scene_hierarchy',
                description: 'SCENE HIERARCHY: Get the complete hierarchy of current scene with optional component information. Use this to inspect scene structure.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        includeComponents: {
                            type: 'boolean',
                            description: 'Show component details in hierarchy output. true = full information including component types and properties (detailed but verbose), false = basic structure only (faster, cleaner output). Recommended: false for overview, true for analysis.',
                            default: false
                        }
                    }
                }
            },

            // 3. Scene Execution Control - Execute scripts and methods
            {
                name: 'scene_execution_control',
                description: 'EXECUTION CONTROL: Execute component methods, scene scripts, or restore prefab instances. Use this for running custom logic and managing prefab synchronization.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['execute_component_method', 'execute_scene_script', 'restore_prefab'],
                            description: 'Action: "execute_component_method" = call method on component | "execute_scene_script" = run scene plugin method | "restore_prefab" = sync prefab instance'
                        },
                        // For execute_component_method action
                        uuid: {
                            type: 'string',
                            description: 'Component UUID to execute method on (execute_component_method action only). Get from component tools.'
                        },
                        name: {
                            type: 'string',
                            description: 'Method name to execute. For execute_component_method: component method name. For execute_scene_script: plugin name'
                        },
                        method: {
                            type: 'string',
                            description: 'Script method name to call (execute_scene_script action only)'
                        },
                        args: {
                            type: 'array',
                            description: 'Arguments to pass to the method. Each element will be passed as a parameter to the method call.',
                            default: []
                        },
                        // For restore_prefab action
                        nodeUuid: {
                            type: 'string',
                            description: 'Prefab instance node UUID (restore_prefab action only). The node that should be synchronized with its prefab.'
                        },
                        assetUuid: {
                            type: 'string',
                            description: 'Prefab asset UUID (restore_prefab action only). The source prefab to restore from.'
                        }
                    },
                    required: ['action']
                }
            },

            // 4. Scene State Management - Snapshots and undo/redo
            {
                name: 'scene_state_management',
                description: 'STATE MANAGEMENT: Create snapshots, manage undo/redo operations, and control scene reload. Use this for version control and state tracking.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['create_snapshot', 'abort_snapshot', 'begin_undo', 'end_undo', 'cancel_undo', 'soft_reload'],
                            description: 'Action: "create_snapshot" = save scene state | "abort_snapshot" = cancel snapshot | "begin_undo" = start recording | "end_undo" = finish recording | "cancel_undo" = cancel recording | "soft_reload" = reload scene'
                        },
                        // For undo operations
                        nodeUuid: {
                            type: 'string',
                            description: 'Node UUID to record for undo (begin_undo action only). Changes to this node will be tracked.'
                        },
                        undoId: {
                            type: 'string',
                            description: 'Undo recording ID from begin_undo operation (end_undo/cancel_undo actions only). Used to identify which recording to complete or cancel.'
                        }
                    },
                    required: ['action']
                }
            },

            // 5. Scene Query System - Scene status and information
            {
                name: 'scene_query_system',
                description: 'QUERY SYSTEM: Get scene status, available classes/components, and find nodes by asset usage. Use this for scene inspection and analysis.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['check_ready', 'check_dirty', 'list_classes', 'list_components', 'check_script', 'find_nodes_by_asset'],
                            description: 'Action: "check_ready" = is scene ready | "check_dirty" = has unsaved changes | "list_classes" = get registered classes | "list_components" = get available components | "check_script" = verify script exists | "find_nodes_by_asset" = find nodes using asset'
                        },
                        // For list_classes action
                        extends: {
                            type: 'string',
                            description: 'Filter classes that extend this base class (list_classes action only). Example: "cc.Component" shows all component classes'
                        },
                        // For check_script action
                        className: {
                            type: 'string',
                            description: 'Script class name to verify (check_script action only). Example: "PlayerController"'
                        },
                        // For find_nodes_by_asset action
                        assetUuid: {
                            type: 'string',
                            description: 'Asset UUID to search for usage (find_nodes_by_asset action only). Get UUID from asset tools.'
                        }
                    },
                    required: ['action']
                }
            },

            // 6. Inspect Scene - Deep inspection of scene structure and all component properties
            {
                name: 'inspect_scene',
                description: 'INSPECT SCENE: Deeply inspects and resolves the full scene hierarchy, nodes, components, and all property values (including nested objects like Helper_IdSelector, configs, asset UUIDs, and arrays). Can inspect the active open scene or any specific scene file. Returns a human/AI-readable indented tree or full structured JSON.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        scenePath: {
                            type: 'string',
                            description: 'Optional. Scene asset path to inspect (e.g. "db://assets/scenes/game.scene" or "assets/scenes/game.scene"). If omitted, inspects currently active open scene in editor.'
                        },
                        format: {
                            type: 'string',
                            enum: ['tree', 'json', 'summary'],
                            default: 'tree',
                            description: 'Output format: "tree" = readable indented hierarchy with component properties summary (Recommended) | "json" = fully resolved recursive JSON object tree | "summary" = quick overview of node count and root structures'
                        },
                        filterNode: {
                            type: 'string',
                            description: 'Optional. Filter to only inspect a specific node (by name or UUID) and its children.'
                        },
                        maxDepth: {
                            type: 'number',
                            default: 20,
                            description: 'Maximum hierarchy depth to traverse. Default: 20.'
                        },
                        includeComponents: {
                            type: 'boolean',
                            default: true,
                            description: 'Whether to include component information. Default: true.'
                        },
                        includeProperties: {
                            type: 'boolean',
                            default: true,
                            description: 'Whether to include component property values in detail. Default: true.'
                        }
                    }
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'scene_management':
                return await this.handleSceneManagement(args);
            case 'scene_hierarchy':
                return await this.getSceneHierarchy(args.includeComponents);
            case 'scene_execution_control':
                return await this.handleExecutionControl(args);
            case 'scene_state_management':
                return await this.handleStateManagement(args);
            case 'scene_query_system':
                return await this.handleQuerySystem(args);
            case 'inspect_scene':
                return await this.inspectScene(args || {});
            case 'scene_inspect_headless':
            case 'inspect_headless':
                return await HeadlessEditTools.getInstance().inspectHeadless(args);
            case 'scene_edit_headless':
            case 'edit_headless':
                return await HeadlessEditTools.getInstance().executeChain(args);
            default:
                throw new Error(`Unknown tool: ${toolName}`);
        }
    }

    private async getCurrentScene(): Promise<ToolResponse> {
        try {
            // Query scene information directly using query-node-tree (verified working)
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (tree && tree.uuid) {
                return {
                    success: true,
                    data: {
                        name: tree.name || 'Current Scene',
                        uuid: tree.uuid,
                        type: tree.type || 'cc.Scene',
                        active: tree.active !== undefined ? tree.active : true,
                        nodeCount: tree.children ? tree.children.length : 0
                    }
                };
            } else {
                return { success: false, error: 'No scene data available' };
            }
        } catch (err: any) {
            // Fallback: use scene script
            try {
                const options = {
                    name: SCENE_SCRIPT_TARGET,
                    method: 'getCurrentSceneInfo',
                    args: []
                };
                const result: any = await Editor.Message.request('scene', 'execute-scene-script', options);
                return result;
            } catch (err2: any) {
                return { success: false, error: `Direct API failed: ${err.message}, Scene script failed: ${err2.message}` };
            }
        }
    }

    private async getSceneList(): Promise<ToolResponse> {
        try {
            const results: any[] = await Editor.Message.request('asset-db', 'query-assets', {
                pattern: 'db://assets/**/*.scene'
            });
            const scenes: SceneInfo[] = results.map(asset => ({
                name: asset.name,
                path: asset.url,
                uuid: asset.uuid
            }));
            return { success: true, data: scenes };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    /**
     * Leaving a scene with unsaved changes makes the editor show its modal "save?" dialog, which blocks the call
     * until a person answers. So the scene is saved first when the caller asked for it, and refused otherwise.
     */
    private async guardUnsavedChanges(saveChanges: any, what: string): Promise<ToolResponse | null> {
        const dirty = await Editor.Message.request('scene', 'query-dirty').catch(() => false);
        if (!dirty) return null;
        if (saveChanges === true) {
            const saved = await this.saveScene();
            return saved.success ? null : { success: false, error: `Could not save the open scene before ${what}: ${saved.error}` };
        }
        return {
            success: false,
            error: `The open scene has unsaved changes, so ${what} would open the editor's save dialog and block. `
                + 'Save it first (scene_manage save), or pass saveChanges: true.'
        };
    }

    private async openScene(scenePath: string, saveChanges?: any): Promise<ToolResponse> {
        try {
            if (typeof scenePath !== 'string' || !scenePath) {
                return { success: false, error: 'scenePath is required (e.g. "db://assets/scenes/Game.scene")' };
            }
            // Get scene UUID first
            const uuid: string | null = await Editor.Message.request('asset-db', 'query-uuid', scenePath);
            if (!uuid) {
                return { success: false, error: `Scene not found: ${scenePath}` };
            }
            const current: any = await Editor.Message.request('scene', 'query-current-scene').catch(() => null);
            if (current === uuid) {
                return { success: true, message: `Scene is already open: ${scenePath}`, data: { uuid, alreadyOpen: true } };
            }
            const blocked = await this.guardUnsavedChanges(saveChanges, 'opening another scene');
            if (blocked) return blocked;

            // Open scene using correct scene API (requires UUID)
            await Editor.Message.request('scene', 'open-scene', uuid);
            const opened: any = await Editor.Message.request('scene', 'query-current-scene').catch(() => null);
            if (opened !== uuid) {
                return { success: false, error: `The editor did not open ${scenePath} (it still shows ${opened || 'no scene'})` };
            }
            return { success: true, message: `Scene opened: ${scenePath}`, data: { uuid } };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async saveScene(): Promise<ToolResponse> {
        try {
            await Editor.Message.request('scene', 'save-scene');
            // A cancelled dialog (untitled scene) or a failed write leaves the scene dirty without an error
            const stillDirty = await Editor.Message.request('scene', 'query-dirty').catch(() => false);
            if (stillDirty) {
                return { success: false, error: 'The scene still has unsaved changes: the save was cancelled or failed.' };
            }
            return { success: true, message: 'Scene saved successfully' };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async createScene(sceneName: string, savePath: string): Promise<ToolResponse> {
        // Ensure path ends with .scene
        const fullPath = savePath.endsWith('.scene') ? savePath : `${savePath}/${sceneName}.scene`;

        // Use valid Cocos Creator 3.8 scene format
        const sceneContent = JSON.stringify([
            {
                "__type__": "cc.SceneAsset",
                "_name": sceneName,
                "_objFlags": 0,
                "__editorExtras__": {},
                "_native": "",
                "scene": {
                    "__id__": 1
                }
            },
            {
                "__type__": "cc.Scene",
                "_name": sceneName,
                "_objFlags": 0,
                "__editorExtras__": {},
                "_parent": null,
                "_children": [],
                "_active": true,
                "_components": [],
                "_prefab": null,
                "_lpos": {
                    "__type__": "cc.Vec3",
                    "x": 0,
                    "y": 0,
                    "z": 0
                },
                "_lrot": {
                    "__type__": "cc.Quat",
                    "x": 0,
                    "y": 0,
                    "z": 0,
                    "w": 1
                },
                "_lscale": {
                    "__type__": "cc.Vec3",
                    "x": 1,
                    "y": 1,
                    "z": 1
                },
                "_mobility": 0,
                "_layer": 1073741824,
                "_euler": {
                    "__type__": "cc.Vec3",
                    "x": 0,
                    "y": 0,
                    "z": 0
                },
                "autoReleaseAssets": false,
                "_globals": {
                    "__id__": 2
                },
                "_id": "scene"
            },
            {
                "__type__": "cc.SceneGlobals",
                "ambient": {
                    "__id__": 3
                },
                "skybox": {
                    "__id__": 4
                },
                "fog": {
                    "__id__": 5
                },
                "octree": {
                    "__id__": 6
                }
            },
            {
                "__type__": "cc.AmbientInfo",
                "_skyColorHDR": {
                    "__type__": "cc.Vec4",
                    "x": 0.2,
                    "y": 0.5,
                    "z": 0.8,
                    "w": 0.520833
                },
                "_skyColor": {
                    "__type__": "cc.Vec4",
                    "x": 0.2,
                    "y": 0.5,
                    "z": 0.8,
                    "w": 0.520833
                },
                "_skyIllumHDR": 20000,
                "_skyIllum": 20000,
                "_groundAlbedoHDR": {
                    "__type__": "cc.Vec4",
                    "x": 0.2,
                    "y": 0.2,
                    "z": 0.2,
                    "w": 1
                },
                "_groundAlbedo": {
                    "__type__": "cc.Vec4",
                    "x": 0.2,
                    "y": 0.2,
                    "z": 0.2,
                    "w": 1
                }
            },
            {
                "__type__": "cc.SkyboxInfo",
                "_envLightingType": 0,
                "_envmapHDR": null,
                "_envmap": null,
                "_envmapLodCount": 0,
                "_diffuseMapHDR": null,
                "_diffuseMap": null,
                "_enabled": false,
                "_useHDR": true,
                "_editableMaterial": null,
                "_reflectionHDR": null,
                "_reflectionMap": null,
                "_rotationAngle": 0
            },
            {
                "__type__": "cc.FogInfo",
                "_type": 0,
                "_fogColor": {
                    "__type__": "cc.Color",
                    "r": 200,
                    "g": 200,
                    "b": 200,
                    "a": 255
                },
                "_enabled": false,
                "_fogDensity": 0.3,
                "_fogStart": 0.5,
                "_fogEnd": 300,
                "_fogAtten": 5,
                "_fogTop": 1.5,
                "_fogRange": 1.2,
                "_accurate": false
            },
            {
                "__type__": "cc.OctreeInfo",
                "_enabled": false,
                "_minPos": {
                    "__type__": "cc.Vec3",
                    "x": -1024,
                    "y": -1024,
                    "z": -1024
                },
                "_maxPos": {
                    "__type__": "cc.Vec3",
                    "x": 1024,
                    "y": 1024,
                    "z": 1024
                },
                "_depth": 8
            }
        ], null, 2);

        try {
            const result: any = await Editor.Message.request('asset-db', 'create-asset', fullPath, sceneContent);
            // Verify scene creation by checking if it exists
            try {
                const sceneList = await this.getSceneList();
                const createdScene = sceneList.data?.find((scene: any) => scene.uuid === result.uuid);
                return {
                    success: true,
                    data: {
                        uuid: result.uuid,
                        url: result.url,
                        name: sceneName,
                        message: `Scene '${sceneName}' created successfully`,
                        sceneVerified: !!createdScene
                    },
                    verificationData: createdScene
                };
            } catch {
                return {
                    success: true,
                    data: {
                        uuid: result.uuid,
                        url: result.url,
                        name: sceneName,
                        message: `Scene '${sceneName}' created successfully (verification failed)`
                    }
                };
            }
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async getSceneHierarchy(includeComponents: boolean = false, maxDepth?: number): Promise<ToolResponse> {
        try {
            // Try using Editor API to query scene node tree first
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (tree) {
                const depthLimit = Number.isFinite(Number(maxDepth)) && Number(maxDepth) > 0 ? Number(maxDepth) : Infinity;
                const hierarchy = this.buildHierarchy(tree, includeComponents, depthLimit);
                return {
                    success: true,
                    data: hierarchy
                };
            } else {
                return { success: false, error: 'No scene hierarchy available' };
            }
        } catch (err: any) {
            // Fallback: use scene script
            try {
                const options = {
                    name: SCENE_SCRIPT_TARGET,
                    method: 'getSceneHierarchy',
                    args: [includeComponents]
                };
                const result: any = await Editor.Message.request('scene', 'execute-scene-script', options);
                return result;
            } catch (err2: any) {
                return { success: false, error: `Direct API failed: ${err.message}, Scene script failed: ${err2.message}` };
            }
        }
    }

    private buildHierarchy(node: any, includeComponents: boolean, maxDepth: number = Infinity, depth: number = 0): any {
        const nodeInfo: any = {
            uuid: node.uuid,
            name: node.name,
            type: node.type,
            active: node.active,
            children: []
        };

        if (includeComponents) {
            const comps: any[] = Array.isArray(node.components) ? node.components : (Array.isArray(node.__comps__) ? node.__comps__ : []);
            nodeInfo.components = comps.map((comp: any) => ({
                type: comp.type || comp.__type__ || 'Unknown',
                uuid: typeof comp.value === 'string' ? comp.value : (comp.value?.uuid?.value || null)
            }));
        }

        const children: any[] = node.children || [];
        if (depth >= maxDepth) {
            // Depth limit reached: say how much was left out instead of silently dropping it
            delete nodeInfo.children;
            if (children.length > 0) nodeInfo.childCount = children.length;
        } else {
            nodeInfo.children = children.map((child: any) =>
                this.buildHierarchy(child, includeComponents, maxDepth, depth + 1)
            );
        }

        return nodeInfo;
    }

    /** Node / component counts of the open scene (scene_manage action "stats"). */
    private async getSceneStats(): Promise<ToolResponse> {
        try {
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (!tree) return { success: false, error: 'No scene is open' };

            let nodeCount = 0;
            let activeNodeCount = 0;
            let deepest = 0;
            const componentCounts: Record<string, number> = {};
            const walk = (node: any, depth: number, isRoot: boolean) => {
                if (!isRoot) {
                    nodeCount++;
                    if (node.active !== false) activeNodeCount++;
                    deepest = Math.max(deepest, depth);
                    for (const comp of node.components || []) {
                        const type = comp.type || 'Unknown';
                        componentCounts[type] = (componentCounts[type] || 0) + 1;
                    }
                }
                for (const child of node.children || []) walk(child, depth + 1, false);
            };
            walk(tree, 0, true);

            const dirty = await Editor.Message.request('scene', 'query-dirty').catch(() => null);
            return {
                success: true,
                data: {
                    scene: { name: tree.name, uuid: tree.uuid },
                    nodeCount,
                    activeNodeCount,
                    maxDepth: deepest,
                    componentCount: Object.values(componentCounts).reduce((a, b) => a + b, 0),
                    componentCounts,
                    hasUnsavedChanges: dirty
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    /**
     * Write the scene (or prefab) being edited, with its unsaved changes, to a new asset.
     * The editor's own "save as" is a file dialog; this does the same without one.
     * The editor keeps the original open: the new asset is a copy.
     */
    private async saveSceneAs(targetUrl: string, overwrite?: any): Promise<ToolResponse> {
        try {
            if (typeof targetUrl !== 'string' || !targetUrl.startsWith('db://')) {
                return { success: false, error: 'path is required: the db:// URL of the new asset (e.g. "db://assets/scenes/Copy.scene")' };
            }
            const currentUuid: any = await Editor.Message.request('scene', 'query-current-scene').catch(() => null);
            const currentInfo: any = currentUuid
                ? await Editor.Message.request('asset-db', 'query-asset-info', currentUuid).catch(() => null)
                : null;
            const extension = currentInfo?.type === 'cc.Prefab' ? '.prefab' : '.scene';
            const url = targetUrl.toLowerCase().endsWith(extension) ? targetUrl : `${targetUrl}${extension}`;
            if (currentInfo?.url === url) {
                return { success: false, error: `${url} is the asset that is open; use scene_manage save` };
            }

            const existing: any = await Editor.Message.request('asset-db', 'query-asset-info', url).catch(() => null);
            if (existing && overwrite !== true) {
                return { success: false, error: `${url} already exists. Pass overwrite: true to replace it.` };
            }

            const json: any = await Editor.Message.request('scene', 'query-scene-json');
            if (typeof json !== 'string' || !json) {
                return { success: false, error: 'The editor returned no scene data (is a scene open?)' };
            }
            const created: any = await Editor.Message.request('asset-db', 'create-asset', url, json, { overwrite: overwrite === true });
            if (!created || !created.uuid) {
                return { success: false, error: `The editor did not create ${url}` };
            }
            return {
                success: true,
                message: `Saved a copy as ${created.url || url}. The editor still has ${currentInfo?.url || 'the original'} open.`,
                data: { url: created.url || url, uuid: created.uuid, source: currentInfo?.url || null }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async closeScene(saveChanges?: any): Promise<ToolResponse> {
        try {
            const blocked = await this.guardUnsavedChanges(saveChanges, 'closing it');
            if (blocked) return blocked;
            const closed = await Editor.Message.request('scene', 'close-scene');
            if (closed === false) {
                return { success: false, error: 'The editor did not close the scene' };
            }
            return {
                success: true,
                message: 'Scene closed successfully'
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async executeComponentMethod(uuid: string, name: string, args: any[]): Promise<ToolResponse> {
        try {
            if (!uuid) return { success: false, error: 'uuid (the component UUID) is required' };
            if (!name) return { success: false, error: 'method (the method name) is required' };
            const component = await Editor.Message.request('scene', 'query-component', uuid).catch(() => null);
            if (!component) {
                return { success: false, error: `Component not found: ${uuid}. Pass a component UUID (see component_manage get), not a node UUID.` };
            }
            const result: any = await Editor.Message.request('scene', 'execute-component-method', {
                uuid: uuid,
                name: name,
                args: args
            });
            return {
                success: true,
                data: result,
                message: `Component method ${name} executed successfully`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async executeSceneScript(name: string, method: string, args: any[]): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'execute-scene-script', {
                name: name || SCENE_SCRIPT_TARGET,
                method: method,
                args: args
            });
            // The editor returns undefined both for a method without a return value and for a method that does
            // not exist, so an undefined result is reported as such instead of as a success story.
            return {
                success: true,
                data: result === undefined ? null : result,
                message: result === undefined
                    ? `Scene script ${name || SCENE_SCRIPT_TARGET}.${method} was called and returned nothing (this is also what the editor does when the method does not exist)`
                    : `Scene script ${name || SCENE_SCRIPT_TARGET}.${method} executed`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    public async evalSceneScript(code?: string): Promise<ToolResponse> {
        try {
            if (!code || typeof code !== 'string') {
                return { success: false, error: 'code string is required for eval_script' };
            }

            const result: any = await Editor.Message.request('scene', 'execute-scene-script', {
                name: SCENE_SCRIPT_TARGET,
                method: 'evalSceneScript',
                args: [code]
            });
            // undefined = the scene process has no such method loaded, or no scene process answered
            return result || { success: false, error: 'The scene process did not answer (is a scene open, and is the scene script of this extension loaded?)' };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async restorePrefab(nodeUuid: string, assetUuid: string): Promise<ToolResponse> {
        try {
            const result: any = await (Editor.Message.request as any)('scene', 'restore-prefab', nodeUuid, assetUuid);
            return { success: true, data: result };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async sceneSnapshot(): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'snapshot');
            return {
                success: true,
                data: result,
                message: 'Scene snapshot created successfully'
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async sceneSnapshotAbort(): Promise<ToolResponse> {
        try {
            await Editor.Message.request('scene', 'snapshot-abort');
            return { success: true, message: 'Scene snapshot aborted' };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async beginUndoRecording(nodeUuid: string): Promise<ToolResponse> {
        try {
            const undoId: string = await Editor.Message.request('scene', 'begin-recording', nodeUuid);
            return {
                success: true,
                data: { undoId, nodeUuid },
                message: `Undo recording started for node ${nodeUuid}`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async endUndoRecording(undoId: string): Promise<ToolResponse> {
        try {
            await Editor.Message.request('scene', 'end-recording', undoId);
            return {
                success: true,
                data: { undoId },
                message: 'Undo recording ended successfully'
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async cancelUndoRecording(undoId: string): Promise<ToolResponse> {
        try {
            await Editor.Message.request('scene', 'cancel-recording', undoId);
            return {
                success: true,
                data: { undoId },
                message: 'Undo recording cancelled successfully'
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async softReloadScene(): Promise<ToolResponse> {
        try {
            await Editor.Message.request('scene', 'soft-reload');
            return { success: true, message: 'Scene soft reloaded successfully' };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async querySceneReady(): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-is-ready');
            return { success: true, data: { isReady: result }, message: `Scene ready status: ${result}` };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async querySceneDirty(): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-dirty');
            return { success: true, data: { isDirty: result }, message: `Scene dirty status: ${result}` };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async querySceneClasses(extendsClass: string | undefined): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-classes', {});
            // Filter by extends class if provided
            let classes = result;
            if (extendsClass) {
                classes = result.filter((cls: any) => cls.extends === extendsClass);
            }
            return {
                success: true,
                data: { classes, total: classes.length },
                message: `Found ${classes.length} classes${extendsClass ? ` extending ${extendsClass}` : ''}`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async querySceneComponents(): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-components');
            return {
                success: true,
                data: { components: result, total: result.length },
                message: `Found ${result.length} components in scene`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async queryComponentHasScript(className: string): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-component-has-script', className);
            return {
                success: true,
                data: { hasScript: result, className },
                message: `Script ${className} ${result ? 'exists' : 'does not exist'} in component list`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async queryNodesByAssetUuid(assetUuid: string): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('scene', 'query-nodes-by-asset-uuid', assetUuid);
            return {
                success: true,
                data: { nodeUuids: result, assetUuid, count: result.length },
                message: `Found ${result.length} nodes using asset ${assetUuid}`
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    // New handler methods
    private async handleSceneManagement(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'get_current':
                return await this.getCurrentScene();
            case 'get_list':
                return await this.getSceneList();
            case 'open':
                return await this.openScene(args.scenePath, args.saveChanges);
            case 'save':
                return await this.saveScene();
            case 'create':
                return await this.createScene(args.sceneName, args.savePath);
            case 'save_as':
                return await this.saveSceneAs(args.path || args.savePath, args.overwrite);
            case 'close':
                return await this.closeScene(args.saveChanges);
            case 'inspect_headless':
                return await HeadlessEditTools.getInstance().inspectHeadless(args);
            case 'edit_headless':
            case 'batch_edit_headless':
                return await HeadlessEditTools.getInstance().executeChain(args);
            default:
                return { success: false, error: `Unknown scene management action: ${action}` };
        }
    }

    private async handleExecutionControl(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'execute_component_method':
                return await this.executeComponentMethod(args.uuid || args.componentUuid, args.method || args.name, Array.isArray(args.args) ? args.args : []);
            case 'execute_script':
            case 'execute_scene_script':
                return await this.executeSceneScript(args.name, args.method, args.args);
            case 'eval_script':
            case 'eval':
            case 'scene_script_run':
                return await this.evalSceneScript(args.code || args.script);
            case 'restore_prefab':
                return await this.restorePrefab(args.nodeUuid, args.assetUuid);
            default:
                return { success: false, error: `Unknown execution control action: ${action}` };
        }
    }

    private async handleStateManagement(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'create_snapshot':
                return await this.sceneSnapshot();
            case 'abort_snapshot':
                return await this.sceneSnapshotAbort();
            case 'begin_undo':
                return await this.beginUndoRecording(args.nodeUuid);
            case 'end_undo':
                return await this.endUndoRecording(args.undoId);
            case 'cancel_undo':
                return await this.cancelUndoRecording(args.undoId);
            case 'soft_reload':
                return await this.softReloadScene();
            default:
                return { success: false, error: `Unknown state management action: ${action}` };
        }
    }

    private async handleQuerySystem(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'get_stats':
            case 'stats':
                return await this.getSceneStats();
            case 'check_ready':
                return await this.querySceneReady();
            case 'check_dirty':
                return await this.querySceneDirty();
            case 'list_classes':
                return await this.querySceneClasses(args.extends);
            case 'list_components':
                return await this.querySceneComponents();
            case 'check_script':
                return await this.queryComponentHasScript(args.className);
            case 'find_nodes_by_asset':
                return await this.queryNodesByAssetUuid(args.assetUuid);
            default:
                return { success: false, error: `Unknown query system action: ${action}` };
        }
    }

    private async inspectScene(args: any): Promise<ToolResponse> {
        try {
            const format = args.format || 'tree';
            const maxDepth = typeof args.maxDepth === 'number' ? args.maxDepth : 20;
            const includeComponents = args.includeComponents !== false;
            // Property values are large: they are returned only when asked for
            const includeProperties = args.includeProperties === true;
            const filterNode = args.filterNode ? String(args.filterNode).trim() : null;
            const options = { format, maxDepth, includeComponents, includeProperties, filterNode };

            // An explicit scenePath must resolve; no other scene is read in its place
            if (args.scenePath) {
                const requested = String(args.scenePath);
                let file: string | null = null;
                if (requested.startsWith('db://')) {
                    const assetInfo: any = await Editor.Message.request('asset-db', 'query-asset-info', requested).catch(() => null);
                    file = assetInfo?.file || null;
                } else {
                    const candidate = path.isAbsolute(requested) ? requested : path.join(Editor.Project.path, requested);
                    file = fs.existsSync(candidate) ? candidate : null;
                }
                if (!file || !fs.existsSync(file) || !/[.](scene|prefab)$/i.test(file)) {
                    return { success: false, error: `Scene not found: ${requested} (expected a .scene or .prefab asset)` };
                }
                return this.inspectSceneFromFile(file, options);
            }

            // No path: the scene that is open in the editor. Its file is read, so unsaved edits are not in the answer.
            const currentUuid: any = await Editor.Message.request('scene', 'query-current-scene').catch(() => null);
            if (typeof currentUuid === 'string' && currentUuid) {
                const assetInfo: any = await Editor.Message.request('asset-db', 'query-asset-info', currentUuid).catch(() => null);
                if (assetInfo?.file && fs.existsSync(assetInfo.file)) {
                    const result = this.inspectSceneFromFile(assetInfo.file, options);
                    const dirty = await Editor.Message.request('scene', 'query-dirty').catch(() => false);
                    if (result.success && dirty) {
                        result.warning = `${assetInfo.url} has unsaved changes in the editor; this answer shows the saved file. Use scene_manage hierarchy or node_manage query for the live state.`;
                    }
                    return result;
                }
            }

            // A scene that was never saved has no file: answer from the live tree
            return await this.inspectSceneFromLiveEditor(options);
        } catch (error: any) {
            console.error('[SceneTools] inspectScene error:', error);
            return {
                success: false,
                error: `Failed to inspect scene: ${error.message}`
            };
        }
    }

    private inspectSceneFromFile(filePath: string, options: {
        format: string;
        maxDepth: number;
        includeComponents: boolean;
        includeProperties: boolean;
        filterNode: string | null;
    }): ToolResponse {
        const rawContent = fs.readFileSync(filePath, 'utf8');
        const data: any[] = JSON.parse(rawContent);

        const lookup = new Map<number, any>();
        data.forEach((item, index) => lookup.set(index, item));

        const resolveValue = (val: any, visited = new Set<number>()): any => {
            if (val === null || val === undefined) return val;
            if (typeof val === 'object') {
                if (val.__id__ !== undefined) {
                    const refId = val.__id__;
                    if (visited.has(refId)) return `[Circular ref __id__: ${refId}]`;
                    visited.add(refId);
                    const target = lookup.get(refId);
                    if (!target) return val;
                    if (target.__type__ === 'cc.Node' || target.__type__ === 'cc.Scene') {
                        return { $node: target._name || '', uuid: target._id || undefined };
                    }
                    if (target.node && target.node.__id__ !== undefined) {
                        const owner = lookup.get(target.node.__id__);
                        return { $component: target.__type__, $node: owner?._name || '' };
                    }
                    return resolveValue(target, visited);
                }
                if (Array.isArray(val)) {
                    return val.map(item => resolveValue(item, new Set(visited)));
                }
                const result: Record<string, any> = {};
                for (const [k, v] of Object.entries(val)) {
                    if (k === '_objFlags' || k === '__editorExtras__') continue;
                    result[k] = resolveValue(v, new Set(visited));
                }
                return result;
            }
            return val;
        };

        const describeComponent = (comp: any) => {
            const type = comp.__type__ || 'Unknown';
            if (!options.includeProperties) {
                return { type, enabled: comp._enabled !== false };
            }
            const props: Record<string, any> = {};
            for (const [k, v] of Object.entries(comp)) {
                if (['_name', '_objFlags', '__editorExtras__', 'node', '_enabled', '_materials', 'sharedMaterials', '_id', '_prefab', '_zid'].includes(k)) {
                    continue;
                }
                props[k] = resolveValue(v);
            }
            return {
                type,
                enabled: comp._enabled !== false,
                properties: props
            };
        };

        const buildNodeTree = (nodeIndex: number, currentDepth: number): any => {
            if (currentDepth > options.maxDepth) return null;
            const node = lookup.get(nodeIndex);
            if (!node || node.__type__ !== 'cc.Node') return null;

            const name = node._name || 'Unnamed';
            const uuid = node._id || node.uuid || '';
            const active = node._active !== false;

            const components: any[] = [];
            if (options.includeComponents && Array.isArray(node._components)) {
                for (const c of node._components) {
                    if (c && c.__id__ !== undefined) {
                        const compObj = lookup.get(c.__id__);
                        if (compObj) {
                            components.push(describeComponent(compObj));
                        }
                    }
                }
            }

            const children: any[] = [];
            if (Array.isArray(node._children)) {
                for (const ch of node._children) {
                    if (ch && ch.__id__ !== undefined) {
                        const childTree = buildNodeTree(ch.__id__, currentDepth + 1);
                        if (childTree) children.push(childTree);
                    }
                }
            }

            return {
                name,
                uuid,
                active,
                position: node._lpos || { x: 0, y: 0, z: 0 },
                components,
                children
            };
        };

        const sceneObj = data.find(item => item.__type__ === 'cc.Scene');
        const sceneName = sceneObj?._name || path.basename(filePath, '.scene');

        const rootNodes: any[] = [];
        if (sceneObj && Array.isArray(sceneObj._children)) {
            for (const ch of sceneObj._children) {
                if (ch && ch.__id__ !== undefined) {
                    const tree = buildNodeTree(ch.__id__, 0);
                    if (tree) rootNodes.push(tree);
                }
            }
        }

        let targetTrees = rootNodes;
        if (options.filterNode) {
            const filter = options.filterNode.toLowerCase();
            const findFiltered = (nodes: any[]): any[] => {
                const found: any[] = [];
                for (const n of nodes) {
                    if (n.name.toLowerCase().includes(filter) || n.uuid.toLowerCase() === filter) {
                        found.push(n);
                    } else if (n.children && n.children.length > 0) {
                        found.push(...findFiltered(n.children));
                    }
                }
                return found;
            };
            targetTrees = findFiltered(rootNodes);
        }

        if (options.format === 'json') {
            return {
                success: true,
                data: {
                    scene: sceneName,
                    filePath,
                    totalEntities: data.length,
                    rootNodeCount: targetTrees.length,
                    nodes: targetTrees
                }
            };
        }

        if (options.format === 'summary') {
            let totalNodes = 0;
            let totalComponents = 0;
            const countStats = (nodes: any[]) => {
                for (const n of nodes) {
                    totalNodes++;
                    totalComponents += (n.components?.length || 0);
                    if (n.children) countStats(n.children);
                }
            };
            countStats(rootNodes);

            return {
                success: true,
                data: {
                    scene: sceneName,
                    filePath,
                    totalNodes,
                    totalComponents,
                    rootNodes: rootNodes.map(r => ({ name: r.name, uuid: r.uuid, active: r.active, componentCount: r.components.length }))
                }
            };
        }

        const lines: string[] = [];
        lines.push(`## Scene: ${sceneName} (${filePath})`);
        lines.push(`Total root nodes: ${targetTrees.length}\n`);

        const formatTreeNode = (node: any, depth: number) => {
            const indent = '  '.repeat(depth);
            const status = node.active ? '' : ' [DISABLED]';
            lines.push(`${indent}* **${node.name}** (${node.uuid})${status}`);

            if (options.includeComponents && node.components && node.components.length > 0) {
                for (const c of node.components) {
                    if (options.includeProperties && c.properties && Object.keys(c.properties).length > 0) {
                        let propStr = JSON.stringify(c.properties);
                        if (propStr.length > 140) propStr = propStr.substring(0, 140) + '...';
                        lines.push(`${indent}    - \`${c.type}\`: ${propStr}`);
                    } else {
                        lines.push(`${indent}    - \`${c.type}\``);
                    }
                }
            }

            if (node.children && node.children.length > 0) {
                for (const ch of node.children) {
                    formatTreeNode(ch, depth + 1);
                }
            }
        };

        targetTrees.forEach(n => formatTreeNode(n, 0));

        return {
            success: true,
            data: {
                formattedText: lines.join('\n'),
                scene: sceneName,
                rootNodesCount: targetTrees.length
            }
        };
    }

    private async inspectSceneFromLiveEditor(options: any): Promise<ToolResponse> {
        try {
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (!tree) {
                return { success: false, error: 'No live scene tree available' };
            }
            return {
                success: true,
                data: tree
            };
        } catch (err: any) {
            return { success: false, error: `Live scene inspection failed: ${err.message}` };
        }
    }

}
