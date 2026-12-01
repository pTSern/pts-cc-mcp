/**
 * Cocos Creator 2.4.x Scene Script (`scene-script` entry in package.json).
 * Runs inside the Main Window Renderer process with direct access to:
 *   cc, cc.director, cc.engine, _Scene, Editor.Selection, Editor.serialize,
 *   Editor.getNodeDump, Editor.setPropertyByPath, scene://edit-mode,
 *   packages://scene/panel/tools/camera, and game-window.
 *
 * CRITICAL CREATOR 2.4.x CONTRACT (`editor/builtin/scene/panel/scene.js:217`):
 * Every property exported on `module.exports` MUST be a function.
 * Any non-function export causes the engine loader to abort registering all subsequent methods!
 */

declare const Editor: any;
declare const cc: any;
declare const _Scene: any;

function replyOk(event: any, data?: any): void {
    if (event && typeof event.reply === 'function') {
        event.reply(null, data);
    }
}

function replyErr(event: any, err: any): void {
    const error = err instanceof Error ? err : new Error(String(err && err.message ? err.message : err));
    if (event && typeof event.reply === 'function') {
        event.reply(error);
    }
}

function safeCall(event: any, fn: () => any): void {
    try {
        const res = fn();
        if (res && typeof res.then === 'function') {
            res.then((val: any) => replyOk(event, val)).catch((e: any) => replyErr(event, e));
        } else {
            replyOk(event, res);
        }
    } catch (err) {
        replyErr(event, err);
    }
}

function resolveNode(ref: any): any {
    const scene = cc.director.getScene();
    if (!scene) throw new Error('No active scene loaded');
    if (ref === undefined || ref === null || ref === '' || ref === 'root') {
        return scene;
    }
    const key = String(ref).trim();
    const byId = cc.engine.getInstanceById(key);
    if (byId) return byId;

    const clean = key.replace(/^\/+|\/+$/g, '');
    const byPath = cc.find(clean, scene);
    if (byPath) return byPath;

    // Recursive exact name match fallback
    const findByName = (n: any): any => {
        if (n.name === clean) return n;
        for (const c of (n.children || [])) {
            const found = findByName(c);
            if (found) return found;
        }
        return null;
    };
    const found = findByName(scene);
    if (found) return found;
    throw new Error(`Node not found: '${key}'`);
}

function getNodePath(node: any): string {
    const parts: string[] = [];
    let cur = node;
    while (cur && !(cur instanceof cc.Scene)) {
        parts.unshift(cur.name || 'Node');
        cur = cur.parent;
    }
    return parts.join('/');
}

function resolveComponentClass(typeNameOrId: string): any {
    if (!typeNameOrId) return null;
    let ctor = cc.js.getClassByName(typeNameOrId);
    if (ctor) return ctor;
    ctor = cc.js._getClassById(typeNameOrId);
    if (ctor) return ctor;
    // Try registered classes case-insensitive match
    const lower = typeNameOrId.toLowerCase();
    const names = cc.js._registeredClassNames || {};
    for (const key of Object.keys(names)) {
        if (key.toLowerCase() === lower) return names[key];
    }
    const ids = cc.js._registeredClassIds || {};
    for (const id of Object.keys(ids)) {
        const c = ids[id];
        const cname = cc.js.getClassName(c);
        if (cname && cname.toLowerCase() === lower) return c;
    }
    return null;
}

function serializeNodeSummary(node: any, includeComponents: boolean = true): any {
    const scaleZ = typeof node.scaleZ === 'number' ? node.scaleZ : 1;
    const info: any = {
        uuid: node.uuid,
        name: node.name,
        path: getNodePath(node),
        active: node.active,
        position: { x: Number(node.x || 0), y: Number(node.y || 0), z: Number(node.z || 0) },
        rotation: {
            x: Number(node.eulerAngles ? node.eulerAngles.x : 0),
            y: Number(node.eulerAngles ? node.eulerAngles.y : 0),
            z: Number(node.angle || 0)
        },
        angle: Number(node.angle || 0),
        scale: { x: Number(node.scaleX ?? 1), y: Number(node.scaleY ?? 1), z: Number(scaleZ) },
        size: { width: Number(node.width || 0), height: Number(node.height || 0) },
        anchor: { x: Number(node.anchorX ?? 0.5), y: Number(node.anchorY ?? 0.5) },
        color: node.color ? { r: node.color.r, g: node.color.g, b: node.color.b, a: node.color.a } : undefined,
        opacity: typeof node.opacity === 'number' ? node.opacity : 255,
        group: node.group,
        groupIndex: node.groupIndex,
        is3DNode: Boolean(node.is3DNode),
        zIndex: node.zIndex,
        childCount: Array.isArray(node.children) ? node.children.length : 0
    };
    if (includeComponents && Array.isArray(node._components)) {
        info.components = node._components.map((c: any) => ({
            uuid: c.uuid,
            type: cc.js.getClassName(c),
            cid: c.__cid__ || cc.js._getClassId(c.constructor),
            enabled: c.enabled
        }));
    }
    return info;
}

