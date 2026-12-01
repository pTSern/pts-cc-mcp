import * as fs from 'fs';
import * as path from 'path';
import { AssetResolver } from './asset-resolver';
import {
    compressUuid,
    generateShortId,
    ScriptMetaRegistry
} from './uuid-utils';

export interface Vec2Like { x: number; y: number }
export interface Vec3Like { x: number; y: number; z: number }
export interface SizeLike { width: number; height: number }
export interface ColorLike { r: number; g: number; b: number; a?: number }

export interface Parsed2xNodeInfo {
    index: number;
    id: string;
    fileId: string;
    name: string;
    path: string;
    active: boolean;
    position: Vec3Like;
    rotation: Vec3Like;
    scale: Vec3Like;
    size: SizeLike;
    anchor: Vec2Like;
    color: ColorLike;
    opacity: number;
    groupIndex: number;
    is3DNode: boolean;
    isSyncedPrefabRoot: boolean;
    components: Array<{ index: number; type: string; className: string; enabled: boolean }>;
    children: Parsed2xNodeInfo[];
}

function degToRad(d: number): number {
    return (d * Math.PI) / 180;
}

function radToDeg(r: number): number {
    return (r * 180) / Math.PI;
}

export function eulerToQuat(euler: Vec3Like): { x: number; y: number; z: number; w: number } {
    const x = degToRad(euler.x || 0) * 0.5;
    const y = degToRad(euler.y || 0) * 0.5;
    const z = degToRad(euler.z || 0) * 0.5;
    const sx = Math.sin(x), cx = Math.cos(x);
    const sy = Math.sin(y), cy = Math.cos(y);
    const sz = Math.sin(z), cz = Math.cos(z);
    return {
        x: sx * cy * cz + cx * sy * sz,
        y: cx * sy * cz - sx * cy * sz,
        z: cx * cy * sz + sx * sy * cz,
        w: cx * cy * cz - sx * sy * sz
    };
}

export function quatToEulerZ(qx: number, qy: number, qz: number, qw: number): number {
    const siny = 2 * (qw * qz + qx * qy);
    const cosy = 1 - 2 * (qy * qy + qz * qz);
    return Number(radToDeg(Math.atan2(siny, cosy)).toFixed(4));
}

function createTrs(pos?: Partial<Vec3Like>, euler?: Partial<Vec3Like>, scale?: Partial<Vec3Like>): any {
    const px = pos && typeof pos.x === 'number' ? pos.x : 0;
    const py = pos && typeof pos.y === 'number' ? pos.y : 0;
    const pz = pos && typeof pos.z === 'number' ? pos.z : 0;
    const q = eulerToQuat({
        x: euler && typeof euler.x === 'number' ? euler.x : 0,
        y: euler && typeof euler.y === 'number' ? euler.y : 0,
        z: euler && typeof euler.z === 'number' ? euler.z : 0
    });
    const sx = scale && typeof scale.x === 'number' ? scale.x : 1;
    const sy = scale && typeof scale.y === 'number' ? scale.y : 1;
    const sz = scale && typeof scale.z === 'number' ? scale.z : 1;
    return {
        __type__: 'TypedArray',
        ctor: 'Float64Array',
        array: [px, py, pz, q.x, q.y, q.z, q.w, sx, sy, sz]
    };
}

/**
 * Complete Creator 2.4.x `.fire` & `.prefab` Flat-JSON-Array AST Engine.
 * Handles direct `cc.Node` transform (`_trs`), `_contentSize`, `_anchorPoint`, `_color`,
 * `_opacity`, `_groupIndex`, flat `cc.PrefabInfo`, and synced prefab safety.
 */
export class FireAstDocument {
    public filePath: string;
    public isPrefab: boolean = false;
    public objects: any[] = [];
    private registry = ScriptMetaRegistry.getInstance();

    constructor(filePath: string) {
        this.filePath = AssetResolver.toFsPath(filePath);
    }

    public load(): void {
        if (!fs.existsSync(this.filePath)) {
            throw new Error(`File not found: ${this.filePath}`);
        }
        const raw = fs.readFileSync(this.filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || parsed.length < 2) {
            throw new Error(`Invalid Cocos 2.4 scene/prefab JSON array: ${this.filePath}`);
        }
        this.objects = parsed;
        this.isPrefab = parsed[0]?.__type__ === 'cc.Prefab';
    }

    public save(dryRun: boolean = false): void {
        if (dryRun) return;
        this.compactAndReindex();
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        fs.writeFileSync(this.filePath, JSON.stringify(this.objects, null, 2), 'utf8');
    }

    public getRootNodeIndex(): number {
        if (this.isPrefab) {
            return this.objects[0]?.data?.__id__ ?? 1;
        }
        return this.objects[0]?.scene?.__id__ ?? 1;
    }

    private isNodeType(typeStr: string | undefined): boolean {
        return typeStr === 'cc.Node' || typeStr === 'cc.Scene' || typeStr === 'cc.PrivateNode';
    }

    private getNodeTrsArray(node: any): number[] {
        if (node._trs && Array.isArray(node._trs.array) && node._trs.array.length >= 10) {
            return node._trs.array;
        }
        return [0, 0, 0, 0, 0, 0, 1, 1, 1, 1];
    }

    private getPrefabInfo(node: any): any | null {
        if (!node || !node._prefab || typeof node._prefab.__id__ !== 'number') return null;
        return this.objects[node._prefab.__id__] || null;
    }

