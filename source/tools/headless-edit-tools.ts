import * as fs from 'fs';
import * as path from 'path';
import { ToolResponse } from '../types';
import { PrefabAstParser } from '../utils/prefab-ast-parser';
import { ScriptMetaRegistry } from '../utils/uuid-utils';
import { SCENE_SCRIPT_TARGET } from '../constants';

declare const Editor: any;

export interface HeadlessChainOp {
    action?: string;
    type?: string;
    op?: string;
    nodePath?: string;
    targetNode?: string;
    name?: string;
    parentPath?: string;
    newParentPath?: string;
    componentType?: string;
    component?: string;
    componentIndex?: number;
    property?: string;
    properties?: Record<string, any>;
    value?: any;
    valueMode?: 'self_node' | string;
    position?: { x?: number; y?: number; z?: number };
    rotation?: { x?: number; y?: number; z?: number; w?: number };
    scale?: { x?: number; y?: number; z?: number };
    size?: { width?: number; height?: number };
    anchor?: { x?: number; y?: number };
    layer?: number;
    active?: boolean;
    is2D?: boolean;
    components?: Array<{ componentType: string; properties?: Record<string, any> }>;
    fixtureTag?: string;
    tag?: string;
}

export class HeadlessEditTools {
    private static instance: HeadlessEditTools | null = null;
    private metaRegistry: ScriptMetaRegistry = ScriptMetaRegistry.getInstance();

    public static getInstance(): HeadlessEditTools {
        if (!HeadlessEditTools.instance) {
            HeadlessEditTools.instance = new HeadlessEditTools();
        }
        return HeadlessEditTools.instance;
    }

