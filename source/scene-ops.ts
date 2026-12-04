/**
 * Operations that run INSIDE the editor's scene process (where `cc` and `cce` exist).
 *
 * They are exposed twice:
 *   1. as scene-script methods (see `scene.ts`), the normal path;
 *   2. by file, through `utils/scene-bridge.ts`, when the scene process still holds an older copy of the
 *      scene script (the editor loads `scene.js` once, at start; this file can be required at any time).
 *
 * Keep this file self-contained: it must not import anything that only exists in the main process.
 */

type Plain = Record<string, any>;

function engine(): any {
    return require('cc');
}

function editorScene(): any {
    return (globalThis as any).cce;
}

// ───────────────────────────── node / class lookup ─────────────────────────────

function activeScene(): any {
    const scene = engine().director.getScene();
    if (!scene) throw new Error('No scene is open');
    return scene;
}

function findNodeByUuid(uuid: string): any {
    const scene = activeScene();
    if (scene.uuid === uuid) return scene;
    const stack: any[] = [...(scene.children || [])];
    while (stack.length) {
        const node = stack.pop();
        if (node.uuid === uuid) return node;
        if (node.children && node.children.length) stack.push(...node.children);
    }
    return null;
}

/** Is this the hidden node the editor wraps a prefab in while it is being edited? */
function isPathTransparent(node: any): boolean {
    const hidden = engine().CCObject.Flags.HideInHierarchy;
    return Boolean(node) && (Boolean(node._objFlags & hidden) || node.name === 'should_hide_in_hierarchy');
}

/** The children a path can name: what the hierarchy panel shows (a hidden wrapper is looked through). */
function pathChildren(node: any): any[] {
    const out: any[] = [];
    for (const child of node.children || []) {
        if (isPathTransparent(child)) out.push(...pathChildren(child));
        else out.push(child);
    }
    return out;
}

function findNodeByPath(nodePath: string): any {
    let current = activeScene();
    for (const name of String(nodePath).split('/').filter(Boolean)) {
        const next = pathChildren(current).find((child: any) => child.name === name);
        if (!next) return null;
        current = next;
    }
    return current;
}

function requireNode(ref: string): any {
    if (typeof ref !== 'string' || !ref) throw new Error('A node UUID or path is required');
    const node = findNodeByUuid(ref) || findNodeByPath(ref);
    if (!node) throw new Error(`Node not found: "${ref}"`);
    return node;
}

function pathOf(node: any): string {
    const cc = engine();
    const names: string[] = [];
    let current = node;
    while (current && !(current instanceof cc.Scene)) {
        if (!isPathTransparent(current)) names.unshift(current.name);
        current = current.parent;
    }
    return names.join('/');
}

function classNameOf(target: any): string {
    return engine().js.getClassName(target) || '';
}

/** A class by its name ("cc.Sprite", "MyScript") or by its compressed id. */
function findClass(name: string): any {
    const js = engine().js;
    return js.getClassByName(name) || js.getClassById(name) || (name.startsWith('cc.') ? null : js.getClassByName(`cc.${name}`)) || null;
}

function componentMatches(comp: any, wanted: string): boolean {
    const js = engine().js;
    const name = js.getClassName(comp);
    if (name === wanted || js.getClassId(comp, false) === wanted) return true;
    if (name === `cc.${wanted}`) return true;
    // A base class also selects its subclasses ("cc.Renderable2D" finds a cc.Sprite)
    const ctor = findClass(wanted);
    return Boolean(ctor && comp instanceof ctor);
}

function findComponentByUuid(uuid: string): any {
    const stack: any[] = [activeScene()];
    while (stack.length) {
        const node = stack.pop();
        for (const comp of node.components || []) {
            if (comp.uuid === uuid) return comp;
        }
        if (node.children && node.children.length) stack.push(...node.children);
    }
    return null;
}

// ───────────────────────────── value conversion ─────────────────────────────

interface Declared {
    ctor?: any;
    type?: string;
    enumList?: Array<{ name: string; value: any }>;
}