    public isSyncedPrefabRoot(nodeIdx: number): boolean {
        const node = this.objects[nodeIdx];
        if (!node || this.isPrefab) return false;
        const pInfo = this.getPrefabInfo(node);
        return Boolean(pInfo && pInfo.sync === true && pInfo.root?.__id__ === nodeIdx);
    }

    public getNodeSummary(nodeIdx: number, parentPath: string = ''): Parsed2xNodeInfo | null {
        const node = this.objects[nodeIdx];
        if (!node || !this.isNodeType(node.__type__)) return null;

        const isSceneRoot = node.__type__ === 'cc.Scene';
        const name = isSceneRoot ? (node._name || 'Scene') : (node._name || 'Node');
        const fullPath = isSceneRoot ? '' : (parentPath ? `${parentPath}/${name}` : name);

        const trs = this.getNodeTrsArray(node);
        const euler = node._eulerAngles
            ? { x: Number(node._eulerAngles.x || 0), y: Number(node._eulerAngles.y || 0), z: Number(node._eulerAngles.z || 0) }
            : { x: 0, y: 0, z: quatToEulerZ(trs[3], trs[4], trs[5], trs[6]) };

        const pInfo = this.getPrefabInfo(node);
        const comps: Parsed2xNodeInfo['components'] = [];
        if (Array.isArray(node._components)) {
            for (const cRef of node._components) {
                const comp = typeof cRef?.__id__ === 'number' ? this.objects[cRef.__id__] : null;
                if (!comp) continue;
                comps.push({
                    index: cRef.__id__,
                    type: comp.__type__ || 'Unknown',
                    className: this.registry.resolveTypeToName(comp.__type__ || ''),
                    enabled: comp._enabled !== false
                });
            }
        }

        const children: Parsed2xNodeInfo[] = [];
        if (Array.isArray(node._children)) {
            for (const chRef of node._children) {
                if (typeof chRef?.__id__ === 'number') {
                    const ch = this.getNodeSummary(chRef.__id__, fullPath);
                    if (ch) children.push(ch);
                }
            }
        }

        return {
            index: nodeIdx,
            id: node._id || (pInfo?.fileId || String(nodeIdx)),
            fileId: pInfo?.fileId || '',
            name,
            path: fullPath || name,
            active: node._active !== false,
            position: { x: trs[0], y: trs[1], z: trs[2] },
            rotation: euler,
            scale: { x: trs[7], y: trs[8], z: trs[9] },
            size: node._contentSize ? { width: Number(node._contentSize.width || 0), height: Number(node._contentSize.height || 0) } : { width: 0, height: 0 },
            anchor: node._anchorPoint ? { x: Number(node._anchorPoint.x ?? 0.5), y: Number(node._anchorPoint.y ?? 0.5) } : { x: 0.5, y: 0.5 },
            color: node._color ? { r: node._color.r ?? 255, g: node._color.g ?? 255, b: node._color.b ?? 255, a: node._color.a ?? 255 } : { r: 255, g: 255, b: 255, a: 255 },
            opacity: typeof node._opacity === 'number' ? node._opacity : 255,
            groupIndex: typeof node._groupIndex === 'number' ? node._groupIndex : 0,
            is3DNode: Boolean(node._is3DNode),
            isSyncedPrefabRoot: this.isSyncedPrefabRoot(nodeIdx),
            components: comps,
            children
        };
    }

    public inspectTree(maxDepth: number = 20): Parsed2xNodeInfo | null {
        const rootIdx = this.getRootNodeIndex();
        const tree = this.getNodeSummary(rootIdx, '');
        if (!tree) return null;
        if (maxDepth >= 0) {
            const trim = (n: Parsed2xNodeInfo, d: number) => {
                if (d >= maxDepth) {
                    n.children = [];
                    return;
                }
                for (const c of n.children) trim(c, d + 1);
            };
            trim(tree, 0);
        }
        return tree;
    }

    public resolveNodeIndex(ref: string | number | undefined): number {
        const rootIdx = this.getRootNodeIndex();
        if (ref === undefined || ref === null || ref === '' || ref === 'root') {
            return rootIdx;
        }
        if (typeof ref === 'number' && this.objects[ref] && this.isNodeType(this.objects[ref].__type__)) {
            return ref;
        }
        const key = String(ref).trim();
        if (/^\d+$/.test(key)) {
            const idx = Number(key);
            if (this.objects[idx] && this.isNodeType(this.objects[idx].__type__)) return idx;
        }

        // Exact _id or fileId match
        for (let i = 0; i < this.objects.length; i++) {
            const obj = this.objects[i];
            if (!obj || !this.isNodeType(obj.__type__)) continue;
            if (obj._id && obj._id === key) return i;
            const pInfo = this.getPrefabInfo(obj);
            if (pInfo && pInfo.fileId === key) return i;
        }

        // Exact path or node name match
        const all = this.flattenNodes();
        const cleanPath = key.replace(/^\/+|\/+$/g, '');
        const byPath = all.find(n => n.path === cleanPath);
        if (byPath) return byPath.index;

        // If scene root wraps top-level nodes like Canvas, also allow matching without leading Scene
        const byName = all.find(n => n.name === cleanPath);
        if (byName) return byName.index;

        throw new Error(`Node '${ref}' not found in ${this.filePath}`);
    }