function buildHierarchyTree(node: any, depth: number, maxDepth: number, includeComponents: boolean): any {
    const item = serializeNodeSummary(node, includeComponents);
    if (maxDepth < 0 || depth < maxDepth) {
        item.children = (node.children || []).map((ch: any) =>
            buildHierarchyTree(ch, depth + 1, maxDepth, includeComponents)
        );
    } else {
        item.children = [];
    }
    return item;
}

function loadAssetByUuidAsync(uuid: string): Promise<any> {
    return new Promise((resolve, reject) => {
        if (!uuid) return resolve(null);
        cc.assetManager.loadAny(uuid, (err: any, asset: any) => {
            if (err) reject(err);
            else resolve(asset);
        });
    });
}

function repaintScene(): void {
    try { cc.engine.repaintInEditMode(); } catch {}
}

function getEditModeModule(): any {
    return Editor.require('scene://edit-mode');
}

function getCameraModule(): any {
    return Editor.require('packages://scene/panel/tools/camera');
}

// ======================== Exported Pure Scene-Script Functions ========================

function getCurrentSceneInfo(event: any): void {
    safeCall(event, () => {
        const scene = cc.director.getScene();
        if (!scene) return { loaded: false };
        const editMode = getEditModeModule();
        const curMode = editMode ? editMode.curMode() : { name: 'scene', title: '' };
        const sceneUuid = Editor.remote && Editor.remote.currentSceneUuid ? Editor.remote.currentSceneUuid : '';
        const sceneUrl = sceneUuid && Editor.assetdb && Editor.assetdb.remote
            ? Editor.assetdb.remote.uuidToUrl(sceneUuid)
            : '';

        let nodeCount = 0;
        let componentCount = 0;
        const countWalk = (n: any) => {
            nodeCount++;
            componentCount += Array.isArray(n._components) ? n._components.length : 0;
            for (const c of (n.children || [])) countWalk(c);
        };
        countWalk(scene);

        return {
            loaded: true,
            name: scene.name,
            uuid: sceneUuid || scene.uuid,
            url: sceneUrl,
            editMode: curMode ? curMode.name : 'scene',
            editTitle: curMode ? curMode.title : '',
            dirty: Boolean(_Scene && _Scene.Undo && _Scene.Undo.dirty()),
            nodeCount,
            componentCount
        };
    });
}

function getSceneHierarchy(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const scene = cc.director.getScene();
        if (!scene) throw new Error('No active scene');
        const maxDepth = typeof payload.maxDepth === 'number' ? payload.maxDepth : 10;
        const includeComponents = payload.includeComponents !== false;
        const root = payload.rootUuid ? resolveNode(payload.rootUuid) : scene;
        return buildHierarchyTree(root, 0, maxDepth, includeComponents);
    });
}

function queryNode(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const ref = payload.nodeUuid || payload.uuid || payload.nodePath || payload.path || payload.name;
        const node = resolveNode(ref);
        const summary = serializeNodeSummary(node, true);
        if (payload.includeDump && typeof Editor.getNodeDump === 'function') {
            try {
                summary.dump = Editor.getNodeDump(node);
            } catch {}
        }
        return summary;
    });
}

function findNodes(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const scene = cc.director.getScene();
        if (!scene) throw new Error('No active scene');
        const pattern = String(payload.pattern || payload.name || '').trim().toLowerCase();
        const compFilter = String(payload.component || '').trim().toLowerCase();
        const activeOnly = Boolean(payload.activeOnly);
        const maxResults = typeof payload.limit === 'number' ? payload.limit : 200;

        const matches: any[] = [];
        const walk = (n: any) => {
            if (matches.length >= maxResults) return;
            if (!(n instanceof cc.Scene)) {
                const nName = String(n.name || '').toLowerCase();
                const nPath = getNodePath(n).toLowerCase();
                let ok = true;
                if (activeOnly && !n.active) ok = false;
                if (ok && pattern && !nName.includes(pattern) && !nPath.includes(pattern)) ok = false;
                if (ok && compFilter) {
                    const has = (n._components || []).some((c: any) => {
                        const cn = String(cc.js.getClassName(c) || '').toLowerCase();
                        return cn === compFilter || cn.includes(compFilter);
                    });
                    if (!has) ok = false;
                }
                if (ok) matches.push(serializeNodeSummary(n, true));
            }
            for (const c of (n.children || [])) walk(c);
        };
        walk(scene);
        return matches;
    });
}

