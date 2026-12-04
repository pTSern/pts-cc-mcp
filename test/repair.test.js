'use strict';
// asset_manage repair_broken_references rewrites ids inside asset files across the project.
// It must only replace whole ids, only inside asset folders, and must say so when it refuses.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { DIST, installFakeEditor, loadDispatcher, createRunner } = require('./helpers/harness');

const editor = installFakeEditor();
const { dispatcher } = loadDispatcher();
const { compressUuid } = require(path.join(DIST, 'utils', 'uuid-utils.js'));
const { compMatches, compTypeOf, compUuidOf, compEnabledOf, findCompIndexes, dumpValue } = require(path.join(DIST, 'utils', 'dump-utils.js'));
const runner = createRunner('reference repair + dump helpers');

const A = '11111111-2222-3333-4444-555555555555';
const B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const C = '99999999-8888-7777-6666-555555555555';
const assets = path.join(editor.projectRoot, 'assets');

function writeFixture() {
    const content = JSON.stringify([
        { __type__: 'cc.Prefab', data: { __id__: 1 } },
        { __type__: 'cc.Node', _name: 'n', frame: { __uuid__: `${A}@f9941` }, other: { __uuid__: B }, plain: { __uuid__: A } },
        { __type__: compressUuid(A), note: `prefix${A}suffix and f9941 alone` }
    ], null, 2);
    fs.mkdirSync(path.join(assets, 'sub'), { recursive: true });
    fs.mkdirSync(path.join(assets, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(assets, 'a.prefab'), content);
    fs.writeFileSync(path.join(assets, 'sub', 'b.scene'), content);
    fs.writeFileSync(path.join(assets, 'node_modules', 'pkg', 'c.json'), content);
    fs.writeFileSync(path.join(assets, 'notes.txt'), content);
    fs.writeFileSync(path.join(editor.projectRoot, 'library', 'cache.json'), content);
    fs.writeFileSync(path.join(editor.projectRoot, 'package.json'), content);
    return content;
}
const repair = args => dispatcher.execute('asset_manage', Object.assign({ action: 'repair_broken_references' }, args));
const readAsset = rel => fs.readFileSync(path.join(editor.projectRoot, rel), 'utf8');

runner.test('whole ids are replaced, in both spellings, and sub-asset suffixes are kept', async () => {
    const original = writeFixture();
    const res = await repair({ replacementMap: { [A]: C } });
    assert.strictEqual(res.success, true, res.error);
    const after = readAsset('assets/a.prefab');
    const parsed = JSON.parse(after);
    assert.strictEqual(parsed[1].frame.__uuid__, `${C}@f9941`);
    assert.strictEqual(parsed[1].plain.__uuid__, C);
    assert.strictEqual(parsed[1].other.__uuid__, B, 'other ids are untouched');
    assert.strictEqual(parsed[2].__type__, compressUuid(C), 'the compressed spelling of the same id is replaced too');
    assert.ok(parsed[2].note.includes(`prefix${A}suffix`), 'an id inside a longer word is not an id');
    assert.strictEqual(readAsset('assets/sub/b.scene'), after);
    // out of scope: skipped folders, other file types, files outside assets
    assert.strictEqual(readAsset('assets/node_modules/pkg/c.json'), original);
    assert.strictEqual(readAsset('assets/notes.txt'), original);
    assert.strictEqual(readAsset('library/cache.json'), original);
    assert.strictEqual(readAsset('package.json'), original);
});

runner.test('a swap is applied in one pass', async () => {
    writeFixture();
    const res = await repair({ replacementMap: { [A]: B, [B]: A } });
    assert.strictEqual(res.success, true, res.error);
    const parsed = JSON.parse(readAsset('assets/a.prefab'));
    assert.strictEqual(parsed[1].plain.__uuid__, B);
    assert.strictEqual(parsed[1].other.__uuid__, A);
});

runner.test('keys that are not ids are refused and nothing changes', async () => {
    const original = writeFixture();
    for (const replacementMap of [{ f9941: 'abcde' }, { '   ': C }, { [A]: 'not-an-id' }, { 'cc.Sprite': 'cc.Label' }, {}]) {
        const res = await repair({ replacementMap });
        assert.strictEqual(res.success, false, JSON.stringify(replacementMap));
    }
    assert.strictEqual(readAsset('assets/a.prefab'), original);
});

runner.test('the target must be inside an assets folder', async () => {
    const original = writeFixture();
    for (const targetPath of ['db://', '.', 'library', path.join(editor.projectRoot, '..'), 'db://assets/../library', editor.projectRoot]) {
        const res = await repair({ replacementMap: { [A]: C }, targetPath });
        assert.strictEqual(res.success, false, `targetPath ${targetPath} must be refused`);
    }
    assert.strictEqual(readAsset('library/cache.json'), original);
    assert.strictEqual(readAsset('assets/a.prefab'), original);
});

runner.test('dryRun (in any spelling) writes nothing', async () => {
    const original = writeFixture();
    for (const dryRun of [true, 'true', 1]) {
        const res = await repair({ replacementMap: { [A]: C }, dryRun });
        assert.strictEqual(res.success, true, res.error);
        assert.ok(res.data.filesModifiedCount >= 2);
        assert.strictEqual(readAsset('assets/a.prefab'), original);
    }
});

// ── the helpers every tool uses to read the editor's component dumps
const scriptComp = { type: 'Test_Next', cid: '622d5IGiaFC4q6cBEBcFVCX', value: { uuid: { value: 'comp-1' }, enabled: { value: false } } };
const spriteComp = { type: 'cc.Sprite', cid: 'cc.Sprite', value: { uuid: { value: 'comp-2' }, enabled: { value: true } } };

runner.test('component dumps are read by class name, compressed id and UUID', () => {
    assert.strictEqual(compTypeOf(scriptComp), 'Test_Next');
    assert.strictEqual(compUuidOf(scriptComp), 'comp-1');
    assert.strictEqual(compEnabledOf(scriptComp), false);
    assert.strictEqual(compEnabledOf(spriteComp), true);
    assert.strictEqual(compTypeOf(null), 'Unknown');
    assert.ok(compMatches(scriptComp, 'Test_Next'));
    assert.ok(compMatches(scriptComp, '622d5IGiaFC4q6cBEBcFVCX'));
    assert.ok(compMatches(spriteComp, 'cc.Sprite'));
    assert.ok(compMatches(spriteComp, 'Sprite'));
    assert.ok(!compMatches(spriteComp, 'cc.SpriteRenderer'));
    assert.ok(!compMatches({ type: 'cc.LabelOutline' }, 'cc.Label'));
    assert.ok(!compMatches(scriptComp, ''));
    assert.deepStrictEqual(findCompIndexes({ __comps__: [spriteComp, scriptComp, spriteComp] }, 'cc.Sprite'), [0, 2]);
    assert.deepStrictEqual(findCompIndexes({}, 'cc.Sprite'), []);
    assert.strictEqual(dumpValue({ value: 5 }, 0), 5);
    assert.strictEqual(dumpValue({ value: null }, 7), 7);
    assert.strictEqual(dumpValue(undefined, 'x'), 'x');
    assert.strictEqual(dumpValue(false, true), false);
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
