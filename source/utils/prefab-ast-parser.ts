import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { ScriptMetaRegistry } from './uuid-utils';

export interface AstNodeItem {
    id: number;
    node: any;
    name: string;
    path: string;
}

export interface AstComponentItem {
    id: number;
    comp: any;
    type: string;
    className?: string;
}

export interface ResolvedTargetPointer {
    id: number;
    kind: 'node' | 'component' | 'asset' | 'unknown';
    name?: string;
    type?: string;
    description: string;
}

export interface AstNodeSearchResult {
    id: number;
    name: string;
    path: string;
    active: boolean;
    layer?: number;
    components: string[];
}

/**
 * Headless AST parser for Cocos Creator 3.8.x serialized .prefab and .scene JSON files.
 * Provides array index navigation, subpath traversal, component extraction,
 * pointer resolution, non-destructive mutations, and direct disk persistence.
 */
export class PrefabAstParser {
    private raw: any[];
    private filePath: string = '';
    private nodePathMap: Map<number, string> = new Map();
    private metaRegistry: ScriptMetaRegistry = ScriptMetaRegistry.getInstance();

    constructor(data: any[] | string, filePath: string = '') {
        this.filePath = filePath;
        if (typeof data === 'string') {
            this.raw = JSON.parse(data);
        } else {
            this.raw = data;
        }
        if (!Array.isArray(this.raw)) {
            throw new Error('Not a serialized Cocos scene / prefab: the file does not hold a JSON array');
        }
        this.buildHierarchyIndex();
        const reachable = this.reachableIds();
        this.unreachableAtLoad = this.raw.filter((entry, index) => entry && !reachable.has(index)).length;
    }

    public static async loadFromFile(filePath: string): Promise<PrefabAstParser> {
        const content = await fs.promises.readFile(filePath, 'utf8');
        const raw = JSON.parse(content);
        return new PrefabAstParser(raw, filePath);
    }

    public static loadFromFileSync(filePath: string): PrefabAstParser {
        const content = fs.readFileSync(filePath, 'utf8');
        const raw = JSON.parse(content);
        return new PrefabAstParser(raw, filePath);
    }

    public getRawData(): any[] {
        return this.raw;
    }

    public getFilePath(): string {
        return this.filePath;
    }

    public getItem(id: number): any {
        return this.raw[id];
    }

    public isScene(): boolean {
        return Boolean(this.raw[0] && (this.raw[0].__type__ === 'cc.SceneAsset' || this.raw[0].scene));
    }

    public isPrefab(): boolean {
        return Boolean(this.raw[0] && (this.raw[0].__type__ === 'cc.Prefab' || this.raw[0].data));
    }

    public getRootNode(): AstNodeItem | null {
        // In CC 3.8 prefabs: root is usually referenced by raw[0].data.__id__ (usually index 1, cc.Node)
        // In CC 3.8 scenes: root container is referenced by raw[0].scene.__id__ (usually index 1, cc.Scene)
        let rootId = 1;
        if (this.raw[0]?.data && typeof this.raw[0].data.__id__ === 'number') {
            rootId = this.raw[0].data.__id__;
        } else if (this.raw[0]?.scene && typeof this.raw[0].scene.__id__ === 'number') {
            rootId = this.raw[0].scene.__id__;
        }

        const node = this.raw[rootId];
        if (node && (node.__type__ === 'cc.Node' || node.__type__ === 'cc.Scene')) {
            const isSceneRoot = node.__type__ === 'cc.Scene';
            return {
                id: rootId,
                node,
                name: node._name || (isSceneRoot ? 'Scene' : ''),
                path: isSceneRoot ? '' : (node._name || '')
            };
        }
        return null;
    }

    private buildHierarchyIndex(): void {
        this.nodePathMap.clear();
        const root = this.getRootNode();
        if (!root) return;

        const traverse = (nodeId: number, currentPath: string) => {
            this.nodePathMap.set(nodeId, currentPath);
            const node = this.raw[nodeId];
            if (!node || !Array.isArray(node._children)) return;

            for (const childRef of node._children) {
                if (childRef && typeof childRef.__id__ === 'number') {
                    const childNode = this.raw[childRef.__id__];
                    if (childNode && (childNode.__type__ === 'cc.Node' || childNode.__type__ === 'cc.Scene')) {
                        const childName = childNode._name || `node_${childRef.__id__}`;
                        const subPath = currentPath ? `${currentPath}/${childName}` : childName;
                        traverse(childRef.__id__, subPath);
                    }
                }
            }
        };

        if (root.node.__type__ === 'cc.Scene') {
            this.nodePathMap.set(root.id, 'Scene');
            if (Array.isArray(root.node._children)) {
                for (const childRef of root.node._children) {
                    if (childRef && typeof childRef.__id__ === 'number') {
                        const childNode = this.raw[childRef.__id__];
                        if (childNode && childNode.__type__ === 'cc.Node') {
                            const childName = childNode._name || `node_${childRef.__id__}`;
                            traverse(childRef.__id__, childName);
                        }
                    }
                }
            }
        } else {
            traverse(root.id, root.name);
        }
    }

    public getAllNodes(): AstNodeItem[] {
        const result: AstNodeItem[] = [];
        for (let i = 0; i < this.raw.length; i++) {
            const item = this.raw[i];
            if (item && (item.__type__ === 'cc.Node' || item.__type__ === 'cc.Scene')) {
                const nodePath = this.nodePathMap.get(i) || item._name || '';
                result.push({
                    id: i,
                    node: item,
                    name: item._name || (item.__type__ === 'cc.Scene' ? 'Scene' : ''),
                    path: nodePath
                });
            }
        }
        return result;
    }

    private isNodeEntry(item: any): boolean {
        return Boolean(item) && (item.__type__ === 'cc.Node' || item.__type__ === 'cc.Scene');
    }

    private toNodeItem(id: number): AstNodeItem {
        const node = this.raw[id];
        return {
            id,
            node,
            name: node._name || (node.__type__ === 'cc.Scene' ? 'Scene' : ''),
            path: this.nodePathMap.get(id) ?? (node._name || '')
        };
    }

