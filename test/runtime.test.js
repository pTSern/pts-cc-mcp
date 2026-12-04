'use strict';
// The editor runtime: calls run one at a time in arrival order, a batch does not wait on itself,
// a call that never answers gives its turn away, and batch_execute is listed.
const assert = require('assert');
const path = require('path');
const { DIST, installFakeEditor, blockChildProcesses, createRunner } = require('./helpers/harness');

const editor = installFakeEditor();
blockChildProcesses();
const { EditorToolRuntime } = require(path.join(DIST, 'editor-runtime.js'));
const runner = createRunner('editor runtime');

const settings = { port: 3121, projectId: '', autoStart: false, enableDebugLog: false, allowedOrigins: ['*'], maxConnections: 10 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** A runtime whose tools are replaced by a recorder. */
function runtimeWith(handler) {
    const runtime = new EditorToolRuntime(settings);
    runtime.dispatchToolCallInternal = handler;
    return runtime;
}

runner.test('calls that arrive together run one after another, in order', async () => {
    const log = [];
    let running = 0;
    let overlapped = false;
    const runtime = runtimeWith(async (tool, args) => {
        running++;
        if (running > 1) overlapped = true;
        log.push(`start ${args.n}`);
        await sleep(args.ms);
        log.push(`end ${args.n}`);
        running--;
        return { success: true, n: args.n };
    });
    const results = await Promise.all([
        runtime.executeToolCall('node_manage', { n: 1, ms: 40 }),
        runtime.executeToolCall('scene_manage', { n: 2, ms: 5 }),
        runtime.executeToolCall('component_manage', { n: 3, ms: 1 })
    ]);
    assert.strictEqual(overlapped, false);
    assert.deepStrictEqual(log, ['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
    assert.deepStrictEqual(results.map(r => r.n), [1, 2, 3]);
});

runner.test('a failing call does not block the next one', async () => {
    const runtime = runtimeWith(async (tool, args) => {
        if (args.fail) throw new Error('boom');
        return { success: true };
    });
    const first = runtime.executeToolCall('node_manage', { fail: true }).catch(err => err.message);
    const second = runtime.executeToolCall('node_manage', {});
    assert.strictEqual(await first, 'boom');
    assert.deepStrictEqual(await second, { success: true });
});

runner.test('a call made from inside a call does not wait on its own caller', async () => {
    let runtime;
    runtime = runtimeWith(async (tool, args) => {
        if (tool === 'batch_execute') {
            const inner = await runtime.executeToolCall('node_manage', { inner: true });
            return { success: true, inner };
        }
        return { success: true, tool };
    });
    const result = await Promise.race([
        runtime.executeToolCall('batch_execute', {}),
        sleep(2000).then(() => 'deadlock')
    ]);
    assert.notStrictEqual(result, 'deadlock');
    assert.deepStrictEqual(result.inner, { success: true, tool: 'node_manage' });
});

runner.test('a call that never answers gives its turn away', async () => {
    const original = EditorToolRuntime.TURN_LIMIT_MS;
    EditorToolRuntime.TURN_LIMIT_MS = 60;
    try {
        const runtime = runtimeWith(async (tool, args) => {
            if (args.hang) return new Promise(() => undefined);
            return { success: true };
        });
        const hung = runtime.executeToolCall('node_manage', { hang: true });
        const next = await Promise.race([runtime.executeToolCall('scene_manage', {}), sleep(2000).then(() => 'blocked')]);
        assert.deepStrictEqual(next, { success: true });
        const answer = await hung;
        assert.strictEqual(answer.success, false, 'the caller of the hung call gets an error, not silence');
        assert.match(answer.error, /no answer from the editor/);
    } finally {
        EditorToolRuntime.TURN_LIMIT_MS = original;
    }
});

runner.test('browser and knowledge tools do not queue behind editor calls', async () => {
    const runtime = runtimeWith(async (tool, args) => {
        if (args.hang) return new Promise(() => undefined);
        return { success: true, tool };
    });
    runtime.executeToolCall('node_manage', { hang: true });
    const result = await Promise.race([runtime.executeToolCall('knowledge_query', {}), sleep(1000).then(() => 'blocked')]);
    assert.deepStrictEqual(result, { success: true, tool: 'knowledge_query' });
});

runner.test('batch_execute is listed when the tool manager enables its category', () => {
    const runtime = new EditorToolRuntime(settings);
    const all = runtime.getAvailableTools ? runtime.getAvailableTools() : runtime.toolsList;
    assert.ok(all.some(tool => tool.name === 'batch_execute'), 'listed with no filter');

    // What the Tool Manager hands over: legacy names, each with its category
    runtime.updateEnabledTools([
        { category: 'node', name: 'node_lifecycle', enabled: true },
        { category: 'batch', name: 'execute', enabled: true }
    ]);
    const filtered = (runtime.getAvailableTools ? runtime.getAvailableTools() : runtime.toolsList).map(tool => tool.name);
    assert.ok(filtered.includes('batch_execute'), `batch_execute missing from ${filtered.join(', ')}`);
    assert.ok(filtered.includes('node_manage'));
    assert.ok(!filtered.includes('prefab_manage'), 'a category that is not enabled stays hidden');
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
