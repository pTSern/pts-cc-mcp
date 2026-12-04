import * as crypto from 'crypto';
import { walkNodeTree } from '../utils/dump-utils';
import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import { fixCommonJsonIssues } from '../utils/json-utils';
import { readSettings } from '../settings';
import { PrefabAstParser } from '../utils/prefab-ast-parser';
import { ScriptMetaRegistry } from '../utils/uuid-utils';

declare const Editor: any;

export interface SceneSnapshot {
    id: string;
    tag: string;
    timestamp: number;
    nodeCount: number;
    /** Nodes whose active / position / rotation / scale / UITransform size were read with `query-node`. */
    transformNodeCount: number;
    /** True when the scene had more nodes than `maxNodes`; the remaining nodes are tracked by hierarchy only. */
    truncated: boolean;
    maxNodes: number;
    hash: string;
    nodes: Record<string, any>;
}

/** Per-node state read from a `scene` -> `query-node` dump. */
interface NodeTransformState {
    active: boolean;
    position: { x: number; y: number; z: number };
    /** Euler angles in degrees (the dump's `rotation` field is the node's eulerAngles). */
    rotation: { x: number; y: number; z: number };
    scale: { x: number; y: number; z: number };
    /** cc.UITransform contentSize, null when the node has no UITransform. */
    size: { width: number; height: number } | null;
    /** cc.UITransform anchorPoint, null when the node has no UITransform. */
    anchor: { x: number; y: number } | null;
}

/** Default cap on `query-node` round trips for the audits (check_scene / check_viewport). */
const DEFAULT_AUDIT_MAX_NODES = 500;
/** Default cap on `query-node` round trips for capture_snapshot / diff_snapshot. */
const DEFAULT_SNAPSHOT_MAX_NODES = 1000;
const HARD_MAX_NODES = 5000;

export class ValidationTools implements ToolExecutor {
    private snapshots: Map<string, SceneSnapshot> = new Map();
    private latestSnapshotId: string | null = null;

    private resolveMaxNodes(raw: any, fallback: number): number {
        const n = Math.floor(Number(raw));
        if (!Number.isFinite(n) || n <= 0) return fallback;
        return Math.min(n, HARD_MAX_NODES);
    }

    /** Plain value of a dump field: node and component properties of a `query-node` dump are `{ value }` wrappers. */
    private dumpValue(field: any): any {
        return field && typeof field === 'object' && 'value' in field ? field.value : field;
    }

    private round3(value: any): number {
        const n = Number(value);
        return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
    }

    private vec3Of(field: any, fallback: number): { x: number; y: number; z: number } {
        const v = this.dumpValue(field);
        if (!v || typeof v !== 'object') return { x: fallback, y: fallback, z: fallback };
        return {
            x: this.round3(v.x ?? fallback),
            y: this.round3(v.y ?? fallback),
            z: this.round3(v.z ?? fallback)
        };
    }

    /** Component class names of a node-tree entry (`components: [{ type, value: componentUuid }]`). */
    private treeComponentTypes(node: any): string[] {
        return Array.isArray(node?.components)
            ? node.components.map((c: any) => String(c?.type || c?.name || ''))
            : [];
    }

    /** Depth-first list of the node tree returned by `scene` -> `query-node-tree`. */
    private flattenTree(tree: any): Array<{ node: any; parentUuid: string | null }> {
        const out: Array<{ node: any; parentUuid: string | null }> = [];
        const walk = (node: any, parentUuid: string | null) => {
            if (!node || typeof node !== 'object') return;
            out.push({ node, parentUuid });
            if (Array.isArray(node.children)) {
                for (const child of node.children) walk(child, node.uuid);
            }
        };
        walk(tree, null);
        return out;
    }

    /**
     * Runs `scene` -> `query-node` for the given nodes, a few at a time.
     * The node tree has no position / size, so these dumps are the only source for them.
     */
    private async queryNodeDumps(uuids: string[]): Promise<{ dumps: Map<string, any>; failed: Array<{ uuid: string; error: string }> }> {
        const dumps = new Map<string, any>();
        const failed: Array<{ uuid: string; error: string }> = [];
        const batchSize = 16;
        for (let i = 0; i < uuids.length; i += batchSize) {
            const batch = uuids.slice(i, i + batchSize);
            await Promise.all(batch.map(async (uuid) => {
                try {
                    const dump = await Editor.Message.request('scene', 'query-node', uuid);
                    if (dump && typeof dump === 'object') {
                        dumps.set(uuid, dump);
                    } else {
                        failed.push({ uuid, error: 'query-node returned no dump' });
                    }
                } catch (err: any) {
                    failed.push({ uuid, error: err?.message || String(err) });
                }
            }));
        }
        return { dumps, failed };
    }

    /** Reads active / transform / UITransform size from a `query-node` dump. */
    private readTransformState(dump: any, fallbackActive: boolean): NodeTransformState {
        const activeValue = this.dumpValue(dump?.active);
        let size: { width: number; height: number } | null = null;
        let anchor: { x: number; y: number } | null = null;
        const comps: any[] = Array.isArray(dump?.__comps__) ? dump.__comps__ : [];
        const uiTransform = comps.find(c => c && c.type === 'cc.UITransform');
        if (uiTransform) {
            const contentSize = this.dumpValue(uiTransform.value?.contentSize);
            if (contentSize && typeof contentSize === 'object') {
                size = { width: this.round3(contentSize.width), height: this.round3(contentSize.height) };
            }
            const anchorPoint = this.dumpValue(uiTransform.value?.anchorPoint);
            if (anchorPoint && typeof anchorPoint === 'object') {
                anchor = { x: this.round3(anchorPoint.x), y: this.round3(anchorPoint.y) };
            }
        }
        return {
            active: typeof activeValue === 'boolean' ? activeValue : fallbackActive,
            position: this.vec3Of(dump?.position, 0),
            rotation: this.vec3Of(dump?.rotation, 0),
            scale: this.vec3Of(dump?.scale, 1),
            size,
            anchor
        };
    }