function declaredOf(ownerCtor: any, key: string): Declared {
    try {
        const attrs = engine().CCClass.attr(ownerCtor, key) || {};
        const type = typeof attrs.type === 'string' ? attrs.type : (attrs.type && typeof attrs.type.name === 'string' ? attrs.type.name : undefined);
        return { ctor: attrs.ctor, type, enumList: attrs.enumList };
    } catch {
        return {};
    }
}

function isSubclass(ctor: any, base: any): boolean {
    return typeof ctor === 'function' && (ctor === base || ctor.prototype instanceof base);
}

function isPlainObject(value: any): boolean {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function isCCClassInstance(value: any): boolean {
    if (!value || typeof value !== 'object') return false;
    const CCClass = engine().CCClass;
    const ctor = value.constructor;
    return CCClass.isCCClassOrFastDefined?.(ctor) === true || CCClass._isCCClass?.(ctor) === true;
}

function loadAsset(uuid: string): Promise<any> {
    const cc = engine();
    return new Promise((resolve, reject) => {
        cc.assetManager.loadAny(uuid, (err: any, asset: any) => {
            if (err || !asset) reject(new Error(`Asset not found or failed to load: ${uuid}`));
            else resolve(asset);
        });
    });
}

/** `{ __uuid__ }`, `{ uuid }` or a bare string, as the caller wrote an asset / node / component reference. */
function refString(incoming: any): string | null {
    if (typeof incoming === 'string') return incoming;
    if (isPlainObject(incoming)) {
        const ref = incoming.__uuid__ ?? incoming.uuid ?? incoming.__node__ ?? incoming.node ?? incoming.path;
        if (typeof ref === 'string') return ref;
    }
    return null;
}

/**
 * Turn the caller's plain JSON value into the value the property must hold.
 * `current` is what the property holds now, `declared` what the class declares for it.
 */
async function buildValue(current: any, declared: Declared, incoming: any, label: string): Promise<any> {
    const cc = engine();
    const ctor = declared.ctor;

    if (incoming === null) return null;
    if (incoming === undefined) throw new Error(`${label}: no value given`);

    // Arrays are replaced as a whole; every element is built from scratch
    if (Array.isArray(incoming)) {
        if (current !== null && current !== undefined && !Array.isArray(current)) {
            throw new Error(`${label}: is not an array (it holds ${describe(current)})`);
        }
        const out: any[] = [];
        for (let i = 0; i < incoming.length; i++) {
            out.push(await buildValue(undefined, { ctor, type: declared.type, enumList: declared.enumList }, incoming[i], `${label}[${i}]`));
        }
        return out;
    }

    // Asset reference
    const wantsAsset = isSubclass(ctor, cc.Asset) || current instanceof cc.Asset || (isPlainObject(incoming) && typeof incoming.__uuid__ === 'string');
    if (wantsAsset) {
        const uuid = refString(incoming);
        if (!uuid) throw new Error(`${label}: expects an asset; give its UUID, a db:// URL or { "__uuid__": "..." }`);
        const asset = await loadAsset(uuid);
        if (isSubclass(ctor, cc.Asset) && !(asset instanceof ctor)) {
            throw new Error(`${label}: expects ${classNameOf(ctor)}, but ${uuid} is a ${classNameOf(asset)}`);
        }
        return asset;
    }

    // Node reference
    if (isSubclass(ctor, cc.Node) || current instanceof cc.Node) {
        const ref = refString(incoming);
        if (!ref) throw new Error(`${label}: expects a node; give its UUID or path`);
        return requireNode(ref);
    }

    // Component reference: a component UUID, or a node (UUID / path) that carries the component
    if (isSubclass(ctor, cc.Component) || current instanceof cc.Component) {
        const ref = refString(incoming);
        if (!ref) throw new Error(`${label}: expects a component; give the component UUID, or the UUID / path of its node`);
        const byUuid = findComponentByUuid(ref);
        const wantedCtor = isSubclass(ctor, cc.Component) ? ctor : current.constructor;
        if (byUuid) {
            if (!(byUuid instanceof wantedCtor)) throw new Error(`${label}: expects ${classNameOf(wantedCtor)}, but ${ref} is a ${classNameOf(byUuid)}`);
            return byUuid;
        }
        const node = requireNode(ref);
        const comp = node.getComponent(wantedCtor);
        if (!comp) throw new Error(`${label}: node "${pathOf(node)}" has no ${classNameOf(wantedCtor)}`);
        return comp;
    }

    if (isPlainObject(incoming)) {
        // Value types (Vec2/Vec3/Size/Color/Rect/Quat...) are copied, changed and assigned back so setters fire
        if (current instanceof cc.ValueType || isSubclass(ctor, cc.ValueType)) {
            const next = current instanceof cc.ValueType ? current.clone() : new ctor();
            for (const [field, fieldValue] of Object.entries(incoming)) {
                if (!(field in next)) throw new Error(`${label}: ${classNameOf(next)} has no field "${field}"`);
                const num = Number(fieldValue);
                if (typeof next[field] === 'number' && !Number.isFinite(num)) throw new Error(`${label}.${field}: expects a number`);
                next[field] = typeof next[field] === 'number' ? num : fieldValue;
            }
            return next;
        }

        // A nested @ccclass object: created when missing, then patched field by field
        let target = current;
        if ((target === null || target === undefined) && typeof ctor === 'function') {
            target = new ctor();
        }
        if (isCCClassInstance(target)) {
            const props: string[] = target.constructor.__props__ || [];
            for (const [field, fieldValue] of Object.entries(incoming)) {
                if (!props.includes(field) && !(field in target)) {
                    throw new Error(`${label}: ${classNameOf(target)} has no property "${field}". Properties: ${props.filter(p => !p.startsWith('_')).join(', ')}`);
                }
                target[field] = await buildValue(target[field], declaredOf(target.constructor, field), fieldValue, `${label}.${field}`);
            }
            return target;
        }

        // Untyped data (a plain object field): merged
        if (target === null || target === undefined || isPlainObject(target)) {
            return { ...(target || {}), ...incoming };
        }
        throw new Error(`${label}: cannot assign an object to ${describe(current)}`);
    }

    // Enum given by name
    if (typeof incoming === 'string' && Array.isArray(declared.enumList) && declared.enumList.length > 0 && typeof current !== 'string') {
        const entry = declared.enumList.find(e => e.name === incoming) || declared.enumList.find(e => String(e.name).toLowerCase() === incoming.toLowerCase());
        if (!entry) throw new Error(`${label}: "${incoming}" is not one of ${declared.enumList.map(e => e.name).join(', ')}`);
        return entry.value;
    }

    // "#RRGGBB" for a colour
    if (typeof incoming === 'string' && (current instanceof cc.Color || ctor === cc.Color)) {
        return new cc.Color().fromHEX(incoming);
    }

    // Primitives keep the type the property already has
    if (typeof current === 'number' || declared.type === 'Float' || declared.type === 'Integer') {
        const num = Number(incoming);
        if (typeof incoming === 'boolean' || incoming === '' || !Number.isFinite(num)) throw new Error(`${label}: expects a number, got ${JSON.stringify(incoming)}`);
        return num;
    }
    if (typeof current === 'boolean' || declared.type === 'Boolean') {
        if (typeof incoming === 'boolean') return incoming;
        if (incoming === 'true' || incoming === 'false') return incoming === 'true';
        throw new Error(`${label}: expects true or false, got ${JSON.stringify(incoming)}`);
    }
    if (typeof current === 'string' || declared.type === 'String') {
        return String(incoming);
    }
    if (current !== null && current !== undefined && typeof current === 'object') {
        throw new Error(`${label}: holds ${describe(current)}; give an object, not ${JSON.stringify(incoming)}`);
    }
    return incoming;
}

function describe(value: any): string {
    if (value === null || value === undefined) return String(value);
    if (Array.isArray(value)) return 'an array';
    if (typeof value === 'object') return classNameOf(value) || 'an object';
    return `a ${typeof value}`;
}

/** { "config.sid": 1, "config.data.hp": 2 }  →  { config: { sid: 1, data: { hp: 2 } } } */
function expandDotPaths(properties: Plain): Plain {
    const out: Plain = {};
    for (const [key, value] of Object.entries(properties)) {
        const parts = key.split('.');
        if (parts.length === 1) {
            out[key] = isPlainObject(value) && isPlainObject(out[key]) ? { ...out[key], ...value } : value;
            continue;
        }
        let cursor = out;
        for (let i = 0; i < parts.length - 1; i++) {
            if (!isPlainObject(cursor[parts[i]])) cursor[parts[i]] = {};
            cursor = cursor[parts[i]];
        }
        cursor[parts[parts.length - 1]] = value;
    }
    return out;
}

/** JSON-safe picture of a property value, for the answer. */
function toPlain(value: any, depth: number = 0): any {
    const cc = engine();
    if (value === null || value === undefined) return null;
    const kind = typeof value;
    if (kind === 'number' || kind === 'string' || kind === 'boolean') return value;
    if (kind === 'function') return undefined;
    if (value instanceof cc.Node) return { node: pathOf(value), uuid: value.uuid };
    if (value instanceof cc.Component) return { component: classNameOf(value), node: pathOf(value.node), uuid: value.uuid };
    if (value instanceof cc.Asset) return { asset: classNameOf(value), uuid: value._uuid, name: value.name || undefined };
    if (depth > 6) return '[...]';
    if (Array.isArray(value)) return value.slice(0, 200).map(item => toPlain(item, depth + 1));
    if (value instanceof cc.ValueType) {
        // The fields a caller writes, per type (a Color also answers to x/y/z/w, a Size to x/y: those are aliases)
        const fields: string[] =
            value instanceof cc.Color ? ['r', 'g', 'b', 'a']
            : value instanceof cc.Size ? ['width', 'height']
            : value instanceof cc.Rect ? ['x', 'y', 'width', 'height']
            : value instanceof cc.Vec2 ? ['x', 'y']
            : value instanceof cc.Vec3 ? ['x', 'y', 'z']
            : (value instanceof cc.Vec4 || value instanceof cc.Quat) ? ['x', 'y', 'z', 'w']
            : Object.keys(value).filter(key => !key.startsWith('_'));
        const out: Plain = {};
        for (const key of fields) out[key] = toPlain(value[key], depth + 1);
        return out;
    }
    const out: Plain = {};
    const keys: string[] = isCCClassInstance(value) ? (value.constructor.__props__ || []) : Object.keys(value);
    for (const key of keys.slice(0, 200)) {
        if (key === 'node' || key === '__scriptAsset' || key === '__prefab' || key === '__editorExtras__' || key === '_objFlags') continue;
        try {
            const plain = toPlain(value[key], depth + 1);
            if (plain !== undefined) out[key] = plain;
        } catch {
            // getters that throw in edit mode are skipped
        }
    }
    return out;
}

// ───────────────────────────── undo / inspector refresh ─────────────────────────────

async function recorded<T>(node: any, record: boolean, work: () => Promise<T>): Promise<T> {
    const facade = editorScene()?.SceneFacadeManager;
    const canRecord = record && facade && typeof facade.beginRecording === 'function';
    const undoId = canRecord ? facade.beginRecording(node.uuid) : null;
    let failed = false;
    try {
        return await work();
    } catch (err) {
        failed = true;
        throw err;
    } finally {
        if (undoId !== null && undoId !== undefined) {
            if (failed && typeof facade.cancelRecording === 'function') facade.cancelRecording(undoId);
            else if (typeof facade.endRecording === 'function') facade.endRecording(undoId);
        }
        try {
            editorScene()?.Node?.emit?.('change', node);
        } catch {
            // inspector refresh is best effort
        }
    }
}

// ───────────────────────────── operations ─────────────────────────────

/**
 * Deep-update properties of one component.
 *   properties: { string: "Hi", "config.sid": 3, color: { r: 255 }, spriteFrame: "<uuid>", targets: ["Canvas/A", "Canvas/B"] }
 * Every value is converted and checked first; nothing is assigned unless all of them are valid.
 */
export async function updateComponent(nodeRef: string, componentType: string, properties: Plain, options: Plain = {}): Promise<Plain> {
    try {
        if (!isPlainObject(properties) || Object.keys(properties).length === 0) {
            return { success: false, error: 'properties must be an object with at least one property' };
        }
        const node = requireNode(nodeRef);
        const matches: any[] = (node.components || []).filter((comp: any) => componentMatches(comp, componentType));
        if (matches.length === 0) {
            const available = (node.components || []).map((comp: any) => classNameOf(comp)).join(', ');
            return { success: false, error: `Component "${componentType}" not found on node "${pathOf(node)}". Components: ${available || '(none)'}` };
        }
        const index = Number.isInteger(options.componentIndex) ? options.componentIndex : 0;
        const comp = matches[index];
        if (!comp) {
            return { success: false, error: `componentIndex ${index} is out of range: the node has ${matches.length} "${componentType}" component(s)` };
        }

        const expanded = expandDotPaths(properties);
        const props: string[] = comp.constructor.__props__ || [];
        const unknown = Object.keys(expanded).filter(key => !props.includes(key) && !(key in comp));
        if (unknown.length > 0) {
            return {
                success: false,
                error: `${classNameOf(comp)} has no property ${unknown.map(k => `"${k}"`).join(', ')}. Properties: ${props.filter(p => !p.startsWith('_')).join(', ')}`
            };
        }

        const applied: string[] = [];
        await recorded(node, options.record !== false, async () => {
            // Convert everything before the first assignment. Nested @ccclass objects are patched in place while
            // converting, so a failure there can leave earlier nested fields changed; the undo step is cancelled.
            const ready: Array<[string, any]> = [];
            for (const [key, value] of Object.entries(expanded)) {
                ready.push([key, await buildValue(comp[key], declaredOf(comp.constructor, key), value, key)]);
            }
            for (const [key, value] of ready) {
                comp[key] = value;
                applied.push(key);
            }
        });

        const values: Plain = {};
        for (const key of applied) values[key] = toPlain(comp[key]);
        return {
            success: true,
            message: `Updated ${classNameOf(comp)}: ${applied.join(', ')}`,
            data: { nodeUuid: node.uuid, nodePath: pathOf(node), componentType: classNameOf(comp), componentUuid: comp.uuid, updated: applied, values }
        };
    } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
    }
}