    /**
     * Resolve a node selector: AST id (number or numeric string), node UUID (`_id`), hierarchy path, or name.
     * An empty selector, "root", "Scene", "." and "/" mean the root.
     * When several nodes match, the answer is an error that lists them; nothing is picked at random.
     */
    public resolveNodeChecked(nodeSelector: string | number | undefined | null): { item: AstNodeItem | null; error?: string } {
        const root = this.getRootNode();
        if (nodeSelector === undefined || nodeSelector === null || nodeSelector === '') {
            return root ? { item: root } : { item: null, error: 'The file has no root node' };
        }

        if (typeof nodeSelector === 'number') {
            return this.isNodeEntry(this.raw[nodeSelector])
                ? { item: this.toNodeItem(nodeSelector) }
                : { item: null, error: `There is no node at id ${nodeSelector}` };
        }

        const selector = String(nodeSelector).trim();
        if (/^\d+$/.test(selector)) {
            const id = parseInt(selector, 10);
            if (this.isNodeEntry(this.raw[id])) return { item: this.toNodeItem(id) };
        }
        if (selector === 'root' || selector === 'Scene' || selector === '.' || selector === '/') {
            return root ? { item: root } : { item: null, error: 'The file has no root node' };
        }

        // Node UUID (the `_id` of nodes in scene files)
        for (let i = 0; i < this.raw.length; i++) {
            const item = this.raw[i];
            if (this.isNodeEntry(item) && item._id && item._id === selector) {
                return { item: this.toNodeItem(i) };
            }
        }

        const normalized = selector.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const entries = Array.from(this.nodePathMap.entries());
        const tiers: Array<(id: number, fullPath: string) => boolean> = [
            (_id, fullPath) => fullPath === normalized || `Scene/${fullPath}` === normalized,
            (_id, fullPath) => fullPath.endsWith(`/${normalized}`),
            (id) => this.raw[id]?._name === normalized,
            (id) => String(this.raw[id]?._name || '').toLowerCase() === normalized.toLowerCase()
        ];
        for (const matchesTier of tiers) {
            const hits = entries.filter(([id, fullPath]) => matchesTier(id, fullPath)).map(([id]) => id);
            if (hits.length === 1) return { item: this.toNodeItem(hits[0]) };
            if (hits.length > 1) {
                const list = hits.slice(0, 8).map(id => `${this.nodePathMap.get(id)} (id ${id})`).join(', ');
                return {
                    item: null,
                    error: `"${selector}" matches ${hits.length} nodes: ${list}${hits.length > 8 ? ', ...' : ''}. Use the node id.`
                };
            }
        }
        return { item: null, error: `Node "${selector}" not found` };
    }

    public findNodeByPath(searchPath: string): AstNodeItem | null {
        return this.resolveNodeChecked(searchPath).item;
    }

    public findNodeByName(name: string): AstNodeItem | null {
        return this.resolveNodeChecked(name).item;
    }

    /**
     * Resolves node by AST id, numeric string, UUID, or hierarchy path. Null when nothing (or more than one node) matches;
     * use resolveNodeChecked to tell the two apart.
     */
    public resolveNode(nodeSelector: string | number | undefined | null): AstNodeItem | null {
        return this.resolveNodeChecked(nodeSelector).item;
    }

    public findNodes(options: {
        pattern?: string;
        name?: string;
        exact?: boolean;
        component?: string;
        activeOnly?: boolean;
        limit?: number;
    } = {}): AstNodeSearchResult[] {
        const results: AstNodeSearchResult[] = [];
        const limit = typeof options.limit === 'number' && options.limit > 0 ? options.limit : 50;
        const searchPattern = (options.name || options.pattern || '').trim().toLowerCase();
        const exactMatch = options.exact === true || Boolean(options.name && !options.pattern);
        const searchComp = options.component ? options.component.trim().toLowerCase() : null;

        const allNodes = this.getAllNodes();
        for (const item of allNodes) {
            const rawNode = item.node;
            const isActive = rawNode._active !== false;

            if (options.activeOnly && !isActive) {
                continue;
            }

            if (searchPattern) {
                const nodeName = item.name.toLowerCase();
                const nodePath = item.path.toLowerCase();
                if (exactMatch) {
                    if (nodeName !== searchPattern && nodePath !== searchPattern) {
                        continue;
                    }
                } else {
                    if (!nodeName.includes(searchPattern) && !nodePath.includes(searchPattern)) {
                        continue;
                    }
                }
            }

            const compItems = this.getComponents(item.id);
            const compNames = compItems.map(c => c.className || c.type);

            if (searchComp) {
                const hasComp = compItems.some(c => this.componentMatches(c, searchComp));
                if (!hasComp) {
                    continue;
                }
            }

            results.push({
                id: item.id,
                name: item.name,
                path: item.path,
                active: isActive,
                layer: rawNode._layer,
                components: compNames
            });

            if (results.length >= limit) {
                break;
            }
        }

        return results;
    }

    public getComponents(nodeId: number): AstComponentItem[] {
        const node = this.raw[nodeId];
        if (!node || !Array.isArray(node._components)) return [];

        const components: AstComponentItem[] = [];
        for (const compRef of node._components) {
            if (compRef && typeof compRef.__id__ === 'number') {
                const comp = this.raw[compRef.__id__];
                if (comp && comp.__type__) {
                    const resolved = this.metaRegistry.resolveType(comp.__type__);
                    components.push({
                        id: compRef.__id__,
                        comp,
                        type: comp.__type__,
                        className: resolved.className
                    });
                }
            }
        }
        return components;
    }

    /** Does a component entry have the type the caller named? Exact names only: "cc.Label" never matches "cc.LabelOutline". */
    private componentMatches(item: AstComponentItem, typeOrClassName: string): boolean {
        const search = String(typeOrClassName).trim().toLowerCase();
        if (!search) return false;
        const type = item.type.toLowerCase();
        const className = (item.className || '').toLowerCase();
        if (type === search || className === search) return true;
        if (className && className.replace(/\./g, '_') === search) return true;
        // "Sprite" for "cc.Sprite"
        return type === `cc.${search}` || className === `cc.${search}`;
    }

    /** Every component of the given type on a node, in component order. */
    public findComponents(nodeId: number, typeOrClassName: string): AstComponentItem[] {
        return this.getComponents(nodeId).filter(item => this.componentMatches(item, typeOrClassName));
    }

    public findComponent(nodeId: number, typeOrClassName: string, index: number = 0): AstComponentItem | null {
        return this.findComponents(nodeId, typeOrClassName)[index] || null;
    }

    public resolvePointer(id: number): ResolvedTargetPointer {
        if (id < 0 || id >= this.raw.length) {
            return { id, kind: 'unknown', description: `Invalid Pointer (${id})` };
        }
        const target = this.raw[id];
        if (!target) {
            return { id, kind: 'unknown', description: `Null Pointer (${id})` };
        }

        if (target.__type__ === 'cc.Node' || target.__type__ === 'cc.Scene') {
            const nodePath = this.nodePathMap.get(id) || target._name || '';
            return {
                id,
                kind: 'node',
                name: target._name,
                description: `Node (${nodePath || target._name || id})`
            };
        }

        if (target.__type__ && (target.__type__.startsWith('cc.') || target.__type__.length === 22 || target.__type__.length === 23)) {
            const resolved = this.metaRegistry.resolveType(target.__type__);
            const compName = resolved.className || target.__type__;
            return {
                id,
                kind: 'component',
                name: compName,
                type: target.__type__,
                description: `Component <${compName}> (id: ${id})`
            };
        }

        if (target.__type__ === 'cc.Prefab') {
            return {
                id,
                kind: 'asset',
                name: target._name,
                description: `Prefab Asset (${target._name || id})`
            };
        }

        return {
            id,
            kind: 'unknown',
            type: target.__type__,
            description: `${target.__type__ || 'Object'} (id: ${id})`
        };
    }

