import * as fs from 'fs';
import { ToolDefinition, ToolResponse, ToolExecutor, PrefabInfo } from '../types';
import { PrefabHeadlessTools } from './prefab-headless-tools';

/** A modal dialog in the editor holds a request open for ever: stop waiting for an answer after this long. */
const EDITOR_REQUEST_TIMEOUT_MS = 30000;
/** scene:apply-prefab answers only after the scene reloaded; the prefab file is written well before that. */
const APPLY_PREFAB_TIMEOUT_MS = 15000;
/** Time given to the editor to report the edit mode that a switch was supposed to produce. */
const MODE_SETTLE_TIMEOUT_MS = 5000;
/** Most undo steps taken when unsaved prefab edits are discarded. */
const MAX_DISCARD_UNDO_STEPS = 300;

/** Edit modes answered by `scene` → `query-scene-mode` (SceneModeType in the editor's scene extension). */
const MODE_GENERAL = 'general';
const MODE_PREFAB = 'prefab';

/** `__prefab__.prefabStateInfo.state` of a node dump (PrefabState in the editor's scene extension). */
const PREFAB_STATE_INSTANCE = 2;
const PREFAB_STATE_LOST_ASSET = 3;

class EditorTimeoutError extends Error {
    constructor(what: string, ms: number) {
        super(`The editor did not answer "${what}" within ${Math.round(ms / 1000)}s; a modal dialog may be open in the editor`);
        this.name = 'EditorTimeoutError';
    }
}

/** What the scene panel is editing: `sceneUuid` is the prefab asset UUID while `mode` is "prefab". */
interface EditState {
    mode: string;
    sceneUuid: string;
}

/** The prefab part of a node dump. */
interface PrefabLink {
    hasPrefabInfo: boolean;
    /** The node is the root of a prefab instance (it can be applied, reverted, unlinked) */
    isInstanceRoot: boolean;
    assetUuid: string;
    state: number | null;
    /** prefabStateInfo: { state, isUnwrappable, isRevertable, isApplicable, isAddedChild, isNested, assetUuid } */
    info: any;
}

export class PrefabTools implements ToolExecutor {
    private headlessTools: PrefabHeadlessTools = new PrefabHeadlessTools();
    /** The scene that was open when `enter` switched to a prefab, so `exit` can come back to it and to no other. */
    private static activeSession: {
        previousSceneUrl: string | null;
        previousSceneUuid: string | null;
        editingPrefabPath: string | null;
        editingPrefabUuid: string | null;
    } = { previousSceneUrl: null, previousSceneUuid: null, editingPrefabPath: null, editingPrefabUuid: null };

