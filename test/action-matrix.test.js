'use strict';
// Every action a tool advertises must have a handler, and an action nobody advertises must be refused
// by name instead of falling through into some other operation.
// The editor is a fake that answers `undefined` to every request, so only the routing is exercised.
const assert = require('assert');
const path = require('path');
const { installFakeEditor, blockChildProcesses, loadDispatcher, createRunner } = require('./helpers/harness');

const editor = installFakeEditor();
blockChildProcesses();
const { dispatcher } = loadDispatcher();
const runner = createRunner('action matrix');

// Generic arguments so handlers get past their "X is required" checks and reach the action switch
const BASE_ARGS = {
    nodeUuid: 'dummy-node-uuid', uuid: 'dummy-node-uuid', name: 'Dummy', parentUuid: 'dummy-parent', newParentUuid: 'dummy-parent',
    componentType: 'cc.Sprite', className: 'cc.Sprite', property: 'enabled', propertyType: 'boolean', value: 1, properties: { enabled: true },
    componentIndex: 0, sceneName: 'Dummy', savePath: 'db://assets/out.prefab',
    url: 'db://assets/dummy.png', urlOrUUID: 'db://assets/dummy.png', assetPath: 'db://assets/dummy.png', target: 'db://assets/dummy.png',
    urls: ['db://assets/dummy.png'], pattern: 'db://assets/**/*.png', channel: 'probe', category: 'general', key: 'k', topic: 'coordinates',
    animPath: 'db://assets/dummy.anim', animgraphPath: 'db://assets/dummy.animgraph', fbxMetaPath: 'db://assets/dummy.fbx',
    spineAssetPath: 'db://assets/dummy.json', defaultAnimation: 'idle', defaultSkin: 'default',
    tree: { name: 'Root' }, parent: 'Canvas', operations: [], code: '1', method: 'noop', viewMode: '2D', mode: 'position', visible: true,
    imagePath: path.join(editor.projectRoot, 'x.png'), position: { x: 0, y: 0, z: 0 }, tag: 'probe', eventNameOrUuid: 'x',
    type: 'scene_flow', folder: 'db://assets', eventName: 'click', active: true, clipboardAction: 'copy', replacementMap: {},
    prefabPath: 'db://assets/dummy.prefab', sourcePrefab: 'db://assets/dummy.prefab', targetPrefab: 'db://assets/dummy.prefab'
};

// These start a compiler, a build or a browser: out of scope for a routing test
const SKIP = new Set([
    'project_manage.check_typescript', 'project_manage.compile_extension', 'project_manage.reload_extension',
    'project_manage.build', 'project_manage.run'
]);
const SKIP_TOOLS = new Set(['browser_manage', 'batch_execute']);

const UNKNOWN_RE = /unknown[^.]{0,60}(action|command|operation|opcode)|unsupported[^.]{0,40}action|invalid action|is not available for file/i;
// Messages that change the scene or the project: an unknown action must send none of them
const MUTATING = /^(scene:(set-property|create-node|remove-node|set-parent|create-component|remove-component|duplicate-node|save-scene|open-scene|close-scene|paste-node|cut-node|reset-node|reset-property|create-prefab|apply-prefab|restore-prefab|unlink-prefab|execute-scene-script|execute-component-method)|asset-db:(create-asset|delete-asset|import-asset|save-asset|save-asset-meta|move-asset|reimport-asset|refresh-asset))$/;

function argsFor(toolName, action) {
    const args = Object.assign({}, BASE_ARGS, { action });
    if (action.endsWith('_headless')) {
        args.targetFile = 'db://assets/dummy.prefab';
    } else if (toolName !== 'prefab_manage') {
        delete args.prefabPath;
        delete args.sourcePrefab;
        delete args.targetPrefab;
    }
    return args;
}

async function call(toolName, args) {
    editor.requests.length = 0;
    let result;
    let thrown = null;
    try {
        result = await Promise.race([
            dispatcher.execute(toolName, args),
            new Promise((_, reject) => setTimeout(() => reject(new Error('no answer within 8 s')), 8000))
        ]);
    } catch (err) {
        thrown = String((err && err.message) || err).split('\n')[0];
    }
    const text = thrown || (result && (result.error || result.message)) || '';
    return { result, thrown, text: String(text), requests: editor.requests.slice() };
}