    public flattenNodes(): Array<Omit<Parsed2xNodeInfo, 'children'>> {
        const tree = this.inspectTree(-1);
        const list: Array<Omit<Parsed2xNodeInfo, 'children'>> = [];
        if (!tree) return list;
        const visit = (n: Parsed2xNodeInfo) => {
            const { children, ...rest } = n;
            list.push(rest);
            for (const c of children) visit(c);
        };
        visit(tree);
        return list;
    }

    public findNodes(opts: { pattern?: string; name?: string; component?: string; activeOnly?: boolean }): Array<Omit<Parsed2xNodeInfo, 'children'>> {
        const all = this.flattenNodes();
        const pat = (opts.pattern || opts.name || '').trim().toLowerCase();
        const compFilter = (opts.component || '').trim().toLowerCase();
        const resolvedComp = compFilter ? this.registry.resolveNameToCid(opts.component!).toLowerCase() : '';

        return all.filter((n) => {
            if (opts.activeOnly && !n.active) return false;
            if (pat && !n.name.toLowerCase().includes(pat) && !n.path.toLowerCase().includes(pat)) {
                return false;
            }
            if (compFilter) {
                const hasComp = n.components.some(c =>
                    c.type.toLowerCase() === compFilter ||
                    c.className.toLowerCase() === compFilter ||
                    c.type.toLowerCase() === resolvedComp ||
                    c.className.toLowerCase().includes(compFilter)
                );
                if (!hasComp) return false;
            }
            return true;
        });
    }

    private assertNotSyncedAncestor(nodeIdx: number): void {
        let cur = this.objects[nodeIdx];
        while (cur && cur._parent && typeof cur._parent.__id__ === 'number') {
            const pIdx = cur._parent.__id__;
            if (this.isSyncedPrefabRoot(pIdx)) {
                throw new Error(`Node index ${nodeIdx} is inside a synced prefab instance; edit the source .prefab directly instead.`);
            }
            cur = this.objects[pIdx];
        }
    }

    private assertNotSyncedChild(nodeIdx: number): void {
        if (this.isSyncedPrefabRoot(nodeIdx)) {
            throw new Error(`Node index ${nodeIdx} is a synced prefab root (sync=true); edit the source .prefab directly instead.`);
        }
        this.assertNotSyncedAncestor(nodeIdx);
    }

    public createNode(opts: {
        name: string;
        parentPath?: string;
        parentUuid?: string;
        position?: Partial<Vec3Like>;
        rotation?: Partial<Vec3Like>;
        scale?: Partial<Vec3Like>;
        size?: Partial<SizeLike>;
        anchor?: Partial<Vec2Like>;
        active?: boolean;
        opacity?: number;
        color?: Partial<ColorLike>;
        groupIndex?: number;
        is3DNode?: boolean;
    }): { index: number; id: string; path: string } {
        const parentIdx = this.resolveNodeIndex(opts.parentUuid || opts.parentPath || 'root');
        this.assertNotSyncedChild(parentIdx);
        const parentNode = this.objects[parentIdx];

        const nodeIdx = this.objects.length;
        const nodeId = this.isPrefab ? '' : generateShortId();
        const euler = {
            x: opts.rotation?.x ?? 0,
            y: opts.rotation?.y ?? 0,
            z: opts.rotation?.z ?? 0
        };

        let prefabRef: { __id__: number } | null = null;
        if (this.isPrefab) {
            const rootIdx = this.getRootNodeIndex();
            const prefabInfoIdx = nodeIdx + 1;
            prefabRef = { __id__: prefabInfoIdx };
            const nodeObj = this.buildNodeObject({
                name: opts.name || 'New Node',
                parentIdx,
                prefabRef,
                id: nodeId,
                position: opts.position,
                euler,
                scale: opts.scale,
                size: opts.size,
                anchor: opts.anchor,
                active: opts.active,
                opacity: opts.opacity,
                color: opts.color,
                groupIndex: opts.groupIndex,
                is3DNode: opts.is3DNode
            });
            this.objects.push(nodeObj);
            this.objects.push({
                __type__: 'cc.PrefabInfo',
                root: { __id__: rootIdx },
                asset: { __id__: 0 },
                fileId: generateShortId(),
                sync: false
            });
        } else {
            const nodeObj = this.buildNodeObject({
                name: opts.name || 'New Node',
                parentIdx,
                prefabRef: null,
                id: nodeId,
                position: opts.position,
                euler,
                scale: opts.scale,
                size: opts.size,
                anchor: opts.anchor,
                active: opts.active,
                opacity: opts.opacity,
                color: opts.color,
                groupIndex: opts.groupIndex,
                is3DNode: opts.is3DNode
            });
            this.objects.push(nodeObj);
        }

        if (!Array.isArray(parentNode._children)) parentNode._children = [];
        parentNode._children.push({ __id__: nodeIdx });

        const info = this.flattenNodes().find(n => n.index === nodeIdx);
        return {
            index: nodeIdx,
            id: nodeId || info?.fileId || String(nodeIdx),
            path: info?.path || opts.name
        };
    }