function createNode(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const parent = resolveNode(payload.parentUuid || payload.parentPath || payload.parent || 'root');
        const node = new cc.Node(payload.name || 'New Node');
        node.parent = parent;

        if (payload.position) {
            const p = payload.position;
            node.setPosition(p.x ?? 0, p.y ?? 0, p.z ?? 0);
        }
        if (payload.rotation) {
            if (typeof payload.rotation.z === 'number') node.angle = payload.rotation.z;
            if (payload.is3DNode || payload.rotation.x || payload.rotation.y) {
                node.eulerAngles = cc.v3(payload.rotation.x ?? 0, payload.rotation.y ?? 0, payload.rotation.z ?? 0);
            }
        } else if (typeof payload.angle === 'number') {
            node.angle = payload.angle;
        }
        if (payload.scale) {
            node.setScale(payload.scale.x ?? 1, payload.scale.y ?? 1, payload.scale.z ?? 1);
        }
        if (payload.size) {
            node.setContentSize(payload.size.width ?? 100, payload.size.height ?? 100);
        }
        if (payload.anchor) {
            node.setAnchorPoint(payload.anchor.x ?? 0.5, payload.anchor.y ?? 0.5);
        }
        if (typeof payload.active === 'boolean') node.active = payload.active;
        if (typeof payload.opacity === 'number') node.opacity = payload.opacity;
        if (payload.color) {
            node.color = cc.color(payload.color.r ?? 255, payload.color.g ?? 255, payload.color.b ?? 255, payload.color.a ?? 255);
        }
        if (typeof payload.groupIndex === 'number') node.groupIndex = payload.groupIndex;

        if (_Scene && _Scene.Undo) {
            _Scene.Undo.recordCreateNode(node.uuid);
            _Scene.Undo.commit();
        }
        repaintScene();
        return serializeNodeSummary(node, true);
    });
}

function deleteNodes(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const refs = Array.isArray(payload.nodeUuids) ? payload.nodeUuids : [payload.nodeUuid || payload.nodePath];
        const deleted: string[] = [];
        for (const ref of refs) {
            if (!ref) continue;
            const node = resolveNode(ref);
            if (node instanceof cc.Scene) throw new Error('Cannot delete root scene');
            if (_Scene && _Scene.Undo) _Scene.Undo.recordDeleteNode(node.uuid);
            const id = node.uuid;
            node.destroy();
            deleted.push(id);
        }
        cc.Object._deferredDestroy();
        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return { deleted };
    });
}

function duplicateNodes(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        if (node instanceof cc.Scene) throw new Error('Cannot duplicate root scene');
        const dup = cc.instantiate(node);
        dup.parent = node.parent;
        if (payload.newName) dup.name = payload.newName;
        if (_Scene && _Scene.Undo) {
            _Scene.Undo.recordCreateNode(dup.uuid);
            _Scene.Undo.commit();
        }
        repaintScene();
        return serializeNodeSummary(dup, true);
    });
}

function transformNode(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath || payload.uuid);
        if (_Scene && _Scene.Undo) _Scene.Undo.recordNode(node.uuid);

        if (payload.position) {
            node.setPosition(
                payload.position.x !== undefined ? payload.position.x : node.x,
                payload.position.y !== undefined ? payload.position.y : node.y,
                payload.position.z !== undefined ? payload.position.z : node.z
            );
        }
        if (payload.rotation) {
            const rx = payload.rotation.x !== undefined ? payload.rotation.x : (node.eulerAngles ? node.eulerAngles.x : 0);
            const ry = payload.rotation.y !== undefined ? payload.rotation.y : (node.eulerAngles ? node.eulerAngles.y : 0);
            const rz = payload.rotation.z !== undefined ? payload.rotation.z : node.angle;
            if (node.is3DNode || rx !== 0 || ry !== 0) {
                node.eulerAngles = cc.v3(rx, ry, rz);
            } else {
                node.angle = rz;
            }
        }
        if (typeof payload.angle === 'number') node.angle = payload.angle;
        if (payload.scale) {
            node.setScale(
                payload.scale.x !== undefined ? payload.scale.x : node.scaleX,
                payload.scale.y !== undefined ? payload.scale.y : node.scaleY,
                payload.scale.z !== undefined ? payload.scale.z : (node.scaleZ ?? 1)
            );
        }
        if (payload.size) {
            node.setContentSize(
                payload.size.width !== undefined ? payload.size.width : node.width,
                payload.size.height !== undefined ? payload.size.height : node.height
            );
        }
        if (payload.anchor) {
            node.setAnchorPoint(
                payload.anchor.x !== undefined ? payload.anchor.x : node.anchorX,
                payload.anchor.y !== undefined ? payload.anchor.y : node.anchorY
            );
        }
        if (typeof payload.name === 'string') node.name = payload.name;
        if (typeof payload.active === 'boolean') node.active = payload.active;
        if (typeof payload.opacity === 'number') node.opacity = payload.opacity;
        if (payload.color) {
            node.color = cc.color(
                payload.color.r ?? node.color.r,
                payload.color.g ?? node.color.g,
                payload.color.b ?? node.color.b,
                payload.color.a ?? node.color.a
            );
        }
        if (typeof payload.zIndex === 'number') node.zIndex = payload.zIndex;
        if (typeof payload.groupIndex === 'number') node.groupIndex = payload.groupIndex;
        if (typeof payload.group === 'string') node.group = payload.group;

        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return serializeNodeSummary(node, true);
    });
}