    /**
     * Current scene as snapshot records.
     * Name, parent and component types come from the node tree; active / position / rotation / scale /
     * UITransform size come from `query-node` dumps, read for at most `maxNodes` nodes. With a `baseline`
     * the dumps go first to the nodes the baseline holds a transform for, then to nodes that are new.
     */
    private async readSceneState(maxNodes: number, baseline?: Record<string, any>): Promise<{
        nodes: Record<string, any>;
        nodeCount: number;
        transformNodeCount: number;
        wantedTransforms: number;
        truncated: boolean;
        failed: Array<{ uuid: string; error: string }>;
    } | null> {
        const tree: any = await Editor.Message.request('scene', 'query-node-tree');
        if (!tree) return null;

        const entries = this.flattenTree(tree);
        const nodes: Record<string, any> = {};
        for (const { node, parentUuid } of entries) {
            nodes[node.uuid] = {
                uuid: node.uuid,
                name: node.name,
                active: node.active !== false,
                parent: parentUuid,
                components: this.treeComponentTypes(node),
                transform: null
            };
        }

        // The scene root is not a cc.Node: its dump has no position / rotation / scale
        const dumpable = entries.filter(e => !e.node.isScene).map(e => e.node.uuid as string);
        let wanted: string[];
        if (baseline) {
            const known = dumpable.filter(uuid => baseline[uuid] && baseline[uuid].transform);
            const added = dumpable.filter(uuid => !baseline[uuid]);
            wanted = known.concat(added);
        } else {
            wanted = dumpable;
        }
        const selected = wanted.slice(0, maxNodes);
        const { dumps, failed } = await this.queryNodeDumps(selected);

        for (const [uuid, dump] of dumps) {
            const record = nodes[uuid];
            if (!record) continue;
            const state = this.readTransformState(dump, record.active);
            record.active = state.active;
            record.transform = {
                position: state.position,
                rotation: state.rotation,
                scale: state.scale,
                size: state.size,
                anchor: state.anchor
            };
        }

        return {
            nodes,
            nodeCount: entries.length,
            transformNodeCount: dumps.size,
            wantedTransforms: wanted.length,
            truncated: wanted.length > selected.length,
            failed
        };
    }