    private buildNodeObject(opts: {
        name: string;
        parentIdx: number;
        prefabRef: { __id__: number } | null;
        id: string;
        position?: Partial<Vec3Like>;
        euler: Vec3Like;
        scale?: Partial<Vec3Like>;
        size?: Partial<SizeLike>;
        anchor?: Partial<Vec2Like>;
        active?: boolean;
        opacity?: number;
        color?: Partial<ColorLike>;
        groupIndex?: number;
        is3DNode?: boolean;
    }): any {
        return {
            __type__: 'cc.Node',
            _name: opts.name,
            _objFlags: 0,
            _parent: { __id__: opts.parentIdx },
            _children: [],
            _active: opts.active !== false,
            _components: [],
            _prefab: opts.prefabRef,
            _opacity: typeof opts.opacity === 'number' ? opts.opacity : 255,
            _color: {
                __type__: 'cc.Color',
                r: opts.color?.r ?? 255,
                g: opts.color?.g ?? 255,
                b: opts.color?.b ?? 255,
                a: opts.color?.a ?? 255
            },
            _contentSize: {
                __type__: 'cc.Size',
                width: opts.size?.width ?? 0,
                height: opts.size?.height ?? 0
            },
            _anchorPoint: {
                __type__: 'cc.Vec2',
                x: opts.anchor?.x ?? 0.5,
                y: opts.anchor?.y ?? 0.5
            },
            _trs: createTrs(opts.position, opts.euler, opts.scale),
            _eulerAngles: {
                __type__: 'cc.Vec3',
                x: opts.euler.x,
                y: opts.euler.y,
                z: opts.euler.z
            },
            _skewX: 0,
            _skewY: 0,
            _is3DNode: Boolean(opts.is3DNode),
            _groupIndex: typeof opts.groupIndex === 'number' ? opts.groupIndex : 0,
            groupIndex: typeof opts.groupIndex === 'number' ? opts.groupIndex : 0,
            _id: opts.id
        };
    }

    public deleteNode(target: string | number): { deleted: boolean; target: string } {
        const idx = this.resolveNodeIndex(target);
        const rootIdx = this.getRootNodeIndex();
        if (idx === rootIdx) {
            throw new Error('Cannot delete root scene/prefab node');
        }
        this.assertNotSyncedAncestor(idx);
        const node = this.objects[idx];
        const parentIdx = node._parent?.__id__;
        if (typeof parentIdx === 'number' && this.objects[parentIdx] && Array.isArray(this.objects[parentIdx]._children)) {
            this.objects[parentIdx]._children = this.objects[parentIdx]._children.filter((c: any) => c?.__id__ !== idx);
        }
        this.markNodeSubtreeDead(idx);
        return { deleted: true, target: String(target) };
    }

    private markNodeSubtreeDead(idx: number): void {
        const node = this.objects[idx];
        if (!node) return;
        if (Array.isArray(node._children)) {
            for (const ch of node._children) {
                if (typeof ch?.__id__ === 'number') this.markNodeSubtreeDead(ch.__id__);
            }
        }
        if (Array.isArray(node._components)) {
            for (const c of node._components) {
                if (typeof c?.__id__ === 'number') this.objects[c.__id__] = null;
            }
        }
        if (typeof node._prefab?.__id__ === 'number') {
            this.objects[node._prefab.__id__] = null;
        }
        this.objects[idx] = null;
    }

    public transformNode(opts: {
        target: string | number;
        position?: Partial<Vec3Like>;
        rotation?: Partial<Vec3Like>;
        angle?: number;
        scale?: Partial<Vec3Like>;
        size?: Partial<SizeLike>;
        anchor?: Partial<Vec2Like>;
        color?: Partial<ColorLike>;
        opacity?: number;
        name?: string;
        active?: boolean;
        groupIndex?: number;
    }): Parsed2xNodeInfo {
        const idx = this.resolveNodeIndex(opts.target);
        this.assertNotSyncedAncestor(idx);
        if (
            this.isSyncedPrefabRoot(idx) &&
            (opts.size || opts.anchor || opts.color || opts.opacity !== undefined || opts.scale || opts.groupIndex !== undefined)
        ) {
            throw new Error(`Node index ${idx} is a synced prefab root (sync=true); properties other than transform/name/active must be edited in the source .prefab.`);
        }
        const node = this.objects[idx];
        const trs = this.getNodeTrsArray(node).slice();

        if (opts.position) {
            if (typeof opts.position.x === 'number') trs[0] = opts.position.x;
            if (typeof opts.position.y === 'number') trs[1] = opts.position.y;
            if (typeof opts.position.z === 'number') trs[2] = opts.position.z;
        }

        const curEuler = node._eulerAngles || { __type__: 'cc.Vec3', x: 0, y: 0, z: quatToEulerZ(trs[3], trs[4], trs[5], trs[6]) };
        const nextEuler: Vec3Like = {
            x: opts.rotation?.x !== undefined ? opts.rotation.x : Number(curEuler.x || 0),
            y: opts.rotation?.y !== undefined ? opts.rotation.y : Number(curEuler.y || 0),
            z: opts.angle !== undefined ? opts.angle : (opts.rotation?.z !== undefined ? opts.rotation.z : Number(curEuler.z || 0))
        };
        if (opts.rotation || opts.angle !== undefined) {
            const q = eulerToQuat(nextEuler);
            trs[3] = q.x; trs[4] = q.y; trs[5] = q.z; trs[6] = q.w;
            node._eulerAngles = { __type__: 'cc.Vec3', x: nextEuler.x, y: nextEuler.y, z: nextEuler.z };
        }

        if (opts.scale) {
            if (typeof opts.scale.x === 'number') trs[7] = opts.scale.x;
            if (typeof opts.scale.y === 'number') trs[8] = opts.scale.y;
            if (typeof opts.scale.z === 'number') trs[9] = opts.scale.z;
        }

        node._trs = { __type__: 'TypedArray', ctor: 'Float64Array', array: trs };

        if (opts.size) {
            node._contentSize = {
                __type__: 'cc.Size',
                width: opts.size.width ?? node._contentSize?.width ?? 0,
                height: opts.size.height ?? node._contentSize?.height ?? 0
            };
        }
        if (opts.anchor) {
            node._anchorPoint = {
                __type__: 'cc.Vec2',
                x: opts.anchor.x ?? node._anchorPoint?.x ?? 0.5,
                y: opts.anchor.y ?? node._anchorPoint?.y ?? 0.5
            };
        }
        if (opts.color) {
            node._color = {
                __type__: 'cc.Color',
                r: opts.color.r ?? node._color?.r ?? 255,
                g: opts.color.g ?? node._color?.g ?? 255,
                b: opts.color.b ?? node._color?.b ?? 255,
                a: opts.color.a ?? node._color?.a ?? 255
            };
        }
        if (typeof opts.opacity === 'number') node._opacity = opts.opacity;
        if (typeof opts.name === 'string') node._name = opts.name;
        if (typeof opts.active === 'boolean') node._active = opts.active;
        if (typeof opts.groupIndex === 'number') {
            node._groupIndex = opts.groupIndex;
            node.groupIndex = opts.groupIndex;
        }

        return this.getNodeSummary(idx)!;
    }

