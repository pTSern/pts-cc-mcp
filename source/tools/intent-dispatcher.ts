import { ToolDefinition, ToolResponse } from '../types';
import { isChromiumAvailable } from '../utils/chromium-checker';
import { HeadlessEditTools } from './headless-edit-tools';

/**
 * Unified Intent Dispatcher for Cocos Creator 2.4.x.
 * Keeps exact tool-name parity with the 3x branch (16 core tools + conditional browser_manage)
 * while wiring every action cleanly without broken/unimplemented stubs.
 */
export class IntentDispatcher {
    private tools: Record<string, any>;

    constructor(tools: Record<string, any>) {
        this.tools = tools;
    }

    public getIntentTools(): ToolDefinition[] {
        const defs: ToolDefinition[] = [
            {
                name: 'scene_manage',
                description: 'CREATOR 2.4 SCENE MANAGER: Open, save, create, close, inspect hierarchy, get stats, execute scene scripts, or perform fast headless .fire edits without opening the scene.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'get_current', 'get_list', 'open', 'save', 'save_as', 'create', 'close',
                                'hierarchy', 'inspect', 'stats', 'execute_script', 'eval_script',
                                'execute_component_method', 'soft_reload', 'inspect_headless',
                                'edit_headless', 'batch_edit_headless'
                            ],
                            description: 'Scene action to execute'
                        },
                        scenePath: { type: 'string', description: 'Scene path or db:// URL (.fire)' },
                        targetFile: { type: 'string', description: 'Target .fire/.prefab path for headless ops' },
                        code: { type: 'string', description: 'JS/TS snippet for eval_script/execute_script' },
                        chain: { type: 'array', description: 'Array of headless edit ops for edit_headless', items: { type: 'object' } },
                        maxDepth: { type: 'number', description: 'Max hierarchy depth' },
                        includeComponents: { type: 'boolean', description: 'Include attached component summaries' },
                        dryRun: { type: 'boolean' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'node_manage',
                description: 'CREATOR 2.4 NODE MANAGER: Query, find, create, delete, duplicate, transform (pos/angle/scale/size/anchor/color/opacity), reparent, toggle active, or edit headlessly on .fire/.prefab.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'query', 'create', 'delete', 'duplicate', 'transform', 'reparent',
                                'set_active', 'clipboard', 'emit_event', 'simulate_click',
                                'find_nodes', 'node_tree',
                                'find_nodes_headless', 'create_headless', 'delete_headless',
                                'duplicate_headless', 'transform_headless', 'reparent_headless',
                                'set_active_headless', 'query_headless', 'edit_headless'
                            ]
                        },
                        targetFile: { type: 'string', description: 'If provided, runs headlessly on disk (.fire/.prefab)' },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        parentUuid: { type: 'string' },
                        parentPath: { type: 'string' },
                        name: { type: 'string' },
                        pattern: { type: 'string' },
                        component: { type: 'string' },
                        active: { type: 'boolean' },
                        position: { type: 'object' },
                        rotation: { type: 'object' },
                        angle: { type: 'number' },
                        scale: { type: 'object' },
                        size: { type: 'object' },
                        anchor: { type: 'object' },
                        color: { type: 'object' },
                        opacity: { type: 'number' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'component_manage',
                description: 'CREATOR 2.4 COMPONENT MANAGER: Add, remove, get, update properties, bind Button clickEvents, reflect @ccclass/@property metadata, invoke methods, control ParticleSystem/PolygonCollider, or edit headlessly.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'add', 'remove', 'get', 'set_property', 'update', 'bind_event',
                                'list_types', 'query_class_info', 'invoke_method', 'simulate_click',
                                'regenerate_polygon_2d', 'particle_control',
                                'add_headless', 'remove_headless', 'update_headless', 'get_headless', 'edit_headless'
                            ]
                        },
                        targetFile: { type: 'string' },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        componentType: { type: 'string' },
                        className: { type: 'string' },
                        property: { type: 'string' },
                        value: {},
                        properties: { type: 'object' },
                        methodName: { type: 'string' },
                        args: { type: 'array' },
                        filter: { type: 'string' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'prefab_manage',
                description: 'CREATOR 2.4 PREFAB MANAGER: List, inspect, validate, enter/exit/save prefab edit mode, instantiate/apply/revert/unlink/create/delete, atomic_edit, diff, and batch headless edits.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'list', 'info', 'validate', 'create', 'delete', 'instantiate',
                                'unlink', 'apply', 'revert', 'enter', 'exit', 'save',
                                'atomic_edit', 'diff', 'inspect_headless', 'batch_edit_headless', 'edit_headless'
                            ]
                        },
                        prefabPath: { type: 'string' },
                        targetFile: { type: 'string' },
                        sourcePrefab: { type: 'string' },
                        targetPrefab: { type: 'string' },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        parentUuid: { type: 'string' },
                        parentPath: { type: 'string' },
                        folder: { type: 'string' },
                        files: { type: 'array', items: { type: 'string' } },
                        operations: { type: 'array', items: { type: 'object' } },
                        chain: { type: 'array', items: { type: 'object' } },
                        save: { type: 'boolean' },
                        dryRun: { type: 'boolean' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'ui_builder',
                description: 'CREATOR 2.4 UI BUILDER: Build complete UI hierarchies (Button, Dialog, ScrollView List, Widget, Layout) in live scene or headlessly on .fire/.prefab using native cc.Node sizing (no UITransform).',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['build_tree', 'create_dialog', 'create_button', 'create_list', 'apply_widget', 'apply_layout', 'build_tree_headless']
                        },
                        targetFile: { type: 'string' },
                        parent: { type: 'string' },
                        parentPath: { type: 'string' },
                        parentUuid: { type: 'string' },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        name: { type: 'string' },
                        label: { type: 'string' },
                        title: { type: 'string' },
                        tree: { type: 'object' },
                        properties: { type: 'object' },
                        dryRun: { type: 'boolean' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'anim_manage',
                description: 'CREATOR 2.4 ANIMATION CLIP EDITOR: Inspect, create, add/remove tracks, keyframes, easing curves, animation events, and presets on .anim files (curveData format).',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'clip_inspect', 'clip_create', 'clip_add_track', 'clip_remove_track',
                                'clip_add_keyframe', 'clip_remove_keyframe',
                                'clip_add_event', 'clip_remove_event', 'clip_apply_preset'
                            ]
                        },
                        animPath: { type: 'string' },
                        targetPath: { type: 'string' },
                        component: { type: 'string' },
                        property: { type: 'string' },
                        time: { type: 'number' },
                        value: {},
                        curve: {},
                        duration: { type: 'number' },
                        sample: { type: 'number' },
                        wrapMode: { type: 'number' },
                        preset: { type: 'string' },
                        func: { type: 'string' },
                        params: { type: 'array' },
                        tracks: { type: 'array', items: { type: 'object' } }
                    },
                    required: ['action']
                }
            },
            {
                name: 'asset_manage',
                description: 'CREATOR 2.4 ASSET DB MANAGER: Query, resolve (including SpriteFrame subMetas), create, import, delete, refresh, edit .meta/serialized assets, trace references, and repair broken UUIDs.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'query', 'resolve', 'create', 'delete', 'import', 'dependencies',
                                'uuid_to_url', 'url_to_uuid', 'save_meta', 'trace_references',
                                'repair_broken_references', 'reimport', 'refresh',
                                'query_effects', 'query_material', 'save_material',
                                'query_serialized_data', 'save_serialized_data'
                            ]
                        },
                        folder: { type: 'string' },
                        assetPath: { type: 'string' },
                        url: { type: 'string' },
                        uuid: { type: 'string' },
                        target: { type: 'string' },
                        assetType: { type: 'string' },
                        subType: { type: 'string', enum: ['sprite-frame', 'texture'] },
                        content: {},
                        data: {},
                        meta: {},
                        replacementMap: { type: 'object' },
                        dryRun: { type: 'boolean' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'knowledge_query',
                description: 'CREATOR 2.4 KNOWLEDGE & DOCS: Query 2.4.x component rules, coordinate systems, layout patterns, or inspect/sync AGENTS.md.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['query_component', 'query_rules', 'query_layout_patterns', 'query_coordinates', 'list_topics', 'get_mcp_guide', 'check_agents_doc', 'sync_agents_doc']
                        },
                        className: { type: 'string' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'validation_manage',
                description: 'CREATOR 2.4 VALIDATION & SNAPSHOTS: Audit scenes, broken asset UUIDs, viewport resolution, 2.4 physics (cc.RigidBody), JSON syntax, and hierarchy snapshot diffs.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['check_scene', 'check_assets', 'check_viewport', 'check_physics', 'validate_json', 'capture_snapshot', 'diff_snapshot', 'list_snapshots', 'restore_snapshot']
                        },
                        folder: { type: 'string' },
                        target: { type: 'string' },
                        tag: { type: 'string' },
                        jsonString: { type: 'string' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'batch_execute',
                description: 'ATOMIC BATCH EXECUTION: Run multiple live tool operations sequentially with optional auto-save, OR pass targetFile to run an atomic headless edit chain.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        operations: { type: 'array', items: { type: 'object' } },
                        targetFile: { type: 'string' },
                        stopOnError: { type: 'boolean', default: true },
                        autoSave: { type: 'boolean', default: true },
                        dryRun: { type: 'boolean' }
                    },
                    required: ['operations']
                }
            },
            {
                name: 'project_manage',
                description: 'CREATOR 2.4 PROJECT & BUILD: Inspect project info/settings, run build/preview/quick-compile, run tsc diagnostics, or reload packages.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_info', 'get_settings', 'update_settings', 'run', 'build', 'open_build_panel', 'compile_watch', 'preview_state', 'preview_start', 'preview_reload', 'check_typescript', 'reload_extension']
                        },
                        platform: { type: 'string' },
                        debug: { type: 'boolean' },
                        options: { type: 'object' },
                        settings: { type: 'object' },
                        extensionName: { type: 'string' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'scene_view_control',
                description: 'CREATOR 2.4 SCENE VIEW & SELECTION: Focus camera, switch 2D/3D view, toggle grid, set gizmo mode, query/set Editor.Selection, and capture editor/camera screenshots.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['camera_focus', 'camera_view', 'grid_toggle', 'gizmo_mode', 'screenshot', 'selection_query', 'selection_set']
                        },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        uuids: { type: 'array', items: { type: 'string' } },
                        type: { type: 'string', enum: ['node', 'asset'] },
                        viewMode: { type: 'string', enum: ['2d', '3d'] },
                        is2D: { type: 'boolean' },
                        scale: { type: 'number' },
                        visible: { type: 'boolean' },
                        tool: { type: 'string', enum: ['position', 'rotation', 'scale', 'rect'] },
                        pivot: { type: 'string', enum: ['pivot', 'center'] },
                        coordinate: { type: 'string', enum: ['local', 'global'] }
                    },
                    required: ['action']
                }
            },
            {
                name: 'spine_manage',
                description: 'CREATOR 2.4 SPINE MANAGER: Attach/configure sp.Skeleton rigs, query animations, and set skin/defaultAnimation.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', enum: ['setup_rig', 'query_animations', 'set_animation', 'set_skin'] },
                        nodeUuid: { type: 'string' },
                        nodePath: { type: 'string' },
                        spineAssetPath: { type: 'string' },
                        spineUuid: { type: 'string' },
                        defaultSkin: { type: 'string' },
                        skin: { type: 'string' },
                        defaultAnimation: { type: 'string' },
                        animation: { type: 'string' },
                        loop: { type: 'boolean' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'debug_manage',
                description: 'CREATOR 2.4 DEBUG & LOGS: Query full in-memory console buffer (editor:console-query), clear console, read Editor.logfile, inspect compile errors, and check system/profiler stats.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_logs', 'search_logs', 'clear_logs', 'read_log_file', 'system_info', 'compile_status', 'profiler_snapshot']
                        },
                        level: { type: 'string' },
                        query: { type: 'string' },
                        limit: { type: 'number' },
                        lines: { type: 'number' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'preferences_manage',
                description: 'CREATOR 2.4 PREFERENCES & PROFILES: Read/write/reset/export global://, project://, and local:// profiles via Editor.Profile.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['open_panel', 'get', 'get_config', 'set', 'set_config', 'reset_config', 'get_all', 'backup', 'export']
                        },
                        category: { type: 'string', enum: ['global', 'project', 'local'] },
                        path: { type: 'string' },
                        value: {}
                    },
                    required: ['action']
                }
            },
            {
                name: 'broadcast_manage',
                description: 'CREATOR 2.4 IPC BROADCAST MONITOR: Subscribe to, emit, inspect history of, or clear Editor IPC broadcast events.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: { type: 'string', enum: ['subscribe', 'emit', 'history', 'listeners', 'clear'] },
                        channel: { type: 'string' },
                        data: {},
                        limit: { type: 'number' }
                    },
                    required: ['action']
                }
            }
        ];

        if (isChromiumAvailable()) {
            defs.push({
                name: 'browser_manage',
                description: 'CREATOR 2.4 BROWSER TESTER: Automated Playwright Chromium gameplay testing against preview server (:7456) via system-Node sidecar.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['status', 'launch', 'navigate', 'tap', 'swipe', 'tap_node', 'load_scene', 'eval', 'screenshot', 'get_logs', 'close']
                        },
                        url: { type: 'string' },
                        nodePath: { type: 'string' },
                        scene: { type: 'string' },
                        code: { type: 'string' },
                        x: { type: 'number' },
                        y: { type: 'number' },
                        startX: { type: 'number' },
                        startY: { type: 'number' },
                        endX: { type: 'number' },
                        endY: { type: 'number' },
                        headless: { type: 'boolean' },
                        limit: { type: 'number' }
                    },
                    required: ['action']
                }
            });
        }

        return defs;
    }

    public async execute(toolName: string, args: any): Promise<ToolResponse> {
        const cleanArgs = args || {};
        const action = String(cleanArgs.action || '').toLowerCase();

        switch (toolName) {
            case 'scene_manage':
                return await this.tools.scene.execute(action || 'get_current', cleanArgs);
            case 'node_manage':
                return await this.tools.node.execute(action || 'query', cleanArgs);
            case 'component_manage':
                return await this.tools.component.execute(action || 'get', cleanArgs);
            case 'prefab_manage':
                return await this.tools.prefab.execute(action || 'list', cleanArgs);
            case 'ui_builder':
                return await this.tools.uiBuilder.execute(action || 'build_tree', cleanArgs);
            case 'anim_manage':
                return await this.tools.animation.execute(action || 'clip_inspect', cleanArgs);
            case 'asset_manage':
                return await this.tools.assetAdvanced.execute(action || 'query', cleanArgs);
            case 'knowledge_query':
                return await this.tools.knowledge.execute(action || 'list_topics', cleanArgs);
            case 'validation_manage':
                return await this.tools.validation.execute(action || 'check_scene', cleanArgs);
            case 'batch_execute':
            case 'editor_batch_execute':
                return await this.tools.batch.execute('execute', cleanArgs);
            case 'project_manage':
                return await this.tools.project.execute(action || 'get_info', cleanArgs);
            case 'scene_view_control':
                return await this.tools.sceneView.execute(action || 'selection_query', cleanArgs);
            case 'spine_manage':
            case 'spine_setup':
                return await this.tools.component.execute(action || 'setup_rig', cleanArgs);
            case 'debug_manage':
                return await this.tools.debug.execute(action || 'get_logs', cleanArgs);
            case 'preferences_manage':
                return await this.tools.preferences.execute(action || 'get', cleanArgs);
            case 'broadcast_manage':
                return await this.tools.broadcast.execute(action || 'history', cleanArgs);
            case 'browser_manage':
                return await this.tools.browser.execute(action || 'status', cleanArgs);
            default:
                break;
        }

        // Support legacy/headless aliases seamlessly
        if (toolName === 'inspect_headless' || toolName === 'edit_headless') {
            return await HeadlessEditTools.getInstance().execute(toolName, cleanArgs);
        }
        if (toolName === 'prefab_diff') {
            return await this.tools.prefab.execute('diff', cleanArgs);
        }
        if (toolName === 'component_get_components') {
            return await this.tools.component.execute('get', cleanArgs);
        }

        const parts = toolName.split('_');
        const category = parts[0];
        const subMethod = parts.slice(1).join('_');
        if (this.tools[category] && typeof this.tools[category].execute === 'function') {
            return await this.tools[category].execute(subMethod || 'manage', cleanArgs);
        }

        return { success: false, error: `Unknown tool: ${toolName}` };
    }
}
