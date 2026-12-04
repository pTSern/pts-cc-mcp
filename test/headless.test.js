'use strict';
// Headless editing rewrites .prefab / .scene files directly. These tests run it on generated files in a temp
// project and check, after every operation, that the file is still something the engine can load.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DIST, installFakeEditor, createRunner } = require('./helpers/harness');

// What the "editor" knows about component classes (null = not registered). Unset = editor not reachable.
let classInfo = null;
const editor = installFakeEditor({
    onRequest(channel, message, options) {
        if (channel === 'scene' && message === 'execute-scene-script' && options && options.method === 'evalSceneScript' && classInfo) {
            const names = JSON.parse(/const names = (\[.*?\]);/.exec(options.args[0])[1]);
            return { success: true, data: names.map(name => (name in classInfo ? classInfo[name] : null)) };
        }
        return undefined;
    }
});
const { HeadlessEditTools } = require(path.join(DIST, 'tools', 'headless-edit-tools.js'));
const { PrefabHeadlessTools } = require(path.join(DIST, 'tools', 'prefab-headless-tools.js'));
const headless = HeadlessEditTools.getInstance();
const runner = createRunner('headless editing');
const assetsDir = path.join(editor.projectRoot, 'assets');

// ───────────── fixtures ─────────────

function vec3(x, y, z) { return { __type__: 'cc.Vec3', x, y, z }; }

/** A small builder for serialized files, so tests can say what they mean. */
function builder(isPrefab) {
    const raw = [];
    const add = entry => { raw.push(entry); return raw.length - 1; };
    const api = {
        raw,
        node(name, parentId) {
            const id = add({
                __type__: 'cc.Node', _name: name, _objFlags: 0, __editorExtras__: {},
                _parent: parentId === null ? null : { __id__: parentId }, _children: [], _active: true, _components: [], _prefab: null,
                _lpos: vec3(0, 0, 0), _lrot: { __type__: 'cc.Quat', x: 0, y: 0, z: 0, w: 1 }, _lscale: vec3(1, 1, 1),
                _mobility: 0, _layer: 33554432, _euler: vec3(0, 0, 0), _id: isPrefab ? '' : `node-${name}-${raw.length}`
            });
            if (parentId !== null) raw[parentId]._children.push({ __id__: id });
            if (isPrefab) raw[id]._prefab = { __id__: add({ __type__: 'cc.PrefabInfo', root: { __id__: 1 }, asset: { __id__: 0 }, fileId: `file-${name}-${id}`, instance: null, targetOverrides: null }) };
            return id;
        },
        comp(nodeId, type, fields) {
            const id = add(Object.assign({ __type__: type, _name: '', _objFlags: 0, __editorExtras__: {}, node: { __id__: nodeId }, _enabled: true, __prefab: null, _id: '' }, fields || {}));
            raw[nodeId]._components.push({ __id__: id });
            if (isPrefab) raw[id].__prefab = { __id__: add({ __type__: 'cc.CompPrefabInfo', fileId: `comp-${type}-${id}` }) };
            return id;
        }
    };
    return api;
}

function makeScene() {
    const b = builder(false);
    b.raw.push({ __type__: 'cc.SceneAsset', _name: 'test', _objFlags: 0, __editorExtras__: {}, _native: '', scene: { __id__: 1 } });
    b.raw.push({ __type__: 'cc.Scene', _name: 'test', _objFlags: 0, __editorExtras__: {}, _parent: null, _children: [], _active: true, _components: [], _prefab: null, _globals: null, _id: 'scene-id' });
    const canvas = b.node('Canvas', 1);
    b.comp(canvas, 'cc.UITransform', { _contentSize: { __type__: 'cc.Size', width: 960, height: 640 }, _anchorPoint: { __type__: 'cc.Vec2', x: 0.5, y: 0.5 } });
    const canvasComp = b.comp(canvas, 'cc.Canvas', { _cameraComponent: null });
    const camera = b.node('Camera', canvas);
    const cameraComp = b.comp(camera, 'cc.Camera', { _priority: 0 });
    b.raw[canvasComp]._cameraComponent = { __id__: cameraComp };
    const panel = b.node('Panel', canvas);
    b.comp(panel, 'cc.UITransform', { _contentSize: { __type__: 'cc.Size', width: 100, height: 100 }, _anchorPoint: { __type__: 'cc.Vec2', x: 0.5, y: 0.5 } });
    const child = b.node('Child', panel);
    b.comp(child, 'cc.LabelOutline', { _width: 2 });
    b.comp(child, 'cc.Label', { _string: 'hi' });
    // An object referenced from the scene, like cc.SceneGlobals
    b.raw[1]._globals = { __id__: b.raw.push({ __type__: 'cc.SceneGlobals', ambient: null }) - 1 };
    return b.raw;
}