    public reparentNode(target: string | number, newParent: string | number): { reparented: boolean } {
        const idx = this.resolveNodeIndex(target);
        const newParentIdx = this.resolveNodeIndex(newParent);
        if (idx === this.getRootNodeIndex()) {
            throw new Error('Cannot reparent root node');
        }
        this.assertNotSyncedAncestor(idx);
        this.assertNotSyncedChild(newParentIdx);

        const node = this.objects[idx];
        const oldParentIdx = node._parent?.__id__;
        if (typeof oldParentIdx === 'number' && this.objects[oldParentIdx]) {
            this.objects[oldParentIdx]._children = (this.objects[oldParentIdx]._children || []).filter((c: any) => c?.__id__ !== idx);
        }
        node._parent = { __id__: newParentIdx };
        if (!Array.isArray(this.objects[newParentIdx]._children)) {
            this.objects[newParentIdx]._children = [];
        }
        this.objects[newParentIdx]._children.push({ __id__: idx });
        return { reparented: true };
    }

    public duplicateNode(target: string | number, newName?: string): { index: number; id: string } {
        const srcIdx = this.resolveNodeIndex(target);
        if (srcIdx === this.getRootNodeIndex()) {
            throw new Error('Cannot duplicate root node');
        }
        this.assertNotSyncedAncestor(srcIdx);
        const src = this.objects[srcIdx];
        const parentIdx = src._parent?.__id__ ?? this.getRootNodeIndex();
        this.assertNotSyncedChild(parentIdx);
        const clonedIdx = this.cloneSubtree(srcIdx, parentIdx, newName);
        if (!Array.isArray(this.objects[parentIdx]._children)) {
            this.objects[parentIdx]._children = [];
        }
        this.objects[parentIdx]._children.push({ __id__: clonedIdx });
        const cloned = this.objects[clonedIdx];
        return { index: clonedIdx, id: cloned._id || String(clonedIdx) };
    }

    private cloneSubtree(
        srcIdx: number,
        parentIdx: number,
        overrideName?: string,
        nodeRemap?: Map<number, number>
    ): number {
        const map = nodeRemap || new Map<number, number>();
        const src = this.objects[srcIdx];
        const newIdx = this.objects.length;
        map.set(srcIdx, newIdx);

        const copy = JSON.parse(JSON.stringify(src));
        if (overrideName) copy._name = overrideName;
        copy._parent = { __id__: parentIdx };
        if (!this.isPrefab) copy._id = generateShortId();
        copy._children = [];
        copy._components = [];
        this.objects.push(copy);

        if (src._prefab && typeof src._prefab.__id__ === 'number' && this.objects[src._prefab.__id__]) {
            const pCopy = JSON.parse(JSON.stringify(this.objects[src._prefab.__id__]));
            pCopy.fileId = generateShortId();
            if (typeof pCopy.root?.__id__ === 'number' && map.has(pCopy.root.__id__)) {
                pCopy.root = { __id__: map.get(pCopy.root.__id__)! };
            }
            const pIdx = this.objects.length;
            this.objects.push(pCopy);
            copy._prefab = { __id__: pIdx };
        }

        if (Array.isArray(src._components)) {
            for (const cRef of src._components) {
                const cObj = typeof cRef?.__id__ === 'number' ? this.objects[cRef.__id__] : null;
                if (!cObj) continue;
                const cCopy = JSON.parse(JSON.stringify(cObj));
                cCopy.node = { __id__: newIdx };
                if (!this.isPrefab) cCopy._id = generateShortId();
                const cIdx = this.objects.length;
                this.objects.push(cCopy);
                copy._components.push({ __id__: cIdx });
            }
        }

        if (Array.isArray(src._children)) {
            for (const chRef of src._children) {
                if (typeof chRef?.__id__ === 'number') {
                    const chNewIdx = this.cloneSubtree(chRef.__id__, newIdx, undefined, map);
                    copy._children.push({ __id__: chNewIdx });
                }
            }
        }

        return newIdx;
    }