    public resolveValueWithPointers(val: any, depth: number = 0): any {
        if (depth > 5) return val;
        if (val === null || val === undefined) return val;

        if (typeof val === 'object') {
            if (typeof val.__id__ === 'number') {
                const ptr = this.resolvePointer(val.__id__);
                return {
                    id: val.__id__,
                    resolvedTarget: ptr.description,
                    targetKind: ptr.kind,
                    targetName: ptr.name
                };
            }
            if (typeof val.__uuid__ === 'string') {
                return val.__uuid__;
            }
            if (Array.isArray(val)) {
                return val.map(item => this.resolveValueWithPointers(item, depth + 1));
            }
            const copy: Record<string, any> = {};
            for (const [k, v] of Object.entries(val)) {
                if (k === '__prefab' || k === 'fileId' || k === '_id') continue;
                copy[k] = this.resolveValueWithPointers(v, depth + 1);
            }
            return copy;
        }

        return val;
    }

    // ==========================================
    // AST MUTATION PRIMITIVES (HEADLESS EDITING)
    // ==========================================

    /** Serialized field names per component class, as the editor reports them. `null` = the class is not registered. */
    private classFields: Map<string, string[] | null> = new Map();
    /** Entries were removed: the array must be compacted before the file is written. */
    private needsCompaction = false;

    private static readonly BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

    /**
     * Tell the parser which fields a component class serializes (asked from the running editor).
     * With this, property names are checked and mapped ("string" → "_string"); without it they are written as given.
     */
    public setClassFields(type: string, fields: string[] | null): void {
        this.classFields.set(type, fields);
    }

    private fieldsOf(...names: Array<string | undefined>): string[] | null | undefined {
        for (const name of names) {
            if (name && this.classFields.has(name)) return this.classFields.get(name);
        }
        return undefined;
    }

    /** A 22-character id: the form the editor writes for node / component ids in scenes and for `fileId` in prefabs. */
    private newShortId(): string {
        const hex = uuidv4().replace(/-/g, '');
        let out = hex.slice(0, 2);
        for (let i = 2; i < 32; i += 3) {
            const value = parseInt(hex.slice(i, i + 3), 16);
            out += PrefabAstParser.BASE64[(value >> 6) & 0x3f] + PrefabAstParser.BASE64[value & 0x3f];
        }
        return out;
    }

    /** True for a prefab asset file (as opposed to a scene). */
    private isPrefabFile(): boolean {
        return Boolean(this.raw[0] && this.raw[0].__type__ === 'cc.Prefab');
    }

    private isComponentEntry(item: any): boolean {
        return Boolean(item) && typeof item === 'object' && item.node && typeof item.node.__id__ === 'number' && !this.isNodeEntry(item);
    }

    /** In a prefab file every node carries a cc.PrefabInfo; the editor finds nodes by its fileId. */
    private attachNodePrefabInfo(nodeObj: any): void {
        if (!this.isPrefabFile()) {
            nodeObj._prefab = null;
            return;
        }
        const root = this.getRootNode();
        const infoId = this.raw.length;
        this.raw.push({
            __type__: 'cc.PrefabInfo',
            root: { __id__: root ? root.id : 1 },
            asset: { __id__: 0 },
            fileId: this.newShortId(),
            instance: null,
            targetOverrides: null,
            nestedPrefabInstanceRoots: null
        });
        nodeObj._prefab = { __id__: infoId };
    }

    private attachCompPrefabInfo(compObj: any): void {
        if (!this.isPrefabFile()) {
            compObj.__prefab = null;
            return;
        }
        const infoId = this.raw.length;
        this.raw.push({ __type__: 'cc.CompPrefabInfo', fileId: this.newShortId() });
        compObj.__prefab = { __id__: infoId };
    }

    /** Euler angles in degrees → the quaternion the engine stores (same formula as Quat.fromEuler). */
    private static eulerToQuat(x: number, y: number, z: number): { x: number; y: number; z: number; w: number } {
        const half = 0.5 * Math.PI / 180;
        const sx = Math.sin(x * half), cx = Math.cos(x * half);
        const sy = Math.sin(y * half), cy = Math.cos(y * half);
        const sz = Math.sin(z * half), cz = Math.cos(z * half);
        return {
            x: sx * cy * cz + cx * sy * sz,
            y: cx * sy * cz + sx * cy * sz,
            z: cx * cy * sz - sx * sy * cz,
            w: cx * cy * cz - sx * sy * sz
        };
    }

    /**
     * Write a rotation onto a node. `{x, y, z}` are Euler angles in degrees (as everywhere else in the API);
     * a value that carries `w` is taken as a quaternion.
     */
    private applyRotation(node: any, rotation: { x?: number; y?: number; z?: number; w?: number }): void {
        node._lrot = node._lrot || { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 };
        node._euler = node._euler || { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 };
        if (rotation.w !== undefined) {
            for (const axis of ['x', 'y', 'z', 'w'] as const) {
                if (rotation[axis] !== undefined) node._lrot[axis] = Number(rotation[axis]);
            }
            return;
        }
        for (const axis of ['x', 'y', 'z'] as const) {
            if (rotation[axis] !== undefined) node._euler[axis] = Number(rotation[axis]);
        }
        const quat = PrefabAstParser.eulerToQuat(node._euler.x || 0, node._euler.y || 0, node._euler.z || 0);
        node._lrot.x = quat.x;
        node._lrot.y = quat.y;
        node._lrot.z = quat.z;
        node._lrot.w = quat.w;
    }

    /** Call `visit` for every `{ __id__ }` reference inside a value, with the object / array that holds it. */
    private forEachRef(value: any, visit: (holder: any, key: string | number, id: number) => void): void {
        if (!value || typeof value !== 'object') return;
        const keys: Array<string | number> = Array.isArray(value) ? value.map((_, index) => index) : Object.keys(value);
        for (const key of keys) {
            const child = value[key];
            if (!child || typeof child !== 'object') continue;
            if (typeof child.__id__ === 'number') {
                visit(value, key, child.__id__);
            } else {
                this.forEachRef(child, visit);
            }
        }
    }