function makePrefab(rootName) {
    const b = builder(true);
    b.raw.push({ __type__: 'cc.Prefab', _name: rootName, _objFlags: 0, __editorExtras__: {}, _native: '', data: { __id__: 1 }, optimizationPolicy: 0, persistent: false });
    const root = b.node(rootName, null);
    b.comp(root, 'cc.UITransform', { _contentSize: { __type__: 'cc.Size', width: 50, height: 50 }, _anchorPoint: { __type__: 'cc.Vec2', x: 0.5, y: 0.5 } });
    const body = b.node('Body', root);
    b.comp(body, 'cc.Sprite', { _color: { __type__: 'cc.Color', r: 255, g: 255, b: 255, a: 255 }, _spriteFrame: null });
    const arm = b.node('Arm', body);
    b.comp(arm, 'cc.Sprite', { _color: { __type__: 'cc.Color', r: 1, g: 2, b: 3, a: 255 }, _spriteFrame: null });
    return b.raw;
}

let fileCounter = 0;
function writeAsset(raw, ext) {
    const name = `fixture-${++fileCounter}${ext}`;
    fs.writeFileSync(path.join(assetsDir, name), JSON.stringify(raw, null, 2), 'utf8');
    return { url: `db://assets/${name}`, file: path.join(assetsDir, name) };
}
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The same check the engine's loader effectively makes: every reference must hit an object, and links must agree. */
function integrityProblems(raw) {
    const problems = [];
    const walk = (value, where) => {
        if (!value || typeof value !== 'object') return;
        if (typeof value.__id__ === 'number') {
            if (value.__id__ < 0 || value.__id__ >= raw.length || !raw[value.__id__]) problems.push(`${where} -> missing #${value.__id__}`);
            return;
        }
        for (const key of Object.keys(value)) walk(value[key], `${where}.${key}`);
    };
    raw.forEach((entry, index) => {
        if (entry === null) { problems.push(`#${index} is null`); return; }
        walk(entry, `#${index}(${entry.__type__})`);
        if (entry.__type__ === 'cc.Node' || entry.__type__ === 'cc.Scene') {
            for (const ref of entry._children || []) {
                if (raw[ref.__id__] && raw[ref.__id__]._parent.__id__ !== index) problems.push(`#${index} lists child #${ref.__id__} whose parent differs`);
            }
            for (const ref of entry._components || []) {
                if (raw[ref.__id__] && raw[ref.__id__].node.__id__ !== index) problems.push(`#${index} lists component #${ref.__id__} of another node`);
            }
        }
    });
    // every node must be reachable from the root
    const seen = new Set();
    const visit = id => { if (seen.has(id) || !raw[id]) return; seen.add(id); for (const ref of raw[id]._children || []) visit(ref.__id__); };
    visit(1);
    raw.forEach((entry, index) => {
        if (entry && entry.__type__ === 'cc.Node' && !seen.has(index)) problems.push(`node #${index} "${entry._name}" is cut off from the root`);
    });
    return problems;
}
const findNode = (raw, name) => raw.find(entry => entry && entry.__type__ === 'cc.Node' && entry._name === name);
const compsOf = (raw, node) => node._components.map(ref => raw[ref.__id__]);

// ───────────── tests ─────────────

runner.test('fixtures are sound', () => {
    assert.deepStrictEqual(integrityProblems(makeScene()), []);
    assert.deepStrictEqual(integrityProblems(makePrefab('hero')), []);
});