    getTools(): ToolDefinition[] {
        return [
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
                                'capture_snapshot', 'diff_snapshot', 'list_snapshots', 'restore_snapshot'
                            ],
                            description: 'Validation action opcode: "check_physics" = audit colliders, contact listeners, and body types | "check_scene" = audit scene hierarchy | "check_assets" = scan broken GUID references | "check_viewport" = find UI nodes whose local position is beyond the threshold | "capture_snapshot" = record names, parents, active flags, transforms, UITransform sizes and component types as a comparison baseline | "diff_snapshot" = compare the current scene against a snapshot | "list_snapshots" = list captured snapshots | "restore_snapshot" = NOT SUPPORTED (always fails: a snapshot is a comparison baseline, the scene cannot be rebuilt from it) | "validate_json" = validate & auto-fix JSON'
                        },
                        threshold: { type: 'number', default: 3000, description: 'Out-of-bounds pixel threshold for viewport check' },
                        maxNodes: { type: 'number', description: 'Cap on the nodes read one by one from the editor (scene query-node): default 500 for check_scene / check_viewport, 1000 for capture_snapshot / diff_snapshot, maximum 5000. The result says when the cap was hit.' },
                        tag: { type: 'string', description: 'Label or tag for capture_snapshot' },
                        snapshotId: { type: 'string', description: 'Target snapshot ID for diff_snapshot' },
                        jsonString: { type: 'string', description: 'JSON string to validate/repair' },
                        target: { type: 'string', description: 'Target file or folder to audit for check_physics (default: "db://assets")' }
                    },
                    required: ['action']
                }
            },
            {
                name: 'check_scene',
                description: 'SCENE DIAGNOSTICS: Audit scene node hierarchy for missing UITransforms, duplicate names, zero-size containers, and Layout/Widget conflicts.',
                inputSchema: {
                    type: 'object',
                    properties: {}
                }
            },
            {
                name: 'check_assets',
                description: 'ASSET INTEGRITY: Scan project asset database and active scene components for corrupt files and broken GUID references.',
                inputSchema: {
                    type: 'object',
                    properties: {}
                }
            },
            {
                name: 'check_viewport',
                description: 'VIEWPORT AUDIT: Find nodes with a cc.UITransform whose local position (relative to the parent) is beyond the threshold on X or Y. Positions are read node by node from the editor, up to maxNodes.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        threshold: { type: 'number', default: 3000, description: 'Pixel threshold distance from the parent origin' },
                        maxNodes: { type: 'number', default: 500, description: 'Cap on the nodes read from the editor (maximum 5000)' }
                    }
                }
            },
            {
                name: 'capture_snapshot',
                description: 'CAPTURE SCENE SNAPSHOT: Record a comparison baseline of the active scene: per node its name, parent, active flag, position / rotation / scale, UITransform size and component types. Other component properties are not recorded.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        tag: { type: 'string', description: 'Descriptive label for this snapshot' },
                        maxNodes: { type: 'number', default: 1000, description: 'Cap on the nodes whose transform is read from the editor (maximum 5000); nodes beyond it are tracked by hierarchy only' }
                    }
                }
            },
            {
                name: 'diff_snapshot',
                description: 'SCENE DIFF: Compare the current scene against a captured snapshot and output a structured Markdown diff of added, removed and modified nodes (name, parent, active, position, rotation, scale, UITransform size, component types).',
                inputSchema: {
                    type: 'object',
                    properties: {
                        snapshotId: { type: 'string', description: 'Snapshot ID to compare against (defaults to most recent)' }
                    }
                }
            },
            {
                name: 'list_snapshots',
                description: 'LIST SNAPSHOTS: View all in-memory scene state snapshots captured during this session.',
                inputSchema: {
                    type: 'object',
                    properties: {}
                }
            },
            {
                name: 'restore_snapshot',
                description: 'RESTORE SNAPSHOT: NOT SUPPORTED. Always returns an error: a snapshot is a comparison baseline for diff_snapshot, the scene cannot be rebuilt from it.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        snapshotId: { type: 'string', description: 'Target snapshot ID' }
                    }
                }
            },
            {
                name: 'validate_json_params',
                description: 'JSON PARAMETER VALIDATION: Validate and auto-fix JSON strings before sending to other tools.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        jsonString: { type: 'string', description: 'JSON string to validate and repair' },
                        expectedSchema: { type: 'object', description: 'Expected JSON schema' }
                    },
                    required: ['jsonString']
                }
            },
            {
                name: 'safe_string_value',
                description: 'STRING SAFETY: Convert text into JSON-safe format by escaping special characters.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        value: { type: 'string', description: 'Text to make JSON-safe' }
                    },
                    required: ['value']
                }
            },
            {
                name: 'format_mcp_request',
                description: 'MCP REQUEST FORMATTING: Generate properly formatted MCP tool call request with correct JSON structure.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        toolName: { type: 'string', description: 'Target MCP tool name' },
                        arguments: { type: 'object', description: 'Tool parameters object' }
                    },
                    required: ['toolName', 'arguments']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'validation_manage':
                return await this.handleValidationManage(args);
            case 'validate_json_params':
                return await this.validateJsonParams(args?.jsonString, args?.expectedSchema);
            case 'safe_string_value':
                return await this.createSafeStringValue(args?.value);
            case 'format_mcp_request':
                return await this.formatMcpRequest(args?.toolName, args?.arguments);
            case 'check_scene':
                return await this.checkScene(args);
            case 'check_assets':
                return await this.checkAssets(args);
            case 'check_viewport':
                return await this.checkViewport(args);
            case 'capture_snapshot':
                return await this.captureSnapshot(args);
            case 'diff_snapshot':
                return await this.diffSnapshot(args);
            case 'list_snapshots':
                return this.listSnapshots();
            case 'restore_snapshot':
                return await this.restoreSnapshot(args);
            case 'check_physics':
            case 'validation_check_physics':
                return await this.checkPhysics(args);
            default:
                return {
                    success: false,
                    error: `Unknown validation tool: ${toolName}. Available: validation_manage, check_scene, check_assets, check_viewport, check_physics, capture_snapshot, diff_snapshot, list_snapshots, restore_snapshot, validate_json_params`
                };
        }
    }

    public async handleValidationManage(args: any): Promise<ToolResponse> {
        const action = args?.action || 'check_scene';
        switch (action) {
            case 'check_physics':
                return await this.checkPhysics(args);
            case 'check_scene':
                return await this.checkScene(args);
            case 'check_assets':
                return await this.checkAssets(args);
            case 'check_viewport':
                return await this.checkViewport(args);
            case 'capture_snapshot':
                return await this.captureSnapshot(args);
            case 'diff_snapshot':
                return await this.diffSnapshot(args);
            case 'list_snapshots':
                return this.listSnapshots();
            case 'restore_snapshot':
                return await this.restoreSnapshot(args);
            case 'validate_json':
                return await this.validateJsonParams(args?.jsonString, args?.expectedSchema);
            default:
                return {
                    success: false,
                    error: `Unknown validation action: ${action}. Valid actions: ["check_physics", "check_scene", "check_assets", "check_viewport", "capture_snapshot", "diff_snapshot", "list_snapshots", "restore_snapshot", "validate_json"]`
                };
        }
    }

    public async checkScene(args?: any): Promise<ToolResponse> {
        try {
            if (typeof Editor === 'undefined' || !Editor.Message) {
                return { success: false, error: 'Editor environment unavailable' };
            }
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (!tree) {
                return { success: false, error: 'No active scene tree found' };
            }

            const issues: Array<{ type: 'error' | 'warning'; message: string; nodeName: string; nodeUuid: string; recommendation?: string }> = [];
            const seenSiblingNames = new Map<string, Set<string>>();
            // Nodes whose UITransform size has to be read with `query-node` (the node tree does not carry it)
            const zeroSizeCandidates: Array<{ name: string; uuid: string }> = [];

            const walk = (node: any, parentUuid: string, parentHasLayout: boolean = false, parentLayoutType?: string) => {
                // 1. Check duplicate sibling names
                if (!seenSiblingNames.has(parentUuid)) {
                    seenSiblingNames.set(parentUuid, new Set());
                }
                const siblings = seenSiblingNames.get(parentUuid)!;
                if (siblings.has(node.name)) {
                    issues.push({
                        type: 'warning',
                        message: `Duplicate sibling node name: "${node.name}"`,
                        nodeName: node.name,
                        nodeUuid: node.uuid,
                        recommendation: 'Give sibling nodes unique names to ensure safe query-by-path and script lookups.'
                    });
                } else {
                    siblings.add(node.name);
                }

                let hasUITransform = false;
                let hasUIRenderer = false;
                let currentHasLayout = false;
                let currentLayoutType = 'NONE';
                let hasWidget = false;

                if (Array.isArray(node.components)) {
                    for (const comp of node.components) {
                        const compType = comp.type || comp.name || '';
                        if (compType.includes('UITransform')) {
                            hasUITransform = true;
                        }
                        if (compType.includes('Sprite') || compType.includes('Label') || compType.includes('Button') || compType.includes('RichText') || compType.includes('Mask') || compType.includes('Graphics')) {
                            hasUIRenderer = true;
                        }
                        if (compType.includes('Layout')) {
                            currentHasLayout = true;
                            currentLayoutType = comp.value?.type || 'LAYOUT';
                        }
                        if (compType.includes('Widget')) {
                            hasWidget = true;
                        }
                    }

                    // 2. Missing UITransform on UI node
                    if (hasUIRenderer && !hasUITransform) {
                        issues.push({
                            type: 'error',
                            message: `Node has 2D UI render component but missing cc.UITransform`,
                            nodeName: node.name,
                            nodeUuid: node.uuid,
                            recommendation: 'Add cc.UITransform component. All 2D UI elements require UITransform in Cocos 3.8.'
                        });
                    }

                    // 3. Zero size container with visible render component: the size is read after the walk
                    if (hasUIRenderer && hasUITransform && node.active !== false) {
                        zeroSizeCandidates.push({ name: node.name, uuid: node.uuid });
                    }

                    // 4. Conflicting Widget on Layout child
                    if (parentHasLayout && hasWidget) {
                        issues.push({
                            type: 'warning',
                            message: `Child node has cc.Widget inside parent with cc.Layout (${parentLayoutType})`,
                            nodeName: node.name,
                            nodeUuid: node.uuid,
                            recommendation: 'Avoid horizontal/vertical Widget alignment on children managed by parent cc.Layout to prevent layout oscillation.'
                        });
                    }
                }

                if (Array.isArray(node.children)) {
                    for (const child of node.children) {
                        walk(child, node.uuid, currentHasLayout, currentLayoutType);
                    }
                }
            };

            walk(tree, 'root');

            // 3 (continued). contentSize comes from `query-node` dumps, capped to keep the round trips bounded
            const maxNodes = this.resolveMaxNodes(args?.maxNodes, DEFAULT_AUDIT_MAX_NODES);
            const sizeChecked = zeroSizeCandidates.slice(0, maxNodes);
            const { dumps, failed } = await this.queryNodeDumps(sizeChecked.map(c => c.uuid));
            for (const candidate of sizeChecked) {
                const dump = dumps.get(candidate.uuid);
                if (!dump) continue;
                const state = this.readTransformState(dump, true);
                if (state.active && state.size && state.size.width === 0 && state.size.height === 0) {
                    issues.push({
                        type: 'warning',
                        message: `Node has visible UI renderer but UITransform contentSize is 0x0`,
                        nodeName: candidate.name,
                        nodeUuid: candidate.uuid,
                        recommendation: 'Set positive contentSize width and height on UITransform.'
                    });
                }
            }

            const notes: string[] = [];
            if (zeroSizeCandidates.length > sizeChecked.length) {
                notes.push(`Zero-size check: only the first ${sizeChecked.length} of ${zeroSizeCandidates.length} UI renderer nodes were read (maxNodes=${maxNodes}); pass a larger maxNodes to check the rest.`);
            }
            if (failed.length > 0) {
                notes.push(`Zero-size check: ${failed.length} node(s) could not be read with query-node and were not checked (first error: ${failed[0].error}).`);
            }

            const response: ToolResponse = {
                success: true,
                message: issues.length === 0 ? '✅ Scene validation passed with 0 issues' : `⚠️ Found ${issues.length} issue(s)`,
                data: {
                    totalIssues: issues.length,
                    errorCount: issues.filter(i => i.type === 'error').length,
                    warningCount: issues.filter(i => i.type === 'warning').length,
                    zeroSizeCheck: {
                        candidates: zeroSizeCandidates.length,
                        checked: dumps.size,
                        truncated: zeroSizeCandidates.length > sizeChecked.length,
                        maxNodes,
                        failedNodes: failed
                    },
                    issues
                }
            };
            if (notes.length > 0) response.warning = notes.join(' ');
            return response;
        } catch (err: any) {
            return { success: false, error: `Scene validation failed: ${err.message}` };
        }
    }

    public async checkAssets(args?: any): Promise<ToolResponse> {
        try {
            if (typeof Editor === 'undefined' || !Editor.Message) {
                return { success: false, error: 'Editor environment unavailable' };
            }
            const assets: any[] = await Editor.Message.request('asset-db', 'query-assets', {});
            const issues: any[] = [];
            const validUuids = new Set<string>();

            if (Array.isArray(assets)) {
                for (const asset of assets) {
                    if (asset.uuid) {
                        validUuids.add(asset.uuid);
                    } else {
                        issues.push({ type: 'error', message: 'Asset missing UUID in asset-db', asset: asset.url });
                    }
                    if (asset.invalid) {
                        issues.push({ type: 'error', message: 'Corrupt or unparseable asset', asset: asset.url, uuid: asset.uuid });
                    }
                }
            }

            // The open scene: the editor itself knows which nodes point at an asset or a script that is gone
            // (the node tree does not carry property values, so they cannot be scanned from it).
            let sceneNodesChecked = false;
            try {
                const missing: any = await Editor.Message.request('scene', 'query-nodes-miss-assets');
                if (Array.isArray(missing)) {
                    sceneNodesChecked = true;
                    const tree: any = missing.length > 0 ? await Editor.Message.request('scene', 'query-node-tree') : null;
                    const pathOf = new Map<string, string>();
                    walkNodeTree(tree, (node, nodePath) => pathOf.set(node.uuid, nodePath));
                    for (const nodeUuid of missing) {
                        issues.push({
                            type: 'error',
                            message: 'A component of this node references an asset or a script that no longer exists',
                            nodeUuid,
                            nodePath: pathOf.get(nodeUuid) || null
                        });
                    }
                }
            } catch {
                sceneNodesChecked = false;
            }

            return {
                success: true,
                message: issues.length === 0 ? `✅ Asset integrity check passed (${assets ? assets.length : 0} assets verified)` : `⚠️ Found ${issues.length} asset issue(s)`,
                data: {
                    scannedAssets: assets ? assets.length : 0,
                    sceneNodesChecked,
                    issuesCount: issues.length,
                    issues
                },
                ...(sceneNodesChecked ? {} : { warning: 'The open scene could not be checked for missing references (no scene process answered); only the asset database was checked.' })
            };
        } catch (err: any) {
            return { success: false, error: `Asset validation failed: ${err.message}` };
        }
    }

    public async checkViewport(args?: any): Promise<ToolResponse> {
        try {
            if (typeof Editor === 'undefined' || !Editor.Message) {
                return { success: false, error: 'Editor environment unavailable' };
            }
            const tree: any = await Editor.Message.request('scene', 'query-node-tree');
            if (!tree) return { success: false, error: 'No active scene' };

            const outOfBounds: any[] = [];
            const requestedThreshold = Number(args?.threshold);
            const threshold = Number.isFinite(requestedThreshold) && requestedThreshold > 0 ? requestedThreshold : 3000;
            const maxNodes = this.resolveMaxNodes(args?.maxNodes, DEFAULT_AUDIT_MAX_NODES);

            // `query-node-tree` carries no position, so each position comes from `query-node`.
            // Only nodes with a cc.UITransform are read, up to maxNodes, to bound the editor round trips.
            const allNodes = this.flattenTree(tree).filter(e => !e.node.isScene);
            const candidates = allNodes.filter(e => this.treeComponentTypes(e.node).includes('cc.UITransform'));
            const selected = candidates.slice(0, maxNodes);
            const { dumps, failed } = await this.queryNodeDumps(selected.map(e => e.node.uuid));
            if (selected.length > 0 && dumps.size === 0) {
                return {
                    success: false,
                    error: `Viewport check could not read any node position: query-node failed for all ${selected.length} node(s) (first error: ${failed[0]?.error || 'unknown'})`
                };
            }

            for (const { node } of selected) {
                const dump = dumps.get(node.uuid);
                if (!dump) continue;
                const pos = this.vec3Of(dump.position, 0);
                if (Math.abs(pos.x) > threshold || Math.abs(pos.y) > threshold) {
                    outOfBounds.push({
                        name: node.name,
                        uuid: node.uuid,
                        path: node.path,
                        position: pos,
                        warning: `Local position exceeds threshold (+/- ${threshold}px)`
                    });
                }
            }

            const truncated = candidates.length > selected.length;
            const notes: string[] = [];
            if (truncated) {
                notes.push(`Only the first ${selected.length} of ${candidates.length} nodes with cc.UITransform were checked (maxNodes=${maxNodes}); pass a larger maxNodes to check the rest.`);
            }
            if (failed.length > 0) {
                notes.push(`${failed.length} node(s) could not be read with query-node and were not checked (first error: ${failed[0].error}).`);
            }

            const response: ToolResponse = {
                success: true,
                message: `${outOfBounds.length} of ${dumps.size} checked node(s) have a local position beyond +/- ${threshold}px`,
                data: {
                    threshold,
                    positionSpace: 'local (relative to the parent node)',
                    totalNodes: allNodes.length,
                    uiTransformNodes: candidates.length,
                    checkedNodes: dumps.size,
                    notCheckedWithoutUITransform: allNodes.length - candidates.length,
                    truncated,
                    maxNodes,
                    failedNodes: failed,
                    outOfBoundsCount: outOfBounds.length,
                    nodes: outOfBounds
                }
            };
            if (notes.length > 0) response.warning = notes.join(' ');
            return response;
        } catch (err: any) {
            return { success: false, error: `Viewport check failed: ${err.message}` };
        }
    }

    public async captureSnapshot(args?: any): Promise<ToolResponse> {
        try {
            if (typeof Editor === 'undefined' || !Editor.Message) {
                return { success: false, error: 'Editor environment unavailable' };
            }
            // The node tree gives name / parent / component types; active, position, rotation, scale and
            // UITransform size are read from `query-node` dumps (the tree does not contain them).
            const maxNodes = this.resolveMaxNodes(args?.maxNodes, DEFAULT_SNAPSHOT_MAX_NODES);
            const state = await this.readSceneState(maxNodes);
            if (!state) {
                return { success: false, error: 'No active scene tree to capture' };
            }
            if (state.wantedTransforms > 0 && state.transformNodeCount === 0) {
                return {
                    success: false,
                    error: `Snapshot not captured: query-node failed for all ${Math.min(state.wantedTransforms, maxNodes)} node(s), so no transform could be recorded (first error: ${state.failed[0]?.error || 'unknown'})`
                };
            }

            const { nodes: normalizedNodes, nodeCount } = state;

            const hash = crypto.createHash('sha256').update(JSON.stringify(normalizedNodes)).digest('hex').slice(0, 12);
            const tag = args?.tag || `Snapshot_${new Date().toISOString().replace(/[:.]/g, '-')}`;
            const snapshotId = `snap_${Date.now()}_${hash}`;

            const snapshot: SceneSnapshot = {
                id: snapshotId,
                tag,
                timestamp: Date.now(),
                nodeCount,
                transformNodeCount: state.transformNodeCount,
                truncated: state.truncated,
                maxNodes,
                hash,
                nodes: normalizedNodes
            };

            this.snapshots.set(snapshotId, snapshot);
            this.latestSnapshotId = snapshotId;

            // Keep max 20 snapshots in memory
            if (this.snapshots.size > 20) {
                const oldestKey = this.snapshots.keys().next().value;
                if (oldestKey) this.snapshots.delete(oldestKey);
            }

            const notes: string[] = [];
            if (state.truncated) {
                notes.push(`Transforms were recorded for the first ${state.transformNodeCount} of ${state.wantedTransforms} nodes (maxNodes=${maxNodes}); the other nodes are tracked by name / parent / active / component types only. Pass a larger maxNodes to cover them.`);
            }
            if (state.failed.length > 0) {
                notes.push(`${state.failed.length} node(s) could not be read with query-node; they are tracked without transform (first error: ${state.failed[0].error}).`);
            }

            const response: ToolResponse = {
                success: true,
                message: `✅ Captured scene snapshot "${tag}" (${nodeCount} nodes, transforms for ${state.transformNodeCount}, hash: ${hash})`,
                data: {
                    snapshotId,
                    tag,
                    timestamp: snapshot.timestamp,
                    nodeCount,
                    transformNodeCount: state.transformNodeCount,
                    truncated: state.truncated,
                    maxNodes,
                    tracked: ['name', 'parent', 'active', 'position', 'rotation', 'scale', 'UITransform contentSize / anchorPoint', 'component types'],
                    hash
                }
            };
            if (notes.length > 0) response.warning = notes.join(' ');
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to capture snapshot: ${err.message}` };
        }
    }

    public async diffSnapshot(args?: any): Promise<ToolResponse> {
        try {
            if (typeof Editor === 'undefined' || !Editor.Message) {
                return { success: false, error: 'Editor environment unavailable' };
            }
            const targetId = args?.snapshotId || this.latestSnapshotId;
            if (!targetId || !this.snapshots.has(targetId)) {
                return {
                    success: false,
                    error: `No snapshot found with ID "${targetId}". Available snapshots: ${Array.from(this.snapshots.keys()).join(', ') || 'none'}. Call capture_snapshot first.`
                };
            }

            const baseSnapshot = this.snapshots.get(targetId)!;

            // Read the current scene the same way the snapshot was captured: transforms come from `query-node`,
            // first for the nodes the baseline holds a transform for, then for nodes that are new.
            const maxNodes = this.resolveMaxNodes(args?.maxNodes, baseSnapshot.maxNodes || DEFAULT_SNAPSHOT_MAX_NODES);
            const state = await this.readSceneState(maxNodes, baseSnapshot.nodes);
            if (!state) {
                return { success: false, error: 'No active scene tree to compare' };
            }
            if (state.wantedTransforms > 0 && state.transformNodeCount === 0) {
                return {
                    success: false,
                    error: `Snapshot diff not computed: query-node failed for all ${Math.min(state.wantedTransforms, maxNodes)} node(s), so the current transforms are unknown (first error: ${state.failed[0]?.error || 'unknown'})`
                };
            }
            const currentNodes = state.nodes;

            const added: any[] = [];
            const removed: any[] = [];
            const modified: any[] = [];
            // Nodes present on both sides whose transform is missing on one side (beyond maxNodes, or query-node failed)
            let transformNotCompared = 0;

            const fmtVec = (v: any): string => `(${v.x},${v.y},${v.z})`;
            const sameVec = (a: any, b: any): boolean => a.x === b.x && a.y === b.y && a.z === b.z;
            const fmtSize = (s: any): string => (s ? `${s.width}x${s.height}` : 'none');
            const fmtAnchor = (a: any): string => (a ? `(${a.x},${a.y})` : 'none');
            const countTypes = (types: string[]): Map<string, number> => {
                const counts = new Map<string, number>();
                for (const t of types || []) counts.set(t, (counts.get(t) || 0) + 1);
                return counts;
            };

            // Detect Added and Modified
            for (const [uuid, curr] of Object.entries(currentNodes)) {
                const base = baseSnapshot.nodes[uuid];
                if (!base) {
                    added.push({
                        uuid: curr.uuid,
                        name: curr.name,
                        parent: curr.parent,
                        position: curr.transform ? curr.transform.position : null,
                        componentCount: curr.components.length
                    });
                } else {
                    const changes: string[] = [];
                    if (curr.name !== base.name) changes.push(`Name: "${base.name}" -> "${curr.name}"`);
                    if (curr.parent !== base.parent) changes.push(`Parent: "${base.parent}" -> "${curr.parent}"`);
                    if (curr.active !== base.active) changes.push(`Active: ${base.active} -> ${curr.active}`);

                    const bt = base.transform;
                    const ct = curr.transform;
                    if (bt && ct) {
                        if (!sameVec(ct.position, bt.position)) {
                            changes.push(`Position: ${fmtVec(bt.position)} -> ${fmtVec(ct.position)}`);
                        }
                        if (!sameVec(ct.rotation, bt.rotation)) {
                            changes.push(`Rotation: ${fmtVec(bt.rotation)} -> ${fmtVec(ct.rotation)}`);
                        }
                        if (!sameVec(ct.scale, bt.scale)) {
                            changes.push(`Scale: ${fmtVec(bt.scale)} -> ${fmtVec(ct.scale)}`);
                        }
                        if (fmtSize(ct.size) !== fmtSize(bt.size)) {
                            changes.push(`Size: ${fmtSize(bt.size)} -> ${fmtSize(ct.size)}`);
                        }
                        if (fmtAnchor(ct.anchor) !== fmtAnchor(bt.anchor)) {
                            changes.push(`Anchor: ${fmtAnchor(bt.anchor)} -> ${fmtAnchor(ct.anchor)}`);
                        }
                    } else if (curr.parent !== null) {
                        // Not the scene root, and the transform is unknown on at least one side
                        transformNotCompared++;
                    }

                    // Component types are compared with their counts, so a second cc.Sprite or a removed duplicate shows up
                    const baseCounts = countTypes(base.components);
                    const currCounts = countTypes(curr.components);
                    const addedComps: string[] = [];
                    const removedComps: string[] = [];
                    for (const [type, count] of currCounts) {
                        const diff = count - (baseCounts.get(type) || 0);
                        if (diff > 0) addedComps.push(diff > 1 ? `${type} x${diff}` : type);
                    }
                    for (const [type, count] of baseCounts) {
                        const diff = count - (currCounts.get(type) || 0);
                        if (diff > 0) removedComps.push(diff > 1 ? `${type} x${diff}` : type);
                    }
                    if (addedComps.length > 0) changes.push(`Components added: ${addedComps.join(', ')}`);
                    if (removedComps.length > 0) changes.push(`Components removed: ${removedComps.join(', ')}`);

                    if (changes.length > 0) {
                        modified.push({
                            uuid: curr.uuid,
                            name: curr.name,
                            changes
                        });
                    }
                }
            }

            // Detect Removed
            for (const [uuid, base] of Object.entries(baseSnapshot.nodes)) {
                if (!currentNodes[uuid]) {
                    removed.push({
                        uuid: base.uuid,
                        name: base.name,
                        parent: base.parent
                    });
                }
            }

            // Generate Markdown report
            let md = `### 📸 Scene Snapshot Diff Report\n`;
            md += `- **Baseline Snapshot**: \`${baseSnapshot.tag}\` (ID: \`${baseSnapshot.id}\`)\n`;
            md += `- **Changes Summary**: ➕ ${added.length} added | ➖ ${removed.length} removed | 🔄 ${modified.length} modified\n\n`;

            if (added.length > 0) {
                md += `#### ➕ Added Nodes (${added.length})\n| Name | UUID | Parent | Position |\n|---|---|---|---|\n`;
                for (const a of added) {
                    const pos = a.position ? `(${a.position.x}, ${a.position.y})` : 'not read';
                    md += `| ${a.name} | \`${a.uuid}\` | \`${a.parent || 'root'}\` | ${pos} |\n`;
                }
                md += `\n`;
            }

            if (removed.length > 0) {
                md += `#### ➖ Removed Nodes (${removed.length})\n| Name | UUID | Parent |\n|---|---|---|\n`;
                for (const r of removed) {
                    md += `| ${r.name} | \`${r.uuid}\` | \`${r.parent || 'root'}\` |\n`;
                }
                md += `\n`;
            }

            if (modified.length > 0) {
                md += `#### 🔄 Modified Nodes (${modified.length})\n| Name | UUID | Changes |\n|---|---|---|\n`;
                for (const m of modified) {
                    md += `| ${m.name} | \`${m.uuid}\` | ${m.changes.join('; ')} |\n`;
                }
                md += `\n`;
            }

            const compared = ['name', 'parent', 'active', 'position', 'rotation', 'scale', 'UITransform contentSize / anchorPoint', 'component types'];

            if (added.length === 0 && removed.length === 0 && modified.length === 0) {
                md += `*No change detected in: ${compared.join(', ')}.*\n`;
            }
            md += `\n*Compared: ${compared.join(', ')}. Other component properties are not tracked by snapshots.*\n`;

            const notes: string[] = [];
            if (transformNotCompared > 0) {
                notes.push(`The transform / size of ${transformNotCompared} node(s) could not be compared (not recorded in the snapshot or not readable now: beyond maxNodes=${maxNodes}, or query-node failed); for them only name, parent, active and component types were compared.`);
            }
            if (state.failed.length > 0) {
                notes.push(`${state.failed.length} node(s) could not be read with query-node (first error: ${state.failed[0].error}).`);
            }
            if (notes.length > 0) {
                md += `\n*${notes.join(' ')}*\n`;
            }

            const response: ToolResponse = {
                success: true,
                message: `Snapshot diff: +${added.length} -${removed.length} ~${modified.length}`,
                data: {
                    snapshotId: baseSnapshot.id,
                    tag: baseSnapshot.tag,
                    addedCount: added.length,
                    removedCount: removed.length,
                    modifiedCount: modified.length,
                    compared,
                    transformNotCompared,
                    added,
                    removed,
                    modified,
                    markdownReport: md
                }
            };
            if (notes.length > 0) response.warning = notes.join(' ');
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to compute snapshot diff: ${err.message}` };
        }
    }

    public listSnapshots(): ToolResponse {
        const list = Array.from(this.snapshots.values()).map(s => ({
            id: s.id,
            tag: s.tag,
            timestamp: s.timestamp,
            date: new Date(s.timestamp).toISOString(),
            nodeCount: s.nodeCount,
            transformNodeCount: s.transformNodeCount,
            truncated: s.truncated,
            hash: s.hash,
            isLatest: s.id === this.latestSnapshotId
        }));

        return {
            success: true,
            message: `Found ${list.length} snapshot(s)`,
            data: {
                total: list.length,
                snapshots: list
            }
        };
    }

    /**
     * Restoring is not supported, and this never touches the scene.
     * A snapshot holds a comparison baseline (names, parents, active flags, transforms, UITransform sizes,
     * component types), not a serialized scene, so the scene cannot be rebuilt from it. The previous
     * implementation sent `open-scene` for the scene that is already open; the editor returns early for
     * that without loading anything (scene proxy `_open`: `this.current === uuid`), yet success was reported.
     */
    public async restoreSnapshot(args?: any): Promise<ToolResponse> {
        const targetId = args?.snapshotId || this.latestSnapshotId;
        const snapshot = targetId ? this.snapshots.get(targetId) : undefined;
        return {
            success: false,
            error: 'restore_snapshot is not supported and changed nothing: a snapshot is a comparison baseline for diff_snapshot (node names, parents, active flags, transforms, UITransform sizes and component types), not a copy of the scene, so the scene cannot be rebuilt from it. Run diff_snapshot to list what changed since the snapshot, then revert those edits with the node / component tools or undo them in the editor.',
            data: {
                supported: false,
                snapshot: snapshot
                    ? { snapshotId: snapshot.id, tag: snapshot.tag, nodeCount: snapshot.nodeCount }
                    : null,
                availableSnapshots: Array.from(this.snapshots.keys())
            }
        };
    }

    public async validateJsonParams(jsonString: string, expectedSchema?: any): Promise<ToolResponse> {
        try {
            let parsed;
            try {
                parsed = JSON.parse(jsonString);
            } catch (error: any) {
                const fixed = fixCommonJsonIssues(jsonString);
                try {
                    parsed = JSON.parse(fixed);
                } catch (secondError) {
                    return {
                        success: false,
                        error: `Cannot fix JSON: ${error.message}`,
                        data: {
                            originalJson: jsonString,
                            fixedAttempt: fixed,
                            suggestions: this.getJsonFixSuggestions(jsonString)
                        }
                    };
                }
            }

            if (expectedSchema) {
                const validation = this.validateAgainstSchema(parsed, expectedSchema);
                if (!validation.valid) {
                    return {
                        success: false,
                        error: 'Schema validation failed',
                        data: {
                            parsedJson: parsed,
                            validationErrors: validation.errors,
                            suggestions: validation.suggestions
                        }
                    };
                }
            }

            return {
                success: true,
                data: {
                    parsedJson: parsed,
                    fixedJson: JSON.stringify(parsed, null, 2),
                    isValid: true
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: error.message
            };
        }
    }

    public async createSafeStringValue(value: string): Promise<ToolResponse> {
        const safeValue = this.escapJsonString(value);
        return {
            success: true,
            data: {
                originalValue: value,
                safeValue: safeValue,
                jsonReady: JSON.stringify(safeValue),
                usage: `Use "${safeValue}" in your JSON parameters`
            }
        };
    }

    public async formatMcpRequest(toolName: string, toolArgs: any): Promise<ToolResponse> {
        try {
            const mcpRequest = {
                jsonrpc: '2.0',
                id: Date.now(),
                method: 'tools/call',
                params: {
                    name: toolName,
                    arguments: toolArgs
                }
            };

            const formattedJson = JSON.stringify(mcpRequest, null, 2);
            const compactJson = JSON.stringify(mcpRequest);

            return {
                success: true,
                data: {
                    request: mcpRequest,
                    formattedJson: formattedJson,
                    compactJson: compactJson,
                    curlCommand: this.generateCurlCommand(compactJson)
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Failed to format MCP request: ${error.message}`
            };
        }
    }

    private escapJsonString(str: string): string {
        return str
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')
            .replace(/\n/g, '\\n')
            .replace(/\r/g, '\\r')
            .replace(/\t/g, '\\t')
            .replace(/\f/g, '\\f')
            .replace(/\b/g, '\\b');
    }

    private validateAgainstSchema(data: any, schema: any): { valid: boolean; errors: string[]; suggestions: string[] } {
        const errors: string[] = [];
        const suggestions: string[] = [];

        if (schema.type) {
            const actualType = Array.isArray(data) ? 'array' : typeof data;
            if (actualType !== schema.type) {
                errors.push(`Expected type ${schema.type}, got ${actualType}`);
                suggestions.push(`Convert value to ${schema.type}`);
            }
        }

        if (schema.required && Array.isArray(schema.required)) {
            for (const field of schema.required) {
                if (!Object.prototype.hasOwnProperty.call(data, field)) {
                    errors.push(`Missing required field: ${field}`);
                    suggestions.push(`Add required field "${field}"`);
                }
            }
        }

        return {
            valid: errors.length === 0,
            errors,
            suggestions
        };
    }

    private getJsonFixSuggestions(jsonStr: string): string[] {
        const suggestions: string[] = [];
        if (jsonStr.includes('\\"')) suggestions.push('Check for improperly escaped quotes');
        if (jsonStr.includes("'")) suggestions.push('Replace single quotes with double quotes');
        if (jsonStr.includes('\n') || jsonStr.includes('\t')) suggestions.push('Escape newlines and tabs properly');
        if (jsonStr.match(/,\s*[}\]]/)) suggestions.push('Remove trailing commas');
        return suggestions;
    }

    private generateCurlCommand(jsonStr: string): string {
        const escapedJson = jsonStr.replace(/'/g, "'\"'\"'");
        const settings = readSettings();
        const port = settings.port || 3121;
        const { MCPServer } = require('../mcp-server');
        const mcp = MCPServer.getInstance ? MCPServer.getInstance() : null;
        const scopedUrl = mcp?.getStatus?.()?.scopedUrl || `http://127.0.0.1:${port}/mcp`;
        return `curl -X POST ${scopedUrl} \\
  -H "Content-Type: application/json" \\
  -d '${escapedJson}'`;
    }

    private getProjectRoot(): string {
        if (typeof Editor !== 'undefined' && Editor?.Project?.path) {
            return Editor.Project.path;
        }
        return path.resolve(__dirname, '../../../..');
    }

    /**
     * Audit colliders, contact listeners, and body types across prefabs and scenes
     */
    public async checkPhysics(args?: { folder?: string; file?: string; target?: string }): Promise<ToolResponse> {
        try {
            const projectRoot = this.getProjectRoot();
            const target = args?.file || args?.target || args?.folder || 'db://assets';

            const filesToAudit: string[] = [];
            const resolvedPath = target.startsWith('db://')
                ? path.join(projectRoot, target.replace(/^db:\/\//, ''))
                : (path.isAbsolute(target) ? target : path.join(projectRoot, target));

            if (!fs.existsSync(resolvedPath)) {
                return { success: false, error: `Target path does not exist: ${target}` };
            }

            const stat = fs.statSync(resolvedPath);
            if (stat.isFile()) {
                if (resolvedPath.endsWith('.prefab') || resolvedPath.endsWith('.scene')) {
                    filesToAudit.push(resolvedPath);
                } else {
                    return { success: false, error: `Target file is not a .prefab or .scene: ${target}` };
                }
            } else if (stat.isDirectory()) {
                const scanDir = (dir: string) => {
                    const entries = fs.readdirSync(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            scanDir(full);
                        } else if (entry.isFile() && (entry.name.endsWith('.prefab') || entry.name.endsWith('.scene'))) {
                            filesToAudit.push(full);
                        }
                    }
                };
                scanDir(resolvedPath);
            }

            if (filesToAudit.length === 0) {
                return { success: false, error: `No .prefab or .scene files found in ${target}` };
            }

            const registry = ScriptMetaRegistry.getInstance();
            let totalNodesAudited = 0;
            let totalCollidersFound = 0;
            const warnings: Array<{
                file: string;
                node: string;
                issue: string;
                severity: 'warning' | 'error' | 'info';
                message: string;
                recommendation: string;
            }> = [];

            for (const filePath of filesToAudit) {
                try {
                    const parser = await PrefabAstParser.loadFromFile(filePath);
                    const rawData = parser.getRawData();
                    const relPath = 'db://' + path.relative(projectRoot, filePath).replace(/\\/g, '/');

                    const nodeParentMap = new Map<number, number>();
                    const nodeMap = new Map<number, any>();

                    for (let i = 0; i < rawData.length; i++) {
                        const item = rawData[i];
                        if (item && item.__type__ === 'cc.Node') {
                            nodeMap.set(i, item);
                            if (Array.isArray(item._children)) {
                                for (const childRef of item._children) {
                                    if (childRef && typeof childRef.__id__ === 'number') {
                                        nodeParentMap.set(childRef.__id__, i);
                                    }
                                }
                            }
                        }
                    }

                    for (const [nodeId, node] of nodeMap.entries()) {
                        totalNodesAudited++;
                        const components = parser.getComponents(nodeId);

                        const colliderComps: any[] = [];
                        let rigidBodyComp: any = null;

                        for (const { comp, type } of components) {
                            const resolvedName = registry.resolveClassName(type);
                            const isCollider =
                                type.includes('Collider') ||
                                resolvedName.includes('Collider') ||
                                resolvedName.includes('Shape') ||
                                resolvedName.includes('Box2D.Shape');

                            const isRigidBody =
                                type === 'cc.RigidBody2D' ||
                                resolvedName.includes('RigidBody') ||
                                resolvedName === 'cc.RigidBody2D';

                            if (isCollider) {
                                colliderComps.push({ comp, type: resolvedName || type });
                            }
                            if (isRigidBody) {
                                rigidBodyComp = comp;
                            }
                        }

                        if (colliderComps.length === 0) continue;
                        totalCollidersFound += colliderComps.length;

                        // Check parents for RigidBody2D if none on this node
                        let effectiveRb = rigidBodyComp;
                        let rbNodeName = node._name;

                        if (!effectiveRb) {
                            let currParentId = nodeParentMap.get(nodeId);
                            while (currParentId !== undefined) {
                                const parentNode = nodeMap.get(currParentId);
                                if (parentNode) {
                                    const parentComps = parser.getComponents(currParentId);
                                    for (const { comp, type } of parentComps) {
                                        const resolvedName = registry.resolveClassName(type);
                                        if (type === 'cc.RigidBody2D' || resolvedName.includes('RigidBody')) {
                                            effectiveRb = comp;
                                            rbNodeName = parentNode._name;
                                            break;
                                        }
                                    }
                                }
                                if (effectiveRb) break;
                                currParentId = nodeParentMap.get(currParentId);
                            }
                        }

                        if (effectiveRb) {
                            const contactListenerEnabled =
                                effectiveRb._enabledContactListener === true ||
                                effectiveRb.enabledContactListener === true;

                            if (!contactListenerEnabled) {
                                warnings.push({
                                    file: relPath,
                                    node: node._name,
                                    issue: 'disabled_contact_listener',
                                    severity: 'warning',
                                    message: `Node "${node._name}" has ${colliderComps.length} collider(s), but RigidBody2D on "${rbNodeName}" has enabledContactListener: false. Collision callbacks (onBeginContact, onEndContact) will NOT fire.`,
                                    recommendation: `Set enabledContactListener: true on RigidBody2D (${rbNodeName}) to receive contact events.`
                                });
                            }

                            for (const { comp: c, type: colType } of colliderComps) {
                                const isSensor = c._sensor === true || c.isSensor === true || c._isSensor === true;
                                const isStaticBody = effectiveRb._type === 0 || effectiveRb.type === 0;
                                if (isSensor && isStaticBody && !contactListenerEnabled) {
                                    warnings.push({
                                        file: relPath,
                                        node: node._name,
                                        issue: 'silent_static_sensor',
                                        severity: 'warning',
                                        message: `Sensor collider (${colType}) on "${node._name}" is attached to a Static body with disabled contact listener. Trigger events will be completely silent.`,
                                        recommendation: `Enable enabledContactListener on RigidBody2D or change body type to Kinematic/Dynamic.`
                                    });
                                }
                            }
                        } else {
                            warnings.push({
                                file: relPath,
                                node: node._name,
                                issue: 'collider_without_rigidbody',
                                severity: 'info',
                                message: `Node "${node._name}" has ${colliderComps.length} collider(s) (${colliderComps.map(c => c.type).join(', ')}) but no attached RigidBody2D in hierarchy. It acts as static geometry and cannot report contact callbacks.`,
                                recommendation: `Attach a cc.RigidBody2D with enabledContactListener if dynamic movement or contact events are needed.`
                            });
                        }
                    }
                } catch (e: any) {
                    warnings.push({
                        file: path.basename(filePath),
                        node: 'file_root',
                        issue: 'parse_error',
                        severity: 'error',
                        message: `Failed to audit file: ${e?.message || e}`,
                        recommendation: 'Check file JSON integrity'
                    });
                }
            }

            return {
                success: true,
                message: `Audited physics in ${filesToAudit.length} files: scanned ${totalNodesAudited} nodes, found ${totalCollidersFound} colliders, ${warnings.length} warning(s)`,
                data: {
                    totalFilesScanned: filesToAudit.length,
                    totalNodesAudited,
                    totalCollidersFound,
                    warningsCount: warnings.length,
                    warnings
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Physics audit failed: ${error?.message || error}`
            };
        }
    }
}