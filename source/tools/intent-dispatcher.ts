import { ToolDefinition, ToolResponse } from '../types';
import { isNexusAvailable } from '../utils/nexus-checker';
import { isChromiumAvailable } from '../utils/chromium-checker';
import { isEcsAvailable } from '../utils/ecs-checker';
import { isPtsAssetAvailable } from '../utils/pts-asset-checker';

export class IntentDispatcher {
    private tools: Record<string, any>;
    private toolMap: Map<string, any> = new Map();

    constructor(tools: Record<string, any>) {
        this.tools = tools;
        this.buildToolMap();
    }

    public buildToolMap(): void {
        this.toolMap.clear();
        for (const [cat, toolSet] of Object.entries(this.tools)) {
            if (!toolSet) continue;
            if (typeof toolSet.getTools === 'function') {
                try {
                    const defs = toolSet.getTools();
                    if (Array.isArray(defs)) {
                        for (const def of defs) {
                            if (def && def.name) {
                                this.toolMap.set(def.name, toolSet);
                                this.toolMap.set(`${cat}_${def.name}`, toolSet);
                            }
                        }
                    }
                } catch (e) {
                    console.error(`[IntentDispatcher] Failed to index tools from ${cat}:`, e);
                }
            }
        }
    }

    public getIntentTools(): ToolDefinition[] {
        return [
            // 1. Scene Management
            {
                name: 'scene_manage',
                description: 'SCENE LIFECYCLE & HIERARCHY: Open, save, create, close, and inspect scenes; fetch scene hierarchy trees; and execute scene scripts or component methods.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_current', 'get_list', 'open', 'save', 'save_as', 'create', 'close', 'hierarchy', 'inspect', 'stats', 'execute_script', 'execute_component_method', 'eval_script', 'tree_graph', 'flow', 'inspect_headless', 'edit_headless', 'batch_edit_headless'],
                            description: 'Scene action opcode: includes editor viewport actions, eval_script (arbitrary scene execution), and "inspect_headless" / "edit_headless" for direct fs AST modifications'
                        },
                        format: { type: 'string', enum: ['both', 'ascii', 'json'], default: 'both', description: 'Result format for tree_graph/hierarchy ("ascii", "json", "both")' },
                        scenePath: { type: 'string', description: 'Scene asset path (e.g. "db://assets/scenes/Game.scene")' },
                        targetFile: { type: 'string', description: 'Target .scene or .prefab file path for headless operations' },
                        sceneName: { type: 'string', description: 'New scene name (for create action)' },
                        savePath: { type: 'string', description: 'Save location path (e.g. "db://assets/scenes/NewScene.scene")' },
                        path: { type: 'string', description: 'save_as: db:// URL of the new asset; the open scene (with unsaved changes) is written there as a copy' },
                        overwrite: { type: 'boolean', default: false, description: 'save_as: replace an existing asset at path' },
                        saveChanges: { type: 'boolean', default: false, description: 'open / close: save the open scene first when it has unsaved changes (otherwise the call is refused, to avoid the blocking save dialog of the editor)' },
                        includeComponents: { type: 'boolean', default: false, description: 'hierarchy: add the component types of every node. inspect: on by default' },
                        includeProperties: { type: 'boolean', default: false, description: 'inspect: also return every component property value (large)' },
                        filterNode: { type: 'string', description: 'Filter hierarchy inspect to specific node name or UUID' },
                        maxDepth: { type: 'number', default: 10, description: 'Maximum depth for hierarchy tree' },
                        name: { type: 'string', description: 'Script target extension or method name' },
                        method: { type: 'string', description: 'Script method name to execute' },
                        uuid: { type: 'string', description: 'Component or node UUID' },
                        args: { type: 'array', default: [], description: 'Arguments array for script or method' },
                        code: { type: 'string', description: 'JavaScript code snippet to execute inside the active Scene Facade via eval_script' },
                        operations: { type: 'array', items: { type: 'object' }, description: 'Chain operations for edit_headless action' },
                        chain: { type: 'array', items: { type: 'object' }, description: 'Chain operations for edit_headless action' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate headless modifications without saving to disk' }
                    },
                    required: ['action']
                }
            },

            // 2. Node Management
            {
                name: 'node_manage',
                description: 'NODE OPERATIONS: Query, create, delete, duplicate, transform (position, rotation, scale, size, anchor), reparent, and update node properties.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['query', 'create', 'delete', 'duplicate', 'transform', 'reparent', 'set_active', 'clipboard', 'emit_event', 'simulate_click', 'find_nodes', 'node_tree', 'find_nodes_headless', 'create_headless', 'delete_headless', 'duplicate_headless', 'transform_headless', 'reparent_headless', 'set_active_headless', 'query_headless', 'edit_headless'],
                            description: 'Node action opcode: standard editor actions or headless actions using targetFile'
                        },
                        targetFile: { type: 'string', description: 'Target .scene or .prefab file path for headless direct fs editing' },
                        nodeUuid: { type: 'string', description: 'Target node UUID (also accepts uuid)' },
                        uuid: { type: 'string', description: 'Target node UUID' },
                        nodePath: { type: 'string', description: 'Target node path in hierarchy (e.g. "Canvas/Player")' },
                        eventName: { type: 'string', description: 'Event name for emit_event action' },
                        payload: { description: 'Payload data for emit_event action' },
                        nameContains: { type: 'string', description: 'Case-insensitive substring search for find_nodes action' },
                        componentType: { type: 'string', description: 'Component type filter for find_nodes action' },
                        queryType: { type: 'string', enum: ['find_by_name', 'find_by_path', 'get_children', 'get_parent', 'dump_tree', 'list_all'], default: 'find_by_name' },
                        name: { type: 'string', description: 'Node name or search pattern' },
                        path: { type: 'string', description: 'Node path query (e.g. "Canvas/Panel/Button")' },
                        parentUuid: { type: 'string', description: 'Parent node UUID for create or reparent' },
                        parentPath: { type: 'string', description: 'Parent node path for create or reparent' },
                        newParentUuid: { type: 'string', description: 'Destination parent UUID for reparent' },
                        newParentPath: { type: 'string', description: 'Destination parent path for reparent' },
                        position: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
                            description: '3D/2D position coordinates'
                        },
                        rotation: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
                            description: 'Euler rotation angles in degrees'
                        },
                        scale: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
                            description: 'Scale factors'
                        },
                        size: {
                            type: 'object',
                            properties: { width: { type: 'number' }, height: { type: 'number' } },
                            description: '2D content size (updates cc.UITransform automatically)'
                        },
                        anchor: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' } },
                            description: 'Anchor point (0.5, 0.5 is center)'
                        },
                        active: { type: 'boolean', description: 'Node active state' },
                        is2D: { type: 'boolean', default: true, description: 'Whether node is 2D UI element' },
                        clipboardAction: { type: 'string', enum: ['copy', 'cut', 'paste'], description: 'Clipboard operation' },
                        operations: { type: 'array', description: 'Chain operations array for edit_headless action' },
                        chain: { type: 'array', description: 'Chain operations array for edit_headless action' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate headless modifications without saving to disk' }
                    },
                    required: ['action']
                }
            },

            // 3. Component Management
            {
                name: 'component_manage',
                description: 'COMPONENT SYSTEM: Add, remove, query, inspect, deep-update properties, bind click events, and inspect @ccclass reflection schemas.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['add', 'remove', 'get', 'set_property', 'update', 'bind_event', 'list_types', 'query_class_info', 'invoke_method', 'simulate_click', 'regenerate_polygon_2d', 'particle_control', 'add_headless', 'remove_headless', 'update_headless', 'get_headless', 'edit_headless'],
                            description: 'Component action opcode: standard editor actions or headless actions using targetFile'
                        },
                        targetFile: { type: 'string', description: 'Target .scene or .prefab file path for headless direct fs editing' },
                        nodeUuid: { type: 'string', description: 'Target node UUID' },
                        nodePath: { type: 'string', description: 'Target node path in hierarchy (e.g. "Canvas/Player")' },
                        componentPath: { type: 'string', description: 'Full component path (e.g. "Canvas/Button/cc.Button") for invoke_method' },
                        componentType: { type: 'string', description: 'Component class name (e.g. "cc.Sprite", "cc.Label", "cc.Button", "cc.Widget", "cc.Layout", "cc.UITransform") or custom @ccclass name' },
                        componentIndex: { type: 'number', description: 'Index if multiple components of same type exist' },
                        includeProperties: { type: 'boolean', default: false, description: 'get: return property values for every component (default: values only when componentType or property is given, otherwise property names)' },
                        method: { type: 'string', description: 'Method name for invoke_method action' },
                        args: { type: 'array', description: 'Method arguments for invoke_method action' },
                        command: { type: 'string', enum: ['play', 'pause', 'stop', 'restart', 'query', 'set_speed'], description: 'Command for particle_control action' },
                        speed: { type: 'number', description: 'Simulation speed for particle_control action' },
                        property: { type: 'string', description: 'Property path (supports dot-notation, e.g. "spriteFrame", "contentSize.width")' },
                        propertyType: { type: 'string', description: 'Property type: "string"|"number"|"boolean"|"color"|"vec2"|"vec3"|"size"|"spriteFrame"|"asset"' },
                        value: { description: 'Value to assign to property' },
                        valueMode: { type: 'string', enum: ['self_node'], description: 'Set to "self_node" to link property to the node itself' },
                        properties: { type: 'object', description: 'Deep property map for update action' },
                        targetNodeUuid: { type: 'string', description: 'Target node UUID for click event binding' },
                        targetComponent: { type: 'string', description: 'Target component name for click event handler' },
                        handler: { type: 'string', description: 'Target handler method name for click event' },
                        customEventData: { type: 'string', description: 'Custom event data string' },
                        className: { type: 'string', description: 'Class name to inspect for query_class_info' },
                        category: { type: 'string', description: 'Component category filter for list_types' },
                        autoSave: { type: 'boolean', default: false, description: 'update: also save the scene after a successful update' },
                        operations: { type: 'array', description: 'Chain operations array for edit_headless action' },
                        chain: { type: 'array', description: 'Chain operations array for edit_headless action' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate headless modifications without saving to disk' }
                    },
                    required: ['action']
                }
            },

            // 4. Prefab Management
            {
                name: 'prefab_manage',
                description: 'PREFAB LIFECYCLE & EDITING: List, create, instantiate, enter/exit edit mode, save, unlink, apply/revert overrides, side-by-side headless diffing, offline inspection, and batch headless editing.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['list', 'info', 'validate', 'create', 'delete', 'instantiate', 'unlink', 'apply', 'revert', 'enter', 'exit', 'save', 'atomic_edit', 'diff', 'inspect_headless', 'batch_edit_headless', 'edit_headless'],
                            description: 'Prefab action opcode: "diff" = side-by-side headless compare | "inspect_headless" = offline tree inspection | "batch_edit_headless" / "edit_headless" = programmatic multi-prefab/scene edits'
                        },
                        targetFile: { type: 'string', description: 'Target .prefab or .scene file path for headless operations' },
                        prefabPath: { type: 'string', description: 'Prefab asset path (e.g. "db://assets/prefabs/Hero.prefab")' },
                        sourcePrefab: { type: 'string', description: 'Source prefab path for diff action' },
                        targetPrefab: { type: 'string', description: 'Target prefab path for diff action' },
                        ignoreProperties: { type: 'array', items: { type: 'string' }, description: 'Properties to ignore in diff' },
                        filterComponents: { type: 'array', items: { type: 'string' }, description: 'Components to filter in diff' },
                        targetNode: { type: 'string', description: 'Target node path or name for inspect_headless' },
                        includeComponents: { type: 'boolean', default: true, description: 'Include component details in inspect_headless' },
                        resolveReferences: { type: 'boolean', default: true, description: 'Resolve __id__ pointers in inspect_headless' },
                        files: { type: 'array', items: { type: 'string' }, description: 'Target files or glob patterns for batch_edit_headless' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate batch_edit_headless without writing to disk' },
                        folder: { type: 'string', default: 'db://assets', description: 'Folder to scan for prefabs' },
                        nodeUuid: { type: 'string', description: 'Target node UUID' },
                        parentUuid: { type: 'string', description: 'Parent node UUID for instantiation' },
                        savePath: { type: 'string', description: 'create: db:// URL of the new prefab (e.g. "db://assets/prefabs/Hero.prefab")' },
                        overwrite: { type: 'boolean', default: false, description: 'create: replace an existing prefab at savePath (the source node is then not linked to it)' },
                        name: { type: 'string', description: 'instantiate: name of the new node (default: the prefab name)' },
                        removeNested: { type: 'boolean', default: false, description: 'unlink: also unlink the nested prefab instances inside the node' },
                        scenePath: { type: 'string', description: 'exit: scene to open after leaving prefab mode (default: the scene that was open before enter)' },
                        saveChanges: { type: 'boolean', default: true, description: 'exit: save the prefab first (true), or discard its unsaved changes (false)' },
                        position: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
                            description: 'Instance position'
                        },
                        operations: {
                            type: 'array',
                            description: 'Batch operations array for atomic_edit or batch_edit_headless action'
                        },
                        chain: {
                            type: 'array',
                            description: 'Chain operations array for edit_headless action'
                        }
                    },
                    required: ['action']
                }
            },

            // 5. Declarative UI Builder
            {
                name: 'ui_builder',
                description: 'DECLARATIVE UI BUILDER: Build complete multi-level UI hierarchies from a single JSON tree. Automatically adds cc.UITransform, cc.Widget constraints, cc.Layout formatting, buttons, and labels.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['build_tree', 'create_dialog', 'create_button', 'create_list', 'apply_widget', 'apply_layout', 'build_tree_headless'],
                            description: 'UI Builder action opcode: editor canvas building or build_tree_headless via targetFile'
                        },
                        targetFile: { type: 'string', description: 'Target .prefab or .scene file path for headless direct UI tree creation' },
                        parent: { type: 'string', description: 'Parent node UUID, path, or "Canvas"' },
                        tree: { type: 'object', description: 'Declarative JSON tree: { name, type: "panel"|"button"|"label"|"empty", size, position, anchor, sprite, label, button, widget, layout, components: [{ type, properties }], children: [...] }' },
                        title: { type: 'string', description: 'Dialog header title' },
                        width: { type: 'number', description: 'Container width' },
                        height: { type: 'number', description: 'Container height' },
                        bgSpriteFrame: { type: 'string', description: 'Background sprite frame path/UUID' },
                        buttons: { type: 'array', description: 'Dialog buttons definition array' },
                        name: { type: 'string', description: 'Node name' },
                        text: { type: 'string', description: 'Button text' },
                        position: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } },
                        size: { type: 'object', properties: { width: { type: 'number' }, height: { type: 'number' } } },
                        nodeUuid: { type: 'string', description: 'Target node UUID' },
                        alignFlags: { type: 'number', description: 'Widget align flags (15: Full Stretch)' },
                        layoutType: { type: 'string', enum: ['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID'] },
                        autoSave: { type: 'boolean', default: false, description: 'Also save the scene after a successful build' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate headless UI building without saving to disk' }
                    },
                    required: ['action']
                }
            },

            // 6. Animation System
            {
                name: 'anim_manage',
                description: 'ANIMATION SYSTEM: Inspect and edit .animgraph state machines, author .anim AnimationClips, manipulate property tracks (position/rotation/scale/color), add keyframes, animation events, apply motion presets, and slice FBX animation takes.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'graph_inspect', 'graph_dump', 'graph_list_instances', 'graph_get_live_state', 'graph_set_variable', 'graph_set_layer_weight',
                                'graph_add_component', 'graph_update_component', 'graph_remove_component', 'graph_batch_replace',
                                'clip_inspect', 'clip_create', 'clip_add_track', 'clip_remove_track', 'clip_add_keyframe', 'clip_remove_keyframe',
                                'clip_add_event', 'clip_remove_event', 'clip_apply_preset', 'slice_fbx'
                            ],
                            description: 'Animation action opcode: supports full headless animgraph graph_* actions as well as clip_* timelines'
                        },
                        // Animgraph properties
                        animgraphPath: { type: 'string', description: 'Path to .animgraph asset' },
                        stateName: { type: 'string', description: 'Target state name in animgraph' },
                        componentType: { type: 'string', description: 'Component type to attach or update' },
                        properties: { type: 'object', description: 'Properties object' },
                        componentIndex: { type: 'number', description: 'Index of component' },
                        fromType: { type: 'string', description: 'Source component class name for batch migration' },
                        toType: { type: 'string', description: 'Target component class name for batch migration' },
                        instanceId: { type: 'string', description: 'AnimationController component UUID for live graph telemetry or mutations' },
                        variableName: { type: 'string', description: 'Variable name to mutate or query' },
                        layerIndex: { type: 'number', description: 'Target animation layer index for graph_set_layer_weight' },
                        weight: { type: 'number', description: 'Weight value (0.0 - 1.0) for graph_set_layer_weight' },
                        // Clip & Timeline properties
                        animPath: { type: 'string', description: 'Path to .anim AnimationClip asset' },
                        name: { type: 'string', description: 'Animation clip or preset name' },
                        duration: { type: 'number', description: 'Duration in seconds' },
                        sample: { type: 'number', default: 60, description: 'Sample rate' },
                        speed: { type: 'number', default: 1, description: 'Playback speed' },
                        wrapMode: { description: 'Wrap mode by name or engine value: "Normal" (1), "Loop" (2), "PingPong" (22), "Reverse" (36), "LoopReverse" (38), "PingPongReverse" (54)' },
                        overwrite: { type: 'boolean', default: false, description: 'clip_create: replace an existing clip with an empty one' },
                        property: { type: 'string', enum: ['position', 'scale', 'eulerAngles', 'color', 'opacity'], description: 'Property track to edit (opacity animates cc.UIOpacity; color needs "component")' },
                        component: { type: 'string', description: 'color tracks: the renderer whose colour is animated (e.g. "cc.Sprite", "cc.Label")' },
                        nodePath: { type: 'string', description: 'Node the track belongs to, relative to the animation root ("" or "/" = the root). Required for clip_remove_keyframe unless allNodes is set' },
                        allNodes: { type: 'boolean', default: false, description: 'clip_remove_keyframe: remove the keyframe on every node instead of one nodePath' },
                        time: { type: 'number', description: 'Keyframe timestamp in seconds' },
                        value: { description: 'Keyframe value (required for clip_add_keyframe): a number, or { x, y, z } / { r, g, b, a }; for graph_set_variable the variable value' },
                        interpolationMode: { type: 'string', enum: ['LINEAR', 'CONSTANT', 'CUBIC'] },
                        frame: { type: 'number', description: 'Event timestamp in seconds' },
                        func: { type: 'string', description: 'Event trigger function' },
                        params: { type: 'array', description: 'Event parameters' },
                        presetName: { type: 'string', enum: ['fade_in', 'fade_out', 'bounce_pop', 'shake', 'button_press', 'pulse', 'spin'] },
                        // FBX Slicing properties
                        fbxMetaPath: { type: 'string', description: 'slice_fbx: db:// URL or UUID of the imported FBX / glTF model' },
                        animations: { type: 'array', items: { type: 'object' }, description: 'slice_fbx: clips to cut from one take: [{ name, from, to, wrapMode, speed }] (from / to in seconds)' },
                        sourceTake: { description: 'slice_fbx: name or index of the take to cut, when the model has several' },
                        replace: { type: 'boolean', default: false, description: 'slice_fbx: replace the existing clips of the take instead of adding to them' },
                        timeoutMs: { type: 'number', default: 30000, description: 'slice_fbx: how long to wait for the reimport' }
                    },
                    required: ['action']
                }
            },

            // 7. Asset Management
            {
                name: 'asset_manage',
                description: 'ASSET MANAGEMENT: Query, search, resolve smart sub-assets (@spriteFrame, @texture), create, delete, import assets, analyze dependencies, and convert UUID to URL.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['query', 'resolve', 'create', 'delete', 'import', 'dependencies', 'uuid_to_url', 'url_to_uuid', 'save_meta', 'trace_references', 'repair_broken_references', 'reimport', 'refresh', 'query_effects', 'query_effect', 'query_material', 'save_material', 'query_serialized_data', 'save_serialized_data'],
                            description: 'Asset action opcode: includes materials, effects, and serialized data'
                        },
                        target: { type: 'string', description: 'Target UUID or asset path for trace_references or material inspection' },
                        effectNameOrUuid: { type: 'string', description: 'Effect asset name or UUID for query_effect action' },
                        patch: { type: 'object', description: 'Patch payload for save_material or save_serialized_data' },
                        targetPath: { type: 'string', description: 'Folder or file path for repair_broken_references (default: "db://assets")' },
                        replacementMap: { type: 'object', description: 'Dictionary mapping broken UUID or CID to new replacement UUID or CID for repair_broken_references' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate replacements without writing to disk' },
                        deep: { type: 'boolean', default: true, description: 'Deep reference scan' },
                        detectBroken: { type: 'boolean', default: true, description: 'Detect broken/missing external UUID references' },
                        assetPath: { type: 'string', description: 'Smart asset path to resolve (e.g. "db://assets/textures/hero.png@spriteFrame")' },
                        ccType: { type: 'string', description: 'query: filter assets by Cocos class (e.g. "cc.ImageAsset", "cc.Prefab", "cc.Material")' },
                        pattern: { type: 'string', description: 'query: glob pattern (e.g. "db://assets/**/*.png"). Defaults to everything under folder' },
                        folder: { type: 'string', default: 'db://assets', description: 'Folder to query' },
                        limit: { type: 'number', default: 200, description: 'query: maximum number of assets returned' },
                        urls: { type: 'array', items: { type: 'string' }, description: 'URLs to delete' },
                        assets: { type: 'array', description: 'Assets to import [{ sourcePath, targetUrl }]' },
                        overwrite: { type: 'boolean', default: false, description: 'Overwrite existing files' },
                        uuid: { type: 'string', description: 'Asset UUID' },
                        url: { type: 'string', description: 'Asset URL' },
                        urlOrUUID: { type: 'string', description: 'Asset URL or UUID' },
                        content: { type: 'string', description: 'File content or meta content' }
                    },
                    required: ['action']
                }
            },

            // 8. Knowledge Base
            {
                name: 'knowledge_query',
                description: 'COCOS CREATOR 3.8 KNOWLEDGE BASE: Offline in-memory architecture reference, reflection tables, and MCP tool specification guides for AI agents. Eliminates API hallucinations and keeps AGENTS.md synchronized.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['query_component', 'query_rules', 'query_layout_patterns', 'query_coordinates', 'list_topics', 'get_mcp_guide', 'check_agents_doc', 'sync_agents_doc'],
                            description: 'Knowledge action opcode: "query_component" = component properties | "query_rules" = architecture rules | "query_layout_patterns" = UI patterns | "query_coordinates" = coordinates | "list_topics" = list topics | "get_mcp_guide" = get complete MCP tool specification markdown | "check_agents_doc" = check if AGENTS.md exists & has MCP explanation | "sync_agents_doc" = auto-write or append MCP guide into AGENTS.md'
                        },
                        className: { type: 'string', description: 'Component class name (e.g. "cc.Sprite", "cc.Label", "cc.Button", "cc.UITransform", "cc.Widget", "cc.Layout", "cc.ScrollView", "sp.Skeleton", "cc.Camera")' },
                        topic: { type: 'string', enum: ['coordinates', 'resolution', 'anchors', 'lifecycle', 'subassets'], description: 'Architectural topic' },
                        pattern: { type: 'string', enum: ['dialog', 'hud', 'list', 'grid'], description: 'UI pattern' },
                        autoWrite: { type: 'boolean', default: true, description: 'For sync_agents_doc: directly write or append to AGENTS.md' }
                    },
                    required: ['action']
                }
            },

            // 9. Validation & Diagnostics
            {
                name: 'validation_manage',
                description: 'SCENE & ASSET VALIDATION: Audit scene node hierarchies for missing UITransforms, duplicate names, zero-size containers, out-of-bounds nodes, broken asset GUID references, and capture/diff scene regression snapshots.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'check_scene', 'check_assets', 'check_viewport', 'check_physics', 'validate_json',
                                'capture_snapshot', 'diff_snapshot', 'list_snapshots'
                            ],
                            description: 'Validation action opcode: "check_physics" = audit colliders, contact listeners, and body types | "check_scene" = audit hierarchy | "check_assets" = scan broken GUIDs | "check_viewport" = find out-of-bounds nodes | "capture_snapshot" = capture scene state snapshot | "diff_snapshot" = compare the scene with a snapshot (hierarchy, transforms, sizes, component types) | "list_snapshots" = list captured snapshots | "validate_json" = validate & auto-fix JSON'
                        },
                        threshold: { type: 'number', default: 3000, description: 'Out-of-bounds pixel threshold for viewport check' },
                        maxNodes: { type: 'number', description: 'check_viewport / check_scene / snapshots: how many nodes are read in full (default 500 for checks, 1000 for snapshots); the result says when the cap was hit' },
                        tag: { type: 'string', description: 'Label or tag for capture_snapshot' },
                        snapshotId: { type: 'string', description: 'Snapshot to compare against in diff_snapshot (default: the latest)' },
                        jsonString: { type: 'string', description: 'JSON string to validate/repair' },
                        target: { type: 'string', description: 'Target file or folder to audit for check_physics (default: "db://assets")' }
                    },
                    required: ['action']
                }
            },

            // 10. Atomic Batch Transactions
            {
                name: 'batch_execute',
                description: 'IN-PROCESS ATOMIC BATCH TRANSACTION: Execute multiple tool operations in a single sequential in-process IPC transaction. Drastically reduces token usage and round-trips.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        operations: {
                            type: 'array',
                            description: 'Array of operations [{ tool: "node_manage", args: { ... } }]',
                            items: {
                                type: 'object',
                                properties: {
                                    tool: { type: 'string', description: 'Tool name' },
                                    args: { type: 'object', description: 'Tool arguments' }
                                },
                                required: ['tool', 'args']
                            }
                        },
                        stopOnError: { type: 'boolean', default: true, description: 'Halt sequence on error' },
                        autoSave: { type: 'boolean', default: true, description: 'Automatically save scene after batch completes' },
                        targetFile: { type: 'string', description: 'Target .scene or .prefab file to execute operations headlessly via direct fs' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate headless batch operations without writing to disk' }
                    },
                    required: ['operations']
                }
            },

            // 11. Project Control & Compiler
            {
                name: 'project_manage',
                description: 'PROJECT CONTROL & BUILD: Inspect project info, build settings, in-editor preview toolbar (state, start, stop, pause, resume), TypeScript diagnostics checking, and build pipeline.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_info', 'get_settings', 'run', 'build', 'open_build_panel', 'compile_watch', 'preview_state', 'preview_start', 'preview_stop', 'preview_pause', 'preview_resume', 'check_typescript', 'compile_extension', 'reload_extension'],
                            description: 'Project action opcode: includes in-editor preview toolbar controls, TypeScript checks, extension compiling & hot-reloading'
                        },
                        mode: { type: 'string', enum: ['gameView', 'browser', 'simulator'], default: 'gameView', description: 'Preview mode for preview_start action' },
                        maxErrors: { type: 'number', default: 50, description: 'Maximum TypeScript errors to report' },
                        snippetLines: { type: 'number', default: 2, description: 'Source code context lines for TypeScript errors' },
                        category: { type: 'string', description: 'Settings category' },
                        platform: { type: 'string', description: 'Target platform (web-desktop, web-mobile, etc.)' },
                        debug: { type: 'boolean', default: true, description: 'Debug build flag' },
                        waitForCompile: { type: 'boolean', default: true, description: 'Await compilation completion' },
                        timeoutMs: { type: 'number', default: 15000, description: 'Compilation wait timeout' },
                        extensionName: { type: 'string', description: 'Target extension folder name or path (e.g. "pts-animgraph")' }
                    },
                    required: ['action']
                }
            },

            // 12. Scene View & Viewport Control
            {
                name: 'scene_view_control',
                description: 'SCENE VIEWPORT & EDITOR UI: Capture in-editor screenshots (scene, game, hierarchy, inspector, assets, console, editor), camera focus, 2D/3D view toggle, grid toggle, gizmo mode, editor selection, and reference image overlays.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['camera_focus', 'camera_view', 'grid_toggle', 'gizmo_mode', 'reference_image', 'screenshot', 'selection_query', 'selection_set'],
                            description: 'Viewport control action opcode'
                        },
                        target: {
                            type: 'string',
                            enum: ['scene', 'game', 'editor', 'hierarchy', 'inspector', 'assets', 'console', 'preview', 'simulator'],
                            default: 'scene',
                            description: 'Target panel or window for screenshot action'
                        },
                        maxWidth: { type: 'number', default: 1280, description: 'Maximum width for screenshot action' },
                        nodePaths: { type: 'array', items: { type: 'string' }, description: 'Node paths to select for selection_set action' },
                        assetUrls: { type: 'array', items: { type: 'string' }, description: 'Asset db:// URLs or UUIDs to select for selection_set action' },
                        focus: { type: 'boolean', default: true, description: 'Focus camera on selected nodes' },
                        clear: { type: 'boolean', default: false, description: 'Clear current editor selection' },
                        nodeUuid: { type: 'string', description: 'Node UUID to focus camera on' },
                        viewMode: { type: 'string', enum: ['2D', '3D'], description: 'Scene view mode for camera_view (omit to read the current mode)' },
                        visible: { type: 'boolean', description: 'Grid visibility' },
                        mode: { type: 'string', enum: ['position', 'rotation', 'scale', 'rect'], description: 'Gizmo transform mode' },
                        imagePath: { type: 'string', description: 'Reference image file path' },
                        opacity: { type: 'number', default: 0.5, description: 'Reference image opacity' }
                    },
                    required: ['action']
                }
            },

            // 13. Spine Character Rigging
            {
                name: 'spine_manage',
                description: 'SPINE RIGGING: One-call setup for sp.Skeleton or FastSpine with asset binding, default animation, skin, loop mode, and UITransform sizing.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['setup_rig', 'query_animations', 'set_animation', 'set_skin'],
                            default: 'setup_rig',
                            description: 'Spine action opcode'
                        },
                        nodeUuid: { type: 'string', description: 'Target node UUID' },
                        spineAssetPath: { type: 'string', description: 'Spine skeleton asset path (e.g. "db://assets/spine/hero.json")' },
                        defaultAnimation: { type: 'string', description: 'Animation name (e.g. "idle", "walk"): initial animation for setup_rig, the animation to set for set_animation' },
                        defaultSkin: { type: 'string', default: 'default', description: 'Skin name: initial skin for setup_rig, the skin to set for set_skin' },
                        loop: { type: 'boolean', default: true, description: 'Loop animation' },
                        premultipliedAlpha: { type: 'boolean', default: true },
                        useFastSpine: { type: 'boolean', default: false, description: 'Use high-performance FastSpine component' }
                    },
                    required: ['nodeUuid']
                }
            },

            // 14. Debug & Diagnostics
            {
                name: 'debug_manage',
                description: 'DEBUG & SYSTEM: Inspect editor console logs, search project log files, get system performance statistics, live profiler metrics, draw calls, draw time, and detect engine stalls.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_logs', 'clear_logs', 'read_log_file', 'system_info', 'compile_status', 'profiler_snapshot'],
                            description: 'Debug action opcode: "profiler_snapshot" = live FPS, frame/draw/physics latency, draw calls, triangles & hang detection'
                        },
                        samples: { type: 'number', default: 1, description: 'Number of metric samples to average for profiler_snapshot' },
                        detectStall: { type: 'boolean', default: true, description: 'Detect game stalls or long frames (> 100ms)' },
                        limit: { type: 'number', default: 50, description: 'get_logs: number of latest console entries to return (max 500)' },
                        filter: { type: 'string', description: 'A level (error, warn, info, log) or any text to match in the message' },
                        lines: { type: 'number', default: 100, description: 'read_log_file: number of latest raw log lines to return (max 2000)' }
                    },
                    required: ['action']
                }
            },

            // 15. Preferences Management
            {
                name: 'preferences_manage',
                description: 'EDITOR PREFERENCES: Read, set, and backup Cocos Creator user preferences.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get', 'set', 'reset', 'open_panel', 'list_categories', 'backup'],
                            description: 'Preferences action opcode: get/set one value, reset a category, open the Preferences panel, list categories, or export a backup'
                        },
                        category: { type: 'string', description: 'get / set / reset: the name of a package that registers preferences (list_categories returns them with their keys). open_panel: the tab to show' },
                        key: { type: 'string', description: 'Preference key inside the category (dot path). Omit with "get" to read the whole category' },
                        value: { description: 'Preference value for set' },
                        scope: { type: 'string', enum: ['global', 'local', 'default'], description: 'get: omit for the value in effect; a scope reads only that level. set / reset: level to write (default global)' }
                    },
                    required: ['action']
                }
            },

            // 16. Broadcast & Event Bus
            {
                name: 'broadcast_manage',
                description: 'BROADCAST EVENT BUS: Subscribe to editor/scene events, emit broadcast events, and view event transmission history.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['subscribe', 'unsubscribe', 'listeners', 'emit', 'history', 'clear'],
                            description: 'Broadcast action opcode: subscribe/unsubscribe a channel, list subscribed channels, emit a broadcast, read or clear the captured history'
                        },
                        channel: { type: 'string', description: 'Broadcast message name (e.g. "scene:ready", "asset-db:asset-change"). Filters history when given' },
                        data: { description: 'Payload data to broadcast' },
                        limit: { type: 'number', default: 50 }
                    },
                    required: ['action']
                }
            },

            // 17. Project Architecture & Tree Graph (Nexus)
            {
                name: 'nexus_manage',
                description: 'PROJECT ARCHITECTURE & TREE GRAPHS: Query scene node flow trees with workflows/components, function execution call pipelines, and pEngine.Json/pTSAsset event dependency networks in ASCII or JSON format. Ideal for LLM reasoning.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_tree_graph', 'list_scenes', 'list_workflows', 'scan_network', 'query_event', 'generate_html', 'batch_query'],
                            description: 'Nexus action opcode: "batch_query" = parallel property extraction across multiple prefabs'
                        },
                        folder: { type: 'string', description: 'Folder path for batch_query (e.g. "db://assets/game/level/fabs")' },
                        pattern: { type: 'string', default: 'level_*.prefab', description: 'Filename wildcard filter for batch_query' },
                        queries: {
                            type: 'array',
                            description: 'Array of { targetPath, extract } queries to run on each prefab',
                            items: {
                                type: 'object',
                                properties: {
                                    targetPath: { type: 'string', description: 'Subpath in prefab node tree' },
                                    extract: { type: 'array', items: { type: 'string' }, description: 'Properties to extract' }
                                }
                            }
                        },
                        type: {
                            type: 'string',
                            enum: ['scene_flow', 'workflow', 'event_nexus', 'list_scenes', 'list_workflows'],
                            description: 'Graph type to query: "scene_flow" (Node hierarchy + workflows), "workflow" (Function call pipeline), "event_nexus" (Event & asset network), "list_scenes" (All indexed scenes/prefabs), "list_workflows" (All execution pipelines)'
                        },
                        target: {
                            type: 'string',
                            description: 'Target identifier: scene/prefab filename (e.g. "fast_test.scene" or "assets/test_bund/fast_test.scene"), workflow method, or event name'
                        },
                        nodePath: {
                            type: 'string',
                            description: 'Optional subpath filter in scene tree (e.g. "Canvas/GameLayer")'
                        },
                        format: {
                            type: 'string',
                            enum: ['both', 'ascii', 'json'],
                            default: 'both',
                            description: 'Result format. "ascii" is optimal for token-efficient LLM context; "json" for structured data; "both" includes both'
                        },
                        maxDepth: {
                            type: 'number',
                            default: 10,
                            description: 'Max tree traversal depth'
                        },
                        domainFilter: {
                            type: 'string',
                            description: 'Domain filter for scan_network (e.g. "ALL", "UI Navigation", etc.)'
                        },
                        eventNameOrUuid: {
                            type: 'string',
                            description: 'Event name or UUID for query_event'
                        },
                        outputPath: {
                            type: 'string',
                            description: 'Output HTML path for generate_html'
                        }
                    },
                    required: ['action']
                }
            },

            // 18. Chromium Browser Game Testing Driver
            {
                name: 'browser_manage',
                description: 'CHROMIUM GAME TESTING DRIVER (Playwright): Automate end-to-end browser gameplay testing on Cocos Creator web preview. Supports canvas taps, drag gestures, runtime JS evaluation, visual screenshot capture, and console monitoring.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['status', 'launch', 'navigate', 'tap', 'swipe', 'tap_node', 'swipe_nodes', 'load_scene', 'eval', 'screenshot', 'get_logs', 'close'],
                            description: 'Browser testing action opcode: "status" = check Chromium/session state | "launch" = start Chromium preview browser | "navigate" = load preview URL | "tap" = click canvas | "swipe" = touch drag gesture | "tap_node" = click target node via camera/screen mapping | "swipe_nodes" = drag between two nodes | "load_scene" = switch scene directly | "eval" = execute JS in browser | "screenshot" = capture viewport | "get_logs" = fetch console telemetry | "close" = stop session'
                        },
                        headless: {
                            type: 'boolean',
                            default: false,
                            description: 'Whether to run Chromium in headless mode (default: false for visual inspection)'
                        },
                        url: {
                            type: 'string',
                            description: 'Target game preview URL. Default: the preview URL of THIS project, asked from its editor'
                        },
                        viewportWidth: {
                            type: 'number',
                            default: 1280,
                            description: 'Browser viewport width in pixels (default: 1280)'
                        },
                        viewportHeight: {
                            type: 'number',
                            default: 720,
                            description: 'Browser viewport height in pixels (default: 720)'
                        },
                        mobile: {
                            type: 'boolean',
                            default: false,
                            description: 'Emulate mobile device touch screen and viewport (default: false)'
                        },
                        waitForEngine: {
                            type: 'boolean',
                            default: true,
                            description: 'Wait for Cocos Creator engine (window.cc) to initialize before returning (default: true)'
                        },
                        x: {
                            type: 'number',
                            description: 'Target X coordinate for tap (pixel coordinate e.g. 640 or normalized 0.0 - 1.0)'
                        },
                        y: {
                            type: 'number',
                            description: 'Target Y coordinate for tap (pixel coordinate e.g. 360 or normalized 0.0 - 1.0)'
                        },
                        startX: {
                            type: 'number',
                            description: 'Swipe start X coordinate (pixel or normalized 0.0 - 1.0)'
                        },
                        startY: {
                            type: 'number',
                            description: 'Swipe start Y coordinate (pixel or normalized 0.0 - 1.0)'
                        },
                        endX: {
                            type: 'number',
                            description: 'Swipe end X coordinate (pixel or normalized 0.0 - 1.0)'
                        },
                        endY: {
                            type: 'number',
                            description: 'Swipe end Y coordinate (pixel or normalized 0.0 - 1.0)'
                        },
                        duration: {
                            type: 'number',
                            default: 200,
                            description: 'Swipe duration in milliseconds (default: 200)'
                        },
                        steps: {
                            type: 'number',
                            default: 8,
                            description: 'Intermediate mouse move steps for swipe (default: 8)'
                        },
                        nodePath: {
                            type: 'string',
                            description: 'Target node path in active scene (e.g. "Canvas/StartBtn" or "StartBtn") for tap_node'
                        },
                        startNode: {
                            type: 'string',
                            description: 'Starting node path for swipe_nodes action'
                        },
                        endNode: {
                            type: 'string',
                            description: 'Ending node path for swipe_nodes action'
                        },
                        scene: {
                            type: 'string',
                            description: 'Target scene name or asset path (e.g. "game" or "db://assets/scenes/game.scene") for load_scene'
                        },
                        code: {
                            type: 'string',
                            description: 'JavaScript code expression to evaluate inside game runtime context (e.g. "cc.director.getScene()?.name")'
                        },
                        savePath: {
                            type: 'string',
                            description: 'Absolute file path to save captured PNG screenshot. Defaults to project temp folder.'
                        },
                        returnBase64: {
                            type: 'boolean',
                            default: false,
                            description: 'Whether to include base64 encoded image string in response (default: false)'
                        },
                        clearLogs: {
                            type: 'boolean',
                            default: false,
                            description: 'Clear stored console telemetry buffer after reading (default: false)'
                        }
                    },
                    required: ['action']
                }
            },

            // 19. Headless pTS-ECS Schema Manager (conditional on pts-ecs extension)
            {
                name: 'ecs_manage',
                description: 'HEADLESS pTS-ECS MANAGER: Directly inspect, create, update, or remove ECS Components and Worlds, configure typed world events (primitive vs manual), list available engine Component/Asset subclasses, and regenerate _$secret/ecs.components.(js|d.ts) & ecs.worlds.(js|d.ts) without opening the UI panel.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'get_schema',
                                'list_engine_types',
                                'create_component',
                                'update_component',
                                'remove_component',
                                'create_world',
                                'update_world',
                                'remove_world',
                                'regenerate'
                            ],
                            description: 'ECS headless action opcode'
                        },
                        name: { type: 'string', description: 'Component or World name' },
                        newName: { type: 'string', description: 'New name when renaming via update_component / update_world' },
                        props: {
                            type: 'array',
                            description: 'Component properties array for create_component / update_component',
                            items: {
                                type: 'object',
                                properties: {
                                    name: { type: 'string', description: 'Property identifier' },
                                    kind: { type: 'string', enum: ['primitive', 'cocos', 'component'], description: 'Optional; auto-inferred from type if omitted' },
                                    type: { type: 'string', description: 'Primitive, Cocos Component/Asset class, or existing ECS Component name' },
                                    complex: { type: 'string', enum: ['single', 'array', 'set', 'map'], default: 'single' },
                                    defaultValue: { type: 'string', description: 'Optional default value or TypedArray length' },
                                    tsType: { type: 'string', description: 'Optional explicit TS type for custom Cocos/Asset classes' }
                                },
                                required: ['name', 'type']
                            }
                        },
                        components: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Registered component names for create_world / update_world'
                        },
                        max_entities: { description: 'Max entities: positive integer (e.g. 5000) or "Infinity"' },
                        auto_boost: { type: 'boolean', default: true, description: 'Instantiate world immediately on boot (true) or lazily on ecs.get_world (false)' },
                        event_mode: { type: 'string', enum: ['primitive', 'manual'], default: 'primitive', description: '"primitive" = string | symbol; "manual" = literal union from events[]' },
                        events: { type: 'array', items: { type: 'string' }, description: 'Typed event channel names when event_mode is "manual"' },
                        overwrite: { type: 'boolean', default: false, description: 'Overwrite existing component/world on create' },
                        force: { type: 'boolean', default: false, description: 'Force remove component even if referenced (strips refs)' }
                    },
                    required: ['action']
                }
            },

            // 20. Headless pTS Asset Manager (conditional on pts-asset extension)
            {
                name: 'pts_asset_manage',
                description: 'HEADLESS pTS ASSET MANAGER (requires pts-asset extension): List pTSAsset classes, list/inspect/create/register/update/verify/delete .pts assets directly on disk, sync .meta & _lazy.prefab, and trigger pts-asset extension API to refresh the pTS Inspector if currently watching.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'list_classes',
                                'list',
                                'inspect',
                                'create',
                                'register',
                                'update',
                                'verify',
                                'delete',
                                'refresh_inspector'
                            ],
                            description: 'pTS asset headless action opcode'
                        },
                        targetFile: { type: 'string', description: 'Target .pts file path ("db://assets/...", project-relative, absolute path, or UUID)' },
                        url: { type: 'string', description: 'Alias for targetFile (e.g. "db://assets/configs/Test.pts")' },
                        uuid: { type: 'string', description: 'Asset UUID of an existing .pts asset' },
                        folder: { type: 'string', description: 'Folder path for list filter or create parent directory' },
                        name: { type: 'string', description: 'File name for create when using folder (e.g. "EnemyConfig" or "EnemyConfig.pts")' },
                        className: { type: 'string', description: 'Target pTSAsset @ccclass name (e.g. "Test_Config") for create/register/update/list filter' },
                        type: { type: 'string', description: 'Alias for className' },
                        values: { type: 'object', description: 'Property values map for __value__ (for create / update)' },
                        set: { type: 'object', description: 'Dot-path property updates for update (e.g. { "hp": 100, "maps.0.selecter": "XVel" })' },
                        remove: { type: 'array', items: { type: 'string' }, description: 'Dot-paths of properties to delete from __value__ (for update)' },
                        merge: { type: 'boolean', default: true, description: 'For update: deep-merge values into existing __value__ (true) or replace completely (false)' },
                        useClassDefaults: { type: 'boolean', default: true, description: 'For create: fetch live class defaults from pts-core:dump when available' },
                        verify: { type: 'boolean', default: true, description: 'For create/update/register: run live schema verify to prune removed props & strip getters when scene dump is available' },
                        includeSchema: { type: 'boolean', default: false, description: 'For inspect: include live class dump metadata from pts-core:dump if available' },
                        isLazy: { type: 'boolean', description: 'Optional meta.userData.isLazy flag for create / register / update' },
                        isForceLazy: { type: 'boolean', description: 'Optional meta.userData.isForceLazy flag for create / register / update' },
                        overwrite: { type: 'boolean', default: false, description: 'For create: overwrite if target .pts file already exists' },
                        dryRun: { type: 'boolean', default: false, description: 'Simulate create / update / verify without writing files to disk' },
                        all: { type: 'boolean', default: false, description: 'verify: check and fix EVERY .pts asset of the project (only without a target; never implied)' }
                    },
                    required: ['action']
                }
            }
        ].filter(t => isPtsAssetAvailable() || t.name !== 'pts_asset_manage');
    }

    public isIntentTool(toolName: string): boolean {
        const intentNames = new Set([
            'scene_manage', 'node_manage', 'component_manage', 'prefab_manage',
            'ui_builder', 'anim_manage', 'asset_manage', 'knowledge_query',
            'validation_manage', 'batch_execute', 'project_manage', 'scene_view_control',
            'spine_manage', 'debug_manage', 'preferences_manage', 'broadcast_manage',
            'nexus_manage', 'nexus_get_tree_graph', 'browser_manage', 'ecs_manage',
            'pts_asset_manage'
        ]);
        return intentNames.has(toolName);
    }

    public async execute(toolName: string, args: any): Promise<ToolResponse> {
        // 1. Direct Intent Dispatch
        if (this.isIntentTool(toolName)) {
            return await this.dispatchIntent(toolName, args);
        }

        // 2. Backward Compatibility Router for Legacy Tool Names
        return await this.dispatchLegacyTool(toolName, args);
    }

    /** Explicit answer for an action that no branch handles (never fall through to another operation). */
    private unknownAction(toolName: string, action: any): ToolResponse {
        const tool = this.getIntentTools().find(t => t.name === toolName);
        const valid: string[] = tool?.inputSchema?.properties?.action?.enum || [];
        const list = valid.length > 0 ? ` Valid actions: ${valid.join(', ')}` : '';
        return {
            success: false,
            error: action === undefined || action === null || action === ''
                ? `${toolName} requires an "action".${list}`
                : `Unknown ${toolName} action "${action}".${list}`
        };
    }

    /**
     * Resolve the target node of a live (editor) action: an explicit UUID wins, otherwise a hierarchy path
     * ("Canvas/Panel") is looked up in the open scene.
     */
    private async resolveLiveNode(args: any, uuidKeys: string[], pathKeys: string[]): Promise<{ uuid?: string; error?: string }> {
        for (const key of uuidKeys) {
            if (typeof args?.[key] === 'string' && args[key].trim()) return { uuid: args[key].trim() };
        }
        for (const key of pathKeys) {
            if (typeof args?.[key] === 'string' && args[key].trim()) {
                const found = await this.tools['node'].handleNodeQuery({ action: 'find_by_path', path: args[key].trim() });
                if (found?.success && found.data?.uuid) return { uuid: found.data.uuid };
                return { error: found?.error || `Node not found: "${args[key]}"` };
            }
        }
        return {};
    }

    private async dispatchIntent(toolName: string, args: any): Promise<ToolResponse> {
        const action = args?.action;

        switch (toolName) {
            case 'scene_manage': {
                if (action === 'tree_graph' || action === 'flow') {
                    const nexusTools = this.tools['nexus'];
                    if (nexusTools) {
                        return await nexusTools.getTreeGraph({
                            type: 'scene_flow',
                            target: args?.scenePath || args?.sceneName || args?.name,
                            nodePath: args?.filterNode || args?.nodePath,
                            format: args?.format || 'both',
                            maxDepth: args?.maxDepth
                        });
                    }
                }

                const sceneTools = this.tools['scene'];
                if (!sceneTools) throw new Error('Scene tools not initialized');

                if (action === 'hierarchy') {
                    return await sceneTools.getSceneHierarchy(args?.includeComponents, args?.maxDepth);
                }
                if (action === 'inspect') {
                    return await sceneTools.inspectScene(args);
                }
                if (action === 'inspect_headless') {
                    return await sceneTools.execute('scene_inspect_headless', args);
                }
                if (action === 'edit_headless' || action === 'batch_edit_headless') {
                    return await sceneTools.execute('scene_edit_headless', args);
                }
                if (action === 'stats') {
                    return await sceneTools.handleQuerySystem({ action: 'get_stats' });
                }
                if (action === 'execute_script' || action === 'execute_scene_script' || action === 'execute_component_method' || action === 'eval_script' || action === 'eval' || action === 'scene_script_run') {
                    return await sceneTools.handleExecutionControl(args);
                }
                return await sceneTools.handleSceneManagement(args);
            }

            case 'node_manage': {
                const nodeTools = this.tools['node'];
                if (!nodeTools) throw new Error('Node tools not initialized');

                // File (headless) editing is chosen explicitly: by a *_headless action or by targetFile
                if (action?.endsWith('_headless') || action === 'edit_headless' || args?.targetFile || args?.file) {
                    return await nodeTools.execute('node_manage', args);
                }

                if (action === 'query') {
                    const queryType = args?.queryType || 'find_by_name';
                    return await nodeTools.handleNodeQuery({
                        action: queryType,
                        name: args?.name,
                        pattern: args?.name || args?.path,
                        path: args?.path || args?.nodePath,
                        uuid: args?.nodeUuid || args?.uuid,
                        maxDepth: args?.maxDepth
                    });
                }
                if (action === 'create') {
                    return await nodeTools.handleNodeLifecycle({
                        action,
                        name: args?.name,
                        parentUuid: args?.parentUuid,
                        parentPath: args?.parentPath,
                        position: args?.position,
                        rotation: args?.rotation,
                        scale: args?.scale,
                        size: args?.size,
                        anchor: args?.anchor,
                        active: args?.active,
                        is2D: args?.is2D,
                        components: args?.components,
                        assetPath: args?.assetPath,
                        assetUuid: args?.assetUuid
                    });
                }
                if (action === 'find_nodes') {
                    return await nodeTools.handleFindNodes(args);
                }
                if (action === 'node_tree') {
                    return await nodeTools.handleNodeTree(args);
                }
                if (action === 'emit_event') {
                    return await nodeTools.handleEmitNodeEvent(args);
                }
                if (action === 'simulate_click') {
                    const compTools = this.tools['component'];
                    if (!compTools) throw new Error('Component tools not initialized');
                    return await compTools.handleSimulateButtonClick(args);
                }

                const liveActions = ['delete', 'duplicate', 'transform', 'reparent', 'set_active', 'clipboard'];
                if (!liveActions.includes(action)) {
                    return this.unknownAction('node_manage', action);
                }

                const target = await this.resolveLiveNode(args, ['nodeUuid', 'uuid'], ['nodePath', 'path']);
                if (target.error) return { success: false, error: target.error };
                const targetUuid = target.uuid;
                if (!targetUuid && !(action === 'clipboard' && args?.clipboardAction === 'paste')) {
                    return { success: false, error: `${action} requires nodeUuid or nodePath` };
                }

                if (action === 'delete' || action === 'duplicate') {
                    return await nodeTools.handleNodeLifecycle({ action, uuid: targetUuid });
                }
                if (action === 'transform') {
                    return await nodeTools.handleNodeTransform({
                        uuid: targetUuid,
                        position: args?.position,
                        rotation: args?.rotation,
                        scale: args?.scale,
                        size: args?.size,
                        anchor: args?.anchor
                    });
                }
                if (action === 'reparent') {
                    const parent = await this.resolveLiveNode(args, ['newParentUuid', 'parentUuid'], ['newParentPath', 'parentPath']);
                    if (parent.error) return { success: false, error: `New parent: ${parent.error}` };
                    if (!parent.uuid) return { success: false, error: 'reparent requires newParentUuid or newParentPath' };
                    return await nodeTools.handleNodeHierarchy({
                        action: 'move',
                        nodeUuid: targetUuid,
                        newParentUuid: parent.uuid,
                        keepWorldTransform: args?.keepWorldTransform
                    });
                }
                if (action === 'set_active') {
                    return await nodeTools.handleNodePropertyManagement({
                        action: 'set_active',
                        uuid: targetUuid,
                        active: args?.active
                    });
                }
                // clipboard
                return await nodeTools.handleNodeClipboard({
                    action: args?.clipboardAction || 'copy',
                    uuids: targetUuid,
                    target: args?.parentUuid || args?.newParentUuid || targetUuid,
                    keepWorldTransform: args?.keepWorldTransform
                });
            }

            case 'component_manage': {
                const compTools = this.tools['component'];
                if (!compTools) throw new Error('Component tools not initialized');

                // File (headless) editing is chosen explicitly: by a *_headless action or by targetFile
                if (action?.endsWith('_headless') || action === 'edit_headless' || args?.targetFile || args?.file) {
                    return await compTools.execute('component_manage', args);
                }

                if (action === 'list_types') {
                    return await compTools.handleComponentQuery({ action: 'available_types', category: args?.category });
                }
                if (action === 'query_class_info') {
                    return await compTools.queryClassInfo(args);
                }
                if (action === 'invoke_method') {
                    return await compTools.handleInvokeMethod(args);
                }
                if (action === 'simulate_click') {
                    return await compTools.handleSimulateButtonClick(args);
                }
                if (action === 'regenerate_polygon_2d') {
                    return await compTools.handleRegeneratePolygon2D(args);
                }
                if (action === 'particle_control') {
                    const particleNode = await this.resolveLiveNode(args, ['nodeUuid'], ['nodePath']);
                    if (particleNode.error) return { success: false, error: particleNode.error };
                    return await compTools.handleParticleControl({ ...args, nodeUuid: particleNode.uuid, nodePath: undefined });
                }

                const nodeActions = ['add', 'remove', 'get', 'set_property', 'update', 'bind_event'];
                if (!nodeActions.includes(action)) {
                    return this.unknownAction('component_manage', action);
                }

                // These actions work on one node: accept nodeUuid or nodePath
                const target = await this.resolveLiveNode(args, ['nodeUuid'], ['nodePath']);
                if (target.error) return { success: false, error: target.error };
                if (!target.uuid) return { success: false, error: `${action} requires nodeUuid or nodePath` };
                const liveArgs = { ...args, nodeUuid: target.uuid };

                if (action === 'add' || action === 'remove') {
                    return await compTools.handleComponentManage({
                        action,
                        nodeUuid: target.uuid,
                        componentType: args?.componentType,
                        componentIndex: args?.componentIndex
                    });
                }
                if (action === 'get') {
                    return await compTools.handleComponentQuery({
                        action: 'list',
                        nodeUuid: target.uuid,
                        componentType: args?.componentType,
                        properties: typeof args?.property === 'string' && args.property ? [args.property] : undefined,
                        includeProperties: args?.includeProperties
                    });
                }
                if (action === 'set_property') {
                    return await compTools.setComponentProperties(liveArgs);
                }
                if (action === 'update') {
                    return await compTools.updateComponent(liveArgs);
                }
                // bind_event: the schema names are targetComponent / handler
                return await compTools.configureClickEvent({
                    ...liveArgs,
                    componentName: args?.componentName || args?.targetComponent,
                    handlerName: args?.handlerName || args?.handler
                });
            }

            case 'prefab_manage': {
                const prefabTools = this.tools['prefab'];
                if (!prefabTools) throw new Error('Prefab tools not initialized');

                if (action === 'diff') {
                    return await prefabTools.diff(args);
                }
                if (action === 'inspect_headless') {
                    // "targetFile" is the documented name; the tool reads prefabPath
                    return await prefabTools.inspectHeadless({ ...args, prefabPath: args?.prefabPath || args?.targetFile });
                }
                if (action === 'batch_edit_headless' || action === 'edit_headless') {
                    const files = args?.files || (args?.targetFile || args?.prefabPath ? [args.targetFile || args.prefabPath] : []);
                    return await prefabTools.batchEditHeadless({ ...args, files, operations: args?.operations || args?.chain });
                }
                if (action === 'list' || action === 'info' || action === 'validate') {
                    return await prefabTools.handlePrefabBrowse(args);
                }
                if (action === 'create' || action === 'delete') {
                    return await prefabTools.handlePrefabLifecycle(args);
                }
                if (action === 'instantiate' || action === 'unlink' || action === 'apply' || action === 'revert') {
                    return await prefabTools.handlePrefabInstance(args);
                }
                if (action === 'enter' || action === 'exit' || action === 'save' || action === 'atomic_edit') {
                    return await prefabTools.handlePrefabEdit(args);
                }
                return this.unknownAction('prefab_manage', action);
            }

            case 'ui_builder': {
                const uiTools = this.tools['uiBuilder'];
                if (!uiTools) throw new Error('UIBuilder tools not initialized');
                return await uiTools.execute('ui_builder', args);
            }

            case 'anim_manage': {
                if (action?.startsWith('graph_')) {
                    const animgraphTools = this.tools['animgraph'];
                    if (!animgraphTools) throw new Error('Animgraph tools not initialized');
                    // graph_batch_replace is called batch_replace_types by the animgraph tool
                    const mappedAction = action === 'graph_batch_replace' ? 'batch_replace_types' : action.replace('graph_', '');
                    return await animgraphTools.execute('manage', { ...args, action: mappedAction, value: args.value ?? args.variableValue });
                }

                if (action?.startsWith('clip_') || action === 'slice_fbx') {
                    const animationTools = this.tools['animation'];
                    if (!animationTools) throw new Error('Animation tools not initialized');
                    return await animationTools.execute('animation_editor', args);
                }

                return this.unknownAction('anim_manage', action);
            }

            case 'asset_manage': {
                const assetTools = this.tools['assetAdvanced'];
                if (!assetTools) throw new Error('Asset tools not initialized');

                if (action === 'resolve') {
                    return await assetTools.handleAssetQuery({ ...args, action: 'resolve', assetPath: args?.assetPath || args?.url });
                }
                if (action === 'query') {
                    return await assetTools.handleAssetQuery(args);
                }
                if (action === 'create' || action === 'reimport') {
                    return await assetTools.handleAssetOperations({ ...args, action, url: args?.url || args?.assetPath || args?.urlOrUUID });
                }
                if (action === 'delete' || action === 'import' || action === 'save_meta' || action === 'trace_references' || action === 'repair_broken_references') {
                    return await assetTools.handleAssetManage(args);
                }
                if (action === 'query_effects' || action === 'query_effect' || action === 'query_material' || action === 'save_material' || action === 'query_serialized_data' || action === 'save_serialized_data') {
                    return await assetTools.handleAssetManage(args);
                }
                if (action === 'dependencies' || action === 'uuid_to_url' || action === 'url_to_uuid') {
                    return await assetTools.handleAssetAnalyze(args);
                }
                if (action === 'refresh' || action === 'check_ready') {
                    return await assetTools.handleAssetSystem(args);
                }
                return this.unknownAction('asset_manage', action);
            }

            case 'knowledge_query': {
                const knowTools = this.tools['knowledge'];
                if (!knowTools) throw new Error('Knowledge tools not initialized');
                return await knowTools.execute('knowledge_query', args);
            }

            case 'validation_manage': {
                const valTools = this.tools['validation'];
                if (!valTools) throw new Error('Validation tools not initialized');
                return await valTools.handleValidationManage(args);
            }

            case 'batch_execute': {
                const batchTools = this.tools['batch'];
                if (!batchTools) throw new Error('Batch tools not initialized');
                return await batchTools.execute('batch_execute', args);
            }

            case 'project_manage': {
                const projTools = this.tools['project'];
                const debugTools = this.tools['debug'];

                if (action === 'compile_watch') {
                    if (debugTools) return await debugTools.execute('compile_status', args);
                }
                if (action === 'open_build_panel') {
                    return await projTools.handleBuildSystem({ action: 'open_build_panel' });
                }
                return await projTools.handleProjectManage(args);
            }

            case 'scene_view_control': {
                const sceneView = this.tools['sceneView'];
                if (!sceneView) throw new Error('Scene view tools not initialized');

                if (action === 'reference_image') {
                    const refImg = this.tools['referenceImage'];
                    if (!refImg) throw new Error('Reference image tools not initialized');
                    return await refImg.handleReferenceImageControl(args);
                }
                // One entry point knows every scene_view_control action (and rejects unknown ones)
                return await sceneView.handleSceneViewControl(args);
            }

            case 'spine_manage': {
                const compTools = this.tools['component'];
                if (!compTools) throw new Error('Component tools not initialized');

                if (action === 'setup_rig' || !action) {
                    return await compTools.handleSpineSetup(args);
                }
                if (action === 'query_animations') {
                    return await compTools.handleSpineQuery(args);
                }
                if (action === 'set_animation' || action === 'set_skin') {
                    const isAnimation = action === 'set_animation';
                    const value = isAnimation
                        ? (args?.animationName ?? args?.defaultAnimation)
                        : (args?.skinName ?? args?.defaultSkin);
                    if (typeof value !== 'string' || !value) {
                        return {
                            success: false,
                            error: isAnimation ? 'set_animation requires defaultAnimation (the animation name)' : 'set_skin requires defaultSkin (the skin name)'
                        };
                    }
                    if (!args?.nodeUuid) return { success: false, error: `${action} requires nodeUuid` };
                    return await compTools.setComponentProperties({
                        nodeUuid: args.nodeUuid,
                        componentType: 'sp.Skeleton',
                        property: isAnimation ? 'defaultAnimation' : 'defaultSkin',
                        propertyType: 'string',
                        value
                    });
                }
                return this.unknownAction('spine_manage', action);
            }

            case 'debug_manage': {
                const debugTools = this.tools['debug'];
                if (!debugTools) throw new Error('Debug tools not initialized');

                // The action is written last so a caller-supplied "action" can never override the mapped one
                if (action === 'get_logs') {
                    return await debugTools.handleDebugConsole({ ...args, action: 'get_logs' });
                }
                if (action === 'clear_logs') {
                    return await debugTools.handleDebugConsole({ ...args, action: 'clear' });
                }
                if (action === 'read_log_file') {
                    const filter = typeof args?.filter === 'string' ? args.filter.trim() : '';
                    const isLevel = ['error', 'warn', 'warning', 'info', 'log', 'debug'].includes(filter.toLowerCase());
                    return await debugTools.handleDebugLogs({
                        action: 'read',
                        lines: args?.lines ?? args?.limit,
                        logLevel: isLevel ? filter : 'ALL',
                        filterKeyword: isLevel ? undefined : (filter || undefined)
                    });
                }
                if (action === 'system_info') {
                    return await debugTools.handleDebugSystem({ action: 'editor_info' });
                }
                if (action === 'compile_status') {
                    return await debugTools.getCompileStatus(args);
                }
                if (action === 'profiler_snapshot') {
                    return await debugTools.getProfilerSnapshot(args);
                }
                return this.unknownAction('debug_manage', action);
            }

            case 'preferences_manage': {
                const prefTools = this.tools['preferences'];
                if (!prefTools) throw new Error('Preferences tools not initialized');

                const prefPath = args?.key ?? args?.path;
                if (action === 'get' || action === 'get_config') {
                    return await prefTools.handlePreferencesManage({ action: 'get_config', category: args?.category, path: prefPath, scope: args?.scope });
                }
                if (action === 'set' || action === 'set_config') {
                    return await prefTools.handlePreferencesManage({ action: 'set_config', category: args?.category, path: prefPath, value: args?.value, scope: args?.scope });
                }
                if (action === 'reset' || action === 'reset_config') {
                    return await prefTools.handlePreferencesManage({ action: 'reset_config', category: args?.category, scope: args?.scope });
                }
                if (action === 'open_panel') {
                    return await prefTools.handlePreferencesManage({ action: 'open_panel', tab: args?.tab ?? args?.category });
                }
                if (action === 'list_categories') {
                    return await prefTools.handlePreferencesQuery({ action: 'list_categories' });
                }
                if (action === 'backup') {
                    return await prefTools.handlePreferencesBackup({ action: 'export', categories: args?.categories, scope: args?.scope });
                }
                return this.unknownAction('preferences_manage', action);
            }

            case 'broadcast_manage': {
                const bcTools = this.tools['broadcast'];
                if (!bcTools) throw new Error('Broadcast tools not initialized');
                if (action === 'history' || action === 'get_log') {
                    return await bcTools.execute('broadcast_log_management', { action: 'get_log', limit: args?.limit, messageType: args?.channel });
                }
                if (action === 'clear' || action === 'clear_log') {
                    return await bcTools.execute('broadcast_log_management', { action: 'clear_log' });
                }
                if (action === 'subscribe' || action === 'start_listening') {
                    return await bcTools.execute('broadcast_listener_management', { action: 'start_listening', messageType: args?.channel });
                }
                if (action === 'unsubscribe' || action === 'stop_listening') {
                    return await bcTools.execute('broadcast_listener_management', { action: 'stop_listening', messageType: args?.channel });
                }
                if (action === 'listeners' || action === 'get_active_listeners') {
                    return await bcTools.execute('broadcast_listener_management', { action: 'get_active_listeners' });
                }
                if (action === 'emit') {
                    return await bcTools.emitBroadcast(args?.channel, args?.data);
                }
                return this.unknownAction('broadcast_manage', action);
            }

            case 'nexus_manage':
            case 'nexus_get_tree_graph': {
                const nexusTools = this.tools['nexus'];
                if (!nexusTools) throw new Error('Nexus tools not initialized');

                if (action === 'batch_query') {
                    return await nexusTools.handleBatchQuery(args);
                }

                if (!isNexusAvailable()) {
                    return {
                        success: false,
                        error: 'pts-nexus extension is not installed or is disabled in the project.'
                    };
                }
                if (toolName === 'nexus_get_tree_graph') {
                    return await nexusTools.execute('nexus_get_tree_graph', args);
                }
                return await nexusTools.execute('nexus_manage', args);
            }

            case 'browser_manage': {
                if (!isChromiumAvailable()) {
                    return {
                        success: false,
                        error: 'Playwright Chromium is not installed. Run "npx playwright install chromium" in your terminal to enable browser testing tools.',
                        instruction: 'Please install Playwright Chromium via "npx playwright install chromium" to use automated game testing.'
                    };
                }
                const browserTools = this.tools['browser'];
                if (!browserTools) throw new Error('Browser tools not initialized');
                return await browserTools.execute('browser_manage', args);
            }

            case 'ecs_manage': {
                if (!isEcsAvailable()) {
                    return {
                        success: false,
                        error: 'pts-ecs extension is not installed or is disabled in the current project.'
                    };
                }
                const ecsTools = this.tools['ecs'];
                if (!ecsTools) throw new Error('ECS tools not initialized');
                return await ecsTools.execute('ecs_manage', args);
            }

            case 'pts_asset_manage': {
                if (!isPtsAssetAvailable()) {
                    return {
                        success: false,
                        error: 'pts-asset extension is not installed or is disabled in the current project.'
                    };
                }
                const ptsAssetTools = this.tools['ptsAsset'];
                if (!ptsAssetTools) throw new Error('pTS Asset tools not initialized');
                return await ptsAssetTools.execute('pts_asset_manage', args);
            }

            default:
                throw new Error(`Unknown intent tool: ${toolName}`);
        }
    }

    private async dispatchLegacyTool(toolName: string, args: any): Promise<ToolResponse> {
        const opts = args?.options || args || {};

        // Cocos-CLI MCP and Editor UI Tool Aliases
        if (toolName === 'editor-capture-screenshot' || toolName === 'editor_capture_screenshot') {
            return await this.dispatchIntent('scene_view_control', { action: 'screenshot', target: opts.target || 'scene', maxWidth: opts.maxWidth });
        }
        if (toolName === 'editor-query-selection' || toolName === 'editor_query_selection') {
            return await this.dispatchIntent('scene_view_control', { action: 'selection_query' });
        }
        if (toolName === 'editor-set-selection' || toolName === 'editor_set_selection') {
            return await this.dispatchIntent('scene_view_control', { action: 'selection_set', ...opts });
        }
        if (toolName === 'scripts-check-typescript' || toolName === 'scripts_check_typescript') {
            return await this.dispatchIntent('project_manage', { action: 'check_typescript', ...opts });
        }
        if (toolName === 'preview-query-state' || toolName === 'preview_query_state') {
            return await this.dispatchIntent('project_manage', { action: 'preview_state' });
        }
        if (toolName === 'preview-start' || toolName === 'preview_start') {
            return await this.dispatchIntent('project_manage', { action: 'preview_start', mode: opts.mode || 'gameView' });
        }
        if (toolName === 'preview-stop' || toolName === 'preview_stop') {
            return await this.dispatchIntent('project_manage', { action: 'preview_stop' });
        }
        if (toolName === 'preview-pause' || toolName === 'preview_pause') {
            return await this.dispatchIntent('project_manage', { action: 'preview_pause' });
        }
        if (toolName === 'preview-resume' || toolName === 'preview_resume') {
            return await this.dispatchIntent('project_manage', { action: 'preview_resume' });
        }
        if (toolName === 'scene-invoke-component-method' || toolName === 'invoke_component_method') {
            return await this.dispatchIntent('component_manage', {
                action: 'invoke_method',
                componentPath: opts.componentPath,
                method: opts.method,
                args: opts.args
            });
        }
        if (toolName === 'scene-simulate-button-click' || toolName === 'simulate_button_click') {
            return await this.dispatchIntent('component_manage', { action: 'simulate_click', nodePath: opts.nodePath || opts.nodeUuid });
        }
        if (toolName === 'scene-emit-node-event' || toolName === 'emit_node_event') {
            return await this.dispatchIntent('node_manage', {
                action: 'emit_event',
                nodePath: opts.nodePath || opts.nodeUuid,
                eventName: opts.eventName,
                payload: opts.payload
            });
        }
        if (toolName === 'scene-find-nodes' || toolName === 'find_nodes') {
            return await this.dispatchIntent('node_manage', { action: 'find_nodes', options: opts });
        }
        if (toolName === 'scene-query-node-tree' || toolName === 'node_tree') {
            return await this.dispatchIntent('node_manage', { action: 'node_tree', options: opts });
        }
        if (toolName === 'scene-regenerate-polygon-2d-points' || toolName === 'regenerate_polygon_2d') {
            return await this.dispatchIntent('component_manage', { action: 'regenerate_polygon_2d', ref: opts.path || opts.nodePath || opts.nodeUuid, record: opts.record });
        }
        if (toolName.startsWith('particle-') || toolName.startsWith('particle_')) {
            const cmd = toolName.replace(/^particle[-_]/, '');
            if (cmd === 'query-play-info' || cmd === 'query_play_info') {
                return await this.dispatchIntent('component_manage', { action: 'particle_control', command: 'query', ...opts });
            }
            if (cmd === 'set-play-speed' || cmd === 'set_play_speed') {
                return await this.dispatchIntent('component_manage', { action: 'particle_control', command: 'set_speed', speed: opts.speed, ...opts });
            }
            return await this.dispatchIntent('component_manage', { action: 'particle_control', command: cmd, ...opts });
        }
        if (toolName === 'assets-material-query-all-effects') {
            return await this.dispatchIntent('asset_manage', { action: 'query_effects' });
        }
        if (toolName === 'assets-material-query-effect') {
            return await this.dispatchIntent('asset_manage', { action: 'query_effect', effectNameOrUuid: opts.effectNameOrUuid || opts.name || opts.uuid });
        }
        if (toolName === 'assets-material-query') {
            return await this.dispatchIntent('asset_manage', { action: 'query_material', target: opts.uuidOrUrlOrPath || opts.url || opts.uuid });
        }
        if (toolName === 'assets-material-save') {
            return await this.dispatchIntent('asset_manage', { action: 'save_material', target: opts.uuidOrUrlOrPath || opts.url || opts.uuid, patch: opts.patch });
        }
        if (toolName === 'assets-query-serialized-data') {
            return await this.dispatchIntent('asset_manage', { action: 'query_serialized_data', target: opts.uuidOrUrlOrPath || opts.url || opts.uuid });
        }
        if (toolName === 'assets-save-serialized-data') {
            return await this.dispatchIntent('asset_manage', { action: 'save_serialized_data', target: opts.uuidOrUrlOrPath || opts.url || opts.uuid, patch: opts.patch });
        }
        if (toolName === 'scene-query-current') {
            return await this.dispatchIntent('scene_manage', { action: 'get_current' });
        }
        if (toolName === 'scene-open') {
            return await this.dispatchIntent('scene_manage', { action: 'open', scenePath: opts.path || opts.scenePath });
        }
        if (toolName === 'scene-save') {
            return await this.dispatchIntent('scene_manage', { action: 'save' });
        }
        if (toolName === 'scene-close') {
            return await this.dispatchIntent('scene_manage', { action: 'close' });
        }
        if (toolName === 'scene-create') {
            return await this.dispatchIntent('scene_manage', { action: 'create', sceneName: opts.name });
        }
        if (toolName === 'scene-query-node') {
            return await this.dispatchIntent('node_manage', { action: 'query', nodeUuid: opts.nodeId || opts.uuid });
        }
        if (toolName === 'scene-create-node-by-type') {
            return await this.dispatchIntent('node_manage', { action: 'create', name: opts.name, parentUuid: opts.parentNodeId });
        }
        if (toolName === 'scene-delete-node') {
            return await this.dispatchIntent('node_manage', { action: 'delete', nodeUuid: opts.nodeId || opts.uuid });
        }
        if (toolName === 'scene-add-component') {
            return await this.dispatchIntent('component_manage', { action: 'add', nodeUuid: opts.nodeId || opts.uuid, componentType: opts.componentType });
        }
        if (toolName === 'scene-delete-component') {
            return await this.dispatchIntent('component_manage', { action: 'remove', nodeUuid: opts.nodeId || opts.uuid, componentType: opts.componentType });
        }
        if (toolName === 'assets-query-asset-info') {
            return await this.dispatchIntent('asset_manage', { action: 'resolve', assetPath: opts.url || opts.uuid });
        }
        if (toolName === 'assets-refresh') {
            return await this.dispatchIntent('asset_manage', { action: 'refresh' });
        }

        // Direct tool aliases
        if (toolName === 'nexus_get_tree_graph' || toolName === 'get_tree_graph' || toolName === 'query_tree') {
            return await this.dispatchIntent('nexus_manage', { action: 'get_tree_graph', ...args });
        }
        if (toolName === 'nexus_scan_network' || toolName === 'scan_network') {
            return await this.dispatchIntent('nexus_manage', { action: 'scan_network', ...args });
        }
        if (toolName === 'nexus_query_event' || toolName === 'query_event') {
            return await this.dispatchIntent('nexus_manage', { action: 'query_event', ...args });
        }
        if (toolName === 'nexus_generate_html' || toolName === 'generate_html') {
            return await this.dispatchIntent('nexus_manage', { action: 'generate_html', ...args });
        }
        if (toolName === 'batch_execute' || toolName === 'editor_batch_execute') {
            return await this.dispatchIntent('batch_execute', args);
        }
        if (toolName === 'animgraph_manage' || toolName === 'animation_editor') {
            return await this.dispatchIntent('anim_manage', args);
        }
        if (toolName === 'spine_setup') {
            return await this.dispatchIntent('spine_manage', { action: 'setup_rig', ...args });
        }
        if (toolName === 'compile_status' || toolName === 'editor_compile_status') {
            return await this.dispatchIntent('project_manage', { action: 'compile_watch', ...args });
        }
        if (toolName === 'inspect_scene' || toolName === 'scene_inspect_scene') {
            return await this.dispatchIntent('scene_manage', { action: 'inspect', ...args });
        }
        if (toolName === 'get_mcp_guide' || toolName === 'mcp_doc_query' || toolName === 'check_agents_doc' || toolName === 'sync_agents_doc') {
            return await this.dispatchIntent('knowledge_query', { action: toolName === 'mcp_doc_query' ? 'get_mcp_guide' : toolName, ...args });
        }
        if (toolName === 'check_scene' || toolName === 'check_assets' || toolName === 'check_viewport' ||
            toolName === 'check_physics' || toolName === 'validation_check_physics' ||
            toolName === 'capture_snapshot' || toolName === 'diff_snapshot' || toolName === 'list_snapshots' ||
            toolName === 'restore_snapshot' || toolName === 'validate_json_params') {
            return await this.dispatchIntent('validation_manage', { action: toolName === 'validate_json_params' ? 'validate_json' : toolName, ...args });
        }
        if (toolName === 'prefab_diff' || toolName === 'diff_prefab' || toolName === 'diff_prefabs') {
            return await this.dispatchIntent('prefab_manage', { action: 'diff', ...args });
        }
        if (toolName === 'inspect_headless' || toolName === 'prefab_inspect_headless' || toolName === 'scene_inspect_headless') {
            const isScene = String(args?.targetFile || args?.scenePath).endsWith('.scene');
            return await this.dispatchIntent(isScene ? 'scene_manage' : 'prefab_manage', { action: 'inspect_headless', ...args });
        }
        if (toolName === 'batch_edit_headless' || toolName === 'prefab_batch_edit_headless' || toolName === 'edit_headless' || toolName === 'scene_edit_headless') {
            const isScene = String(args?.targetFile || args?.scenePath).endsWith('.scene');
            return await this.dispatchIntent(isScene ? 'scene_manage' : 'prefab_manage', { action: 'edit_headless', ...args });
        }
        if (toolName === 'batch_query' || toolName === 'nexus_batch_query') {
            return await this.dispatchIntent('nexus_manage', { action: 'batch_query', ...args });
        }
        if (toolName === 'trace_references' || toolName === 'asset_trace_references' || toolName === 'repair_broken_references' || toolName === 'asset_repair_broken_references') {
            return await this.dispatchIntent('asset_manage', { action: toolName.includes('repair') ? 'repair_broken_references' : 'trace_references', ...args });
        }
        if (toolName === 'profiler_snapshot' || toolName === 'debug_profiler_snapshot') {
            return await this.dispatchIntent('debug_manage', { action: 'profiler_snapshot', ...args });
        }
        if (toolName.startsWith('browser_') || toolName === 'browser_tap' || toolName === 'browser_swipe' ||
            toolName === 'browser_tap_node' || toolName === 'browser_swipe_nodes' || toolName === 'browser_load_scene' ||
            toolName === 'browser_eval' || toolName === 'browser_screenshot') {
            const subAction = toolName.replace(/^browser_/, '');
            const action = ['status', 'launch', 'navigate', 'tap', 'swipe', 'tap_node', 'swipe_nodes', 'load_scene', 'eval', 'screenshot', 'get_logs', 'close'].includes(subAction) ? subAction : args?.action || 'status';
            return await this.dispatchIntent('browser_manage', { action, ...args });
        }

        // 1. Direct match from registered tool definitions map (O(1))
        const directToolSet = this.toolMap.get(toolName);
        if (directToolSet && typeof directToolSet.execute === 'function') {
            try {
                return await directToolSet.execute(toolName, args);
            } catch (err: any) {
                if (err && err.message && (err.message.includes('Unknown') || err.message.includes('unknown')) && toolName.includes('_')) {
                    const method = toolName.split('_').slice(1).join('_');
                    try {
                        return await directToolSet.execute(method, args);
                    } catch {}
                }
                throw err;
            }
        }

        // 2. Gameplay driver alias matching (tap <-> game_tap, eval <-> game_eval, etc.)
        const gameTools = this.tools['game'];
        if (gameTools && typeof gameTools.execute === 'function') {
            const gameToolNames = new Set([
                'tap', 'swipe', 'tap_node', 'screenshot', 'query_state', 'eval',
                'game_tap', 'game_swipe', 'game_tap_node', 'game_screenshot', 'game_query_state', 'game_eval'
            ]);
            if (gameToolNames.has(toolName)) {
                return await gameTools.execute(toolName, args);
            }
        }

        // 3. Category prefix mapping fallback
        const parts = toolName.split('_');
        const prefix = parts[0];
        const method = parts.slice(1).join('_');

        const categoryMap: Record<string, string> = {
            scene: 'scene',
            node: 'node',
            component: 'component',
            prefab: 'prefab',
            project: 'project',
            debug: 'debug',
            preferences: 'preferences',
            server: 'server',
            broadcast: 'broadcast',
            sceneView: 'sceneView',
            scene_view: 'sceneView',
            referenceImage: 'referenceImage',
            reference_image: 'referenceImage',
            asset: 'assetAdvanced',
            assetAdvanced: 'assetAdvanced',
            validation: 'validation',
            game: 'game',
            animgraph: 'animgraph',
            animation: 'animation',
            batch: 'batch',
            knowledge: 'knowledge',
            ui: 'uiBuilder',
            uiBuilder: 'uiBuilder',
            nexus: 'nexus',
            browser: 'browser',
            ecs: 'ecs'
        };

        const targetCat = categoryMap[prefix] || prefix;
        const targetToolSet = this.tools[targetCat];

        if (targetToolSet && typeof targetToolSet.execute === 'function') {
            try {
                return await targetToolSet.execute(toolName, args);
            } catch (err: any) {
                if (err && err.message && (err.message.includes('Unknown') || err.message.includes('unknown'))) {
                    try {
                        return await targetToolSet.execute(method, args);
                    } catch {}
                } else {
                    throw err;
                }
            }
        }

        // 4. Defensive search across all registered tools
        for (const [catName, toolSet] of Object.entries(this.tools)) {
            if (typeof toolSet?.execute === 'function') {
                try {
                    return await toolSet.execute(toolName, args);
                } catch (err: any) {
                    if (err && err.message && (err.message.includes('Unknown') || err.message.includes('unknown'))) {
                        try {
                            return await toolSet.execute(method, args);
                        } catch {}
                    }
                }
            }
        }

        throw new Error(`Tool "${toolName}" not found in Unified Intent or Legacy registries`);
    }
}

