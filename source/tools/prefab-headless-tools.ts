import * as fs from 'fs';
import * as path from 'path';
import { ToolResponse } from '../types';
import { PrefabAstParser } from '../utils/prefab-ast-parser';
import { AssetResolver } from '../utils/asset-resolver';
import { HeadlessEditTools } from './headless-edit-tools';

declare const Editor: any;

export class PrefabHeadlessTools {
    private resolver: AssetResolver = new AssetResolver();

    private resolveToDiskPath(assetPathOrUrl: string): string {
        // '' when the path is not a .prefab / .scene inside this project's asset folders
        return HeadlessEditTools.getInstance().resolveToDiskPath(assetPathOrUrl);
    }

    private getProjectRoot(): string {
        if (typeof Editor !== 'undefined' && Editor?.Project?.path) {
            return Editor.Project.path;
        }
        return path.resolve(__dirname, '../../../..');
    }

    /**
     * Tool 1: Diff two prefabs headlessly side-by-side
     */
    public async diff(args: {
        sourcePrefab?: string;
        targetPrefab?: string;
        prefabPathA?: string;
        prefabPathB?: string;
        sourcePath?: string;
        targetPath?: string;
        ignoreProperties?: string[];
        filterComponents?: string[];
        detailed?: boolean;
    }): Promise<ToolResponse> {
        try {
            const rawSource = args.sourcePrefab || args.prefabPathA || args.sourcePath;
            const rawTarget = args.targetPrefab || args.prefabPathB || args.targetPath;

            if (!rawSource) {
                return { success: false, error: 'diff requires sourcePrefab (or prefabPathA)' };
            }
            if (!rawTarget) {
                return { success: false, error: 'diff requires targetPrefab (or prefabPathB)' };
            }

            const sourceFile = this.resolveToDiskPath(rawSource);
            const targetFile = this.resolveToDiskPath(rawTarget);

            if (!fs.existsSync(sourceFile)) {
                return { success: false, error: `Source prefab not found: ${rawSource}` };
            }
            if (!fs.existsSync(targetFile)) {
                return { success: false, error: `Target prefab not found: ${rawTarget}` };
            }

            const [sourceParser, targetParser] = await Promise.all([
                PrefabAstParser.loadFromFile(sourceFile),
                PrefabAstParser.loadFromFile(targetFile)
            ]);

            const sourceRoot = sourceParser.getRootNode();
            const targetRoot = targetParser.getRootNode();

            if (!sourceRoot || !targetRoot) {
                return { success: false, error: 'Failed to parse root nodes from one or both prefabs' };
            }

            const ignored = new Set(args.ignoreProperties || ['_id', 'fileId', '__prefab', '_prefab', '_objFlags', '__editorExtras__']);
            const filterComp = args.filterComponents && args.filterComponents.length > 0
                ? new Set(args.filterComponents.map(c => c.toLowerCase()))
                : null;
            const MAX_DIFFS = 300;

            // Every node of both files, keyed by its path below the root ("" is the root itself)
            const indexNodes = (parser: PrefabAstParser, rootItem: { id: number; path: string }) => {
                const byPath = new Map<string, number>();
                const pathById = new Map<number, string>();
                const walk = (id: number, relPath: string) => {
                    // Two siblings with one name: keep them apart with an index so neither is skipped
                    let key = relPath;
                    for (let n = 2; byPath.has(key); n++) key = `${relPath}#${n}`;
                    byPath.set(key, id);
                    pathById.set(id, key);
                    const node = parser.getItem(id);
                    for (const ref of node?._children || []) {
                        const child = ref && parser.getItem(ref.__id__);
                        if (child) walk(ref.__id__, key ? `${key}/${child._name || `id_${ref.__id__}`}` : (child._name || `id_${ref.__id__}`));
                    }
                };
                walk(rootItem.id, '');
                return { byPath, pathById };
            };
            const sourceIndex = indexNodes(sourceParser, sourceRoot);
            const targetIndex = indexNodes(targetParser, targetRoot);

            // References are compared by what they point at, not by array position (ids differ between files)
            const normalize = (parser: PrefabAstParser, pathById: Map<number, string>, value: any, depth: number = 0): any => {
                if (value === null || value === undefined || typeof value !== 'object') return value;
                if (depth > 8) return '[...]';
                if (typeof value.__id__ === 'number') {
                    const target = parser.getItem(value.__id__);
                    if (!target) return { $missing: true };
                    if (target.__type__ === 'cc.Node' || target.__type__ === 'cc.Scene') {
                        return { $node: pathById.has(value.__id__) ? pathById.get(value.__id__) : `(outside)${target._name || ''}` };
                    }
                    if (target.node && typeof target.node.__id__ === 'number') {
                        return { $component: target.__type__, $node: pathById.get(target.node.__id__) ?? '(outside)' };
                    }
                    return normalize(parser, pathById, target, depth + 1);
                }
                if (Array.isArray(value)) return value.map(item => normalize(parser, pathById, item, depth + 1));
                const out: Record<string, any> = {};
                for (const key of Object.keys(value)) {
                    if (ignored.has(key)) continue;
                    out[key] = normalize(parser, pathById, value[key], depth + 1);
                }
                return out;
            };

            const nodesOnlyInSource: string[] = [];
            const nodesOnlyInTarget: string[] = [];
            const sourceOnly: string[] = [];
            const targetOnly: string[] = [];
            const identicalComponents: string[] = [];
            const propertyDiffs: Array<{ node: string; component: string; property: string; sourceValue: any; targetValue: any }> = [];
            let totalDiffs = 0;
            const addDiff = (node: string, component: string, property: string, sourceValue: any, targetValue: any) => {
                totalDiffs++;
                if (propertyDiffs.length < MAX_DIFFS) propertyDiffs.push({ node: node || '(root)', component, property, sourceValue, targetValue });
            };
            const label = (nodePath: string, name: string) => (nodePath ? `${nodePath} › ${name}` : name);

            for (const nodePath of targetIndex.byPath.keys()) {
                if (!sourceIndex.byPath.has(nodePath)) nodesOnlyInTarget.push(nodePath);
            }

            const NODE_FIELDS = ['_name', '_active', '_lpos', '_lrot', '_lscale', '_layer', '_mobility'];
            for (const [nodePath, sourceId] of sourceIndex.byPath.entries()) {
                const targetId = targetIndex.byPath.get(nodePath);
                if (targetId === undefined) {
                    nodesOnlyInSource.push(nodePath);
                    continue;
                }
                const sourceNode = sourceParser.getItem(sourceId);
                const targetNode = targetParser.getItem(targetId);

                // Node fields (the two roots may be named differently; that is not a difference inside the tree)
                if (!filterComp) {
                    for (const field of NODE_FIELDS) {
                        if (ignored.has(field) || (field === '_name' && nodePath === '')) continue;
                        const sVal = normalize(sourceParser, sourceIndex.pathById, sourceNode[field]);
                        const tVal = normalize(targetParser, targetIndex.pathById, targetNode[field]);
                        if (JSON.stringify(sVal) !== JSON.stringify(tVal)) addDiff(nodePath, '(node)', field, sVal, tVal);
                    }
                }

                // Components, paired by type and by order within the type
                const keyed = (parser: PrefabAstParser, id: number) => {
                    const seen = new Map<string, number>();
                    const out = new Map<string, any>();
                    for (const c of parser.getComponents(id)) {
                        const name = c.className || c.type;
                        if (filterComp && !filterComp.has(name.toLowerCase()) && !filterComp.has(c.type.toLowerCase())) continue;
                        const count = seen.get(name) || 0;
                        seen.set(name, count + 1);
                        out.set(count === 0 ? name : `${name}#${count + 1}`, c.comp);
                    }
                    return out;
                };
                const sourceComps = keyed(sourceParser, sourceId);
                const targetComps = keyed(targetParser, targetId);

                for (const [name, comp] of sourceComps.entries()) {
                    const other = targetComps.get(name);
                    if (!other) {
                        sourceOnly.push(label(nodePath, name));
                        continue;
                    }
                    let same = true;
                    for (const prop of new Set([...Object.keys(comp), ...Object.keys(other)])) {
                        if (ignored.has(prop) || prop === 'node') continue;
                        const sVal = normalize(sourceParser, sourceIndex.pathById, comp[prop]);
                        const tVal = normalize(targetParser, targetIndex.pathById, other[prop]);
                        if (JSON.stringify(sVal) !== JSON.stringify(tVal)) {
                            same = false;
                            addDiff(nodePath, name, prop, sVal, tVal);
                        }
                    }
                    if (same) identicalComponents.push(label(nodePath, name));
                }
                for (const name of targetComps.keys()) {
                    if (!sourceComps.has(name)) targetOnly.push(label(nodePath, name));
                }
            }

            // Structure comparison (direct children of the root, kept for callers that read it)
            const childNames = (parser: PrefabAstParser, rootNode: any) => (rootNode._children || []).map((ref: any) => {
                const child = parser.getItem(ref.__id__);
                return child?._name || `id_${ref.__id__}`;
            });
            const sourceChildren = childNames(sourceParser, sourceRoot.node);
            const targetChildren = childNames(targetParser, targetRoot.node);

            const identical = totalDiffs === 0 && nodesOnlyInSource.length === 0 && nodesOnlyInTarget.length === 0
                && sourceOnly.length === 0 && targetOnly.length === 0;

            return {
                success: true,
                message: identical
                    ? `${path.basename(sourceFile)} and ${path.basename(targetFile)} are the same (${sourceIndex.byPath.size} nodes compared)`
                    : `Compared ${path.basename(sourceFile)} with ${path.basename(targetFile)}: ${totalDiffs} property difference(s), `
                        + `${nodesOnlyInSource.length + nodesOnlyInTarget.length} node(s) and ${sourceOnly.length + targetOnly.length} component(s) on one side only`,
                data: {
                    source: path.basename(sourceFile),
                    target: path.basename(targetFile),
                    identical,
                    nodesCompared: sourceIndex.byPath.size - nodesOnlyInSource.length,
                    structureDiff: {
                        nodesOnlyInSource,
                        nodesOnlyInTarget,
                        sourceChildren,
                        targetChildren,
                        childrenMatch: nodesOnlyInSource.length === 0 && nodesOnlyInTarget.length === 0
                    },
                    componentsDiff: {
                        sourceOnly,
                        targetOnly
                    },
                    identicalComponentCount: identicalComponents.length,
                    propertyDiff: propertyDiffs,
                    propertyDiffCount: totalDiffs,
                    ...(totalDiffs > propertyDiffs.length ? { truncated: `Only the first ${MAX_DIFFS} of ${totalDiffs} property differences are listed; narrow with filterComponents` } : {})
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Prefab diff failed: ${error?.message || error}`
            };
        }
    }

    /**
     * Tool 2: Deeply inspect prefab node tree and components offline
     */
    public async inspectHeadless(args: {
        prefabPath?: string;
        path?: string;
        targetPrefab?: string;
        targetNode?: string;
        includeComponents?: boolean;
        resolveReferences?: boolean;
    }): Promise<ToolResponse> {
        try {
            const rawPath = args.prefabPath || args.path || args.targetPrefab;
            if (!rawPath) {
                return { success: false, error: 'inspect_headless requires prefabPath' };
            }
            const diskPath = this.resolveToDiskPath(rawPath);
            if (!fs.existsSync(diskPath)) {
                return { success: false, error: `Prefab file not found: ${rawPath}` };
            }

            const parser = await PrefabAstParser.loadFromFile(diskPath);
            const target = args.targetNode
                ? parser.findNodeByPath(args.targetNode)
                : parser.getRootNode();

            if (!target) {
                return {
                    success: false,
                    error: `Target node "${args.targetNode}" not found in prefab ${path.basename(diskPath)}`
                };
            }

            const node = target.node;
            const includeComps = args.includeComponents !== false;
            const resolveRefs = args.resolveReferences !== false;

            const componentsData: any[] = [];
            if (includeComps) {
                const components = parser.getComponents(target.id);
                for (const item of components) {
                    const compObj = item.comp;
                    const cleanedProps: Record<string, any> = {};

                    for (const [k, v] of Object.entries(compObj)) {
                        if (k === '__prefab' || k === 'fileId' || k === '_id' || k === '_objFlags') continue;
                        cleanedProps[k] = resolveRefs ? parser.resolveValueWithPointers(v) : v;
                    }

                    componentsData.push({
                        id: item.id,
                        type: item.type,
                        className: item.className || item.type,
                        properties: cleanedProps
                    });
                }
            }

            // Extract contentSize from UITransform if available
            let size = { width: 0, height: 0 };
            const uiTransform = componentsData.find(c => c.type === 'cc.UITransform');
            if (uiTransform?.properties?._contentSize) {
                size = uiTransform.properties._contentSize;
            }

            // Children summary
            const children = (node._children || []).map((ref: any) => {
                const child = parser.getItem(ref.__id__);
                return {
                    id: ref.__id__,
                    name: child?._name || `id_${ref.__id__}`,
                    active: child?._active !== false
                };
            });

            return {
                success: true,
                message: `Inspected node "${target.name}" in ${path.basename(diskPath)}`,
                data: {
                    id: target.id,
                    name: target.name,
                    path: target.path,
                    active: node._active !== false,
                    position: node._lpos || { x: 0, y: 0, z: 0 },
                    rotation: node._lrot || { x: 0, y: 0, z: 0, w: 1 },
                    scale: node._lscale || { x: 1, y: 1, z: 1 },
                    size,
                    components: componentsData,
                    children
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Prefab headless inspect failed: ${error?.message || error}`
            };
        }
    }

    /**
     * Tool 5: Batch edit background prefabs headlessly
     */
    public async batchEditHeadless(args: {
        files: string[];
        operations: Array<any>;
        dryRun?: boolean;
    }): Promise<ToolResponse> {
        return await HeadlessEditTools.getInstance().batchEditFiles({
            files: args.files,
            operations: args.operations,
            dryRun: args.dryRun
        });
    }

    private notifyAssetDb(filePath: string): void {
        try {
            if (typeof Editor !== 'undefined' && Editor?.Message?.send) {
                const projectRoot = this.getProjectRoot();
                const rel = path.relative(projectRoot, filePath).replace(/\\/g, '/');
                Editor.Message.send('asset-db', 'refresh-asset', `db://${rel}`);
            }
        } catch {
            // Ignore if Editor IPC is not available
        }
    }
}
