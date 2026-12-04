'use strict';
// Live node operations must check a request before the editor sees it: the editor accepts some requests that
// it does not survive. Moving a node under its own descendant makes the scene process loop forever
// (seen on a real editor, 3.8.8), so that request must never be sent.
const assert = require('assert');
const { installFakeEditor, loadDispatcher, createRunner } = require('./helpers/harness');

// A tiny scene the fake editor answers from:  Scene > A > B > D,  Scene > C
const parents = { A: 'scene', B: 'A', D: 'B', C: 'scene' };
const sent = [];

function tree() {
    const childrenOf = uuid => Object.keys(parents).filter(key => parents[key] === uuid)
        .map(key => ({ uuid: key, name: key, active: true, children: childrenOf(key), components: [] }));
    return { uuid: 'scene', name: 'Scene', children: childrenOf('scene') };
}
function dump(uuid) {
    if (!(uuid in parents)) return null;
    return {
        uuid: { value: uuid }, name: { value: uuid }, active: { value: true },
        position: { value: { x: 1, y: 2, z: 3 } }, rotation: { value: { x: 0, y: 0, z: 0 } }, scale: { value: { x: 1, y: 1, z: 1 } },
        parent: { value: { uuid: parents[uuid] } }, children: [], __comps__: []
    };
}

const editor = installFakeEditor({
    onRequest(channel, message, arg) {
        if (channel !== 'scene') return undefined;
        if (message === 'query-node-tree') return tree();
        if (message === 'query-node') return dump(arg);
        if (message === 'set-parent') {
            sent.push({ message, arg });
            for (const uuid of arg.uuids) parents[uuid] = arg.parent;
            return undefined;
        }
        if (message === 'remove-node') {
            sent.push({ message, arg });
            delete parents[arg.uuid];
            return undefined;
        }
        if (message === 'paste-node' || message === 'duplicate-node' || message === 'set-property') {
            sent.push({ message, arg });
            return message === 'set-property' ? true : ['new-uuid'];
        }
        return undefined;
    }
});
const { dispatcher } = loadDispatcher();
const runner = createRunner('live node guards');
const node = args => { sent.length = 0; return dispatcher.execute('node_manage', args); };
const sentMessages = () => sent.map(item => item.message);

runner.test('a node is never moved under its own descendant', async () => {
    for (const newParentUuid of ['A', 'B', 'D']) {
        const res = await node({ action: 'reparent', nodeUuid: 'A', newParentUuid });
        assert.strictEqual(res.success, false, `A under ${newParentUuid} must be refused`);
        assert.deepStrictEqual(sentMessages(), [], 'the editor must not receive the request');
    }
    const byPath = await node({ action: 'reparent', nodePath: 'A', newParentPath: 'A/B/D' });
    assert.strictEqual(byPath.success, false);
    assert.match(byPath.error, /inside the node being moved/);
    assert.deepStrictEqual(sentMessages(), []);
});

runner.test('a valid move is sent and confirmed', async () => {
    const res = await node({ action: 'reparent', nodePath: 'A/B', newParentUuid: 'C' });
    assert.strictEqual(res.success, true, res.error);
    assert.deepStrictEqual(sentMessages(), ['set-parent']);
    assert.strictEqual(parents.B, 'C');
    parents.B = 'A';
});

runner.test('unknown nodes and parents are errors, and nothing is sent', async () => {
    let res = await node({ action: 'reparent', nodeUuid: 'A', newParentUuid: 'nope' });
    assert.strictEqual(res.success, false);
    res = await node({ action: 'reparent', nodeUuid: 'nope', newParentUuid: 'C' });
    assert.strictEqual(res.success, false);
    res = await node({ action: 'delete', nodeUuid: 'nope' });
    assert.strictEqual(res.success, false);
    assert.match(res.error, /not found/i);
    res = await node({ action: 'duplicate', nodeUuid: 'nope' });
    assert.strictEqual(res.success, false);
    res = await node({ action: 'transform', nodeUuid: 'nope', position: { x: 1 } });
    assert.strictEqual(res.success, false);
    assert.deepStrictEqual(sentMessages(), []);
});

runner.test('pasting into the pasted node (or inside it) is refused', async () => {
    const res = await node({ action: 'clipboard', clipboardAction: 'paste', nodeUuid: 'A', parentUuid: 'D' });
    assert.strictEqual(res.success, false);
    assert.deepStrictEqual(sentMessages(), []);
});

runner.test('a partial position keeps the other axes', async () => {
    const res = await node({ action: 'transform', nodeUuid: 'C', position: { x: 100 } });
    assert.strictEqual(res.success, true, res.error);
    const setPosition = sent.find(item => item.message === 'set-property' && item.arg.path === 'position');
    assert.deepStrictEqual(setPosition.arg.dump.value, { x: 100, y: 2, z: 3 });
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