runner.test('only .prefab / .scene files inside the project assets can be edited', async () => {
    const pkg = path.join(editor.projectRoot, 'package.json');
    fs.writeFileSync(pkg, '{"name":"x"}', 'utf8');
    const outside = path.join(editor.projectRoot, '..', `outside-${process.pid}.prefab`);
    fs.writeFileSync(outside, '[]', 'utf8');
    fs.writeFileSync(path.join(editor.projectRoot, 'library', 'cached.prefab'), '[]', 'utf8');
    try {
        for (const targetFile of ['package.json', pkg, outside, 'db://assets/../package.json', 'library/cached.prefab', 'db://assets/missing.prefab', 'db://internal/x.prefab', '']) {
            const res = await headless.executeChain({ targetFile, chain: [{ action: 'delete_node', nodePath: 'nope' }] });
            assert.strictEqual(res.success, false, `"${targetFile}" must be refused`);
        }
        assert.strictEqual(fs.readFileSync(pkg, 'utf8'), '{"name":"x"}', 'package.json must be untouched');
        assert.strictEqual(fs.readFileSync(outside, 'utf8'), '[]');
    } finally {
        fs.rmSync(outside, { force: true });
    }
});

runner.test('deleting a node clears every reference to it and leaves no holes', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'delete_node', nodePath: 'Canvas/Camera' }] });
    assert.strictEqual(res.success, true, res.error);
    const raw = read(asset.file);
    assert.deepStrictEqual(integrityProblems(raw), []);
    assert.strictEqual(findNode(raw, 'Camera'), undefined);
    assert.strictEqual(raw.find(e => e.__type__ === 'cc.Camera'), undefined);
    assert.strictEqual(raw.find(e => e.__type__ === 'cc.Canvas')._cameraComponent, null, 'the Canvas must not point at the deleted camera');
    assert.ok(raw.find(e => e.__type__ === 'cc.SceneGlobals'), 'unrelated objects are kept');
    assert.strictEqual(raw.length, makeScene().length - 2, 'the node and its component are gone, nothing else');
});

runner.test('a failed step writes nothing (all or nothing)', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const before = fs.readFileSync(asset.file, 'utf8');
    const res = await headless.executeChain({
        targetFile: asset.url,
        chain: [
            { action: 'create_node', name: 'Half', parentPath: 'Canvas' },
            { action: 'add_component', nodePath: 'Canvas/NoSuchNode', componentType: 'cc.Sprite' }
        ]
    });
    assert.strictEqual(res.success, false);
    assert.match(res.error, /Step 1/);
    assert.match(res.error, /Nothing was written/);
    assert.strictEqual(res.data.written, false);
    assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);
});

runner.test('unknown parent, unknown node, the root and unknown actions are errors', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const before = fs.readFileSync(asset.file, 'utf8');
    const chains = [
        [{ action: 'create_node', name: 'X', parentPath: '__no_such_parent__' }],
        [{ action: 'delete_node', nodePath: 'Canvas/Nope' }],
        [{ action: 'delete_node', nodePath: 'root' }],
        [{ action: 'explode' }],
        [{ action: 'update_component', nodePath: 'Canvas', componentType: 'cc.Canvas' }],
        [{ action: 'set_node_property', nodePath: 'Canvas', property: '_children', value: [] }],
        [{ action: 'set_transform', nodePath: 'Canvas/Camera', size: { width: 10, height: 10 } }]
    ];
    for (const chain of chains) {
        const res = await headless.executeChain({ targetFile: asset.url, chain });
        assert.strictEqual(res.success, false, JSON.stringify(chain));
    }
    assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);
});