    /**
     * Remove every reference to the given entries. `_children` / `_components` lists lose the item;
     * anywhere else the reference becomes null (what the editor shows as "missing").
     * Returns how many references were cleared outside the hierarchy lists.
     */
    private scrubReferences(removed: Set<number>): number {
        let cleared = 0;
        for (let i = 0; i < this.raw.length; i++) {
            const entry = this.raw[i];
            if (!entry || removed.has(i)) continue;
            for (const listKey of ['_children', '_components']) {
                if (Array.isArray(entry[listKey])) {
                    entry[listKey] = entry[listKey].filter((ref: any) => !(ref && removed.has(ref.__id__)));
                }
            }
            this.forEachRef(entry, (holder, key, id) => {
                if (removed.has(id)) {
                    holder[key] = null;
                    cleared++;
                }
            });
        }
        return cleared;
    }

    /** The node, its descendants, their components and the prefab-info entries that belong to them. */
    private collectSubtree(rootId: number): { nodes: number[]; components: number[]; infos: number[] } {
        const nodes: number[] = [];
        const components: number[] = [];
        const infos: number[] = [];
        const visit = (id: number) => {
            const node = this.raw[id];
            if (!node || nodes.includes(id)) return;
            nodes.push(id);
            if (node._prefab && typeof node._prefab.__id__ === 'number') infos.push(node._prefab.__id__);
            for (const ref of node._components || []) {
                if (ref && typeof ref.__id__ === 'number' && this.raw[ref.__id__]) {
                    components.push(ref.__id__);
                    const info = this.raw[ref.__id__].__prefab;
                    if (info && typeof info.__id__ === 'number') infos.push(info.__id__);
                }
            }
            for (const ref of node._children || []) {
                if (ref && typeof ref.__id__ === 'number') visit(ref.__id__);
            }
        };
        visit(rootId);
        return { nodes, components, infos };
    }

    private siblingNames(parentNode: any, exceptId?: number): string[] {
        const names: string[] = [];
        for (const ref of parentNode._children || []) {
            if (ref && typeof ref.__id__ === 'number' && ref.__id__ !== exceptId && this.raw[ref.__id__]) {
                names.push(this.raw[ref.__id__]._name || '');
            }
        }
        return names;
    }

    /**
     * Create a new Node in the serialized AST hierarchy. Throws when the parent cannot be resolved or a sibling
     * already has the name (two siblings with one name cannot be told apart by path).
     */
    public createNode(
        parentNodeSelector: string | number | undefined | null,
        options: {
            name: string;
            position?: { x?: number; y?: number; z?: number };
            rotation?: { x?: number; y?: number; z?: number; w?: number };
            scale?: { x?: number; y?: number; z?: number };
            layer?: number;
            active?: boolean;
            is2D?: boolean;
            size?: { width?: number; height?: number };
            anchor?: { x?: number; y?: number };
            allowDuplicateName?: boolean;
        }
    ): AstNodeItem {
        const parentResult = this.resolveNodeChecked(parentNodeSelector);
        if (!parentResult.item) {
            throw new Error(`Cannot create "${options.name}": parent ${parentResult.error || 'not found'}`);
        }
        const parentNode = parentResult.item;
        const name = options.name || `Node_${this.raw.length}`;
        if (!options.allowDuplicateName && this.siblingNames(parentNode.node).includes(name)) {
            throw new Error(`"${parentNode.path || parentNode.name}" already has a child named "${name}"`);
        }

        const is2D = options.is2D !== false;
        const layer = options.layer ?? (is2D ? 33554432 : 1073741824); // 33554432 = UI_2D, 1073741824 = DEFAULT
        const newNodeId = this.raw.length;
        const inScene = !this.isPrefabFile();

        const nodeObj: any = {
            __type__: 'cc.Node',
            _name: name,
            _objFlags: 0,
            __editorExtras__: {},
            _parent: { __id__: parentNode.id },
            _children: [],
            _active: options.active !== false,
            _components: [],
            _prefab: null,
            _lpos: {
                __type__: 'cc.Vec3',
                x: options.position?.x ?? 0,
                y: options.position?.y ?? 0,
                z: options.position?.z ?? 0
            },
            _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 },
            _lscale: {
                __type__: 'cc.Vec3',
                x: options.scale?.x ?? 1,
                y: options.scale?.y ?? 1,
                z: options.scale?.z ?? 1
            },
            _mobility: 0,
            _layer: layer,
            _euler: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
            _id: inScene ? this.newShortId() : ''
        };
        if (options.rotation) this.applyRotation(nodeObj, options.rotation);

        this.raw.push(nodeObj);
        this.attachNodePrefabInfo(nodeObj);

        // Link into parent _children
        parentNode.node._children = parentNode.node._children || [];
        parentNode.node._children.push({ __id__: newNodeId });

        // If 2D element, attach cc.UITransform automatically
        if (is2D) {
            const uiTransformObj: any = {
                __type__: 'cc.UITransform',
                _name: '',
                _objFlags: 0,
                __editorExtras__: {},
                node: { __id__: newNodeId },
                _enabled: true,
                __prefab: null,
                _contentSize: {
                    __type__: 'cc.Size',
                    width: options.size?.width ?? 100,
                    height: options.size?.height ?? 100
                },
                _anchorPoint: {
                    __type__: 'cc.Vec2',
                    x: options.anchor?.x ?? 0.5,
                    y: options.anchor?.y ?? 0.5
                },
                _id: inScene ? this.newShortId() : ''
            };
            const uiTransformId = this.raw.length;
            this.raw.push(uiTransformObj);
            this.attachCompPrefabInfo(uiTransformObj);
            nodeObj._components.push({ __id__: uiTransformId });
        }