function reparentNode(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const newParent = resolveNode(payload.parentUuid || payload.parentPath || 'root');
        if (node instanceof cc.Scene) throw new Error('Cannot reparent scene');

        if (_Scene && _Scene.Undo) _Scene.Undo.recordMoveNode(node.uuid);

        // Guard 2.4.5 zero-world-scale bug by preserving world position only when parent scale is non-zero
        const keepWorld = Boolean(payload.keepWorldTransform);
        let worldPos: any = null;
        if (keepWorld && node.parent) {
            worldPos = node.convertToWorldSpaceAR(cc.v2(0, 0));
        }

        node.parent = newParent;
        if (keepWorld && worldPos && newParent) {
            const sx = newParent.scaleX || 1;
            const sy = newParent.scaleY || 1;
            if (sx !== 0 && sy !== 0) {
                const local = newParent.convertToNodeSpaceAR(worldPos);
                node.setPosition(local.x, local.y);
            }
        }
        if (typeof payload.siblingIndex === 'number') {
            node.setSiblingIndex(payload.siblingIndex);
        }

        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return serializeNodeSummary(node, false);
    });
}

function addComponent(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const ctor = resolveComponentClass(payload.componentType);
        if (!ctor) {
            throw new Error(`Component class '${payload.componentType}' not found in cc.js registry`);
        }
        if (_Scene && _Scene.Undo) _Scene.Undo.recordNode(node.uuid);
        const comp = node.addComponent(ctor);
        if (payload.properties && typeof payload.properties === 'object') {
            await applyPropsToComponent(comp, payload.properties);
        }
        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return {
            uuid: comp.uuid,
            type: cc.js.getClassName(comp),
            cid: comp.__cid__ || cc.js._getClassId(ctor),
            enabled: comp.enabled,
            nodeUuid: node.uuid
        };
    });
}

function removeComponent(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const ctor = resolveComponentClass(payload.componentType);
        const comp = ctor
            ? node.getComponent(ctor)
            : (node._components || []).find((c: any) =>
                c.uuid === payload.componentUuid ||
                cc.js.getClassName(c).toLowerCase() === String(payload.componentType || '').toLowerCase()
            );
        if (!comp) {
            throw new Error(`Component '${payload.componentType || payload.componentUuid}' not found on node '${node.name}'`);
        }
        if (_Scene && _Scene.Undo) _Scene.Undo.recordRemoveComponent(node.uuid, comp, node._components.indexOf(comp));
        node.removeComponent(comp);
        cc.Object._deferredDestroy();
        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return { removed: true, nodeUuid: node.uuid };
    });
}

function getComponents(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const comps = (node._components || []).map((c: any) => {
            const props: Record<string, any> = {};
            const propNames = c.constructor && Array.isArray(c.constructor.__props__) ? c.constructor.__props__ : [];
            for (const p of propNames) {
                if (p.startsWith('_') || p === 'node') continue;
                try {
                    const val = c[p];
                    if (val instanceof cc.Asset) {
                        props[p] = { __uuid__: val._uuid, name: val.name, type: cc.js.getClassName(val) };
                    } else if (val instanceof cc.Node) {
                        props[p] = { __nodeUuid__: val.uuid, name: val.name };
                    } else if (val instanceof cc.Component) {
                        props[p] = { __compUuid__: val.uuid, type: cc.js.getClassName(val) };
                    } else if (typeof val !== 'function') {
                        props[p] = val;
                    }
                } catch {}
            }
            return {
                uuid: c.uuid,
                type: cc.js.getClassName(c),
                cid: c.__cid__ || cc.js._getClassId(c.constructor),
                enabled: c.enabled,
                properties: props
            };
        });
        return { nodeUuid: node.uuid, nodeName: node.name, components: comps };
    });
}

async function applyPropsToComponent(comp: any, properties: Record<string, any>): Promise<string[]> {
    const updated: string[] = [];
    for (const [key, rawVal] of Object.entries(properties)) {
        if (rawVal && typeof rawVal === 'object' && typeof rawVal.__uuid__ === 'string') {
            const asset = await loadAssetByUuidAsync(rawVal.__uuid__);
            comp[key] = asset;
            updated.push(key);
            continue;
        }
        if (rawVal && typeof rawVal === 'object' && typeof rawVal.__nodeUuid__ === 'string') {
            comp[key] = resolveNode(rawVal.__nodeUuid__);
            updated.push(key);
            continue;
        }
        if (key === 'clickEvents' && Array.isArray(rawVal)) {
            const handlers: any[] = [];
            for (const item of rawVal) {
                const eh = new cc.Component.EventHandler();
                eh.target = item.target ? resolveNode(item.target) : comp.node;
                eh.component = item.component || '';
                eh.handler = item.handler || '';
                if (item.customEventData !== undefined) eh.customEventData = String(item.customEventData);
                handlers.push(eh);
            }
            comp.clickEvents = handlers;
            updated.push(key);
            continue;
        }
        if (typeof Editor.setPropertyByPath === 'function' && key.includes('.')) {
            Editor.setPropertyByPath(comp, { path: key, value: rawVal });
        } else {
            comp[key] = rawVal;
        }
        updated.push(key);
    }
    return updated;
}