    getTools(): ToolDefinition[] {
        return [
            // 1. Browse prefabs - Query and information
            {
                name: 'prefab_browse',
                description: 'PREFAB BROWSER: Query and analyze prefab files in your project. WORKFLOW: Use "list" to discover all prefabs → "info" to get detailed prefab data → "validate" to check file integrity. Essential for prefab management and debugging. Common use: finding prefabs before instantiation.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['list', 'info', 'validate'],
                            description: 'Browse operation: "list" = get all prefabs in folder (optional folder parameter) | "info" = get detailed prefab data (requires prefabPath) | "validate" = check prefab file integrity (requires prefabPath)'
                        },
                        folder: {
                            type: 'string',
                            description: 'Search directory for prefabs (list action). Default: "db://assets" searches entire project. Examples: "db://assets/prefabs" for main prefabs, "db://assets/ui" for UI prefabs. Use specific folders for focused searches.',
                            default: 'db://assets'
                        },
                        prefabPath: {
                            type: 'string',
                            description: 'Prefab file path (REQUIRED for info/validate actions). Must be valid Cocos asset path ending in .prefab. Examples: "db://assets/prefabs/Player.prefab", "db://assets/ui/MenuPanel.prefab". Get paths from list action first.'
                        }
                    },
                    required: ['action']
                }
            },

            // 2. Prefab lifecycle - Create, duplicate, delete
            {
                name: 'prefab_lifecycle',
                description: 'PREFAB LIFECYCLE: Create prefabs from existing nodes or delete prefab files. WORKFLOW: For create → select source node → specify name and save path → creates reusable prefab. For delete → specify prefab path → removes file permanently. Use with caution for delete operations.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['create', 'delete'],
                            description: 'Lifecycle operation: "create" = convert scene node into reusable prefab (requires nodeUuid+prefabName+savePath) | "delete" = permanently remove prefab file (requires prefabPath - WARNING: irreversible)'
                        },
                        nodeUuid: {
                            type: 'string',
                            description: 'Source node UUID for prefab creation (REQUIRED for create action). Use node_query to find target node UUID first. The node and all its children will be converted into a prefab. Format: "12345678-abcd-1234-5678-123456789abc"'
                        },
                        prefabName: {
                            type: 'string',
                            description: 'New prefab name (REQUIRED for create action). Choose descriptive names without .prefab extension. Examples: "PlayerCharacter", "UIButton", "EnemyTank". System adds .prefab extension automatically.'
                        },
                        savePath: {
                            type: 'string',
                            description: 'Destination path for new prefab (REQUIRED for create action). Must include .prefab extension. Examples: "db://assets/prefabs/Player.prefab", "db://assets/ui/CustomButton.prefab". Fails when an asset already exists there unless overwrite is true.'
                        },
                        overwrite: {
                            type: 'boolean',
                            default: false,
                            description: 'create action only: replace the content of an existing prefab at savePath (its UUID is kept). The source node is then NOT turned into an instance of that prefab.'
                        },
                        prefabPath: {
                            type: 'string',
                            description: 'Prefab file to delete (REQUIRED for delete action). WARNING: This permanently removes the prefab file. Examples: "db://assets/prefabs/OldPlayer.prefab". Use prefab_browse list to find exact paths first.'
                        }
                    },
                    required: ['action']
                }
            },

            // 3. Scene prefab instances - Instantiate, unlink, apply, revert
            {
                name: 'prefab_instance',
                description: 'PREFAB INSTANCES: Manage prefab instances in the scene. WORKFLOW: "instantiate" to create instances → modify as needed → "apply" to save changes back to prefab OR "unlink" to break connection OR "revert" to restore original. Critical for prefab-based development.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['instantiate', 'unlink', 'apply', 'revert'],
                            description: 'Instance operation: "instantiate" = create prefab instance in scene (requires prefabPath, optional parentUuid) | "unlink" = break prefab connection, make independent (requires nodeUuid) | "apply" = save instance changes to prefab (requires nodeUuid) | "revert" = restore to prefab state (requires nodeUuid)'
                        },
                        prefabPath: {
                            type: 'string',
                            description: 'Prefab file path (REQUIRED for instantiate action). Must be valid .prefab file. Examples: "db://assets/prefabs/Player.prefab", "db://assets/ui/MenuPanel.prefab". Use prefab_browse to find available prefabs.'
                        },
                        parentUuid: {
                            type: 'string',
                            description: 'Parent node UUID for new instance (instantiate action). Optional: without it the instance is created at the root of the open scene (the prefab root in prefab edit mode). A UUID that is not in the open scene is an error. Format: "12345678-abcd-1234-5678-123456789abc"'
                        },
                        removeNested: {
                            type: 'boolean',
                            default: false,
                            description: 'unlink action only: also unlink the prefab instances nested inside the node.'
                        },
                        position: {
                            type: 'object',
                            properties: { x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' } },
                            description: 'Starting position for new instance (instantiate action). Sets initial transform after creation. Example: {"x": 100, "y": 200, "z": 0}. Optional - defaults to prefab\'s original position if omitted.'
                        },
                        nodeUuid: {
                            type: 'string',
                            description: 'Prefab instance node UUID (REQUIRED for unlink/apply/revert actions). Must be a node that was created from a prefab. Use node_query to find prefab instance nodes. Format: "12345678-abcd-1234-5678-123456789abc"'
                        }
                    },
                    required: ['action']
                }
            },

            // 4. Prefab edit mode - IMPORTANT: Complete workflow for editing prefabs
            {
                name: 'prefab_edit',
                description: 'PREFAB EDIT WORKFLOW: Edit prefab content in dedicated editing mode. CRITICAL WORKFLOW: 1) "enter" edit mode (switches to prefab scene) → 2) make modifications using other tools → 3) "save" changes → 4) "exit" back to main scene. IMPORTANT: Always save before exit to persist changes. Alternatively, use "atomic_edit" to enter, execute operations, save, and exit in a single call.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['enter', 'save', 'exit', 'test', 'atomic_edit'],
                            description: 'Edit operation: "enter" = start editing prefab in dedicated scene | "save" = persist current changes to prefab file (refused when the editor is not in prefab edit mode) | "exit" = close the prefab and return to the scene that was open before "enter" (saves first unless saveChanges is false) | "test" = create test instance | "atomic_edit" = enter, execute operations, save, and exit safely in one transaction (a failed run discards its edits)'
                        },
                        prefabPath: {
                            type: 'string',
                            description: 'Prefab file path (REQUIRED for enter/atomic_edit; for save it is checked against the prefab being edited). Examples: "db://assets/prefabs/Player.prefab".'
                        },
                        scenePath: {
                            type: 'string',
                            description: 'Scene to open on exit (optional - by default the editor returns to the scene that was open before "enter"; no other scene is ever guessed).'
                        },
                        saveChanges: {
                            type: 'boolean',
                            default: true,
                            description: 'exit action only: true = save the prefab before leaving | false = discard unsaved edits (they are undone, never left to the editor\'s modal "save?" dialog; exit is refused if that is not possible).'
                        },
                        operations: {
                            type: 'array',
                            description: 'Array of operations for atomic_edit: [{ tool: string, args: object }].',
                            items: {
                                type: 'object',
                                properties: {
                                    tool: { type: 'string' },
                                    args: { type: 'object' }
                                },
                                required: ['tool', 'args']
                            }
                        },
                        parentUuid: {
                            type: 'string',
                            description: 'Parent node for test instance (test action only). Format: "12345678-abcd-1234-5678-123456789abc"'
                        }
                    },
                    required: ['action']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'prefab_browse':
                return await this.handlePrefabBrowse(args);
            case 'prefab_lifecycle':
                return await this.handlePrefabLifecycle(args);
            case 'prefab_instance':
                return await this.handlePrefabInstance(args);
            case 'prefab_edit':
                return await this.handlePrefabEdit(args);
            case 'prefab_diff':
            case 'diff':
                return await this.headlessTools.diff(args);
            case 'prefab_inspect_headless':
            case 'inspect_headless':
                return await this.headlessTools.inspectHeadless(args);
            case 'prefab_batch_edit_headless':
            case 'batch_edit_headless':
                return await this.headlessTools.batchEditHeadless(args);
            default:
                throw new Error(`Unknown tool: ${toolName}`);
        }
    }

    public async diff(args: any): Promise<ToolResponse> {
        return await this.headlessTools.diff(args);
    }

    public async inspectHeadless(args: any): Promise<ToolResponse> {
        return await this.headlessTools.inspectHeadless(args);
    }

    public async batchEditHeadless(args: any): Promise<ToolResponse> {
        return await this.headlessTools.batchEditHeadless(args);
    }

    private async getPrefabList(folder: string = 'db://assets'): Promise<ToolResponse> {
        try {
            const pattern = folder.endsWith('/') ?
                `${folder}**/*.prefab` : `${folder}/**/*.prefab`;

            const results: any[] = await Editor.Message.request('asset-db', 'query-assets', {
                pattern: pattern
            });
            const prefabs: PrefabInfo[] = results.map(asset => ({
                name: asset.name,
                path: asset.url,
                uuid: asset.uuid,
                folder: asset.url.substring(0, asset.url.lastIndexOf('/'))
            }));
            return { success: true, data: prefabs };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    // ---- Editor access -------------------------------------------------------------------------------------

    /** `scene` messages take positional arguments (editor: builtin/scene/dist/panel/message/*.js). */
    private sceneRequest(message: string, ...args: any[]): Promise<any> {
        return (Editor.Message.request as any)('scene', message, ...args);
    }

    private assetRequest(message: string, ...args: any[]): Promise<any> {
        return (Editor.Message.request as any)('asset-db', message, ...args);
    }

    /** Give up on a request the editor does not answer, instead of blocking the tool call for ever. */
    private withTimeout<T>(request: Promise<T>, what: string, ms: number = EDITOR_REQUEST_TIMEOUT_MS): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => reject(new EditorTimeoutError(what, ms)), ms);
            request.then(
                value => { clearTimeout(timer); resolve(value); },
                error => { clearTimeout(timer); reject(error); }
            );
        });
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private errorText(error: any): string {
        return error && error.message ? error.message : String(error);
    }

    private async queryEditState(): Promise<EditState> {
        const mode = await this.sceneRequest('query-scene-mode');
        const sceneUuid = await this.sceneRequest('query-current-scene');
        return {
            mode: typeof mode === 'string' ? mode : '',
            sceneUuid: typeof sceneUuid === 'string' ? sceneUuid : ''
        };
    }

    /** Poll the edit state until `accept` is satisfied. The last state seen is returned either way. */
    private async waitForEditState(
        accept: (state: EditState) => boolean,
        timeoutMs: number = MODE_SETTLE_TIMEOUT_MS
    ): Promise<{ reached: boolean; state: EditState }> {
        const deadline = Date.now() + timeoutMs;
        let state = await this.queryEditState();
        while (!accept(state) && Date.now() < deadline) {
            await this.delay(100);
            state = await this.queryEditState();
        }
        return { reached: accept(state), state };
    }

    private async isMultiSceneMode(): Promise<boolean> {
        return (await this.sceneRequest('multi-is-multi-edit-mode')) === true;
    }

    /** Node dump, or null when the node is not in the open scene/prefab. */
    private async queryNodeDump(nodeUuid: string): Promise<any | null> {
        const dump = await this.sceneRequest('query-node', nodeUuid);
        return dump || null;
    }

    /** Read `__prefab__` of a node dump. The editor writes it only for nodes that carry prefab info. */
    private readPrefabLink(dump: any): PrefabLink {
        const prefab = dump && dump.__prefab__;
        if (!prefab) {
            return { hasPrefabInfo: false, isInstanceRoot: false, assetUuid: '', state: null, info: null };
        }
        const info = prefab.prefabStateInfo || null;
        const state = info && typeof info.state === 'number' ? info.state : null;
        return {
            hasPrefabInfo: true,
            isInstanceRoot: !!prefab.instance || state === PREFAB_STATE_INSTANCE,
            assetUuid: prefab.uuid || (info && info.assetUuid) || '',
            state,
            info
        };
    }

    /** Disk path and modification time of an asset file, or null when there is no such file. */
    private async statAssetFile(urlOrUuid: string): Promise<{ path: string; mtimeMs: number } | null> {
        const diskPath: string | null = await this.assetRequest('query-path', urlOrUuid);
        if (!diskPath || !fs.existsSync(diskPath)) {
            return null;
        }
        return { path: diskPath, mtimeMs: fs.statSync(diskPath).mtimeMs };
    }

    /** Nodes of the open scene that are instances of a prefab asset; waits a moment for the editor to register a new one. */
    private async queryInstanceNodes(assetUuid: string, waitMs: number = 2000): Promise<string[]> {
        const deadline = Date.now() + waitMs;
        for (;;) {
            const uuids = await this.sceneRequest('query-nodes-by-asset-uuid', assetUuid);
            if (Array.isArray(uuids) && uuids.length > 0) {
                return uuids;
            }
            if (Date.now() >= deadline) {
                return [];
            }
            await this.delay(150);
        }
    }

    // ---- Create --------------------------------------------------------------------------------------------

    private async createPrefab(args: any): Promise<ToolResponse> {
        try {
            // Support both prefabPath and savePath parameter names
            const pathParam: string = args.prefabPath || args.savePath;
            if (!pathParam) {
                return { success: false, error: 'Missing prefab path parameter. Please provide prefabPath or savePath.' };
            }
            if (!args.nodeUuid) {
                return { success: false, error: 'Missing nodeUuid: the node to make a prefab from.' };
            }
            const prefabName = args.prefabName || 'NewPrefab';
            const url = pathParam.endsWith('.prefab') ? pathParam : `${pathParam.replace(/\/+$/, '')}/${prefabName}.prefab`;
            if (!url.startsWith('db://')) {
                return { success: false, error: `savePath must be an asset URL such as "db://assets/prefabs/${prefabName}.prefab" (got "${pathParam}")` };
            }

            // 1. The source node must be in the open scene
            const nodeDump = await this.queryNodeDump(args.nodeUuid);
            if (!nodeDump) {
                return { success: false, error: `Node not found in the open scene: ${args.nodeUuid}` };
            }

            // 2. Never replace an existing asset unless asked to. scene:create-prefab would not do it silently either:
            //    it calls asset-db:create-asset without options, which opens a modal Overwrite/Rename/Cancel dialog.
            const existing = await this.assetRequest('query-asset-info', url);
            const onDisk = await this.statAssetFile(url);
            if (existing || onDisk) {
                if (args.overwrite !== true) {
                    return {
                        success: false,
                        error: `An asset already exists at ${url}. Nothing was changed. Pass overwrite: true to replace its content, or use another savePath.`
                    };
                }
                return await this.overwritePrefabAsset(args.nodeUuid, nodeDump, url, existing);
            }

            // 3. The folder the prefab goes into
            const folderError = await this.ensureAssetFolder(url.substring(0, url.lastIndexOf('/')));
            if (folderError) {
                return { success: false, error: folderError };
            }

            // 4. The editor's own "create prefab": create-prefab(nodeUuid, url) answers the new asset UUID
            const createdUuid = await this.withTimeout(this.sceneRequest('create-prefab', args.nodeUuid, url), 'scene:create-prefab');

            // 5. Confirm with the asset database
            const assetInfo = await this.assetRequest('query-asset-info', url);
            if (!assetInfo || !assetInfo.uuid) {
                return {
                    success: false,
                    error: `The editor did not create a prefab at ${url} (scene:create-prefab answered ${JSON.stringify(createdUuid ?? null)}). ` +
                        'It refuses the root node of the prefab being edited, a node inside a prefab instance, a node that contains a terrain ' +
                        'and circular prefab references; the editor console has the reason.'
                };
            }

            // 6. The editor replaced the source node with an instance of the new prefab: that node has a new UUID
            const instanceNodeUuids = await this.queryInstanceNodes(assetInfo.uuid);
            const instanceUuid = instanceNodeUuids.length === 1
                ? instanceNodeUuids[0]
                : (instanceNodeUuids.includes(args.nodeUuid) ? args.nodeUuid : null);
            const linked = instanceUuid !== null
                && this.readPrefabLink(await this.queryNodeDump(instanceUuid)).assetUuid === assetInfo.uuid;

            const result: ToolResponse = {
                success: true,
                message: `Prefab created at ${url}`,
                data: {
                    prefabPath: url,
                    prefabUuid: assetInfo.uuid,
                    prefabName: (url.split('/').pop() || prefabName).replace(/[.]prefab$/i, ''),
                    sourceNodeUuid: args.nodeUuid,
                    nodeUuid: linked ? instanceUuid : null,
                    instanceNodeUuids,
                    linked,
                    overwritten: false
                }
            };
            if (!linked) {
                result.warning = 'The prefab asset was created, but the node that is its instance in the open scene could not be identified.';
            } else if (instanceUuid !== args.nodeUuid) {
                result.warning = `The editor replaced node ${args.nodeUuid} with an instance of the new prefab: use data.nodeUuid from now on.`;
            }
            return result;
        } catch (error) {
            return { success: false, error: `Failed to create prefab: ${this.errorText(error)}` };
        }
    }

    /**
     * Make sure the folder of a new asset exists. Answers an error text, or null when the folder is there.
     * asset-db:create-asset opens a modal dialog when its target is already on disk, so it is only used for a
     * folder that is not.
     */
    private async ensureAssetFolder(folderUrl: string): Promise<string | null> {
        const info = await this.assetRequest('query-asset-info', folderUrl);
        if (info) {
            return info.isDirectory === false ? `${folderUrl} is not a folder` : null;
        }
        if (await this.statAssetFile(folderUrl)) {
            // On disk but unknown to the asset database: importing it is enough
            await this.assetRequest('refresh-asset', folderUrl);
        } else {
            await this.withTimeout(this.assetRequest('create-asset', folderUrl, null), 'asset-db:create-asset');
        }
        return (await this.assetRequest('query-asset-info', folderUrl)) ? null : `Could not create the folder ${folderUrl}`;
    }

    /**
     * Replace the content of an existing prefab asset with a node, keeping the asset UUID so that references to
     * the prefab stay valid. scene:create-prefab cannot do that without its modal dialog, so the editor's own
     * serializer (scene:getdata-prefab) and asset-db:create-asset with `overwrite` are used. The source node is
     * left as it is: it is not turned into an instance.
     */
    private async overwritePrefabAsset(nodeUuid: string, nodeDump: any, url: string, existing: any): Promise<ToolResponse> {
        const unchanged = 'Nothing was changed.';
        if (!existing) {
            return { success: false, error: `A file exists at ${url} but the asset database has not imported it. ${unchanged} Refresh the asset first.` };
        }
        if (existing.type !== 'cc.Prefab') {
            return { success: false, error: `${url} is a ${existing.type || 'non-prefab asset'}, not a prefab. ${unchanged}` };
        }
        const editState = await this.queryEditState();
        if (editState.mode === MODE_PREFAB && editState.sceneUuid === existing.uuid) {
            return { success: false, error: `${url} is open in prefab edit mode. ${unchanged} Exit prefab edit mode before overwriting it.` };
        }

        // The refusals scene:create-prefab makes (editor: createPrefabAssetFromNode / canBeMadeToPrefabAsset)
        const link = this.readPrefabLink(nodeDump);
        if (link.isInstanceRoot && link.assetUuid === existing.uuid) {
            return { success: false, error: `Node ${nodeUuid} is already an instance of ${url}. ${unchanged} Use the "apply" action to write its changes to the prefab.` };
        }
        const prefabRootUuid: string | undefined = nodeDump.__prefab__ && nodeDump.__prefab__.rootUuid;
        if (link.hasPrefabInfo && !link.isInstanceRoot && prefabRootUuid && prefabRootUuid !== nodeUuid && !nodeDump.mountedRoot) {
            if (this.readPrefabLink(await this.queryNodeDump(prefabRootUuid)).isInstanceRoot) {
                return { success: false, error: `Node ${nodeUuid} is part of a prefab instance; the editor does not make a prefab from such a node. ${unchanged} Unlink the instance first.` };
            }
        }
        const tree = await this.sceneRequest('query-node-tree', nodeUuid);
        if (!tree) {
            return { success: false, error: `Node not found in the open scene: ${nodeUuid}` };
        }
        const blocker = this.findOverwriteBlocker(tree, existing.uuid);
        if (blocker) {
            return { success: false, error: `${blocker} ${unchanged}` };
        }

        const prefabData = await this.sceneRequest('getdata-prefab', nodeUuid);
        if (!prefabData) {
            return { success: false, error: `The editor could not serialize node ${nodeUuid} as a prefab. ${unchanged}` };
        }

        const before = await this.statAssetFile(url);
        await this.withTimeout(
            this.assetRequest('create-asset', url, prefabData, { overwrite: true, rename: false }),
            'asset-db:create-asset'
        );
        const after = await this.statAssetFile(url);
        const assetInfo = await this.assetRequest('query-asset-info', url);
        if (!assetInfo || !after || (before !== null && after.mtimeMs === before.mtimeMs)) {
            return { success: false, error: `The asset database did not write ${url}.` };
        }

        const warnings = [
            `Node ${nodeUuid} was not turned into an instance of ${url}: instantiate the prefab if an instance is wanted.`
        ];
        if (assetInfo.uuid !== existing.uuid) {
            warnings.push(`The asset UUID changed from ${existing.uuid} to ${assetInfo.uuid}: references to the old prefab are broken.`);
        }
        return {
            success: true,
            message: `Prefab at ${url} overwritten`,
            data: {
                prefabPath: url,
                prefabUuid: assetInfo.uuid,
                sourceNodeUuid: nodeUuid,
                nodeUuid,
                linked: false,
                overwritten: true
            },
            warning: warnings.join(' ')
        };
    }

    /** Why a node (a `query-node-tree` subtree) must not be written into the prefab `targetUuid`, or null. */
    private findOverwriteBlocker(tree: any, targetUuid: string): string | null {
        const stack: any[] = [{ node: tree, isRoot: true }];
        while (stack.length > 0) {
            const { node, isRoot } = stack.pop();
            if (!node) {
                continue;
            }
            const prefab = node.prefab;
            if (!isRoot && prefab && prefab.state === PREFAB_STATE_INSTANCE && prefab.assetUuid === targetUuid) {
                return `Node "${node.name}" inside the source node is an instance of the prefab that would be overwritten (circular prefab reference).`;
            }
            if (Array.isArray(node.components) && node.components.some((comp: any) => comp && comp.type === 'cc.Terrain')) {
                return `Node "${node.name}" contains a terrain; the editor does not make a prefab from it.`;
            }
            for (const child of node.children || []) {
                stack.push({ node: child, isRoot: false });
            }
        }
        return null;
    }

    // ---- Instantiate ---------------------------------------------------------------------------------------

    private async instantiatePrefab(args: any): Promise<ToolResponse> {
        // The undo recording begun below; it is always ended or cancelled before this method returns
        let recordingId: any = null;
        const closeRecording = async (keep: boolean): Promise<void> => {
            if (!recordingId) {
                return;
            }
            const id = recordingId;
            recordingId = null;
            await this.sceneRequest(keep ? 'end-recording' : 'cancel-recording', id);
        };

        try {
            const assetInfo = await this.assetRequest('query-asset-info', args.prefabPath);
            if (!assetInfo) {
                return { success: false, error: `Prefab not found: ${args.prefabPath}` };
            }
            if (assetInfo.type !== 'cc.Prefab') {
                return { success: false, error: `${args.prefabPath} is a ${assetInfo.type || 'non-prefab asset'}, not a prefab` };
            }

            // Parent: the one asked for must exist. None means the root of the open scene, where the editor itself
            // puts a new node when nothing is selected (in prefab edit mode it maps that to the prefab root).
            const sceneTree = await this.sceneRequest('query-node-tree');
            const sceneRootUuid: string | undefined = sceneTree && sceneTree.uuid;
            if (!sceneRootUuid) {
                return { success: false, error: 'No scene is open in the editor' };
            }
            const parentUuid: string = args.parentUuid || sceneRootUuid;
            if (parentUuid !== sceneRootUuid && !(await this.queryNodeDump(parentUuid))) {
                return { success: false, error: `Parent node not found in the open scene: ${parentUuid}` };
            }

            recordingId = await this.sceneRequest('begin-recording', parentUuid);

            const created = await this.withTimeout(this.sceneRequest('create-node', {
                parent: parentUuid,
                assetUuid: assetInfo.uuid,
                name: args.name || assetInfo.name,
                // Without the type the editor strips the prefab link from the new node (createNodeFromAsset)
                type: 'cc.Prefab'
            }), 'scene:create-node');
            const nodeUuid = Array.isArray(created) ? created[0] : created;
            if (!nodeUuid || typeof nodeUuid !== 'string') {
                await closeRecording(false);
                return {
                    success: false,
                    error: `The editor did not create a node for ${args.prefabPath} (scene:create-node answered ${JSON.stringify(created ?? null)}). ` +
                        'In prefab edit mode a prefab cannot be instantiated inside itself; the editor console has the reason.'
                };
            }

            let dump = await this.queryNodeDump(nodeUuid);
            let positionWarning = '';
            if (dump && args.position) {
                const current = (dump.position && dump.position.value) || {};
                const pick = (value: any, fallback: any) => (typeof value === 'number' ? value : (typeof fallback === 'number' ? fallback : 0));
                const position = {
                    x: pick(args.position.x, current.x),
                    y: pick(args.position.y, current.y),
                    z: pick(args.position.z, current.z)
                };
                const accepted = await this.sceneRequest('set-property', {
                    uuid: nodeUuid,
                    path: 'position',
                    dump: { type: 'cc.Vec3', value: position }
                });
                dump = await this.queryNodeDump(nodeUuid);
                const now = dump && dump.position && dump.position.value;
                const applied = accepted !== false && now
                    && ['x', 'y', 'z'].every(axis => Math.abs(now[axis] - (position as any)[axis]) < 1e-4);
                if (!applied) {
                    positionWarning = 'The instance was created but its position could not be set.';
                }
            }
            await closeRecording(true);

            if (!dump) {
                return { success: false, error: `The editor answered node ${nodeUuid} for the new instance, but that node is not in the open scene.` };
            }
            if (this.readPrefabLink(dump).assetUuid !== assetInfo.uuid) {
                return {
                    success: false,
                    error: `Node ${nodeUuid} was created from ${args.prefabPath} but it is not linked to the prefab.`,
                    data: { nodeUuid, prefabPath: args.prefabPath }
                };
            }

            const result: ToolResponse = {
                success: true,
                message: 'Prefab instantiated',
                data: {
                    nodeUuid,
                    name: dump.name && dump.name.value,
                    prefabPath: args.prefabPath,
                    prefabUuid: assetInfo.uuid,
                    parentUuid: (dump.parent && dump.parent.value && dump.parent.value.uuid) || parentUuid,
                    position: dump.position && dump.position.value
                }
            };
            const actualParent = result.data.parentUuid;
            const notes: string[] = [];
            if (positionWarning) notes.push(positionWarning);
            if (actualParent && actualParent !== parentUuid) {
                // The editor puts a UI prefab under a Canvas and creates one when the parent has none
                notes.push(`The editor placed the instance under another node (${actualParent}), not directly under the requested parent: a UI prefab needs a Canvas above it.`);
            }
            if (notes.length > 0) {
                result.warning = notes.join(' ');
            }
            return result;
        } catch (error) {
            let cancelNote = '';
            try {
                await closeRecording(false);
            } catch (cancelError) {
                cancelNote = ` (the undo recording could not be cancelled: ${this.errorText(cancelError)})`;
            }
            return { success: false, error: `Prefab instantiation failed: ${this.errorText(error)}${cancelNote}` };
        }
    }

    // 1. Prefab browse handler
    private async handlePrefabBrowse(args: any): Promise<ToolResponse> {
        try {
            const { action } = args;

            switch (action) {
                case 'list':
                    return await this.getPrefabList(args.folder);
                case 'info':
                    if (!args.prefabPath) {
                        return { success: false, error: 'prefabPath required for info action' };
                    }
                    return await this.getPrefabInfo(args.prefabPath);
                case 'validate':
                    if (!args.prefabPath) {
                        return { success: false, error: 'prefabPath required for validate action' };
                    }
                    return await this.validatePrefab(args.prefabPath);
                default:
                    return { success: false, error: `Unsupported browse action: ${action}` };
            }
        } catch (error) {
            return { success: false, error: `Browse operation failed: ${error}` };
        }
    }

    // 2. Prefab lifecycle handler
    private async handlePrefabLifecycle(args: any): Promise<ToolResponse> {
        try {
            const { action } = args;

            switch (action) {
                case 'create':
                    if (!args.nodeUuid || !args.savePath) {
                        return { success: false, error: 'nodeUuid and savePath (db:// URL of the new .prefab) required for create' };
                    }
                    return await this.createPrefab({
                        nodeUuid: args.nodeUuid,
                        // only used when savePath is a folder; a savePath ending in .prefab carries the name
                        prefabName: args.prefabName || args.name,
                        savePath: args.savePath,
                        overwrite: args.overwrite
                    });
                case 'delete': {
                    if (!args.prefabPath) {
                        return { success: false, error: 'prefabPath required for delete' };
                    }
                    const assetInfo = await this.assetRequest('query-asset-info', args.prefabPath);
                    if (!assetInfo) {
                        return { success: false, error: `Prefab not found: ${args.prefabPath}` };
                    }
                    if (assetInfo.type !== 'cc.Prefab') {
                        return { success: false, error: `${args.prefabPath} is a ${assetInfo.type || 'non-prefab asset'}, not a prefab. Nothing was deleted.` };
                    }
                    await this.assetRequest('delete-asset', args.prefabPath);
                    if (await this.assetRequest('query-asset-info', args.prefabPath)) {
                        return { success: false, error: `The asset database did not delete ${args.prefabPath}` };
                    }
                    return {
                        success: true,
                        message: 'Prefab deleted',
                        data: { prefabPath: args.prefabPath, prefabUuid: assetInfo.uuid }
                    };
                }
                default:
                    return { success: false, error: `Unsupported lifecycle action: ${action}` };
            }
        } catch (error) {
            return { success: false, error: `Lifecycle operation failed: ${error}` };
        }
    }

    // 3. Prefab instance handler
    private async handlePrefabInstance(args: any): Promise<ToolResponse> {
        try {
            const { action } = args;

            switch (action) {
                case 'instantiate':
                    if (!args.prefabPath) {
                        return { success: false, error: 'prefabPath required for instantiate' };
                    }
                    return await this.instantiatePrefab({
                        prefabPath: args.prefabPath,
                        parentUuid: args.parentUuid,
                        position: args.position,
                        name: args.name
                    });
                case 'unlink':
                    if (!args.nodeUuid) {
                        return { success: false, error: 'nodeUuid required for unlink' };
                    }
                    return await this.unlinkPrefab(args.nodeUuid, args.removeNested === true);
                case 'apply':
                    if (!args.nodeUuid) {
                        return { success: false, error: 'nodeUuid required for apply' };
                    }
                    return await this.applyPrefab(args.nodeUuid);
                case 'revert':
                    if (!args.nodeUuid) {
                        return { success: false, error: 'nodeUuid required for revert' };
                    }
                    return await this.revertPrefab(args.nodeUuid);
                default:
                    return { success: false, error: `Unsupported instance action: ${action}` };
            }
        } catch (error) {
            return { success: false, error: `Instance operation failed: ${error}` };
        }
    }

    // 4. Prefab edit workflow handler
    private async handlePrefabEdit(args: any): Promise<ToolResponse> {
        try {
            const { action, prefabPath } = args;

            switch (action) {
                case 'enter':
                    return await this.enterPrefabEditMode(prefabPath);
                case 'save':
                    return await this.savePrefabDirect(prefabPath);
                case 'exit': {
                    const sceneTarget = args.scenePath || (prefabPath && prefabPath.endsWith('.scene') ? prefabPath : undefined);
                    return await this.exitPrefabEditMode({ scenePath: sceneTarget, saveChanges: args.saveChanges });
                }
                case 'atomic_edit':
                    return await this.atomicEditPrefab(args);
                case 'test':
                    return await this.testPrefabChanges(prefabPath, args.parentUuid);
                default:
                    return { success: false, error: `Unsupported edit action: ${action}` };
            }
        } catch (error) {
            return { success: false, error: `Prefab edit failed: ${error}` };
        }
    }

    private async getPrefabInfo(prefabPath: string): Promise<ToolResponse> {
        try {
            const assetInfo: any = await Editor.Message.request('asset-db', 'query-asset-info', prefabPath);
            if (!assetInfo) {
                throw new Error('Prefab not found');
            }

            const metaInfo: any = await Editor.Message.request('asset-db', 'query-asset-meta', assetInfo.uuid);
            const info: PrefabInfo = {
                name: metaInfo.name,
                uuid: metaInfo.uuid,
                path: prefabPath,
                folder: prefabPath.substring(0, prefabPath.lastIndexOf('/')),
                createTime: metaInfo.createTime,
                modifyTime: metaInfo.modifyTime,
                dependencies: metaInfo.depends || []
            };
            return { success: true, data: info };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async validatePrefab(prefabPath: string): Promise<ToolResponse> {
        try {
            // Read prefab file content
            const assetInfo: any = await Editor.Message.request('asset-db', 'query-asset-info', prefabPath);
            if (!assetInfo) {
                return {
                    success: false,
                    error: 'Prefab file does not exist'
                };
            }

            // Query disk path of prefab file
            const diskPath: string | null = await Editor.Message.request('asset-db', 'query-path', prefabPath);
            if (!diskPath) {
                return {
                    success: false,
                    error: 'Cannot get prefab disk path'
                };
            }

            try {
                const content = fs.readFileSync(diskPath, 'utf8');
                const prefabData = JSON.parse(content);
                const validationResult = this.validatePrefabFormat(prefabData);

                return {
                    success: true,
                    data: {
                        isValid: validationResult.isValid,
                        issues: validationResult.issues,
                        nodeCount: validationResult.nodeCount,
                        componentCount: validationResult.componentCount,
                        message: validationResult.isValid ? 'Prefab format is valid' : 'Prefab format has issues'
                    }
                };
            } catch (parseError) {
                return {
                    success: false,
                    error: 'Prefab file format error, failed to parse JSON'
                };
            }
        } catch (error: any) {
            return {
                success: false,
                error: `Error validating prefab: ${error.message || error}`
            };
        }
    }

    private validatePrefabFormat(prefabData: any): { isValid: boolean; issues: string[]; nodeCount: number; componentCount: number } {
        const issues: string[] = [];
        let nodeCount = 0;
        let componentCount = 0;

        // Check basic structure
        if (!Array.isArray(prefabData)) {
            issues.push('Prefab data must be an array format');
            return { isValid: false, issues, nodeCount, componentCount };
        }

        if (prefabData.length === 0) {
            issues.push('Prefab data is empty');
            return { isValid: false, issues, nodeCount, componentCount };
        }

        // Check if first element is prefab asset
        const firstElement = prefabData[0];
        if (!firstElement || firstElement.__type__ !== 'cc.Prefab') {
            issues.push('First element must be of type cc.Prefab');
        }

        // Count nodes and components
        prefabData.forEach((item: any, index: number) => {
            if (item.__type__ === 'cc.Node') {
                nodeCount++;
            } else if (item.__type__ && item.__type__.includes('cc.')) {
                componentCount++;
            }
        });

        // Check required fields
        if (nodeCount === 0) {
            issues.push('Prefab must contain at least one node');
        }

        return {
            isValid: issues.length === 0,
            issues,
            nodeCount,
            componentCount
        };
    }

    // ---- Instances: revert / unlink / apply ----------------------------------------------------------------

    /** Dump and prefab link of a node that must be the root of a prefab instance; `error` says why it is not. */
    private async queryInstanceRoot(nodeUuid: string): Promise<{ dump: any; link: PrefabLink; error?: string }> {
        const dump = await this.queryNodeDump(nodeUuid);
        const link = this.readPrefabLink(dump);
        if (!dump) {
            return { dump, link, error: `Node not found in the open scene: ${nodeUuid}` };
        }
        if (!link.isInstanceRoot) {
            return {
                dump,
                link,
                error: link.hasPrefabInfo
                    ? `Node ${nodeUuid} belongs to a prefab but is not the root of a prefab instance`
                    : `Node ${nodeUuid} is not a prefab instance`
            };
        }
        return { dump, link };
    }

    private async revertPrefab(nodeUuid: string): Promise<ToolResponse> {
        try {
            const target = await this.queryInstanceRoot(nodeUuid);
            if (target.error) {
                return { success: false, error: target.error };
            }
            if (!target.link.assetUuid) {
                return { success: false, error: `Node ${nodeUuid} has lost its prefab asset: there is nothing to revert to` };
            }

            // restore-prefab(nodeUuid) answers true only after the node was reverted and the scene reloaded
            const answer = await this.withTimeout(this.sceneRequest('restore-prefab', nodeUuid), 'scene:restore-prefab');
            if (answer !== true) {
                return {
                    success: false,
                    error: `The editor did not revert node ${nodeUuid} (scene:restore-prefab answered ${JSON.stringify(answer ?? null)})`
                };
            }

            // Ask again: a reverted instance has no added or removed children/components left
            const after = await this.queryNodeDump(nodeUuid);
            const instance = after && after.__prefab__ && after.__prefab__.instance && after.__prefab__.instance.value;
            if (!instance) {
                return {
                    success: false,
                    error: `The editor answered that node ${nodeUuid} was reverted, but it cannot be read back as a prefab instance.`
                };
            }
            const count = (list: any) => (list && Array.isArray(list.value) ? list.value.length : 0);
            const leftovers = count(instance.mountedChildren) + count(instance.mountedComponents) + count(instance.removedComponents);
            if (leftovers > 0) {
                return {
                    success: false,
                    error: `Node ${nodeUuid} still has ${leftovers} added/removed children or components after the revert.`
                };
            }
            return {
                success: true,
                message: 'Prefab instance reverted to its prefab asset',
                data: { nodeUuid, prefabUuid: target.link.assetUuid }
            };
        } catch (error) {
            return { success: false, error: `Failed to revert prefab instance: ${this.errorText(error)}` };
        }
    }

    private async unlinkPrefab(nodeUuid: string, removeNested: boolean = false): Promise<ToolResponse> {
        try {
            const before = await this.queryNodeDump(nodeUuid);
            if (!before) {
                return { success: false, error: `Node not found in the open scene: ${nodeUuid}` };
            }
            const link = this.readPrefabLink(before);
            if (!link.hasPrefabInfo) {
                return { success: false, error: `Node ${nodeUuid} is not a prefab instance: there is nothing to unlink` };
            }
            if (!link.isInstanceRoot && link.state !== PREFAB_STATE_LOST_ASSET) {
                return { success: false, error: `Node ${nodeUuid} is a child inside a prefab, not the root of a prefab instance. Unlink the instance root.` };
            }

            // unlink-prefab(nodeUuid, removeNested)
            const answer = await this.withTimeout(this.sceneRequest('unlink-prefab', nodeUuid, removeNested), 'scene:unlink-prefab');

            // Ask again. In a scene the prefab info is gone; in prefab edit mode the node stays a plain child of the
            // prefab being edited, so "no longer an instance root" is the test in both cases.
            const after = await this.queryNodeDump(nodeUuid);
            if (!after) {
                return { success: false, error: `Node ${nodeUuid} is no longer in the open scene after scene:unlink-prefab` };
            }
            const linkAfter = this.readPrefabLink(after);
            if (linkAfter.isInstanceRoot || linkAfter.state === PREFAB_STATE_LOST_ASSET) {
                return {
                    success: false,
                    error: `The editor did not unlink node ${nodeUuid} (scene:unlink-prefab answered ${JSON.stringify(answer ?? null)}): it is still a prefab instance.`
                };
            }
            return {
                success: true,
                message: 'Prefab instance unlinked: the node is now a regular node',
                data: { nodeUuid, removeNested, formerPrefabUuid: link.assetUuid || null }
            };
        } catch (error) {
            return { success: false, error: `Failed to unlink prefab instance: ${this.errorText(error)}` };
        }
    }

    private async applyPrefab(nodeUuid: string): Promise<ToolResponse> {
        try {
            const target = await this.queryInstanceRoot(nodeUuid);
            if (target.error) {
                return { success: false, error: target.error };
            }
            const prefabUuid = target.link.assetUuid;
            const assetInfo = prefabUuid ? await this.assetRequest('query-asset-info', prefabUuid) : null;
            if (!assetInfo) {
                return { success: false, error: `The prefab asset of node ${nodeUuid} is missing: there is nothing to apply to` };
            }
            const before = await this.statAssetFile(prefabUuid);
            if (!before) {
                return { success: false, error: `The prefab of node ${nodeUuid} (${assetInfo.url}) is not a file of its own, so changes cannot be applied to it.` };
            }

            // scene:apply-prefab answers false whether it worked or not (the editor's NodeOperation.applyPrefab ends
            // with "return ..., !1"), and only once the scene has been reloaded. What proves an apply is the prefab
            // file having been written again.
            let unanswered = '';
            try {
                await this.withTimeout(this.sceneRequest('apply-prefab', nodeUuid), 'scene:apply-prefab', APPLY_PREFAB_TIMEOUT_MS);
            } catch (error) {
                if (!(error instanceof EditorTimeoutError)) {
                    throw error;
                }
                unanswered = error.message;
            }

            const after = await this.statAssetFile(prefabUuid);
            if (!after || after.mtimeMs === before.mtimeMs) {
                return {
                    success: false,
                    error: `The editor did not write the prefab asset ${assetInfo.url}${unanswered ? ` (${unanswered})` : ''}. ` +
                        'The editor console has the reason.'
                };
            }
            const result: ToolResponse = {
                success: true,
                message: `Instance changes applied to ${assetInfo.url}`,
                data: { nodeUuid, prefabUuid, prefabPath: assetInfo.url }
            };
            if (unanswered) {
                result.warning = `The prefab file was written, but the scene may not have reloaded yet: ${unanswered}.`;
            }
            return result;
        } catch (error) {
            return { success: false, error: `Failed to apply prefab instance: ${this.errorText(error)}` };
        }
    }

    // ---- Prefab edit mode ----------------------------------------------------------------------------------

    /** Cleared in place: callers keep a reference to the session object. */
    private forgetSession(): void {
        const session = PrefabTools.activeSession;
        session.previousSceneUrl = null;
        session.previousSceneUuid = null;
        session.editingPrefabPath = null;
        session.editingPrefabUuid = null;
    }

    /** Open a prefab for editing. Succeeds only when the editor reports that it is editing that prefab. */
    private async enterPrefabEditMode(prefabPath: string): Promise<ToolResponse> {
        try {
            if (!prefabPath) {
                return { success: false, error: 'prefabPath is required to enter prefab edit mode' };
            }
            const assetInfo = await this.assetRequest('query-asset-info', prefabPath);
            if (!assetInfo) {
                return { success: false, error: `Prefab asset does not exist: ${prefabPath}` };
            }
            if (assetInfo.type !== 'cc.Prefab') {
                return { success: false, error: `${prefabPath} is a ${assetInfo.type || 'non-prefab asset'}, not a prefab` };
            }
            const prefabUuid: string = assetInfo.uuid;
            const session = PrefabTools.activeSession;
            const describe = (alreadyEditing: boolean): ToolResponse => ({
                success: true,
                message: alreadyEditing ? 'The editor is already editing this prefab' : 'Entered prefab edit mode',
                data: {
                    status: 'editing',
                    mode: MODE_PREFAB,
                    prefabPath: assetInfo.url || prefabPath,
                    prefabUuid,
                    alreadyEditing,
                    previousScene: session.previousSceneUrl,
                    reminder: 'After the changes call "save", then "exit" to return to the scene ("exit" also saves unless saveChanges is false).'
                }
            });

            const state = await this.queryEditState();
            if (state.mode === MODE_PREFAB && state.sceneUuid === prefabUuid) {
                if (session.editingPrefabUuid !== prefabUuid) {
                    // Opened by someone else: nothing is known about the scene behind it
                    this.forgetSession();
                }
                session.editingPrefabUuid = prefabUuid;
                session.editingPrefabPath = assetInfo.url || prefabPath;
                return describe(true);
            }

            let previousScene: { uuid: string | null; url: string | null } | null = null;
            if (state.mode === MODE_GENERAL) {
                // The scene to come back to on exit
                const sceneInfo = state.sceneUuid ? await this.assetRequest('query-asset-info', state.sceneUuid) : null;
                previousScene = { uuid: state.sceneUuid || null, url: (sceneInfo && sceneInfo.url) || null };
            } else if (state.mode === MODE_PREFAB) {
                // Another prefab is open. Without scene tabs the editor asks "save?" in a modal dialog before it
                // replaces a modified prefab.
                if (!(await this.isMultiSceneMode()) && (await this.sceneRequest('query-dirty')) === true) {
                    return {
                        success: false,
                        error: 'The editor is editing another prefab that has unsaved changes. Save it or exit it first: ' +
                            'opening a prefab now would open the editor\'s modal "save?" dialog.'
                    };
                }
            } else {
                return {
                    success: false,
                    error: `The editor is in "${state.mode || 'unknown'}" mode. Leave that mode before entering prefab edit mode.`
                };
            }

            // The editor's own way to open a prefab: open-scene with the prefab asset UUID
            await this.withTimeout(this.sceneRequest('open-scene', prefabUuid), 'scene:open-scene');
            const entered = await this.waitForEditState(s => s.mode === MODE_PREFAB && s.sceneUuid === prefabUuid);
            if (!entered.reached) {
                return {
                    success: false,
                    error: `The editor did not enter prefab edit mode for ${prefabPath} ` +
                        `(mode "${entered.state.mode || 'unknown'}", editing ${entered.state.sceneUuid || 'nothing'}). Nothing was edited.`
                };
            }

            if (previousScene) {
                session.previousSceneUuid = previousScene.uuid;
                session.previousSceneUrl = previousScene.url;
            } else if (session.editingPrefabUuid !== state.sceneUuid) {
                // The prefab that was open was not opened through this tool: the remembered scene is not behind it
                session.previousSceneUuid = null;
                session.previousSceneUrl = null;
            }
            session.editingPrefabUuid = prefabUuid;
            session.editingPrefabPath = assetInfo.url || prefabPath;
            return describe(false);
        } catch (error) {
            return { success: false, error: `Failed to enter prefab edit mode: ${this.errorText(error)}` };
        }
    }

    /**
     * Save the prefab being edited. `scene` → `save-scene` saves whatever the scene panel is editing, so it is
     * only sent when the editor is in prefab edit mode (and, when a path is given, editing that prefab).
     */
    private async savePrefabDirect(prefabPath?: string): Promise<ToolResponse> {
        try {
            const state = await this.queryEditState();
            if (state.mode !== MODE_PREFAB || !state.sceneUuid) {
                return {
                    success: false,
                    error: `Nothing was saved: the editor is not in prefab edit mode (current mode "${state.mode || 'unknown'}"). ` +
                        'Use the "enter" action first; a scene is saved with scene_manage.'
                };
            }
            const editing = await this.assetRequest('query-asset-info', state.sceneUuid);
            if (!editing) {
                // Saving a prefab that has no asset makes the editor open a "save as" file dialog
                return { success: false, error: `Nothing was saved: the prefab being edited (${state.sceneUuid}) has no asset file.` };
            }
            if (prefabPath) {
                const requested = await this.assetRequest('query-asset-info', prefabPath);
                if (!requested) {
                    return { success: false, error: `Nothing was saved: prefab asset does not exist: ${prefabPath}` };
                }
                if (requested.uuid !== state.sceneUuid) {
                    return { success: false, error: `Nothing was saved: the editor is editing ${editing.url}, not ${prefabPath}.` };
                }
            }

            const before = await this.statAssetFile(state.sceneUuid);
            await this.withTimeout(this.sceneRequest('save-scene'), 'scene:save-scene');

            // Ask again: the prefab file was written and the editor reports no unsaved change
            const after = await this.statAssetFile(state.sceneUuid);
            if (!after || (before !== null && after.mtimeMs === before.mtimeMs)) {
                return { success: false, error: `The editor did not write ${editing.url}.` };
            }
            if ((await this.sceneRequest('query-dirty')) === true) {
                return { success: false, error: `${editing.url} was written, but the editor still reports unsaved changes.` };
            }
            return {
                success: true,
                message: 'Prefab saved',
                data: { status: 'saved', prefabPath: editing.url, prefabUuid: state.sceneUuid }
            };
        } catch (error) {
            return { success: false, error: `Failed to save prefab: ${this.errorText(error)}` };
        }
    }

    /**
     * Throw away the unsaved edits of the open prefab without the editor's modal "save?" dialog.
     *
     * The editor shows that dialog when it closes a prefab whose undo manager is dirty, and the undo manager is dirty
     * while its current command is not the one that was last saved. Undoing back to that command is the only
     * non-interactive discard the editor has. If the prefab cannot be brought back that way, the steps that were
     * undone are redone, so the prefab is left as it was found.
     */
    private async discardUnsavedChanges(): Promise<{ clean: boolean; undone: number; error?: string }> {
        let undone = 0;
        let failure = '';
        try {
            let settled = false;
            for (;;) {
                if ((await this.sceneRequest('query-dirty')) !== true) {
                    if (settled) {
                        return { clean: true, undone };
                    }
                    // A recording that is still open lands on the editor's next tick: look once more after it
                    settled = true;
                    await this.delay(200);
                    continue;
                }
                settled = false;
                if (undone >= MAX_DISCARD_UNDO_STEPS) {
                    failure = `it still has unsaved changes after ${undone} undo steps`;
                    break;
                }
                await this.withTimeout(this.sceneRequest('undo'), 'scene:undo');
                undone++;
            }
        } catch (error) {
            failure = `undo failed after ${undone} step(s): ${this.errorText(error)}`;
        }

        let redone = 0;
        try {
            while (redone < undone) {
                await this.withTimeout(this.sceneRequest('redo'), 'scene:redo');
                redone++;
            }
        } catch (error) {
            failure += `; ${undone - redone} undone step(s) could not be redone: ${this.errorText(error)}`;
        }
        return { clean: false, undone: undone - redone, error: failure };
    }

    /**
     * Close the prefab being edited the way the editor's own "close" does, which brings back the scene that was
     * open before. Unsaved edits are saved first, or discarded when `saveChanges` is false; the prefab is never
     * closed while it is modified, because the editor would then block on its modal "save?" dialog.
     */
    private async exitPrefabEditMode(options: { scenePath?: string; saveChanges?: boolean } = {}): Promise<ToolResponse> {
        try {
            const state = await this.queryEditState();
            if (state.mode !== MODE_PREFAB) {
                if (state.mode !== MODE_GENERAL) {
                    return { success: false, error: `Cannot exit prefab edit mode: the editor is in "${state.mode || 'unknown'}" mode.` };
                }
                this.forgetSession();
                const notEditing: ToolResponse = {
                    success: true,
                    message: 'The editor is already in scene mode: there is no prefab to leave',
                    data: { status: 'scene', mode: state.mode, sceneUuid: state.sceneUuid, wasEditingPrefab: false }
                };
                if (options.scenePath) {
                    // Opening a scene is not part of leaving a prefab that is not open
                    const requested = await this.assetRequest('query-asset-info', options.scenePath);
                    if (!requested || requested.uuid !== state.sceneUuid) {
                        notEditing.warning = `${options.scenePath} was not opened: exit only returns from prefab edit mode. Use scene_manage to open a scene.`;
                    }
                }
                return notEditing;
            }
            const prefabUuid = state.sceneUuid;
            const prefabInfo = prefabUuid ? await this.assetRequest('query-asset-info', prefabUuid) : null;
            const prefabLabel: string = (prefabInfo && prefabInfo.url) || prefabUuid || 'the open prefab';
            const stillEditing = { status: 'editing', mode: MODE_PREFAB, prefabPath: prefabLabel, prefabUuid };

            // A scene that is asked for by name must exist before anything is changed
            let requestedScene: any = null;
            if (options.scenePath) {
                requestedScene = await this.assetRequest('query-asset-info', options.scenePath);
                if (!requestedScene || requestedScene.type !== 'cc.SceneAsset') {
                    return { success: false, error: `Target scene '${options.scenePath}' does not exist. Nothing was changed.`, data: stillEditing };
                }
            }

            // 1. Save, or discard
            const save = options.saveChanges !== false;
            let discardedUndoSteps = 0;
            if (save) {
                const saved = await this.savePrefabDirect();
                if (!saved.success) {
                    return { success: false, error: `Still in prefab edit mode. ${saved.error}`, data: stillEditing };
                }
            } else if ((await this.sceneRequest('query-dirty')) === true) {
                const discard = await this.discardUnsavedChanges();
                if (!discard.clean) {
                    return {
                        success: false,
                        error: `Still in prefab edit mode: the unsaved changes of ${prefabLabel} could not be discarded (${discard.error}). ` +
                            'The editor has no other way to discard them without its modal "save?" dialog, so the prefab was not closed. ' +
                            'Call exit with saveChanges: true, or save/discard in the editor.',
                        data: stillEditing
                    };
                }
                discardedUndoSteps = discard.undone;
            }
            if ((await this.sceneRequest('query-dirty')) === true) {
                return {
                    success: false,
                    error: `Still in prefab edit mode: ${prefabLabel} reports unsaved changes, and closing it now would open the editor's modal "save?" dialog.`,
                    data: stillEditing
                };
            }

            // 2. Close the prefab
            const closeAnswer = await this.withTimeout(this.sceneRequest('close-scene'), 'scene:close-scene');
            let after = await this.waitForEditState(s => !(s.mode === MODE_PREFAB && s.sceneUuid === prefabUuid));

            // 3. The scene to bring to the front: the one asked for by name. Without scene tabs the editor has by now
            //    returned to the scene that was open before the prefab. With scene tabs, closing a tab focuses its
            //    neighbour, so the scene remembered by "enter" is brought back. Never a guessed one.
            const multi = await this.isMultiSceneMode();
            const session = PrefabTools.activeSession;
            let wanted: any = requestedScene;
            if (!wanted && multi && session.editingPrefabUuid === prefabUuid && session.previousSceneUuid) {
                wanted = await this.assetRequest('query-asset-info', session.previousSceneUuid);
            }
            // With scene tabs the editor does not close the last open tab: it can only be left for a known scene
            const tabLeftOpen = !after.reached;
            if (tabLeftOpen && !(multi && wanted)) {
                return {
                    success: false,
                    error: `The editor did not close ${prefabLabel} (scene:close-scene answered ${JSON.stringify(closeAnswer ?? null)}).` +
                        (multi
                            ? ' With scene tabs the last open tab cannot be closed, and no previous scene is remembered: pass scenePath to say which scene to open.'
                            : ''),
                    data: stillEditing
                };
            }
            if (wanted && after.state.sceneUuid !== wanted.uuid) {
                // Without scene tabs, replacing a modified scene opens the modal "save?" dialog as well
                if (!multi && after.state.mode === MODE_GENERAL && (await this.sceneRequest('query-dirty')) === true) {
                    this.forgetSession();
                    return {
                        success: false,
                        error: `Left prefab edit mode, but ${wanted.url} was not opened: the scene the editor returned to has unsaved changes ` +
                            'and replacing it would open the editor\'s modal "save?" dialog.',
                        data: { status: 'scene', mode: after.state.mode, sceneUuid: after.state.sceneUuid, closedPrefab: prefabLabel }
                    };
                }
                await this.withTimeout(this.sceneRequest('open-scene', wanted.uuid), 'scene:open-scene');
                after = await this.waitForEditState(s => s.mode === MODE_GENERAL && s.sceneUuid === wanted.uuid);
                if (!after.reached) {
                    return {
                        success: false,
                        error: `The editor did not open ${wanted.url} (mode "${after.state.mode || 'unknown'}", editing ${after.state.sceneUuid || 'nothing'}).`,
                        data: { mode: after.state.mode, sceneUuid: after.state.sceneUuid }
                    };
                }
            }

            let warning = '';
            if (tabLeftOpen) {
                // Another tab has the focus now, so the prefab tab (which has no unsaved change) can be closed
                await this.withTimeout(this.sceneRequest('multi-close-scene', prefabUuid), 'scene:multi-close-scene');
                const tabs = await this.sceneRequest('multi-scene-query');
                if (Array.isArray(tabs) && tabs.some((tab: any) => tab && tab.uuid === prefabUuid)) {
                    warning = `${prefabLabel} is no longer being edited, but its tab is still open in the editor.`;
                }
            }

            this.forgetSession();
            const current = after.state;
            const currentInfo = current.sceneUuid ? await this.assetRequest('query-asset-info', current.sceneUuid) : null;
            const inScene = current.mode === MODE_GENERAL;
            const result: ToolResponse = {
                success: true,
                message: inScene
                    ? 'Left prefab edit mode'
                    : `Closed ${prefabLabel}; the editor moved to another open tab (mode "${current.mode}")`,
                data: {
                    status: inScene ? 'scene' : current.mode,
                    mode: current.mode,
                    sceneUuid: current.sceneUuid,
                    targetScene: (currentInfo && currentInfo.url) || null,
                    closedPrefab: prefabLabel,
                    saved: save,
                    discardedUndoSteps
                }
            };
            if (warning) {
                result.warning = warning;
            }
            return result;
        } catch (error) {
            return { success: false, error: `Failed to exit prefab edit mode: ${this.errorText(error)}` };
        }
    }

    private async atomicEditPrefab(args: any): Promise<ToolResponse> {
        const { prefabPath, operations } = args;
        if (!prefabPath) {
            return { success: false, error: 'prefabPath is required for atomic_edit' };
        }
        if (!Array.isArray(operations) || operations.length === 0) {
            return { success: false, error: 'operations array is required and must not be empty' };
        }

        try {
            // 1. Enter. Nothing runs unless the editor confirms that it is editing this prefab.
            const enterRes = await this.enterPrefabEditMode(prefabPath);
            if (!enterRes.success) {
                return { success: false, error: `No operation was run. ${enterRes.error}` };
            }
            const prefabUuid: string = enterRes.data.prefabUuid;
            if (enterRes.data.alreadyEditing && (await this.sceneRequest('query-dirty')) === true) {
                return {
                    success: false,
                    error: `No operation was run. ${prefabPath} is already open with unsaved changes, and a failed atomic_edit discards ` +
                        'every unsaved change. Save the prefab or exit it first.'
                };
            }

            const results: any[] = [];
            let failError = '';

            // 2. Execute operations
            const { MCPServer } = require('../mcp-server');
            const mcp = MCPServer.getInstance ? MCPServer.getInstance() : null;

            for (let i = 0; i < operations.length; i++) {
                const op = operations[i];
                const startTime = Date.now();
                try {
                    if (!mcp) {
                        throw new Error('MCPServer instance unavailable to dispatch operation');
                    }
                    const opResult: any = await mcp.executeToolCall(op.tool, op.args);

                    results.push({
                        index: i,
                        tool: op.tool,
                        success: opResult?.success !== false,
                        result: opResult,
                        durationMs: Date.now() - startTime
                    });

                    if (opResult?.success === false) {
                        failError = opResult.error || `Operation ${i} (${op.tool}) failed`;
                        break;
                    }
                } catch (err: any) {
                    failError = this.errorText(err);
                    results.push({
                        index: i,
                        tool: op.tool,
                        success: false,
                        error: failError,
                        durationMs: Date.now() - startTime
                    });
                    break;
                }
            }

            // 3. Save when every operation succeeded and the editor is still editing this prefab
            const state = await this.queryEditState();
            const stillEditing = state.mode === MODE_PREFAB && state.sceneUuid === prefabUuid;
            if (!failError && !stillEditing) {
                failError = `The editor is no longer editing ${prefabPath} after the operations (mode "${state.mode || 'unknown'}"): nothing was saved`;
            }
            let saved = false;
            if (!failError) {
                const saveRes = await this.savePrefabDirect(prefabPath);
                saved = saveRes.success;
                if (!saved) {
                    failError = saveRes.error || 'Saving the prefab failed';
                }
            }

            // 4. Leave. What was not saved is discarded (never left to the editor's modal "save?" dialog). If the
            //    editor moved elsewhere, that is not ours to close.
            const exitRes = stillEditing
                ? await this.exitPrefabEditMode({ scenePath: args.scenePath, saveChanges: false })
                : null;

            const result: ToolResponse = {
                success: !failError && saved,
                data: {
                    prefabPath,
                    operationsTotal: operations.length,
                    operationsExecuted: results.length,
                    results,
                    saved,
                    exited: exitRes ? exitRes.success : false,
                    targetScene: exitRes?.data?.targetScene,
                    discardedUndoSteps: exitRes?.data?.discardedUndoSteps
                }
            };
            if (failError) {
                result.error = failError;
            }
            if (exitRes && !exitRes.success) {
                result.warning = `Prefab edit mode was not left. ${exitRes.error}`;
            }
            return result;
        } catch (error) {
            return { success: false, error: `atomic_edit failed: ${this.errorText(error)}` };
        }
    }

    /** Put an instance of the prefab in the open scene so the result of an edit can be looked at. */
    private async testPrefabChanges(prefabPath: string, parentUuid?: string): Promise<ToolResponse> {
        try {
            if (!prefabPath) {
                return { success: false, error: 'prefabPath is required for test' };
            }
            const state = await this.queryEditState();
            if (state.mode !== MODE_GENERAL) {
                return {
                    success: false,
                    error: `The test instance goes into a scene, but the editor is in "${state.mode || 'unknown'}" mode. ` +
                        'Exit prefab edit mode first.'
                };
            }
            const instantiateResult = await this.instantiatePrefab({ prefabPath, parentUuid });
            if (!instantiateResult.success) {
                return { ...instantiateResult, error: `Failed to instantiate prefab: ${instantiateResult.error}` };
            }
            return {
                success: true,
                message: 'Test instance created',
                data: {
                    instanceNodeUuid: instantiateResult.data.nodeUuid,
                    parentUuid: instantiateResult.data.parentUuid,
                    prefabPath,
                    note: 'The test instance stays in the scene (unsaved): delete it when done'
                }
            };
        } catch (error) {
            return { success: false, error: `Failed to test prefab modifications: ${this.errorText(error)}` };
        }
    }
}