    public addComponent(target: string | number, componentType: string, properties?: Record<string, any>): { index: number; type: string } {
        const nodeIdx = this.resolveNodeIndex(target);
        this.assertNotSyncedChild(nodeIdx);
        const node = this.objects[nodeIdx];

        const resolvedType = this.registry.resolveNameToCid(componentType);
        const compIdx = this.objects.length;
        const compObj: any = {
            __type__: resolvedType,
            _name: '',
            _objFlags: 0,
            node: { __id__: nodeIdx },
            _enabled: true,
            _id: this.isPrefab ? '' : generateShortId()
        };

        // Add sensible defaults for common 2.4 built-ins
        if (resolvedType === 'cc.Label') {
            Object.assign(compObj, { _N$string: 'Label', _fontSize: 28, _lineHeight: 32 });
        } else if (resolvedType === 'cc.Widget') {
            Object.assign(compObj, { _alignFlags: 0 });
        } else if (resolvedType === 'cc.RigidBody') {
            Object.assign(compObj, { _type: 2, enabledContactListener: false });
        }

        if (properties && typeof properties === 'object') {
            this.applyComponentProps(compObj, properties);
        }

        this.objects.push(compObj);
        if (!Array.isArray(node._components)) node._components = [];
        node._components.push({ __id__: compIdx });
        return { index: compIdx, type: resolvedType };
    }

    public removeComponent(target: string | number, componentType: string): { removed: boolean } {
        const nodeIdx = this.resolveNodeIndex(target);
        this.assertNotSyncedChild(nodeIdx);
        const node = this.objects[nodeIdx];
        const targetLower = componentType.toLowerCase();
        const targetCid = this.registry.resolveNameToCid(componentType).toLowerCase();

        const kept: any[] = [];
        let removed = false;
        for (const cRef of (node._components || [])) {
            const cObj = typeof cRef?.__id__ === 'number' ? this.objects[cRef.__id__] : null;
            if (!cObj) continue;
            const cType = String(cObj.__type__ || '').toLowerCase();
            const cClass = this.registry.resolveTypeToName(cObj.__type__ || '').toLowerCase();
            if (!removed && (cType === targetLower || cType === targetCid || cClass === targetLower)) {
                this.objects[cRef.__id__] = null;
                removed = true;
            } else {
                kept.push(cRef);
            }
        }
        node._components = kept;
        return { removed };
    }

    public getComponents(target: string | number): any[] {
        const nodeIdx = this.resolveNodeIndex(target);
        const node = this.objects[nodeIdx];
        const result: any[] = [];
        for (const cRef of (node._components || [])) {
            const cObj = typeof cRef?.__id__ === 'number' ? this.objects[cRef.__id__] : null;
            if (!cObj) continue;
            result.push({
                index: cRef.__id__,
                type: cObj.__type__,
                className: this.registry.resolveTypeToName(cObj.__type__ || ''),
                enabled: cObj._enabled !== false,
                properties: cObj
            });
        }
        return result;
    }

    public updateComponent(target: string | number, componentType: string, properties: Record<string, any>): { updated: boolean } {
        const nodeIdx = this.resolveNodeIndex(target);
        this.assertNotSyncedChild(nodeIdx);
        const node = this.objects[nodeIdx];
        const targetLower = componentType.toLowerCase();
        const targetCid = this.registry.resolveNameToCid(componentType).toLowerCase();

        for (const cRef of (node._components || [])) {
            const cObj = typeof cRef?.__id__ === 'number' ? this.objects[cRef.__id__] : null;
            if (!cObj) continue;
            const cType = String(cObj.__type__ || '').toLowerCase();
            const cClass = this.registry.resolveTypeToName(cObj.__type__ || '').toLowerCase();
            if (cType === targetLower || cType === targetCid || cClass === targetLower) {
                this.applyComponentProps(cObj, properties);
                return { updated: true };
            }
        }
        throw new Error(`Component '${componentType}' not found on node '${target}'`);
    }