function setComponentProperty(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const ctor = resolveComponentClass(payload.componentType);
        const comp = ctor
            ? node.getComponent(ctor)
            : (node._components || []).find((c: any) =>
                cc.js.getClassName(c).toLowerCase() === String(payload.componentType || '').toLowerCase()
            );
        if (!comp) {
            throw new Error(`Component '${payload.componentType}' not found on node '${node.name}'`);
        }
        if (_Scene && _Scene.Undo) _Scene.Undo.recordObject(comp.uuid);
        const props = payload.properties || (payload.property ? { [payload.property]: payload.value } : {});
        const updated = await applyPropsToComponent(comp, props);
        if (_Scene && _Scene.Undo) _Scene.Undo.commit();
        repaintScene();
        return { updated: true, component: cc.js.getClassName(comp), updatedProperties: updated };
    });
}

function updateComponent(event: any, payload: any = {}): void {
    setComponentProperty(event, payload);
}

function queryClasses(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const filter = String(payload.filter || '').toLowerCase();
        const names = cc.js._registeredClassNames || {};
        const list: Array<{ name: string; cid: string; isComponent: boolean }> = [];
        for (const name of Object.keys(names)) {
            const ctor = names[name];
            if (!ctor) continue;
            if (filter && !name.toLowerCase().includes(filter)) continue;
            const isComp = Boolean(cc.js.isChildClassOf(ctor, cc.Component));
            if (payload.componentsOnly && !isComp) continue;
            list.push({ name, cid: cc.js._getClassId(ctor) || '', isComponent: isComp });
        }
        return list.sort((a, b) => a.name.localeCompare(b.name));
    });
}

function queryClassInfo(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const ctor = resolveComponentClass(payload.className || payload.componentType);
        if (!ctor) throw new Error(`Class '${payload.className || payload.componentType}' not found`);
        const props = Array.isArray(ctor.__props__) ? ctor.__props__ : [];
        const attrs = cc.Class && cc.Class.Attr ? cc.Class.Attr.getClassAttrs(ctor) : {};
        const fields = props
            .filter((p: string) => !p.startsWith('_'))
            .map((p: string) => ({
                name: p,
                type: attrs[`${p}$_$type`] || typeof attrs[`${p}$_$default`],
                default: attrs[`${p}$_$default`],
                visible: attrs[`${p}$_$visible`] !== false
            }));
        return {
            name: cc.js.getClassName(ctor),
            cid: cc.js._getClassId(ctor) || '',
            properties: fields
        };
    });
}

function invokeComponentMethod(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const ctor = resolveComponentClass(payload.componentType);
        const comp = ctor
            ? node.getComponent(ctor)
            : (node._components || []).find((c: any) =>
                cc.js.getClassName(c).toLowerCase() === String(payload.componentType || '').toLowerCase()
            );
        if (!comp) throw new Error(`Component '${payload.componentType}' not found`);
        const fn = comp[payload.methodName];
        if (typeof fn !== 'function') throw new Error(`Method '${payload.methodName}' not found on ${payload.componentType}`);
        const args = Array.isArray(payload.args) ? payload.args : [];
        const res = await fn.apply(comp, args);
        repaintScene();
        return { invoked: true, result: res };
    });
}

function emitNodeEvent(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const args = Array.isArray(payload.args) ? payload.args : [];
        node.emit(payload.eventName, ...args);
        repaintScene();
        return { emitted: true, eventName: payload.eventName, nodeUuid: node.uuid };
    });
}

function simulateButtonClick(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const btn = node.getComponent(cc.Button);
        if (!btn) throw new Error(`No cc.Button component on node '${node.name}'`);
        if (Array.isArray(btn.clickEvents) && btn.clickEvents.length > 0) {
            cc.Component.EventHandler.emitEvents(btn.clickEvents, new cc.Event.EventCustom('click', true));
        }
        node.emit('click', btn);
        repaintScene();
        return { clicked: true, nodeUuid: node.uuid, eventCount: btn.clickEvents ? btn.clickEvents.length : 0 };
    });
}

function evalSceneScript(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const code = String(payload.code || '');
        if (!code.trim()) throw new Error('code is required');
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFn('cc', '_Scene', 'Editor', code);
        const result = await fn(cc, _Scene, Editor);
        repaintScene();
        return { result };
    });
}