/** Reflection of a registered class: inheritance chain and declared properties. */
export function getClassInfo(className: string, options: Plain = {}): Plain {
    try {
        const cc = engine();
        if (typeof className !== 'string' || !className) return { success: false, error: 'className is required' };
        const ctor = findClass(className);
        if (!ctor) {
            return { success: false, error: `Class "${className}" is not registered. Use the @ccclass name (e.g. "cc.Sprite", "MyScript"); a script must be compiled without errors to be registered.` };
        }

        const internal = new Set(['_name', '_objFlags', '__editorExtras__', '__scriptAsset', 'node', '_enabled', '__prefab', '_id']);
        const includeHidden = options.includeHidden === true;
        const properties: Plain[] = [];
        // Properties with a getter declare no default: a throw-away instance shows their type and starting value
        let sample: any = null;
        try {
            sample = new ctor();
        } catch {
            sample = null;
        }
        for (const name of (ctor.__props__ || []) as string[]) {
            if (internal.has(name)) continue;
            const attrs = cc.CCClass.attr(ctor, name) || {};
            const visible = attrs.visible !== false && !(name.startsWith('_') && attrs.visible !== true);
            if (!visible && !includeHidden) continue;

            let defaultValue: any;
            try {
                defaultValue = cc.CCClass.getDefault(attrs.default);
            } catch {
                defaultValue = undefined;
            }
            if (defaultValue === undefined && sample) {
                try {
                    defaultValue = sample[name];
                } catch {
                    defaultValue = undefined; // a getter that needs a node
                }
            }
            const isArray = Array.isArray(defaultValue);
            // attrs.type is a name ("Enum", "Object") or a primitive type object such as CCInteger ({ name: "Integer" })
            const declaredType: string = typeof attrs.type === 'string' ? attrs.type : (attrs.type && typeof attrs.type.name === 'string' ? attrs.type.name : '');
            let type: string = attrs.ctor ? classNameOf(attrs.ctor) : declaredType;
            if (!type && defaultValue !== null && defaultValue !== undefined && !isArray) {
                type = typeof defaultValue === 'object' ? classNameOf(defaultValue) || 'Object' : typeof defaultValue;
            }

            const entry: Plain = { name, type: type || 'unknown' };
            if (isArray) entry.isArray = true;
            const plainDefault = toPlain(defaultValue);
            if (plainDefault !== null && plainDefault !== undefined && !(isArray && plainDefault.length === 0)) entry.default = plainDefault;
            if (!visible) entry.visible = false;
            // An accessor is "not serializable" only because its backing field is; that says nothing to a caller
            if (attrs.serializable === false && !attrs.hasGetter) entry.serializable = false;
            if (attrs.readonly === true || (attrs.hasGetter && !attrs.hasSetter)) entry.readonly = true;
            if (Array.isArray(attrs.enumList)) entry.enum = attrs.enumList.map((e: any) => ({ name: e.name, value: e.value }));
            if (typeof attrs.min === 'number') entry.min = attrs.min;
            if (typeof attrs.max === 'number') entry.max = attrs.max;
            if (typeof attrs.tooltip === 'string' && attrs.tooltip && !attrs.tooltip.startsWith('i18n:')) entry.tooltip = attrs.tooltip;
            properties.push(entry);
        }

        const chain: string[] = (cc.CCClass.getInheritanceChain(ctor) || []).map((base: any) => classNameOf(base)).filter(Boolean);
        return {
            success: true,
            data: {
                className: classNameOf(ctor),
                cid: cc.js.getClassId(ctor, false) || undefined,
                extends: chain,
                isComponent: isSubclass(ctor, cc.Component),
                isAsset: isSubclass(ctor, cc.Asset),
                propertyCount: properties.length,
                properties
            }
        };
    } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
    }
}