    private applyComponentProps(compObj: any, properties: Record<string, any>): void {
        const cType = compObj.__type__;
        const toUuidRef = (val: any) => (typeof val === 'string' && val ? { __uuid__: val } : val);

        const widgetAlignBits: Record<string, number> = {
            isAlignTop: 1 << 0,
            isAlignVerticalCenter: 1 << 1,
            isAlignBottom: 1 << 2,
            isAlignLeft: 1 << 3,
            isAlignHorizontalCenter: 1 << 4,
            isAlignRight: 1 << 5
        };

        for (const [k, v] of Object.entries(properties)) {
            if (k === 'enabled') {
                compObj._enabled = Boolean(v);
                continue;
            }

            if (cType === 'cc.Label') {
                if (k === 'string') {
                    compObj._string = String(v);
                    compObj._N$string = String(v);
                    continue;
                }
                const labelMap: Record<string, string> = {
                    fontSize: '_fontSize',
                    lineHeight: '_lineHeight',
                    enableWrapText: '_enableWrapText',
                    spacingX: '_spacingX',
                    horizontalAlign: '_N$horizontalAlign',
                    verticalAlign: '_N$verticalAlign',
                    fontFamily: '_N$fontFamily',
                    overflow: '_N$overflow',
                    cacheMode: '_N$cacheMode',
                    useSystemFont: '_isSystemFontUsed',
                    font: '_N$file'
                };
                if (labelMap[k]) {
                    compObj[labelMap[k]] = k === 'font' ? toUuidRef(v) : v;
                    continue;
                }
            }

            if (cType === 'cc.Sprite') {
                const spriteMap: Record<string, string> = {
                    spriteFrame: '_spriteFrame',
                    type: '_type',
                    sizeMode: '_sizeMode',
                    fillType: '_fillType',
                    fillCenter: '_fillCenter',
                    fillStart: '_fillStart',
                    fillRange: '_fillRange',
                    trim: '_isTrimmedMode',
                    spriteAtlas: '_atlas',
                    atlas: '_atlas'
                };
                if (spriteMap[k]) {
                    const isAsset = k === 'spriteFrame' || k === 'spriteAtlas' || k === 'atlas';
                    compObj[spriteMap[k]] = isAsset ? toUuidRef(v) : v;
                    continue;
                }
            }

            if (cType === 'cc.Button') {
                if (k === 'transition') {
                    compObj._N$transition = v;
                    compObj.transition = v;
                    continue;
                }
                if (k === 'pressedColor' || k === 'hoverColor' || k === 'pressedSprite' || k === 'hoverSprite') {
                    const isSprite = k.endsWith('Sprite');
                    const mapped = isSprite ? toUuidRef(v) : v;
                    compObj[`_N$${k}`] = mapped;
                    compObj[k] = mapped;
                    continue;
                }
                const buttonMap: Record<string, string> = {
                    interactable: '_N$interactable',
                    enableAutoGrayEffect: '_N$enableAutoGrayEffect',
                    normalColor: '_N$normalColor',
                    disabledColor: '_N$disabledColor',
                    normalSprite: '_N$normalSprite',
                    disabledSprite: '_N$disabledSprite',
                    target: '_N$target'
                };
                if (buttonMap[k]) {
                    const isSprite = k === 'normalSprite' || k === 'disabledSprite';
                    compObj[buttonMap[k]] = isSprite ? toUuidRef(v) : v;
                    continue;
                }
            }

            if (cType === 'cc.Layout') {
                const layoutMap: Record<string, string> = {
                    type: '_N$layoutType',
                    layoutType: '_N$layoutType',
                    resizeMode: '_resize',
                    cellSize: '_N$cellSize',
                    startAxis: '_N$startAxis',
                    paddingLeft: '_N$paddingLeft',
                    paddingRight: '_N$paddingRight',
                    paddingTop: '_N$paddingTop',
                    paddingBottom: '_N$paddingBottom',
                    spacingX: '_N$spacingX',
                    spacingY: '_N$spacingY',
                    verticalDirection: '_N$verticalDirection',
                    horizontalDirection: '_N$horizontalDirection',
                    affectedByScale: '_N$affectedByScale'
                };
                if (layoutMap[k]) {
                    compObj[layoutMap[k]] = v;
                    continue;
                }
            }

            if (cType === 'cc.Widget') {
                if (widgetAlignBits[k] !== undefined) {
                    const bit = widgetAlignBits[k];
                    const flags = typeof compObj._alignFlags === 'number' ? compObj._alignFlags : 0;
                    compObj._alignFlags = v ? (flags | bit) : (flags & ~bit);
                    continue;
                }
                const widgetMap: Record<string, string> = {
                    top: '_top',
                    bottom: '_bottom',
                    left: '_left',
                    right: '_right',
                    horizontalCenter: '_horizontalCenter',
                    verticalCenter: '_verticalCenter',
                    isAbsoluteTop: '_isAbsTop',
                    isAbsoluteBottom: '_isAbsBottom',
                    isAbsoluteLeft: '_isAbsLeft',
                    isAbsoluteRight: '_isAbsRight',
                    isAbsoluteHorizontalCenter: '_isAbsHorizontalCenter',
                    isAbsoluteVerticalCenter: '_isAbsVerticalCenter',
                    target: '_target'
                };
                if (widgetMap[k]) {
                    compObj[widgetMap[k]] = v;
                    continue;
                }
            }

            if (cType === 'cc.RigidBody' && k === 'type') {
                compObj._type = v;
                continue;
            }

            compObj[k] = v;
        }
    }

    public buildUiTree(parentTarget: string | number, tree: any): { createdRootId: string; count: number } {
        let count = 0;
        const walk = (nodeSpec: any, parentRef: string | number): string => {
            const created = this.createNode({
                name: nodeSpec.name || 'UI_Node',
                parentUuid: String(parentRef),
                position: nodeSpec.position,
                rotation: nodeSpec.rotation,
                scale: nodeSpec.scale,
                size: nodeSpec.size || (nodeSpec.width !== undefined || nodeSpec.height !== undefined
                    ? { width: nodeSpec.width ?? 100, height: nodeSpec.height ?? 100 }
                    : undefined),
                anchor: nodeSpec.anchor,
                active: nodeSpec.active,
                opacity: nodeSpec.opacity,
                color: nodeSpec.color
            });
            count++;
            if (Array.isArray(nodeSpec.components)) {
                for (const c of nodeSpec.components) {
                    const type = c.type || c.componentType;
                    if (!type || type === 'cc.UITransform') continue;
                    this.addComponent(created.index, type, c.properties || c.props);
                }
            }
            if (Array.isArray(nodeSpec.children)) {
                for (const ch of nodeSpec.children) {
                    walk(ch, created.index);
                }
            }
            return created.id;
        };
        const createdRootId = walk(tree, parentTarget);
        return { createdRootId, count };
    }