function regeneratePolygon2DPoints(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const poly = node.getComponent(cc.PolygonCollider) || node.getComponent(cc.PhysicsPolygonCollider);
        if (!poly) throw new Error(`No PolygonCollider or PhysicsPolygonCollider on '${node.name}'`);
        Editor.Ipc.sendToPanel('scene', 'scene:regenerate-polygon-points', poly.uuid);
        return { triggered: true, componentUuid: poly.uuid };
    });
}

function particleControl(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        const ps = node.getComponent(cc.ParticleSystem) || node.getComponent('cc.ParticleSystem3D');
        if (!ps) throw new Error(`No ParticleSystem on '${node.name}'`);
        const subAction = String(payload.subAction || payload.action || 'query');
        if (subAction === 'play' && typeof ps.resetSystem === 'function') ps.resetSystem();
        else if (subAction === 'stop' && typeof ps.stopSystem === 'function') ps.stopSystem();
        else if (subAction === 'set_speed' && typeof payload.speed === 'number') ps.speed = payload.speed;
        repaintScene();
        return {
            active: ps.active,
            particleCount: ps._particleCount ?? 0,
            duration: ps.duration,
            emissionRate: ps.emissionRate,
            life: ps.life
        };
    });
}

function saveCurrentEditMode(event: any): void {
    const editMode = getEditModeModule();
    if (!editMode || typeof editMode.save !== 'function') {
        return replyErr(event, 'scene://edit-mode save unavailable');
    }
    editMode.save((err: any) => {
        if (err) replyErr(event, err);
        else replyOk(event, { saved: true, mode: editMode.curMode()?.name || 'scene' });
    });
}

function openSceneByUuid(event: any, payload: any = {}): void {
    if (!payload.uuid) return replyErr(event, 'scene uuid is required');
    const editMode = getEditModeModule();
    const doLoad = () => {
        _Scene.loadSceneByUuid(payload.uuid, (err: any) => {
            if (err) replyErr(event, err);
            else replyOk(event, { opened: true, uuid: payload.uuid });
        });
    };
    if (editMode && typeof editMode.closeScene === 'function' && payload.forceDiscard) {
        editMode.closeScene({ closeResult: 2 }, () => doLoad());
    } else {
        doLoad();
    }
}

function createNewScene(event: any): void {
    _Scene.newScene(() => {
        if (_Scene._applyCanvasPreferences) _Scene._applyCanvasPreferences();
        repaintScene();
        replyOk(event, { created: true });
    });
}

function closeSceneSilent(event: any, payload: any = {}): void {
    const editMode = getEditModeModule();
    if (!editMode || typeof editMode.closeScene !== 'function') {
        return replyErr(event, 'scene://edit-mode closeScene unavailable');
    }
    const closeResult = payload.save ? 0 : 2;
    editMode.closeScene({ closeResult }, (err: any) => {
        if (err) replyErr(event, err);
        else replyOk(event, { closed: true, saved: Boolean(payload.save) });
    });
}

function prefabEnter(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        if (!payload.uuid) throw new Error('prefab uuid is required');
        const editMode = getEditModeModule();
        if (!editMode || typeof editMode.push !== 'function') {
            throw new Error('scene://edit-mode unavailable');
        }
        // Validate prefab asset before editMode.push because Creator 2.4 prefab.js:22 omits cb on loadAny failure
        if (Editor.assetdb?.remote?.uuidToFspath && !Editor.assetdb.remote.uuidToFspath(payload.uuid)) {
            throw new Error(`Prefab asset not found for uuid: ${payload.uuid}`);
        }
        const asset = await loadAssetByUuidAsync(payload.uuid);
        if (!asset || (typeof cc.Prefab === 'function' && !(asset instanceof cc.Prefab))) {
            throw new Error(`Invalid or missing cc.Prefab asset: ${payload.uuid}`);
        }
        return await new Promise<any>((resolve, reject) => {
            editMode.push('prefab', payload.uuid, (err: any) => {
                if (err) reject(err);
                else resolve({ entered: true, prefabUuid: payload.uuid, rootNodeUuid: editMode.curMode()?.rootPrefabId });
            });
        });
    });
}

function prefabExit(event: any, payload: any = {}): void {
    const editMode = getEditModeModule();
    if (!editMode || typeof editMode.pop !== 'function') {
        return replyErr(event, 'scene://edit-mode unavailable');
    }
    const cur = editMode.curMode();
    if (!cur || cur.name !== 'prefab') {
        return replyOk(event, { exited: false, message: 'Not currently in prefab edit mode' });
    }
    const closeResult = payload.save ? 0 : 2;
    editMode.pop('prefab', { closeResult }, (err: any) => {
        if (err) replyErr(event, err);
        else replyOk(event, { exited: true, saved: Boolean(payload.save) });
    });
}

function prefabSave(event: any): void {
    saveCurrentEditMode(event);
}