/** Animations and skins of the Spine component on a node. */
export function spineInfo(nodeRef: string): Plain {
    try {
        const node = requireNode(nodeRef);
        const comp = (node.components || []).find((c: any) => ['sp.Skeleton', 'FastSpine'].includes(classNameOf(c)));
        if (!comp) {
            return { success: false, error: `Node "${pathOf(node)}" has no sp.Skeleton or FastSpine component` };
        }

        const data = comp.skeletonData || comp.fastSpineData || null;
        let animations: any[] = [];
        let skins: string[] = [];
        try {
            const runtime = data && typeof data.getRuntimeData === 'function' ? data.getRuntimeData() : null;
            if (runtime) {
                animations = (runtime.animations || []).map((a: any) => ({ name: a.name, duration: a.duration }));
                skins = (runtime.skins || []).map((s: any) => s.name);
            }
        } catch {
            // fall back to the enums below
        }
        if (animations.length === 0 && data && typeof data.getAnimsEnum === 'function') {
            animations = Object.keys(data.getAnimsEnum() || {}).filter(name => name !== '<None>').map(name => ({ name }));
        }
        if (skins.length === 0 && data && typeof data.getSkinsEnum === 'function') {
            skins = Object.keys(data.getSkinsEnum() || {});
        }

        return {
            success: true,
            data: {
                nodeUuid: node.uuid,
                nodePath: pathOf(node),
                componentType: classNameOf(comp),
                hasSkeletonData: Boolean(data),
                skeletonData: data ? { uuid: data._uuid, name: data.name || undefined } : null,
                defaultAnimation: comp.defaultAnimation ?? null,
                defaultSkin: comp.defaultSkin ?? null,
                currentAnimation: comp.animation ?? null,
                loop: comp.loop ?? null,
                timeScale: comp.timeScale ?? null,
                animations,
                skins
            },
            ...(data && animations.length === 0 ? { warning: 'The skeleton data exposes no animation list in edit mode' } : {})
        };
    } catch (err: any) {
        return { success: false, error: err?.message || String(err) };
    }
}