        this.buildHierarchyIndex();
        return this.toNodeItem(newNodeId);
    }

    /**
     * Delete a node, its descendants and their components. References to anything deleted are cleared everywhere
     * in the file, so no pointer is left dangling.
     */
    public deleteNode(nodeSelector: string | number): { success: boolean; message: string; clearedReferences?: number } {
        const resolved = this.resolveNodeChecked(nodeSelector);
        if (!resolved.item) {
            return { success: false, message: resolved.error || `Node "${nodeSelector}" not found` };
        }
        const target = resolved.item;
        const root = this.getRootNode();
        if (target.id === root?.id) {
            return { success: false, message: 'Cannot delete root node/scene' };
        }

        const subtree = this.collectSubtree(target.id);
        const removed = new Set<number>([...subtree.nodes, ...subtree.components, ...subtree.infos]);
        for (const id of removed) {
            this.raw[id] = null;
        }
        const cleared = this.scrubReferences(removed);
        this.needsCompaction = true;

        this.buildHierarchyIndex();
        return {
            success: true,
            message: `Deleted node "${target.name}" (${subtree.nodes.length} node(s), ${subtree.components.length} component(s))`
                + (cleared > 0 ? `; ${cleared} reference(s) to them were set to null` : ''),
            clearedReferences: cleared
        };
    }

    /**
     * Reparent a node to a new parent node.
     */
    public reparentNode(
        nodeSelector: string | number,
        newParentSelector: string | number
    ): { success: boolean; message: string } {
        const resolved = this.resolveNodeChecked(nodeSelector);
        if (!resolved.item) {
            return { success: false, message: resolved.error || `Node "${nodeSelector}" not found` };
        }
        const target = resolved.item;
        const parentResolved = this.resolveNodeChecked(newParentSelector);
        if (!parentResolved.item) {
            return { success: false, message: `New parent: ${parentResolved.error || `"${newParentSelector}" not found`}` };
        }
        const newParent = parentResolved.item;
        const root = this.getRootNode();
        if (target.id === root?.id) {
            return { success: false, message: 'Cannot reparent the root node/scene' };
        }
        if (target.id === newParent.id) {
            return { success: false, message: 'Cannot reparent node to itself' };
        }
        // The new parent must not be inside the node being moved: that would cut the whole subtree off the tree
        for (let cursor: number | undefined = newParent.id, guard = 0; cursor !== undefined && guard < 10000; guard++) {
            if (cursor === target.id) {
                return { success: false, message: `Cannot move "${target.name}" under its own descendant "${newParent.path || newParent.name}"` };
            }
            cursor = this.raw[cursor]?._parent?.__id__;
        }
        const oldParentId = target.node._parent?.__id__;
        if (oldParentId === newParent.id) {
            return { success: true, message: `Node "${target.name}" is already under "${newParent.name}"` };
        }
        if (this.siblingNames(newParent.node).includes(target.name)) {
            return { success: false, message: `"${newParent.path || newParent.name}" already has a child named "${target.name}"` };
        }

        // Unlink from old parent
        if (oldParentId !== undefined && this.raw[oldParentId]) {
            const oldParent = this.raw[oldParentId];
            if (Array.isArray(oldParent._children)) {
                oldParent._children = oldParent._children.filter((ref: any) => ref?.__id__ !== target.id);
            }
        }

        // Link to new parent
        target.node._parent = { __id__: newParent.id };
        newParent.node._children = newParent.node._children || [];
        newParent.node._children.push({ __id__: target.id });

        this.buildHierarchyIndex();
        return {
            success: true,
            message: `Reparented node "${target.name}" under "${newParent.name}"`
        };
    }

    /**
     * Duplicate a node with its descendants and components next to the original.
     * References inside the copy point at the copy; references to things outside it are kept.
     */
    public duplicateNode(
        nodeSelector: string | number,
        options: { name?: string } = {}
    ): { success: boolean; message: string; node?: AstNodeItem } {
        const resolved = this.resolveNodeChecked(nodeSelector);
        if (!resolved.item) {
            return { success: false, message: resolved.error || `Node "${nodeSelector}" not found` };
        }
        const source = resolved.item;
        const root = this.getRootNode();
        if (source.id === root?.id) {
            return { success: false, message: 'Cannot duplicate the root node/scene' };
        }
        const parentId = source.node._parent?.__id__;
        const parent = typeof parentId === 'number' ? this.raw[parentId] : null;
        if (!parent) {
            return { success: false, message: `Node "${source.name}" has no parent` };
        }

        // 1. What belongs to the subtree: nodes, components, prefab infos, and plain data objects only they refer to
        const subtree = this.collectSubtree(source.id);
        const owned = new Set<number>([...subtree.nodes, ...subtree.components, ...subtree.infos]);
        const stack = Array.from(owned);
        while (stack.length > 0) {
            const entry = this.raw[stack.pop() as number];
            this.forEachRef(entry, (_holder, _key, id) => {
                const target = this.raw[id];
                if (!target || id === 0 || owned.has(id)) return;
                if (this.isNodeEntry(target) || this.isComponentEntry(target)) return; // something outside the subtree
                owned.add(id);
                stack.push(id);
            });
        }

        // 2. Copy every owned entry to a new id
        const idMap = new Map<number, number>();
        const ordered = Array.from(owned).sort((a, b) => a - b);
        ordered.forEach((oldId, offset) => idMap.set(oldId, this.raw.length + offset));
        const inScene = !this.isPrefabFile();
        for (const oldId of ordered) {
            const copy = JSON.parse(JSON.stringify(this.raw[oldId]));
            this.forEachRef(copy, (holder, key, id) => {
                if (idMap.has(id)) holder[key] = { __id__: idMap.get(id) };
            });
            if (typeof copy._id === 'string' && (this.isNodeEntry(copy) || this.isComponentEntry(copy))) {
                copy._id = inScene && copy._id ? this.newShortId() : copy._id;
            }
            // A file id names one object: the copy needs its own (a nested prefab's root keeps the id of its asset)
            const isOwnPrefabInfo = copy.__type__ === 'cc.PrefabInfo' && copy.asset && copy.asset.__id__ === 0;
            if (typeof copy.fileId === 'string' && (isOwnPrefabInfo || copy.__type__ === 'cc.CompPrefabInfo' || copy.__type__ === 'cc.PrefabInstance')) {
                copy.fileId = this.newShortId();
            }
            this.raw.push(copy);
        }

        // 3. Name it and put it right after the original
        const newRootId = idMap.get(source.id) as number;
        const taken = this.siblingNames(parent);
        let name = options.name || '';
        if (!name) {
            for (let n = 1; n < 10000; n++) {
                name = `${source.name}-${String(n).padStart(3, '0')}`;
                if (!taken.includes(name)) break;
            }
        } else if (taken.includes(name)) {
            // undo the copy: nothing refers to the new entries yet
            this.raw.length -= ordered.length;
            return { success: false, message: `The parent already has a child named "${name}"` };
        }
        this.raw[newRootId]._name = name;
        this.raw[newRootId]._parent = { __id__: parentId };
        const position = (parent._children || []).findIndex((ref: any) => ref?.__id__ === source.id);
        parent._children.splice(position < 0 ? parent._children.length : position + 1, 0, { __id__: newRootId });

        this.buildHierarchyIndex();
        return {
            success: true,
            message: `Duplicated node "${source.name}" as "${name}" (${subtree.nodes.length} node(s), ${subtree.components.length} component(s))`,
            node: this.toNodeItem(newRootId)
        };
    }

    /** Give a plain `{x, y}` / `{r, g, b}` / `{width, height}` object the `__type__` the serializer expects. */
    private typedValue(existing: any, incoming: any): any {
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming;
        if ('__type__' in incoming || '__id__' in incoming || '__uuid__' in incoming) return incoming;
        if (existing && typeof existing === 'object' && typeof existing.__type__ === 'string' && !('__id__' in existing)) {
            return { ...existing, ...incoming };
        }
        const keys = Object.keys(incoming);
        const has = (...names: string[]) => names.every(name => keys.includes(name));
        if (has('r', 'g', 'b')) return { __type__: 'cc.Color', a: 255, ...incoming };
        if (has('width', 'height') && keys.length === 2) return { __type__: 'cc.Size', ...incoming };
        if (has('x', 'y', 'z', 'w') && keys.length === 4) return { __type__: 'cc.Quat', ...incoming };
        if (has('x', 'y', 'z') && keys.length === 3) return { __type__: 'cc.Vec3', ...incoming };
        if (has('x', 'y') && keys.length === 2) return { __type__: 'cc.Vec2', ...incoming };
        return incoming;
    }

    private static readonly ASSET_KEY = /spriteframe|texture|material|skeletondata|font|clip|prefab|atlas|asset/i;
    private static readonly UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(@[0-9a-zA-Z]+)*$/i;

    /**
     * Assign one property on a component entry. `fields` is the class's list of serialized fields when the editor
     * supplied it: then an unknown name is an error instead of a field the engine would ignore.
     */
    private assignComponentField(
        comp: any,
        fields: string[] | null | undefined,
        property: string,
        value: any,
        nodeId: number,
        options?: { valueMode?: 'self_node' }
    ): { success: boolean; message: string; key?: string } {
        const parts = String(property).split('.');
        const head = parts[0];
        let key: string;
        if (Array.isArray(fields)) {
            if (fields.includes(head)) key = head;
            else if (fields.includes(`_${head}`)) key = `_${head}`;
            else {
                const visible = fields.filter(f => !['_name', '_objFlags', '__editorExtras__', 'node', '_enabled', '__prefab', '_id', '__scriptAsset'].includes(f));
                return {
                    success: false,
                    message: `"${head}" is not a serialized field of ${comp.__type__} (computed properties cannot be written to a file). Fields: ${visible.join(', ')}`
                };
            }
        } else {
            key = head in comp ? head : (`_${head}` in comp ? `_${head}` : head);
        }

        if (options?.valueMode === 'self_node') {
            comp[key] = Array.isArray(comp[key]) ? [{ __id__: nodeId }] : { __id__: nodeId };
            return { success: true, message: `Set ${key} to self node pointer (__id__: ${nodeId})`, key };
        }

        // Dot notation below the field (e.g. "contentSize.width"): every step must already exist
        if (parts.length > 1) {
            let cursor = comp[key];
            for (let i = 1; i < parts.length - 1; i++) {
                if (!cursor || typeof cursor !== 'object') break;
                const step = parts[i] in cursor ? parts[i] : `_${parts[i]}`;
                cursor = cursor[step];
            }
            const last = parts[parts.length - 1];
            if (!cursor || typeof cursor !== 'object') {
                return { success: false, message: `Cannot set "${property}": "${parts.slice(0, -1).join('.')}" has no value to step into` };
            }
            const lastKey = last in cursor ? last : (`_${last}` in cursor ? `_${last}` : last);
            cursor[lastKey] = this.typedValue(cursor[lastKey], value);
            return { success: true, message: `Updated nested property "${property}" on component ${comp.__type__}`, key };
        }

        // Asset references are stored as { __uuid__ }
        if (typeof value === 'string' && PrefabAstParser.UUID_VALUE.test(value)) {
            const existing = comp[key];
            const holdsAsset = existing && typeof existing === 'object' && '__uuid__' in existing;
            if (holdsAsset || PrefabAstParser.ASSET_KEY.test(key)) {
                comp[key] = holdsAsset ? { ...existing, __uuid__: value } : { __uuid__: value };
                return { success: true, message: `Set asset reference on ${key}`, key };
            }
        }

        comp[key] = this.typedValue(comp[key], value);
        return { success: true, message: `Updated property "${property}" on component ${comp.__type__}`, key };
    }

    /**
     * Add a component to target node in serialized AST.
     * Automatically resolves custom script class names to compressed CIDs via ScriptMetaRegistry.
     * Nothing is written when the type is unknown or a property cannot be set.
     */
    public addComponent(
        nodeSelector: string | number,
        componentType: string,
        properties: Record<string, any> = {}
    ): { success: boolean; message: string; componentId?: number; componentType?: string } {
        const resolvedNode = this.resolveNodeChecked(nodeSelector);
        if (!resolvedNode.item) {
            return { success: false, message: resolvedNode.error || `Node "${nodeSelector}" not found` };
        }
        const target = resolvedNode.item;
        if (target.node.__type__ === 'cc.Scene') {
            return { success: false, message: 'Components cannot be added to the scene root' };
        }

        // Resolve component type
        const resolved = this.metaRegistry.resolveType(componentType);
        const typeToAssign = resolved.type || componentType;
        const fields = this.fieldsOf(typeToAssign, componentType, resolved.className);
        if (fields === null) {
            return { success: false, message: `Component class "${componentType}" is not registered in the editor (wrong name, or its script does not compile)` };
        }
        if (fields === undefined && !resolved.isEngineType && !resolved.className) {
            return { success: false, message: `Unknown component class "${componentType}": no script with that name was found in the project` };
        }

        const inScene = !this.isPrefabFile();
        const compObj: any = {
            __type__: typeToAssign,
            _name: '',
            _objFlags: 0,
            __editorExtras__: {},
            node: { __id__: target.id },
            _enabled: true,
            __prefab: null,
            _id: inScene ? this.newShortId() : ''
        };

        // Builtin sensible defaults
        if (typeToAssign === 'cc.Sprite') {
            compObj._customMaterial = null;
            compObj._srcBlendFactor = 2;
            compObj._dstBlendFactor = 4;
            compObj._color = { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 };
            compObj._spriteFrame = null;
            compObj._type = 0;
            compObj._sizeMode = 1;
        } else if (typeToAssign === 'cc.Label') {
            compObj._customMaterial = null;
            compObj._color = { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 };
            compObj._string = 'Label';
            compObj._fontSize = 24;
            compObj._lineHeight = 30;
        } else if (typeToAssign === 'cc.RigidBody2D') {
            compObj._type = 2; // Dynamic
            compObj.enabledContactListener = true;
            compObj._gravityScale = 1;
        }

        // The properties go onto THIS component (not onto an older one of the same type), before anything is linked
        const problems: string[] = [];
        for (const [propName, propVal] of Object.entries(properties || {})) {
            const assigned = this.assignComponentField(compObj, fields, propName, propVal, target.id);
            if (!assigned.success) problems.push(assigned.message);
        }
        if (problems.length > 0) {
            return { success: false, message: `Component "${resolved.className || typeToAssign}" was not added: ${problems.join('; ')}` };
        }

        const newCompId = this.raw.length;
        this.raw.push(compObj);
        this.attachCompPrefabInfo(compObj);
        target.node._components = target.node._components || [];
        target.node._components.push({ __id__: newCompId });

        return {
            success: true,
            message: `Added component "${resolved.className || typeToAssign}" to node "${target.name}" (id: ${newCompId})`
                + (fields === undefined && Object.keys(properties || {}).length > 0 ? ' (property names were not checked: the editor is not reachable)' : ''),
            componentId: newCompId,
            componentType: resolved.className || typeToAssign
        };
    }

    /**
     * Remove component from target node in serialized AST. `componentTypeOrIndex` is a type name, or the position
     * of the component on the node; `index` picks among several components of one type.
     */
    public removeComponent(
        nodeSelector: string | number,
        componentTypeOrIndex: string | number,
        index: number = 0
    ): { success: boolean; message: string } {
        const resolvedNode = this.resolveNodeChecked(nodeSelector);
        if (!resolvedNode.item) {
            return { success: false, message: resolvedNode.error || `Node "${nodeSelector}" not found` };
        }
        const target = resolvedNode.item;

        const components = this.getComponents(target.id);
        if (components.length === 0) {
            return { success: false, message: `Node "${target.name}" has no components` };
        }

        let targetComp: AstComponentItem | null = null;
        if (typeof componentTypeOrIndex === 'number') {
            targetComp = components[componentTypeOrIndex] || components.find(c => c.id === componentTypeOrIndex) || null;
        } else {
            targetComp = this.findComponent(target.id, componentTypeOrIndex, index);
        }

        if (!targetComp) {
            return {
                success: false,
                message: `Component "${componentTypeOrIndex}" not found on node "${target.name}". Components: ${components.map(c => c.className || c.type).join(', ')}`
            };
        }

        const removed = new Set<number>([targetComp.id]);
        const info = targetComp.comp.__prefab;
        if (info && typeof info.__id__ === 'number') removed.add(info.__id__);
        for (const id of removed) this.raw[id] = null;
        const cleared = this.scrubReferences(removed);
        this.needsCompaction = true;

        return {
            success: true,
            message: `Removed component "${targetComp.className || targetComp.type}" from node "${target.name}"`
                + (cleared > 0 ? `; ${cleared} reference(s) to it were set to null` : '')
        };
    }

    public setTransform(
        nodeSelector: string | number,
        transform: {
            position?: { x?: number; y?: number; z?: number };
            rotation?: { x?: number; y?: number; z?: number; w?: number };
            scale?: { x?: number; y?: number; z?: number };
            size?: { width?: number; height?: number };
            anchor?: { x?: number; y?: number };
        }
    ): { success: boolean; message: string } {
        const resolved = this.resolveNodeChecked(nodeSelector);
        if (!resolved.item) {
            return { success: false, message: resolved.error || `Node "${nodeSelector}" not found` };
        }
        const target = resolved.item;
        const node = target.node;
        if (node.__type__ === 'cc.Scene') {
            return { success: false, message: 'The scene root has no transform' };
        }
        const changed: string[] = [];

        // Content size / anchor point live on cc.UITransform: check first so nothing is half applied
        const uiTrans = transform.size || transform.anchor ? this.findComponent(target.id, 'cc.UITransform') : null;
        if ((transform.size || transform.anchor) && !uiTrans) {
            return { success: false, message: `Node "${target.name}" has no cc.UITransform: size and anchor cannot be set` };
        }

        if (transform.position) {
            node._lpos = node._lpos || { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 };
            if (transform.position.x !== undefined) node._lpos.x = transform.position.x;
            if (transform.position.y !== undefined) node._lpos.y = transform.position.y;
            if (transform.position.z !== undefined) node._lpos.z = transform.position.z;
            changed.push('position');
        }

        if (transform.scale) {
            node._lscale = node._lscale || { __type__: 'cc.Vec3', x: 1, y: 1, z: 1 };
            if (transform.scale.x !== undefined) node._lscale.x = transform.scale.x;
            if (transform.scale.y !== undefined) node._lscale.y = transform.scale.y;
            if (transform.scale.z !== undefined) node._lscale.z = transform.scale.z;
            changed.push('scale');
        }

        if (transform.rotation) {
            this.applyRotation(node, transform.rotation);
            changed.push('rotation');
        }

        if (uiTrans) {
            if (transform.size) {
                uiTrans.comp._contentSize = uiTrans.comp._contentSize || { __type__: 'cc.Size', width: 0, height: 0 };
                if (transform.size.width !== undefined) uiTrans.comp._contentSize.width = transform.size.width;
                if (transform.size.height !== undefined) uiTrans.comp._contentSize.height = transform.size.height;
                changed.push('size');
            }
            if (transform.anchor) {
                uiTrans.comp._anchorPoint = uiTrans.comp._anchorPoint || { __type__: 'cc.Vec2', x: 0.5, y: 0.5 };
                if (transform.anchor.x !== undefined) uiTrans.comp._anchorPoint.x = transform.anchor.x;
                if (transform.anchor.y !== undefined) uiTrans.comp._anchorPoint.y = transform.anchor.y;
                changed.push('anchor');
            }
        }

        if (changed.length === 0) {
            return { success: false, message: 'No transform values given (position, rotation, scale, size, anchor)' };
        }
        return { success: true, message: `Updated ${changed.join(', ')} on node "${target.name}"` };
    }

    public setComponentProperty(
        nodeId: number,
        componentType: string,
        property: string,
        value: any,
        options?: { valueMode?: 'self_node'; componentIndex?: number }
    ): { success: boolean; message: string } {
        const compItem = this.findComponent(nodeId, componentType, options?.componentIndex ?? 0);
        if (!compItem) {
            const present = this.getComponents(nodeId).map(c => c.className || c.type).join(', ');
            return {
                success: false,
                message: `Component "${componentType}" not found on node id ${nodeId}. Components: ${present || '(none)'}`
            };
        }
        const fields = this.fieldsOf(compItem.type, componentType, compItem.className);
        const assigned = this.assignComponentField(compItem.comp, fields || undefined, property, value, nodeId, options);
        return { success: assigned.success, message: assigned.message };
    }

    public updateComponentProperties(
        nodeSelector: string | number,
        componentType: string,
        properties: Record<string, any>,
        componentIndex: number = 0
    ): { success: boolean; message: string; updatedCount: number } {
        const resolved = this.resolveNodeChecked(nodeSelector);
        if (!resolved.item) {
            return { success: false, message: resolved.error || `Node "${nodeSelector}" not found`, updatedCount: 0 };
        }
        const target = resolved.item;
        const compItem = this.findComponent(target.id, componentType, componentIndex);
        if (!compItem) {
            const present = this.getComponents(target.id).map(c => c.className || c.type).join(', ');
            return { success: false, message: `Component "${componentType}" not found on node "${target.name}". Components: ${present || '(none)'}`, updatedCount: 0 };
        }

        // Check every property on a copy first, so a bad name does not leave the component half updated
        const fields = this.fieldsOf(compItem.type, componentType, compItem.className) || undefined;
        const trial = JSON.parse(JSON.stringify(compItem.comp));
        const problems: string[] = [];
        for (const [propName, propVal] of Object.entries(properties)) {
            const assigned = this.assignComponentField(trial, fields, propName, propVal, target.id);
            if (!assigned.success) problems.push(assigned.message);
        }
        if (problems.length > 0) {
            return { success: false, message: problems.join('; '), updatedCount: 0 };
        }

        let updatedCount = 0;
        for (const [propName, propVal] of Object.entries(properties)) {
            this.assignComponentField(compItem.comp, fields, propName, propVal, target.id);
            updatedCount++;
        }
        return {
            success: true,
            message: `Updated ${updatedCount} properties on component "${compItem.className || compItem.type}" of node "${target.name}"`,
            updatedCount
        };
    }

    /**
     * Drop null entries and entries nothing refers to any more, and renumber every `__id__`.
     * Returns the old id → new id map (null when nothing had to be done).
     */
    public compactIfNeeded(): Map<number, number> | null {
        if (!this.needsCompaction) return null;
        this.needsCompaction = false;

        const reachable = this.reachableIds();
        // A file that already had unreferenced entries when it was read has a structure this parser does not
        // fully know: there only the null entries are dropped.
        const dropUnreachable = this.unreachableAtLoad === 0;

        const idMap = new Map<number, number>();
        const next: any[] = [];
        for (let i = 0; i < this.raw.length; i++) {
            const entry = this.raw[i];
            if (entry === null || entry === undefined) continue;
            if (dropUnreachable && !reachable.has(i)) continue;
            idMap.set(i, next.length);
            next.push(entry);
        }
        for (const entry of next) {
            for (const listKey of ['_children', '_components']) {
                if (Array.isArray(entry[listKey])) {
                    entry[listKey] = entry[listKey].filter((ref: any) => ref && idMap.has(ref.__id__));
                }
            }
            this.forEachRef(entry, (holder, key, id) => {
                holder[key] = idMap.has(id) ? { __id__: idMap.get(id) } : null;
            });
        }
        this.raw = next;
        this.buildHierarchyIndex();
        return idMap;
    }

    private unreachableAtLoad = 0;

    /** Ids of the entries the engine would load: everything that can be reached from entry 0. */
    private reachableIds(): Set<number> {
        const reachable = new Set<number>();
        if (!this.raw[0]) return reachable;
        reachable.add(0);
        const stack = [0];
        while (stack.length > 0) {
            this.forEachRef(this.raw[stack.pop() as number], (_holder, _key, id) => {
                if (this.raw[id] && !reachable.has(id)) {
                    reachable.add(id);
                    stack.push(id);
                }
            });
        }
        return reachable;
    }

    /**
     * Problems that would make the engine fail or lose data when it loads this file:
     * references to missing entries, and parent / child links that do not agree.
     */
    public findIntegrityProblems(): string[] {
        const problems: string[] = [];
        for (let i = 0; i < this.raw.length; i++) {
            const entry = this.raw[i];
            if (!entry) continue;
            this.forEachRef(entry, (_holder, key, id) => {
                if (id < 0 || id >= this.raw.length || !this.raw[id]) {
                    problems.push(`entry ${i} (${entry.__type__}).${String(key)} points to missing entry ${id}`);
                }
            });
            if (this.isNodeEntry(entry)) {
                for (const ref of entry._children || []) {
                    const child = ref && this.raw[ref.__id__];
                    if (child && child._parent?.__id__ !== i) {
                        problems.push(`node ${i} "${entry._name}" lists child ${ref.__id__}, whose parent is ${child._parent?.__id__}`);
                    }
                }
                for (const ref of entry._components || []) {
                    const comp = ref && this.raw[ref.__id__];
                    if (comp && comp.node?.__id__ !== i) {
                        problems.push(`node ${i} "${entry._name}" lists component ${ref.__id__}, which belongs to node ${comp.node?.__id__}`);
                    }
                }
            }
        }
        const reachable = this.reachableIds();
        for (let i = 0; i < this.raw.length; i++) {
            if (this.isNodeEntry(this.raw[i]) && !reachable.has(i)) {
                problems.push(`node ${i} "${this.raw[i]._name}" is not reachable from the root`);
            }
        }
        return problems;
    }

    public getHierarchyTree(includeComponents: boolean = true, fromId?: number): any {
        const root = this.getRootNode();
        if (!root) return null;

        const buildNodeTree = (id: number): any => {
            const item = this.raw[id];
            if (!item) return null;
            const nodeName = item._name || (item.__type__ === 'cc.Scene' ? 'Scene' : `Node_${id}`);
            const nodePath = this.nodePathMap.get(id) || nodeName;

            const res: any = {
                id,
                name: nodeName,
                path: nodePath,
                type: item.__type__,
                active: item._active !== false,
                position: item._lpos ? { x: item._lpos.x, y: item._lpos.y, z: item._lpos.z } : undefined
            };

            if (includeComponents && Array.isArray(item._components)) {
                res.components = this.getComponents(id).map(c => ({
                    id: c.id,
                    type: c.type,
                    className: c.className || c.type
                }));
            }

            if (Array.isArray(item._children) && item._children.length > 0) {
                res.children = [];
                for (const ch of item._children) {
                    if (ch && typeof ch.__id__ === 'number') {
                        const childTree = buildNodeTree(ch.__id__);
                        if (childTree) res.children.push(childTree);
                    }
                }
            }

            return res;
        };

        return buildNodeTree(typeof fromId === 'number' ? fromId : root.id);
    }

    private serialize(): string {
        this.compactIfNeeded();
        return JSON.stringify(this.raw, null, 2);
    }

    /** Write the file through a temp file, so a failed write cannot leave half an asset behind. */
    public async save(targetPath?: string): Promise<void> {
        const dest = targetPath || this.filePath;
        if (!dest) throw new Error('No destination file path specified for saving file');
        const formatted = this.serialize();
        const temp = `${dest}.pts-mcp-tmp`;
        await fs.promises.writeFile(temp, formatted, 'utf8');
        try {
            await fs.promises.rename(temp, dest);
        } catch (err) {
            await fs.promises.unlink(temp).catch(() => undefined);
            throw err;
        }
    }

    public saveSync(targetPath?: string): void {
        const dest = targetPath || this.filePath;
        if (!dest) throw new Error('No destination file path specified for saving file');
        const formatted = this.serialize();
        const temp = `${dest}.pts-mcp-tmp`;
        fs.writeFileSync(temp, formatted, 'utf8');
        try {
            fs.renameSync(temp, dest);
        } catch (err) {
            try { fs.unlinkSync(temp); } catch { /* nothing to clean */ }
            throw err;
        }
    }
}

export { PrefabAstParser as CocosAstParser };