function resolvePrefabDeepMode(deep: any): number {
    const Deep = _Scene.PrefabUtils?.Deep || { None: 0, AllAssets: 1, SelfAsset: 2 };
    if (typeof deep === 'number') return deep;
    return deep ? Deep.AllAssets : Deep.SelfAsset;
}

function prefabApply(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        _Scene.applyPrefab(node.uuid, resolvePrefabDeepMode(payload.deep));
        return { applied: true, nodeUuid: node.uuid };
    });
}

function prefabRevert(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        _Scene.revertPrefab(node.uuid, resolvePrefabDeepMode(payload.deep));
        repaintScene();
        return { reverted: true, nodeUuid: node.uuid };
    });
}

function prefabUnlink(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        if (typeof _Scene.breakPrefabInstance === 'function') {
            _Scene.breakPrefabInstance([node.uuid]);
        } else if (_Scene.PrefabUtils && typeof _Scene.PrefabUtils.unlinkPrefab === 'function') {
            _Scene.PrefabUtils.unlinkPrefab(node);
        }
        repaintScene();
        return { unlinked: true, nodeUuid: node.uuid };
    });
}

function prefabInstantiate(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const prefabAsset = await loadAssetByUuidAsync(payload.prefabUuid);
        if (!prefabAsset) throw new Error(`Prefab not found: ${payload.prefabUuid}`);
        const parent = resolveNode(payload.parentUuid || payload.parentPath || 'root');
        const inst = cc.instantiate(prefabAsset);
        inst.parent = parent;
        if (payload.name) inst.name = payload.name;
        if (payload.position) inst.setPosition(payload.position.x ?? 0, payload.position.y ?? 0, payload.position.z ?? 0);
        if (_Scene && _Scene.Undo) {
            _Scene.Undo.recordCreateNode(inst.uuid);
            _Scene.Undo.commit();
        }
        repaintScene();
        return serializeNodeSummary(inst, true);
    });
}

function buildUiTree(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const parent = resolveNode(payload.parentUuid || payload.parentPath || payload.parent || 'Canvas');
        let createdCount = 0;
        const buildNode = async (spec: any, parentNode: any): Promise<any> => {
            const node = new cc.Node(spec.name || 'UI_Node');
            node.parent = parentNode;
            if (spec.position) node.setPosition(spec.position.x ?? 0, spec.position.y ?? 0);
            if (spec.size || spec.width !== undefined || spec.height !== undefined) {
                node.setContentSize(
                    spec.size?.width ?? spec.width ?? 100,
                    spec.size?.height ?? spec.height ?? 100
                );
            }
            if (spec.anchor) node.setAnchorPoint(spec.anchor.x ?? 0.5, spec.anchor.y ?? 0.5);
            if (typeof spec.opacity === 'number') node.opacity = spec.opacity;
            if (spec.color) node.color = cc.color(spec.color.r ?? 255, spec.color.g ?? 255, spec.color.b ?? 255, spec.color.a ?? 255);
            if (typeof spec.active === 'boolean') node.active = spec.active;
            createdCount++;

            if (Array.isArray(spec.components)) {
                for (const c of spec.components) {
                    const typeName = c.type || c.componentType;
                    if (!typeName || typeName === 'cc.UITransform') continue;
                    const ctor = resolveComponentClass(typeName);
                    if (ctor) {
                        const comp = node.addComponent(ctor);
                        if (c.properties || c.props) {
                            await applyPropsToComponent(comp, c.properties || c.props);
                        }
                    }
                }
            }
            if (Array.isArray(spec.children)) {
                for (const ch of spec.children) {
                    await buildNode(ch, node);
                }
            }
            return node;
        };

        const rootCreated = await buildNode(payload.tree || {}, parent);
        if (_Scene && _Scene.Undo) {
            _Scene.Undo.recordCreateNode(rootCreated.uuid);
            _Scene.Undo.commit();
        }
        repaintScene();
        return { createdRootUuid: rootCreated.uuid, createdCount, tree: buildHierarchyTree(rootCreated, 0, 5, true) };
    });
}