runner.test('a node cannot be moved under its own descendant', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const before = fs.readFileSync(asset.file, 'utf8');
    const res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'reparent_node', nodePath: 'Canvas/Panel', newParentPath: 'Canvas/Panel/Child' }] });
    assert.strictEqual(res.success, false);
    assert.match(res.error, /descendant/);
    assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);

    const ok = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'reparent_node', nodePath: 'Canvas/Panel/Child', newParentPath: 'Canvas' }] });
    assert.strictEqual(ok.success, true, ok.error);
    const raw = read(asset.file);
    assert.deepStrictEqual(integrityProblems(raw), []);
    assert.strictEqual(raw[findNode(raw, 'Child')._parent.__id__]._name, 'Canvas');
});

runner.test('component names match exactly: cc.Label is not cc.LabelOutline', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'remove_component', nodePath: 'Canvas/Panel/Child', componentType: 'cc.Label' }] });
    assert.strictEqual(res.success, true, res.error);
    const raw = read(asset.file);
    assert.deepStrictEqual(integrityProblems(raw), []);
    assert.deepStrictEqual(compsOf(raw, findNode(raw, 'Child')).map(c => c.__type__), ['cc.LabelOutline']);
});

runner.test('initial properties go to the component that is being added', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const res = await headless.executeChain({
        targetFile: asset.url,
        chain: [
            { action: 'add_component', nodePath: 'Canvas/Panel', componentType: 'cc.BoxCollider2D', properties: { _tag: 1 } },
            { action: 'add_component', nodePath: 'Canvas/Panel', componentType: 'cc.BoxCollider2D', properties: { _tag: 2 } },
            { action: 'update_component', nodePath: 'Canvas/Panel', componentType: 'cc.BoxCollider2D', componentIndex: 1, properties: { _tag: 22 } }
        ]
    });
    assert.strictEqual(res.success, true, res.error);
    const raw = read(asset.file);
    const tags = compsOf(raw, findNode(raw, 'Panel')).filter(c => c.__type__ === 'cc.BoxCollider2D').map(c => c._tag);
    assert.deepStrictEqual(tags, [1, 22]);
    assert.deepStrictEqual(integrityProblems(raw), []);
});

runner.test('with class information from the editor, property names are checked and mapped', async () => {
    classInfo = { 'cc.Label': ['_name', '_enabled', '_string', '_fontSize', '_color'], 'cc.Widget': ['_alignFlags', '_top'] };
    try {
        const asset = writeAsset(makeScene(), '.scene');
        const before = fs.readFileSync(asset.file, 'utf8');

        let res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'add_component', nodePath: 'Canvas/Panel', componentType: 'cc.Sprit' }] });
        assert.strictEqual(res.success, false, 'an unregistered class must be refused');
        assert.match(res.error, /not registered/);

        res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'add_component', nodePath: 'Canvas/Panel', componentType: 'cc.Widget', properties: { isAlignTop: true } }] });
        assert.strictEqual(res.success, false, 'a computed property cannot be written to a file');
        assert.match(res.error, /not a serialized field/);
        assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);

        res = await headless.executeChain({
            targetFile: asset.url,
            chain: [{ action: 'update_component', nodePath: 'Canvas/Panel/Child', componentType: 'cc.Label', properties: { string: 'bye', fontSize: 40, color: { r: 9, g: 8, b: 7 } } }]
        });
        assert.strictEqual(res.success, true, res.error);
        const label = read(asset.file).find(e => e.__type__ === 'cc.Label');
        assert.strictEqual(label._string, 'bye');
        assert.strictEqual(label._fontSize, 40);
        assert.deepStrictEqual(label._color, { __type__: 'cc.Color', a: 255, r: 9, g: 8, b: 7 });
        assert.strictEqual(label.string, undefined, 'the public name must not be written next to the real field');
    } finally {
        classInfo = null;
    }
});