    /**
     * Turn a `db://` URL, a project-relative path or an absolute path into a file on disk.
     * Only an existing `.prefab` or `.scene` inside this project's asset folders is accepted:
     * these tools rewrite the file, so they must never be pointed at anything else.
     */
    public resolveTargetFile(assetPathOrUrl: any): { diskPath: string } | { error: string } {
        if (typeof assetPathOrUrl !== 'string' || !assetPathOrUrl.trim()) {
            return { error: 'targetFile is required (a .prefab or .scene, e.g. "db://assets/scenes/Game.scene")' };
        }
        const input = assetPathOrUrl.trim();
        const projectRoot = path.resolve(this.getProjectRoot());

        let candidate: string;
        if (input.startsWith('db://')) {
            const rel = input.slice('db://'.length);
            const [mount, ...rest] = rel.split('/');
            if (mount === 'assets') {
                candidate = path.join(projectRoot, rel);
            } else if (mount === 'internal') {
                return { error: 'db://internal is the editor\'s own read-only database and cannot be edited' };
            } else {
                // db://<extension-name>/... is that extension's assets folder
                candidate = path.join(projectRoot, 'extensions', mount, 'assets', ...rest);
            }
        } else if (path.isAbsolute(input)) {
            candidate = input;
        } else {
            candidate = path.join(projectRoot, input);
        }
        candidate = path.resolve(candidate);

        const ext = path.extname(candidate).toLowerCase();
        if (ext !== '.prefab' && ext !== '.scene') {
            return { error: `Only .prefab and .scene files can be edited headlessly, not "${path.basename(candidate)}"` };
        }
        const relative = path.relative(projectRoot, candidate);
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            return { error: `The file is outside this project: ${input}` };
        }
        const segments = relative.split(path.sep);
        const inAssets = segments[0] === 'assets' || (segments[0] === 'extensions' && segments[2] === 'assets');
        if (!inAssets || segments.some(part => part === 'node_modules' || part === 'library' || part === 'temp' || part === 'build')) {
            return { error: `Only files under assets/ (or an extension's assets/) can be edited: ${input}` };
        }
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
            return { error: `Target file not found: ${input}` };
        }
        return { diskPath: candidate };
    }

    /** Kept for callers that only read: the same rules as resolveTargetFile, '' when the file is not acceptable. */
    public resolveToDiskPath(assetPathOrUrl: string): string {
        const resolved = this.resolveTargetFile(assetPathOrUrl);
        return 'diskPath' in resolved ? resolved.diskPath : '';
    }

    public getProjectRoot(): string {
        if (typeof Editor !== 'undefined' && Editor?.Project?.path) {
            return Editor.Project.path;
        }
        return path.resolve(__dirname, '../../../..');
    }

    private toDbUrl(filePath: string): string {
        const rel = path.relative(this.getProjectRoot(), filePath).split(path.sep);
        if (rel[0] === 'extensions' && rel[2] === 'assets') {
            return `db://${rel[1]}/${rel.slice(3).join('/')}`;
        }
        return `db://${rel.join('/')}`;
    }

    public notifyAssetDb(filePath: string): void {
        try {
            if (typeof Editor !== 'undefined' && Editor?.Message?.send) {
                Editor.Message.send('asset-db', 'refresh-asset', this.toDbUrl(filePath));
            }
        } catch {
            // The editor is not reachable: it will pick the change up on its next refresh
        }
    }

    /**
     * The editor must not have this very file open with unsaved changes: its next save would silently
     * overwrite what is written here.
     */
    private async openInEditorWithChanges(filePath: string): Promise<boolean> {
        if (typeof Editor === 'undefined' || !Editor?.Message?.request) return false;
        try {
            const dirty = await Editor.Message.request('scene', 'query-dirty');
            if (!dirty) return false;
            const openUuid: any = await Editor.Message.request('scene', 'query-current-scene');
            const fileUuid: any = await Editor.Message.request('asset-db', 'query-uuid', this.toDbUrl(filePath));
            return Boolean(openUuid && fileUuid && String(openUuid) === String(fileUuid));
        } catch {
            return false;
        }
    }

    /**
     * Ask the running editor which fields each component class serializes, so property names can be checked
     * ("string" → "_string") and unknown classes refused. Without an editor nothing is registered and the
     * parser writes names as given.
     */
    private async loadClassFields(parser: PrefabAstParser, ops: HeadlessChainOp[]): Promise<void> {
        if (typeof Editor === 'undefined' || !Editor?.Message?.request) return;
        const types = new Set<string>();
        for (const op of ops) {
            const type = op?.componentType || op?.component;
            if (typeof type === 'string' && type) types.add(type);
            for (const comp of Array.isArray(op?.components) ? op.components : []) {
                if (comp && typeof comp.componentType === 'string') types.add(comp.componentType);
            }
        }
        if (types.size === 0) return;
        try {
            const names = Array.from(types);
            const resolved = names.map(name => this.metaRegistry.resolveType(name).type || name);
            const code = `const names = ${JSON.stringify(resolved)}; `
                + `return names.map(n => { const c = cc.js.getClassByName(n) || cc.js.getClassById(n); return c ? (c.__values__ || []) : null; });`;
            const answer: any = await Editor.Message.request('scene', 'execute-scene-script', {
                name: SCENE_SCRIPT_TARGET,
                method: 'evalSceneScript',
                args: [code]
            });
            if (!answer || answer.success !== true || !Array.isArray(answer.data)) return;
            names.forEach((name, index) => {
                const fields = answer.data[index];
                const value = Array.isArray(fields) ? fields.map(String) : null;
                parser.setClassFields(name, value);
                parser.setClassFields(resolved[index], value);
            });
        } catch {
            // No scene process: carry on without class information
        }
    }

    /**
     * Inspect any .scene or .prefab file offline without opening in editor canvas.
     */
    public async inspectHeadless(args: {
        targetFile?: string;
        scenePath?: string;
        prefabPath?: string;
        file?: string;
        includeComponents?: boolean;
        targetNode?: string;
    }): Promise<ToolResponse> {
        try {
            const rawTarget = args.targetFile || args.scenePath || args.prefabPath || args.file;
            if (!rawTarget) {
                return { success: false, error: 'inspect_headless requires targetFile (or scenePath/prefabPath)' };
            }

            const resolvedTarget = this.resolveTargetFile(rawTarget);
            if ('error' in resolvedTarget) {
                return { success: false, error: resolvedTarget.error };
            }
            const diskPath = resolvedTarget.diskPath;

            const parser = await PrefabAstParser.loadFromFile(diskPath);
            const root = parser.getRootNode();
            if (!root) {
                return { success: false, error: 'Failed to parse root node/scene from file' };
            }

            const includeComponents = args.includeComponents !== false;
            let hierarchy: any = null;

            if (args.targetNode) {
                const target = parser.resolveNodeChecked(args.targetNode);
                if (!target.item) {
                    return { success: false, error: target.error || `Target node "${args.targetNode}" not found in file` };
                }
                hierarchy = parser.getHierarchyTree(includeComponents, target.item.id);
            } else {
                hierarchy = parser.getHierarchyTree(includeComponents);
            }

            const allNodes = parser.getAllNodes();

            return {
                success: true,
                message: `Successfully inspected ${parser.isScene() ? 'scene' : 'prefab'} headlessly (${allNodes.length} nodes)`,
                data: {
                    file: path.basename(diskPath),
                    type: parser.isScene() ? 'scene' : 'prefab',
                    totalNodes: allNodes.length,
                    rootNode: root.name,
                    hierarchy
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Headless inspect failed: ${error?.message || error}`
            };
        }
    }

    /**
     * Find nodes matching pattern, exact name, or component type headlessly from disk AST.
     */
    public async findNodesHeadless(args: {
        targetFile?: string;
        scenePath?: string;
        prefabPath?: string;
        file?: string;
        pattern?: string;
        name?: string;
        exact?: boolean;
        component?: string;
        activeOnly?: boolean;
        limit?: number;
    }): Promise<ToolResponse> {
        try {
            const rawTarget = args.targetFile || args.scenePath || args.prefabPath || args.file;
            if (!rawTarget) {
                return { success: false, error: 'find_nodes_headless requires targetFile (or scenePath/prefabPath)' };
            }

            const resolvedTarget = this.resolveTargetFile(rawTarget);
            if ('error' in resolvedTarget) {
                return { success: false, error: resolvedTarget.error };
            }
            const diskPath = resolvedTarget.diskPath;

            const parser = await PrefabAstParser.loadFromFile(diskPath);
            const nodes = parser.findNodes({
                pattern: args.pattern,
                name: args.name,
                exact: args.exact,
                component: args.component,
                activeOnly: args.activeOnly,
                limit: args.limit
            });

            return {
                success: true,
                message: `Found ${nodes.length} nodes matching query in ${path.basename(diskPath)}`,
                data: {
                    file: path.basename(diskPath),
                    type: parser.isScene() ? 'scene' : 'prefab',
                    count: nodes.length,
                    nodes
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Headless find nodes failed: ${error?.message || error}`
            };
        }
    }

    /** Run one chain step on the in-memory file. Throws or returns `success: false` when the step cannot be done. */
    private runChainOp(parser: PrefabAstParser, op: HeadlessChainOp, action: string): { success: boolean; message: string; [extra: string]: any } {
        const nodeSelector: any = op.nodePath ?? op.targetNode;
        const needNode = (): { item: any; error?: string } => {
            if (nodeSelector === undefined || nodeSelector === null || nodeSelector === '') {
                return { item: null, error: 'nodePath is required' };
            }
            return parser.resolveNodeChecked(nodeSelector);
        };
        const describeNode = (item: any) => ({ id: item.id, name: item.name, path: item.path });

        switch (action) {
            case 'create_node':
            case 'add_node':
            case 'spawn_fixture': {
                const isFixture = action === 'spawn_fixture';
                const tag = op.fixtureTag || op.tag || '__FIXTURE__';
                const created = parser.createNode(op.parentPath, {
                    name: op.name || (isFixture ? `__fixture_${Date.now()}` : 'NewNode'),
                    position: op.position,
                    rotation: op.rotation,
                    scale: op.scale,
                    layer: op.layer,
                    active: op.active,
                    is2D: op.is2D,
                    size: op.size,
                    anchor: op.anchor
                });
                if (isFixture) {
                    // Tag node in editor extras so clear_fixtures can identify it
                    created.node.__editorExtras__ = Object.assign(created.node.__editorExtras__ || {}, { fixtureTag: tag, isFixture: true });
                }
                const added: string[] = [];
                for (const c of Array.isArray(op.components) ? op.components : []) {
                    const addRes = parser.addComponent(created.id, c.componentType, c.properties || {});
                    if (!addRes.success) return { success: false, message: addRes.message };
                    added.push(addRes.componentType || c.componentType);
                }
                return {
                    success: true,
                    message: `${isFixture ? 'Spawned fixture' : 'Created node'} "${created.path}" (id: ${created.id})${added.length ? ` with ${added.join(', ')}` : ''}`,
                    node: describeNode(created),
                    ...(isFixture ? { fixtureTag: tag } : {})
                };
            }

            case 'clear_fixtures': {
                const tag = op.fixtureTag || op.tag;
                let clearedCount = 0;
                // Deleting changes the list, so look again after every removal
                for (let guard = 0; guard < 10000; guard++) {
                    const next = parser.getAllNodes().find(n => {
                        const extras = n.node.__editorExtras__;
                        return tag ? extras?.fixtureTag === tag : (extras?.isFixture === true || n.name.startsWith('__fixture_'));
                    });
                    if (!next) break;
                    const delRes = parser.deleteNode(next.id);
                    if (!delRes.success) return { success: false, message: delRes.message };
                    clearedCount++;
                }
                return { success: true, message: `Cleared ${clearedCount} fixture node(s)${tag ? ` matching tag "${tag}"` : ''}`, clearedCount };
            }

            case 'delete_node':
            case 'remove_node': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                return parser.deleteNode(target.item.id);
            }

            case 'duplicate_node': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                const dup = parser.duplicateNode(target.item.id, { name: op.name });
                return { success: dup.success, message: dup.message, ...(dup.node ? { node: describeNode(dup.node) } : {}) };
            }

            case 'reparent_node': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                const newParent: any = op.newParentPath ?? op.parentPath;
                if (newParent === undefined || newParent === null || newParent === '') {
                    return { success: false, message: 'newParentPath is required' };
                }
                return parser.reparentNode(target.item.id, newParent);
            }

            case 'set_transform': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                return parser.setTransform(target.item.id, {
                    position: op.position,
                    rotation: op.rotation,
                    scale: op.scale,
                    size: op.size,
                    anchor: op.anchor
                });
            }

            case 'set_active': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                if (typeof op.active !== 'boolean') return { success: false, message: 'active (true or false) is required' };
                target.item.node._active = op.active;
                return { success: true, message: `Set active = ${op.active} on node "${target.item.name}"` };
            }

            case 'add_component': {
                const compType = op.componentType || op.component;
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                if (!compType) return { success: false, message: 'componentType is required' };
                return parser.addComponent(target.item.id, compType, op.properties || {});
            }

            case 'remove_component': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                const compType = op.componentType || op.component;
                if (compType) return parser.removeComponent(target.item.id, compType, op.componentIndex ?? 0);
                if (typeof op.componentIndex === 'number') return parser.removeComponent(target.item.id, op.componentIndex);
                return { success: false, message: 'componentType (or componentIndex) is required' };
            }

            case 'update_component':
            case 'update_component_property':
            case 'set_component_property': {
                const compType = op.componentType || op.component;
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                if (!compType) return { success: false, message: 'componentType is required' };
                if (op.properties && typeof op.properties === 'object' && !Array.isArray(op.properties)) {
                    return parser.updateComponentProperties(target.item.id, compType, op.properties, op.componentIndex ?? 0);
                }
                if (typeof op.property === 'string' && op.property) {
                    if (op.value === undefined && op.valueMode !== 'self_node') {
                        return { success: false, message: `value is required for property "${op.property}"` };
                    }
                    return parser.setComponentProperty(target.item.id, compType, op.property, op.value, {
                        valueMode: op.valueMode === 'self_node' ? 'self_node' : undefined,
                        componentIndex: op.componentIndex
                    });
                }
                return { success: false, message: 'properties (an object) or property + value is required' };
            }

            case 'set_node_property': {
                const target = needNode();
                if (!target.item) return { success: false, message: target.error || 'node not found' };
                if (typeof op.property !== 'string' || !op.property) return { success: false, message: 'property is required' };
                const node = target.item.node;
                const propKey = op.property in node ? op.property : (`_${op.property}` in node ? `_${op.property}` : '');
                // Structure fields are changed by their own actions; an unknown name would only be ignored by the engine
                const structural = ['_parent', '_children', '_components', '_prefab', '__type__', '_id', '__editorExtras__'];
                if (!propKey || structural.includes(propKey)) {
                    return { success: false, message: `"${op.property}" is not a node field that can be set here (try name, active, layer, mobility)` };
                }
                if (op.value === undefined) return { success: false, message: 'value is required' };
                node[propKey] = op.value;
                return { success: true, message: `Set node property "${propKey}" on "${target.item.name}"` };
            }

            default:
                return {
                    success: false,
                    message: `unknown action "${action}". Valid: create_node, delete_node, duplicate_node, reparent_node, set_transform, set_active, `
                        + 'set_node_property, add_component, remove_component, update_component, spawn_fixture, clear_fixtures'
                };
        }
    }

    /**
     * Execute a chain of headless mutations on a single .scene or .prefab file.
     * All or nothing: the file is written only when every step succeeded.
     */
    public async executeChain(args: {
        targetFile?: string;
        scenePath?: string;
        prefabPath?: string;
        file?: string;
        chain?: HeadlessChainOp[];
        operations?: HeadlessChainOp[];
        dryRun?: boolean;
    }): Promise<ToolResponse> {
        try {
            const target = this.resolveTargetFile(args.targetFile || args.scenePath || args.prefabPath || args.file);
            if ('error' in target) {
                return { success: false, error: target.error };
            }
            const diskPath = target.diskPath;

            const ops = args.chain || args.operations;
            if (!Array.isArray(ops) || ops.length === 0) {
                return { success: false, error: 'No chain operations specified (chain: [{ action, ... }])' };
            }

            const dryRun = args.dryRun === true;
            const parser = await PrefabAstParser.loadFromFile(diskPath);
            if (!parser.getRootNode()) {
                return { success: false, error: `${path.basename(diskPath)} has no root node: it is not a scene or prefab this tool can edit` };
            }
            const problemsBefore = parser.findIntegrityProblems();
            await this.loadClassFields(parser, ops);

            const changes: string[] = [];
            const results: any[] = [];
            let failedIndex = -1;

            for (let i = 0; i < ops.length; i++) {
                const op = ops[i] || {};
                const action = String(op.action || op.type || op.op || '');
                let outcome: { success: boolean; message: string; [extra: string]: any };
                try {
                    outcome = this.runChainOp(parser, op, action);
                } catch (err: any) {
                    outcome = { success: false, message: err?.message || String(err) };
                }
                const { success, message, ...extra } = outcome;
                if (success) {
                    changes.push(message);
                    results.push({ opIndex: i, action, success: true, message, ...extra });
                } else {
                    results.push({ opIndex: i, action, success: false, error: message });
                    failedIndex = i;
                    break; // later steps usually depend on this one
                }
            }

            const base = {
                file: path.basename(diskPath),
                diskPath,
                dryRun,
                totalOperations: ops.length,
                executedCount: results.length
            };

            if (failedIndex >= 0) {
                const failed = results[failedIndex];
                return {
                    success: false,
                    error: `Step ${failedIndex} (${failed.action || 'no action'}) failed: ${failed.error}. Nothing was written to ${path.basename(diskPath)}.`,
                    data: { ...base, written: false, results }
                };
            }

            // The edit must not make the file worse than it was
            const introduced = parser.findIntegrityProblems().filter(problem => !problemsBefore.includes(problem));
            if (introduced.length > 0) {
                return {
                    success: false,
                    error: `The result would be a broken file (${introduced.slice(0, 3).join('; ')}). Nothing was written.`,
                    data: { ...base, written: false, results }
                };
            }

            if (dryRun) {
                return {
                    success: true,
                    message: `[DryRun] ${changes.length} operation(s) would be applied to ${path.basename(diskPath)}; nothing was written`,
                    data: { ...base, written: false, changes, results }
                };
            }

            if (await this.openInEditorWithChanges(diskPath)) {
                return {
                    success: false,
                    error: `${path.basename(diskPath)} is open in the editor with unsaved changes. Save or revert it there first (or use the live, non-headless action); nothing was written.`,
                    data: { ...base, written: false, results }
                };
            }

            // Removing entries renumbers the file: report the ids as they are on disk
            const idMap = parser.compactIfNeeded();
            if (idMap) {
                for (const result of results) {
                    if (result.node && typeof result.node.id === 'number') {
                        result.node.id = idMap.has(result.node.id) ? idMap.get(result.node.id) : null;
                    }
                    if (typeof result.componentId === 'number') {
                        result.componentId = idMap.has(result.componentId) ? idMap.get(result.componentId) : null;
                    }
                }
            }
            await parser.save();
            this.notifyAssetDb(diskPath);

            return {
                success: true,
                message: `Applied ${changes.length} operation(s) to ${path.basename(diskPath)}`,
                data: { ...base, written: true, changes, results }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Headless chain execution failed: ${error?.message || error}`
            };
        }
    }

    /** Expand "db://assets/prefabs/*.prefab" (and `**` for any depth) to the .prefab / .scene files it names. */
    private expandFilePattern(pattern: string): { files: string[]; error?: string } {
        if (typeof pattern !== 'string' || !pattern.trim()) return { files: [], error: 'empty file pattern' };
        const input = pattern.trim().split(path.sep).join('/');
        if (!input.includes('*')) {
            const single = this.resolveTargetFile(input);
            return 'diskPath' in single ? { files: [single.diskPath] } : { files: [], error: single.error };
        }

        // The folder before the first wildcard is resolved like a file, then walked
        const firstStar = input.indexOf('*');
        const folderPart = input.slice(0, input.lastIndexOf('/', firstStar) + 1);
        const patternPart = input.slice(folderPart.length);
        const probe = this.resolveTargetFile(`${folderPart}__probe__.prefab`);
        // resolveTargetFile fails only on "not found" for a good folder; any other error means a bad location
        if ('error' in probe && !probe.error.startsWith('Target file not found')) {
            return { files: [], error: probe.error };
        }
        const projectRoot = path.resolve(this.getProjectRoot());
        let folder: string;
        if (folderPart.startsWith('db://')) {
            const rel = folderPart.slice('db://'.length).split('/').filter(Boolean);
            folder = rel[0] === 'assets' ? path.join(projectRoot, ...rel) : path.join(projectRoot, 'extensions', rel[0], 'assets', ...rel.slice(1));
        } else {
            folder = path.isAbsolute(folderPart) ? folderPart : path.join(projectRoot, folderPart);
        }
        if (!fs.existsSync(folder)) return { files: [], error: `Folder not found: ${folderPart}` };

        const escaped = patternPart.split('**/').map(part =>
            part.split('*').map(piece => piece.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
        ).join('(?:.*/)?');
        const matcher = new RegExp(`^${escaped}$`, 'i');
        const recursive = patternPart.includes('**/') || patternPart.includes('/');

        const files: string[] = [];
        const walk = (dir: string, relative: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const rel = relative ? `${relative}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    if (recursive && entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(path.join(dir, entry.name), rel);
                } else if ((entry.name.endsWith('.prefab') || entry.name.endsWith('.scene')) && matcher.test(rel)) {
                    files.push(path.join(dir, entry.name));
                }
            }
        };
        walk(folder, '');
        return { files };
    }

    /**
     * Batch edit across multiple files with glob support. Each file is all-or-nothing on its own.
     */
    public async batchEditFiles(args: {
        files: string[];
        operations: HeadlessChainOp[];
        dryRun?: boolean;
    }): Promise<ToolResponse> {
        try {
            if (!Array.isArray(args.files) || args.files.length === 0) {
                return { success: false, error: 'No files specified for batch edit' };
            }
            if (!Array.isArray(args.operations) || args.operations.length === 0) {
                return { success: false, error: 'No operations specified for batch edit' };
            }

            const matchedFiles: string[] = [];
            const patternErrors: string[] = [];
            for (const pattern of args.files) {
                const expanded = this.expandFilePattern(pattern);
                if (expanded.error) patternErrors.push(`${pattern}: ${expanded.error}`);
                for (const file of expanded.files) {
                    if (!matchedFiles.includes(file)) matchedFiles.push(file);
                }
            }
            if (patternErrors.length > 0) {
                return { success: false, error: `Nothing was edited. ${patternErrors.join('; ')}` };
            }
            if (matchedFiles.length === 0) {
                return { success: false, error: `No matching files found for: ${args.files.join(', ')}` };
            }

            const dryRun = args.dryRun === true;
            let modifiedCount = 0;
            let errorCount = 0;
            const details: Array<{ file: string; success: boolean; changes?: string[]; error?: string }> = [];

            for (const filePath of matchedFiles) {
                const res = await this.executeChain({
                    targetFile: filePath,
                    operations: args.operations,
                    dryRun
                });
                if (res.success) {
                    modifiedCount++;
                    details.push({ file: this.toDbUrl(filePath), success: true, changes: res.data?.changes || [] });
                } else {
                    errorCount++;
                    details.push({ file: this.toDbUrl(filePath), success: false, error: res.error || 'unknown error' });
                }
            }

            const verb = dryRun ? 'would be edited' : 'edited';
            return {
                success: errorCount === 0,
                ...(errorCount > 0 ? { error: `${errorCount} of ${matchedFiles.length} file(s) failed and were left untouched; ${modifiedCount} ${verb}` } : {}),
                message: `${dryRun ? '[DryRun] ' : ''}${modifiedCount} of ${matchedFiles.length} file(s) ${verb}`,
                data: {
                    dryRun,
                    totalTargeted: matchedFiles.length,
                    modifiedCount,
                    errorCount,
                    details
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Batch edit files failed: ${error?.message || error}`
            };
        }
    }
}