const tools = dispatcher.getIntentTools().filter(tool => !SKIP_TOOLS.has(tool.name));

runner.test('every advertised action reaches a handler', async () => {
    const broken = [];
    let checked = 0;
    for (const tool of tools) {
        const actions = (tool.inputSchema.properties.action && tool.inputSchema.properties.action.enum) || [];
        for (const action of actions) {
            if (SKIP.has(`${tool.name}.${action}`)) continue;
            checked++;
            const outcome = await call(tool.name, argsFor(tool.name, action));
            if (outcome.thrown) broken.push(`${tool.name}.${action}: threw "${outcome.thrown}"`);
            else if (!outcome.result || typeof outcome.result.success !== 'boolean') broken.push(`${tool.name}.${action}: no { success } answer`);
            else if (UNKNOWN_RE.test(outcome.text)) broken.push(`${tool.name}.${action}: rejected as unknown ("${outcome.text.slice(0, 90)}")`);
            // A route to a method that does not exist is caught by the handler's own try/catch and comes back as text
            else if (/is not a function|is not defined/.test(outcome.text)) broken.push(`${tool.name}.${action}: broken route ("${outcome.text.slice(0, 90)}")`);
        }
    }
    assert.ok(checked > 150, `expected to check more than 150 actions, checked ${checked}`);
    assert.deepStrictEqual(broken, []);
});

runner.test('every node_manage queryType reaches a handler', async () => {
    const queryTypes = tools.find(t => t.name === 'node_manage').inputSchema.properties.queryType.enum;
    const broken = [];
    for (const queryType of queryTypes) {
        const outcome = await call('node_manage', Object.assign(argsFor('node_manage', 'query'), { queryType, path: 'Canvas/Dummy' }));
        if (outcome.thrown || UNKNOWN_RE.test(outcome.text)) broken.push(`${queryType}: ${outcome.text.slice(0, 90)}`);
    }
    assert.deepStrictEqual(broken, []);
});

runner.test('an action that is not advertised is refused and changes nothing', async () => {
    const wrong = [];
    for (const tool of tools) {
        const outcome = await call(tool.name, argsFor(tool.name, '__not_an_action__'));
        if (outcome.thrown) { wrong.push(`${tool.name}: threw "${outcome.thrown}"`); continue; }
        if (!outcome.result || outcome.result.success !== false) { wrong.push(`${tool.name}: reported success`); continue; }
        // A tool whose companion extension is absent refuses everything, which is just as safe
        if (/not installed/i.test(outcome.text)) continue;
        if (!UNKNOWN_RE.test(outcome.text)) wrong.push(`${tool.name}: the error does not say the action is unknown ("${outcome.text.slice(0, 90)}")`);
        const mutations = outcome.requests.filter(request => MUTATING.test(request));
        if (mutations.length > 0) wrong.push(`${tool.name}: sent ${mutations.join(', ')} for an unknown action`);
    }
    assert.deepStrictEqual(wrong, []);
});

runner.test('a missing action is refused with the list of valid actions', async () => {
    const outcome = await call('node_manage', { nodeUuid: 'x' });
    assert.strictEqual(outcome.result.success, false);
    assert.match(outcome.text, /requires an "action"/);
    assert.match(outcome.text, /transform/);
});

runner.test('batch_execute: validates its steps, and a failed step is a failed batch', async () => {
    let outcome = await call('batch_execute', { operations: [] });
    assert.strictEqual(outcome.result.success, false);

    outcome = await call('batch_execute', { operations: [{ tool: 'batch_execute', args: { operations: [] } }] });
    assert.strictEqual(outcome.result.success, false);
    assert.match(outcome.text, /cannot contain another batch_execute/);

    outcome = await call('batch_execute', { operations: [{ args: {} }] });
    assert.strictEqual(outcome.result.success, false);
    assert.match(outcome.text, /nothing was executed/);
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