runner.test('nodes created in a prefab get prefab info; nodes created in a scene get ids', async () => {
    const prefab = writeAsset(makePrefab('hero'), '.prefab');
    let res = await headless.executeChain({ targetFile: prefab.url, chain: [{ action: 'create_node', name: 'Hat', parentPath: 'hero/Body', size: { width: 7, height: 8 } }] });
    assert.strictEqual(res.success, true, res.error);
    let raw = read(prefab.file);
    assert.deepStrictEqual(integrityProblems(raw), []);
    const hat = findNode(raw, 'Hat');
    const info = raw[hat._prefab.__id__];
    assert.strictEqual(info.__type__, 'cc.PrefabInfo');
    assert.strictEqual(info.root.__id__, 1);
    assert.match(info.fileId, /^[0-9a-f]{2}[0-9A-Za-z+/]{20}$/);
    const transform = compsOf(raw, hat)[0];
    assert.strictEqual(raw[transform.__prefab.__id__].__type__, 'cc.CompPrefabInfo');
    assert.deepStrictEqual(transform._contentSize, { __type__: 'cc.Size', width: 7, height: 8 });
    assert.strictEqual(hat._id, '');

    const scene = writeAsset(makeScene(), '.scene');
    res = await headless.executeChain({ targetFile: scene.url, chain: [{ action: 'create_node', name: 'Star', parentPath: 'Canvas', rotation: { z: 90 } }] });
    assert.strictEqual(res.success, true, res.error);
    raw = read(scene.file);
    const star = findNode(raw, 'Star');
    assert.match(star._id, /^[0-9a-f]{2}[0-9A-Za-z+/]{20}$/);
    assert.strictEqual(star._prefab, null);
    assert.strictEqual(star._euler.z, 90, 'rotation is given in degrees');
    assert.ok(Math.abs(star._lrot.z - Math.SQRT1_2) < 1e-9 && Math.abs(star._lrot.w - Math.SQRT1_2) < 1e-9, 'and stored as a quaternion');
});

runner.test('duplicate copies the subtree with its own ids and its own references', async () => {
    const prefab = writeAsset(makePrefab('hero'), '.prefab');
    const res = await headless.executeChain({ targetFile: prefab.url, chain: [{ action: 'duplicate_node', nodePath: 'hero/Body' }] });
    assert.strictEqual(res.success, true, res.error);
    const raw = read(prefab.file);
    assert.deepStrictEqual(integrityProblems(raw), []);
    const copy = findNode(raw, 'Body-001');
    assert.ok(copy, 'the copy is named after the original');
    const original = findNode(raw, 'Body');
    const root = raw[1];
    assert.deepStrictEqual(root._children.map(ref => raw[ref.__id__]._name), ['Body', 'Body-001']);
    assert.strictEqual(copy._children.length, 1);
    const copiedArm = raw[copy._children[0].__id__];
    assert.strictEqual(copiedArm._name, 'Arm');
    assert.notStrictEqual(copiedArm, raw[original._children[0].__id__]);
    assert.strictEqual(raw[copiedArm._parent.__id__], copy, 'the copied child points at the copied parent');
    assert.strictEqual(raw[compsOf(raw, copiedArm)[0].node.__id__], copiedArm);
    assert.deepStrictEqual(compsOf(raw, copiedArm)[0]._color, { __type__: 'cc.Color', r: 1, g: 2, b: 3, a: 255 });
    const fileIds = raw.filter(e => typeof e.fileId === 'string').map(e => e.fileId);
    assert.strictEqual(new Set(fileIds).size, fileIds.length, 'every fileId is unique');
});

runner.test('sibling names stay unique, and an ambiguous selector is an error', async () => {
    const raw = makeScene();
    const asset = writeAsset(raw, '.scene');
    let res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'create_node', name: 'Panel', parentPath: 'Canvas' }] });
    assert.strictEqual(res.success, false);
    assert.match(res.error, /already has a child named/);

    // two different parents may each have a "Child": the bare name is then ambiguous
    res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'create_node', name: 'Child', parentPath: 'Canvas' }] });
    assert.strictEqual(res.success, true, res.error);
    res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'set_active', nodePath: 'Child', active: false }] });
    assert.strictEqual(res.success, false);
    assert.match(res.error, /matches 2 nodes/);
    res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'set_active', nodePath: 'Canvas/Panel/Child', active: false }] });
    assert.strictEqual(res.success, true, res.error);
});