    /**
     * Remove tombstoned (null) slots and remap every `{ "__id__": oldIdx }` reference.
     */
    private compactAndReindex(): void {
        const indexMap = new Map<number, number>();
        const nextObjects: any[] = [];
        for (let i = 0; i < this.objects.length; i++) {
            if (this.objects[i] !== null && this.objects[i] !== undefined) {
                indexMap.set(i, nextObjects.length);
                nextObjects.push(this.objects[i]);
            }
        }
        const remap = (val: any): any => {
            if (!val || typeof val !== 'object') return val;
            if (Array.isArray(val)) return val.map(remap);
            if (typeof val.__id__ === 'number' && Object.keys(val).length === 1) {
                const mapped = indexMap.get(val.__id__);
                return mapped !== undefined ? { __id__: mapped } : null;
            }
            for (const k of Object.keys(val)) {
                val[k] = remap(val[k]);
            }
            return val;
        };
        this.objects = nextObjects.map(remap);
    }

    public static diffPrefabs(sourceFile: string, targetFile: string): any {
        const a = new FireAstDocument(sourceFile);
        const b = new FireAstDocument(targetFile);
        a.load();
        b.load();
        const flatA = a.flattenNodes();
        const flatB = b.flattenNodes();
        const mapA = new Map(flatA.map(n => [n.path, n]));
        const mapB = new Map(flatB.map(n => [n.path, n]));

        const added: string[] = [];
        const removed: string[] = [];
        const modified: Array<{ path: string; changes: Record<string, { from: any; to: any }> }> = [];

        for (const [p, nb] of mapB.entries()) {
            const na = mapA.get(p);
            if (!na) {
                added.push(p);
                continue;
            }
            const changes: Record<string, { from: any; to: any }> = {};
            if (na.active !== nb.active) changes.active = { from: na.active, to: nb.active };
            if (JSON.stringify(na.position) !== JSON.stringify(nb.position)) changes.position = { from: na.position, to: nb.position };
            if (JSON.stringify(na.size) !== JSON.stringify(nb.size)) changes.size = { from: na.size, to: nb.size };
            if (JSON.stringify(na.scale) !== JSON.stringify(nb.scale)) changes.scale = { from: na.scale, to: nb.scale };
            const compsA = na.components.map(c => c.className).sort();
            const compsB = nb.components.map(c => c.className).sort();
            if (JSON.stringify(compsA) !== JSON.stringify(compsB)) {
                changes.components = { from: compsA, to: compsB };
            }
            if (Object.keys(changes).length > 0) {
                modified.push({ path: p, changes });
            }
        }
        for (const p of mapA.keys()) {
            if (!mapB.has(p)) removed.push(p);
        }

        return {
            sourceFile: a.filePath,
            targetFile: b.filePath,
            identical: added.length === 0 && removed.length === 0 && modified.length === 0,
            added,
            removed,
            modified
        };
    }

    public static createEmptyFireScene(sceneName: string): any[] {
        return [
            {
                __type__: 'cc.SceneAsset',
                _name: sceneName,
                _objFlags: 0,
                _native: '',
                scene: { __id__: 1 }
            },
            {
                __type__: 'cc.Scene',
                _objFlags: 0,
                _parent: null,
                _children: [{ __id__: 2 }],
                _active: true,
                _components: [],
                _prefab: null,
                _opacity: 255,
                _color: { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 },
                _contentSize: { __type__: 'cc.Size', width: 0, height: 0 },
                _anchorPoint: { __type__: 'cc.Vec2', x: 0, y: 0 },
                _trs: createTrs(),
                _is3DNode: true,
                _groupIndex: 0,
                groupIndex: 0,
                autoReleaseAssets: false,
                _id: compressUuid(generateShortId(), true) || generateShortId()
            },
            {
                __type__: 'cc.Node',
                _name: 'Canvas',
                _objFlags: 0,
                _parent: { __id__: 1 },
                _children: [],
                _active: true,
                _components: [{ __id__: 3 }],
                _prefab: null,
                _opacity: 255,
                _color: { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 },
                _contentSize: { __type__: 'cc.Size', width: 960, height: 640 },
                _anchorPoint: { __type__: 'cc.Vec2', x: 0.5, y: 0.5 },
                _trs: createTrs({ x: 480, y: 320, z: 0 }),
                _eulerAngles: { __type__: 'cc.Vec3', x: 0, y: 0, z: 0 },
                _skewX: 0,
                _skewY: 0,
                _is3DNode: false,
                _groupIndex: 0,
                groupIndex: 0,
                _id: generateShortId()
            },
            {
                __type__: 'cc.Canvas',
                _name: '',
                _objFlags: 0,
                node: { __id__: 2 },
                _enabled: true,
                _designResolution: { __type__: 'cc.Size', width: 960, height: 640 },
                _fitWidth: false,
                _fitHeight: true,
                _id: generateShortId()
            }
        ];
    }
}