function spineControl(event: any, payload: any = {}): void {
    safeCall(event, async () => {
        const node = resolveNode(payload.nodeUuid || payload.nodePath);
        let skel = node.getComponent(cc.js.getClassByName('sp.Skeleton'));
        if (!skel && payload.action === 'setup_rig') {
            const spCtor = cc.js.getClassByName('sp.Skeleton');
            if (!spCtor) throw new Error('sp.Skeleton is not available in this project');
            skel = node.addComponent(spCtor);
        }
        if (!skel) throw new Error(`No sp.Skeleton component on '${node.name}'`);

        let resolvedSpineUuid = payload.spineUuid;
        if (!resolvedSpineUuid && payload.spineAssetPath && Editor.assetdb?.remote?.urlToUuid) {
            resolvedSpineUuid = Editor.assetdb.remote.urlToUuid(payload.spineAssetPath);
        }
        if (resolvedSpineUuid) {
            const data = await loadAssetByUuidAsync(resolvedSpineUuid);
            skel.skeletonData = data;
        } else if (payload.spineAssetPath) {
            throw new Error(`Spine asset not found: ${payload.spineAssetPath}`);
        }
        if (typeof payload.defaultSkin === 'string') skel.defaultSkin = payload.defaultSkin;
        if (typeof payload.skin === 'string') {
            skel.defaultSkin = payload.skin;
            if (typeof skel.setSkin === 'function') skel.setSkin(payload.skin);
        }
        if (typeof payload.defaultAnimation === 'string') skel.defaultAnimation = payload.defaultAnimation;
        if (typeof payload.animation === 'string') {
            skel.defaultAnimation = payload.animation;
            if (typeof skel.setAnimation === 'function') skel.setAnimation(0, payload.animation, payload.loop !== false);
        }
        if (typeof payload.loop === 'boolean') skel.loop = payload.loop;

        const animNames: string[] = [];
        const skelData = skel.skeletonData;
        if (skelData && skelData._skeletonJson && skelData._skeletonJson.animations) {
            animNames.push(...Object.keys(skelData._skeletonJson.animations));
        } else if (skel._skeleton && skel._skeleton.data && Array.isArray(skel._skeleton.data.animations)) {
            for (const a of skel._skeleton.data.animations) animNames.push(a.name);
        }
        repaintScene();
        return {
            nodeUuid: node.uuid,
            defaultSkin: skel.defaultSkin,
            defaultAnimation: skel.defaultAnimation,
            animations: animNames
        };
    });
}

function sceneViewControl(event: any, payload: any = {}): void {
    safeCall(event, () => {
        const cam = getCameraModule();
        const op = String(payload.action || 'query');
        if (op === 'camera_focus') {
            const node = resolveNode(payload.nodeUuid || payload.nodePath);
            if (cam && typeof cam.adjustSceneToNodes === 'function') {
                cam.adjustSceneToNodes([node.uuid], payload.padding || 40);
            }
            return { focused: true, nodeUuid: node.uuid };
        }
        if (op === 'camera_view') {
            if (typeof payload.is2D === 'boolean' && cam) cam.is2D = payload.is2D;
            if (payload.viewMode && cam) cam.is2D = String(payload.viewMode).toLowerCase() === '2d';
            if (typeof payload.scale === 'number' && cam && cam._operating2D) cam._operating2D.zoomTo(payload.scale);
            return { is2D: cam ? cam.is2D : true, scale: cam ? cam.scale : 1 };
        }
        if (op === 'gizmo_mode') {
            if (payload.tool && _Scene.setTransformTool) _Scene.setTransformTool(payload.tool);
            if (payload.pivot && _Scene.setPivot) _Scene.setPivot(payload.pivot);
            if (payload.coordinate && _Scene.setCoordinate) _Scene.setCoordinate(payload.coordinate);
            return {
                tool: _Scene.gizmosView ? _Scene.gizmosView.transformTool : undefined,
                pivot: _Scene.gizmosView ? _Scene.gizmosView.pivot : undefined,
                coordinate: _Scene.gizmosView ? _Scene.gizmosView.coordinate : undefined
            };
        }
        if (op === 'grid_toggle') {
            const grid = _Scene.view && _Scene.view.$grid;
            const gridNode3d = (cam && (cam._gridNode || cam._operating3D?._gridNode)) || null;
            const currentlyVisible = grid
                ? grid.style?.display !== 'none'
                : (gridNode3d ? Boolean(gridNode3d.active) : true);
            const next = typeof payload.visible === 'boolean' ? payload.visible : !currentlyVisible;
            if (grid && grid.style) {
                grid.style.display = next ? '' : 'none';
            }
            if (gridNode3d) {
                gridNode3d.active = next;
            }
            repaintScene();
            return { visible: next };
        }
        return {
            is2D: cam ? cam.is2D : true,
            scale: cam ? cam.scale : 1
        };
    });
}

// Export strictly functions so Creator 2.4's _loadSceneScript registers every method!
export = {
    getCurrentSceneInfo,
    getSceneHierarchy,
    queryNode,
    findNodes,
    createNode,
    deleteNodes,
    duplicateNodes,
    transformNode,
    reparentNode,
    addComponent,
    removeComponent,
    getComponents,
    setComponentProperty,
    updateComponent,
    queryClasses,
    queryClassInfo,
    invokeComponentMethod,
    emitNodeEvent,
    simulateButtonClick,
    evalSceneScript,
    regeneratePolygon2DPoints,
    particleControl,
    saveCurrentEditMode,
    openSceneByUuid,
    createNewScene,
    closeSceneSilent,
    prefabEnter,
    prefabExit,
    prefabSave,
    prefabApply,
    prefabRevert,
    prefabUnlink,
    prefabInstantiate,
    buildUiTree,
    spineControl,
    sceneViewControl
};