runner.test('dryRun reports the result and writes nothing', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const before = fs.readFileSync(asset.file, 'utf8');
    const res = await headless.executeChain({ targetFile: asset.url, dryRun: true, chain: [{ action: 'delete_node', nodePath: 'Canvas/Panel' }] });
    assert.strictEqual(res.success, true, res.error);
    assert.strictEqual(res.data.written, false);
    assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);
    assert.ok(!fs.existsSync(`${asset.file}.pts-mcp-tmp`));
});

runner.test('a file that is open in the editor with unsaved changes is not overwritten', async () => {
    const asset = writeAsset(makeScene(), '.scene');
    const before = fs.readFileSync(asset.file, 'utf8');
    const original = global.Editor.Message.request;
    global.Editor.Message.request = async (channel, message) => {
        if (channel === 'scene' && message === 'query-dirty') return true;
        if (channel === 'scene' && message === 'query-current-scene') return 'open-scene-uuid';
        if (channel === 'asset-db' && message === 'query-uuid') return 'open-scene-uuid';
        return undefined;
    };
    try {
        const res = await headless.executeChain({ targetFile: asset.url, chain: [{ action: 'delete_node', nodePath: 'Canvas/Panel' }] });
        assert.strictEqual(res.success, false);
        assert.match(res.error, /unsaved changes/);
        assert.strictEqual(fs.readFileSync(asset.file, 'utf8'), before);
    } finally {
        global.Editor.Message.request = original;
    }
});

runner.test('batch edit: every file is all-or-nothing and the summary is honest', async () => {
    const dir = path.join(assetsDir, 'batch');
    fs.mkdirSync(dir, { recursive: true });
    const withBody = makePrefab('a');
    const withoutBody = makePrefab('b');
    findNode(withoutBody, 'Body')._name = 'Torso';
    fs.writeFileSync(path.join(dir, 'a.prefab'), JSON.stringify(withBody, null, 2));
    fs.writeFileSync(path.join(dir, 'b.prefab'), JSON.stringify(withoutBody, null, 2));
    const beforeB = fs.readFileSync(path.join(dir, 'b.prefab'), 'utf8');

    const res = await headless.batchEditFiles({ files: ['db://assets/batch/*.prefab'], operations: [{ action: 'set_active', nodePath: 'Body', active: false }] });
    assert.strictEqual(res.success, false, 'one file failed, so the batch is not a success');
    assert.strictEqual(res.data.modifiedCount, 1);
    assert.strictEqual(res.data.errorCount, 1);
    assert.strictEqual(findNode(read(path.join(dir, 'a.prefab')), 'Body')._active, false);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'b.prefab'), 'utf8'), beforeB);
});

runner.test('prefab diff looks at the whole tree', async () => {
    const tools = new PrefabHeadlessTools();
    const a = writeAsset(makePrefab('hero'), '.prefab');
    const same = writeAsset(makePrefab('other-root-name'), '.prefab');
    let res = await tools.diff({ sourcePrefab: a.url, targetPrefab: same.url });
    assert.strictEqual(res.success, true, res.error);
    assert.strictEqual(res.data.identical, true, JSON.stringify(res.data.propertyDiff));

    // differences two levels down: a property, an extra component and an extra node
    const changedRaw = makePrefab('hero');
    const arm = findNode(changedRaw, 'Arm');
    changedRaw[arm._components[0].__id__]._color.r = 200;
    const changed = writeAsset(changedRaw, '.prefab');
    await headless.executeChain({
        targetFile: changed.url,
        chain: [
            { action: 'add_component', nodePath: 'hero/Body/Arm', componentType: 'cc.Widget' },
            { action: 'create_node', name: 'Finger', parentPath: 'hero/Body/Arm' }
        ]
    });
    res = await tools.diff({ sourcePrefab: a.url, targetPrefab: changed.url });
    assert.strictEqual(res.data.identical, false);
    assert.deepStrictEqual(res.data.structureDiff.nodesOnlyInTarget, ['Body/Arm/Finger']);
    assert.deepStrictEqual(res.data.componentsDiff.targetOnly, ['Body/Arm › cc.Widget']);
    assert.ok(res.data.propertyDiff.some(d => d.node === 'Body/Arm' && d.component === 'cc.Sprite' && d.property === '_color'));
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
