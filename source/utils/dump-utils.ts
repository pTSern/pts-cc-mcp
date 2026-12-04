/**
 * Helpers for the editor's node / component "dump" objects (the result of `scene` -> `query-node`).
 *
 * A component entry in `dump.__comps__` looks like:
 *   { type: "Test_Next",            // class name ("cc.Sprite" for engine classes)
 *     cid:  "622d5IGiaFC4q6cBEBcFVCX", // compressed script id (same as `type` for engine classes)
 *     value: { uuid: { value }, enabled: { value }, <property>: { value, type, ... }, ... } }
 *
 * Every tool must read these fields the same way; reading `__type__` (which does not exist here) or
 * preferring `cid` over `type` is what made component types show up as "Unknown" or as a compressed id.
 */

/** Class name of a component dump ("cc.Sprite", "Test_Next"). */
export function compTypeOf(comp: any): string {
    if (!comp || typeof comp !== 'object') return 'Unknown';
    return comp.type || comp.__type__ || comp.cid || 'Unknown';
}

/** Compressed class id of a component dump (equal to the class name for engine classes). */
export function compCidOf(comp: any): string {
    if (!comp || typeof comp !== 'object') return '';
    return comp.cid || comp.type || '';
}

export function compUuidOf(comp: any): string | null {
    const uuid = comp?.value?.uuid?.value ?? comp?.uuid?.value ?? comp?.uuid;
    return typeof uuid === 'string' && uuid ? uuid : null;
}

export function compEnabledOf(comp: any): boolean {
    const enabled = comp?.value?.enabled?.value ?? comp?.enabled?.value ?? comp?.enabled;
    return enabled !== false;
}

/**
 * Does this component dump match the type the caller asked for?
 * Accepts the class name, the compressed id, and the class name with or without the "cc." prefix.
 */
export function compMatches(comp: any, wanted: string): boolean {
    if (!wanted || typeof wanted !== 'string') return false;
    const type = compTypeOf(comp);
    const cid = compCidOf(comp);
    if (wanted === type || wanted === cid) return true;
    const strip = (name: string) => (name.startsWith('cc.') ? name.slice(3) : name);
    return strip(wanted) === strip(type) && (wanted.startsWith('cc.') || type.startsWith('cc.'));
}

/** Indexes (within `__comps__`) of every component of the given type. */
export function findCompIndexes(nodeDump: any, wanted: string): number[] {
    const comps: any[] = Array.isArray(nodeDump?.__comps__) ? nodeDump.__comps__ : [];
    const out: number[] = [];
    comps.forEach((comp, index) => {
        if (compMatches(comp, wanted)) out.push(index);
    });
    return out;
}

/** Plain value of a node dump field such as `name`, `active`, `position`. */
export function dumpValue<T = any>(field: any, fallback: T): T {
    if (field && typeof field === 'object' && 'value' in field) {
        return field.value === undefined || field.value === null ? fallback : (field.value as T);
    }
    return field === undefined || field === null ? fallback : (field as T);
}

/** In prefab-edit mode the editor puts the prefab under this hidden node; the hierarchy panel does not show it. */
export const PREFAB_WRAPPER_NAME = 'should_hide_in_hierarchy';

/**
 * Walk the answer of `scene` -> `query-node-tree`.
 * Node paths are the ones the hierarchy panel shows: the scene root and the prefab-mode wrapper are not part
 * of a path and are not visited. `parent` is the real parent node (the root or the wrapper for top-level nodes).
 */
export function walkNodeTree(tree: any, visit: (node: any, nodePath: string, parent: any | null) => void): void {
    if (!tree) return;
    const walk = (node: any, parentPath: string, parent: any | null, transparent: boolean, depth: number) => {
        const nodePath = transparent ? parentPath : (parentPath ? `${parentPath}/${node.name}` : node.name);
        if (!transparent) visit(node, nodePath, parent);
        for (const child of node.children || []) {
            const isWrapper = depth === 0 && child.name === PREFAB_WRAPPER_NAME;
            walk(child, nodePath, node, isWrapper, depth + 1);
        }
    };
    walk(tree, '', null, true, 0);
}
