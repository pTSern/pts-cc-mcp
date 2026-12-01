#!/usr/bin/env node
'use strict';

/**
 * Automated 16-case E2E suite for pts-cc-mcp (2x branch):
 * - Tests 1-13: Pure Node zero-dep 2x Hub Daemon & Multi-Project Router (Streamable HTTP, SSE, Direct RPC, Security, Fail-Closed)
 * - Test 14: Creator 2.4.x Headless .fire / .prefab AST Engine (_trs, cc.Node sizing, synced prefab protection, 22/23-char UUID)
 * - Test 15: Creator 2.4.x .anim Clip Editor (curveData.props/comps/paths, events, presets)
 * - Test 16: Real Electron Runtime Smoke Test under Cocos Creator 2.4.5 (Node 12.18) AND 2.4.12 (Node 14.16)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const TEST_PORT = 33222 + Math.floor(Math.random() * 500);
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pts-mcp-2x-e2e-'));
const TEST_PIPE = process.platform === 'win32'
    ? `\\\\.\\pipe\\pts-cc-mcp-2x-e2e-${process.pid}-${TEST_PORT}`
    : path.join(TEST_DATA_DIR, `hub-2x-e2e-${process.pid}.sock`);

process.env.PTS_MCP_HUB_DATA_DIR = TEST_DATA_DIR;
process.env.PTS_MCP_HUB_PIPE = TEST_PIPE;
process.env.PTS_MCP_HUB_IDLE_MS = '600';

const { EditorHubClient } = require('../dist/hub/editor-client');
const { getHubRegistryPath } = require('../dist/hub/protocol');
const { FireAstDocument } = require('../dist/utils/fire-ast-parser');
const { compressUuid, decompressUuid } = require('../dist/utils/uuid-utils');
const { AnimationTools } = require('../dist/tools/animation-tools');
const { removeDirRecursiveSync } = require('../dist/utils/compat-uuid');
const { fixCommonJsonIssues } = require('../dist/utils/json-utils');

function httpRequest(method, urlPath, body, headers = {}, port = TEST_PORT) {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port,
                path: urlPath,
                method,
                headers: {
                    ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
                    'Accept': 'application/json, text/event-stream',
                    ...headers
                }
            },
            (res) => {
                let raw = '';
                res.on('data', (c) => { raw += c.toString(); });
                res.on('end', () => {
                    let json = null;
                    try { json = JSON.parse(raw); } catch {}
                    resolve({ status: res.statusCode, headers: res.headers, raw, json });
                });
            }
        );
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

function parseMcpToolJson(rpcResponse) {
    assert.ok(rpcResponse && rpcResponse.result && Array.isArray(rpcResponse.result.content), `Expected MCP content, got: ${JSON.stringify(rpcResponse)}`);
    const textItem = rpcResponse.result.content.find(c => c.type === 'text');
    assert.ok(textItem, 'Expected text content item');
    return JSON.parse(textItem.text);
}

function makeFakeEditor({ requestedProjectId, projectPath, projectUuid, extraTools = [] }) {
    let dynamicTools = [
        {
            name: 'scene_manage',
            description: 'Fake 2.4 scene tool',
            inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] }
        },
        ...extraTools
    ];

    const client = new EditorHubClient(
        {
            engineFamily: '2x',
            port: TEST_PORT,
            requestedProjectId,
            projectPath,
            projectUuid,
            engineVersion: '2.4.12',
            extensionVersion: '2.0.0-test',
            daemonEntryPath: path.resolve(__dirname, '../dist/hub/hub-daemon.js'),
            nodeExecPath: process.execPath,
            idleShutdownMs: 600
        },
        {
            getTools: () => dynamicTools,
            executeToolCall: async (name, args) => ({
                success: true,
                handledBy: client.getState().assignedProjectId,
                projectPath,
                tool: name,
                receivedArgs: args
            }),
            readResource: async (params) => ({
                handledBy: client.getState().assignedProjectId,
                params
            }),
            reloadTools: async () => ({ toolCount: dynamicTools.length }),
            getActiveScene: async () => `db://assets/scenes/${requestedProjectId || 'main'}.fire`
        }
    );

    return {
        client,
        setTools: (tools) => {
            dynamicTools = tools;
            client.notifyToolsChanged();
        }
    };
}

function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function testElectronRuntime(label, exePath, port) {
    if (!fs.existsSync(exePath)) {
        return `[SKIPPED] ${label} not installed at ${exePath}`;
    }
    const pipe = process.platform === 'win32'
        ? `\\\\.\\pipe\\pts-cc-mcp-2x-smoke-${process.pid}-${port}`
        : path.join(TEST_DATA_DIR, `smoke-${port}.sock`);
    const reg = path.join(TEST_DATA_DIR, `smoke-${port}.json`);
    const log = path.join(TEST_DATA_DIR, `smoke-${port}.log`);
    const daemonScript = path.resolve(__dirname, '../dist/hub/hub-daemon.js');

    const child = spawn(
        exePath,
        [daemonScript, '--family', '2x', '--port', String(port), '--pipe', pipe, '--registry', reg, '--log', log, '--idle-ms', '0'],
        {
            detached: false,
            stdio: 'ignore',
            windowsHide: true,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        }
    );

    try {
        let health = null;
        for (let i = 0; i < 40; i++) {
            await delay(150);
            try {
                const res = await httpRequest('GET', '/health', undefined, {}, port);
                if (res.status === 200 && res.json) {
                    health = res.json;
                    break;
                }
            } catch {}
        }
        assert.ok(health, `${label} Hub daemon failed to become healthy`);
        assert.strictEqual(health.engineFamily, '2x');
        assert.strictEqual(health.status, 'ok');

        // Also test Streamable HTTP initialize on real Electron Node binary
        const initRes = await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } }
        }, {}, port);
        assert.strictEqual(initRes.status, 200);
        assert.ok(initRes.headers['mcp-session-id'], `${label} must return Mcp-Session-Id`);

        const regData = JSON.parse(fs.readFileSync(reg, 'utf8'));
        const shutRes = await httpRequest('POST', '/hub/shutdown', undefined, { 'X-Hub-Token': regData.controlToken }, port);
        assert.strictEqual(shutRes.status, 200);
        await delay(200);
        return `PASS (${label}, Node ${health.nodeVersion})`;
    } finally {
        try { child.kill(); } catch {}
    }
}

async function run() {
    const passed = [];

    // 0. Static dist compatibility audit (zero Node 14+/18+ APIs, zero external runtime npm deps, pure function scene.js)
    const distDir = path.resolve(__dirname, '../dist');
    const forbidden = [
        'crypto.randomUUID',
        '.rmSync(',
        'Object.hasOwn(',
        '.replaceAll(',
        '@modelcontextprotocol',
        'fs-extra',
        'require("vue")',
        "require('vue')",
        '@electron/remote'
    ];
    const forbiddenHits = [];
    const walkDist = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const full = path.join(d, e.name);
            if (e.isDirectory()) walkDist(full);
            else if (e.name.endsWith('.js')) {
                // Strip inline sourceMappingURL & comments before scanning
                const txt = fs.readFileSync(full, 'utf8')
                    .replace(/\/\/# sourceMappingURL=.*$/gm, '')
                    .replace(/\/\*[\s\S]*?\*\//g, '');
                for (const pat of forbidden) {
                    if (txt.includes(pat)) forbiddenHits.push({ file: path.relative(distDir, full), pat });
                }
            }
        }
    };
    walkDist(distDir);
    assert.strictEqual(forbiddenHits.length, 0, `Forbidden patterns in dist: ${JSON.stringify(forbiddenHits)}`);

    const sceneMod = require(path.join(distDir, 'scene.js'));
    const nonFns = Object.entries(sceneMod).filter(([, v]) => typeof v !== 'function');
    assert.strictEqual(nonFns.length, 0, `scene.js has non-function exports: ${JSON.stringify(nonFns)}`);
    assert.ok(Object.keys(sceneMod).length >= 30, 'scene.js must export all 2.4.x handlers');

    const mainMod = require(path.join(distDir, 'main.js'));
    assert.strictEqual(typeof mainMod.load, 'function');
    assert.strictEqual(typeof mainMod.unload, 'function');
    assert.ok(mainMod.messages && typeof mainMod.messages['open-panel'] === 'function');
    passed.push(`0. Static dist audit clean (${Object.keys(sceneMod).length} pure scene-script fns, 0 forbidden APIs/deps)`);

    const edA = makeFakeEditor({
        requestedProjectId: 'projA',
        projectPath: 'E:/fake-2x/projA',
        projectUuid: 'uuid-2x-a',
        extraTools: [{ name: 'node_manage', description: 'Node 2.4', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }]
    });
    const edB = makeFakeEditor({
        requestedProjectId: 'projB',
        projectPath: 'E:/fake-2x/projB',
        projectUuid: 'uuid-2x-b'
    });
    const edGame1 = makeFakeEditor({ requestedProjectId: '', projectPath: 'D:/fake-2x/game', projectUuid: 'uuid-2x-g1' });
    const edGame2 = makeFakeEditor({ requestedProjectId: '', projectPath: 'E:/fake-2x/game', projectUuid: 'uuid-2x-g2' });

    try {
        // 1. Concurrent dual-spawn race
        await Promise.all([edA.client.connect(), edB.client.connect()]);
        const stA = edA.client.getState();
        const stB = edB.client.getState();
        assert.strictEqual(stA.connected, true);
        assert.strictEqual(stB.connected, true);
        assert.strictEqual(stA.hubPid, stB.hubPid);
        const hubPid = stA.hubPid;
        passed.push('1. Concurrent dual-spawn race resolved to single 2x Hub daemon');

        // 2. Duplicate basename auto-disambiguation
        await edGame1.client.connect();
        await edGame2.client.connect();
        assert.strictEqual(edGame1.client.getState().assignedProjectId, 'game');
        assert.strictEqual(edGame2.client.getState().assignedProjectId, 'game-2');
        passed.push('2. Duplicate basename auto-disambiguated (game & game-2)');

        // 3. editor_list
        const listData = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'editor_list', arguments: { action: 'list' } }
        })).json);
        assert.strictEqual(listData.data.editorCount, 4);
        assert.strictEqual(listData.data.engineFamily, '2x');
        passed.push('3. editor_list returned all 4 connected 2.4.x editors');

        // 4. Fail-closed ambiguity
        const ambig = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(ambig.success, false);
        assert.ok(ambig.error.includes('Ambiguous target'));
        passed.push('4. Fail-closed rejected ambiguous unscoped call with 4 editors');

        // 5. Explicit routing by slug, canonical Windows path, UUID + stripped projectId + live updateConfig reconnect
        const bySlug = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projA' } }
        })).json);
        assert.strictEqual(bySlug.handledBy, 'projA');
        assert.strictEqual('projectId' in bySlug.receivedArgs, false);

        const byPath = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'E:\\fake-2x\\projB\\' } }
        })).json);
        assert.strictEqual(byPath.handledBy, 'projB');

        const byUuid = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'uuid-2x-g2' } }
        })).json);
        assert.strictEqual(byUuid.handledBy, 'game-2');

        await edA.client.updateConfig({ requestedProjectId: 'projA-renamed' });
        assert.strictEqual(edA.client.getState().assignedProjectId, 'projA-renamed');
        assert.ok(edA.client.getState().scopedUrl.endsWith('/mcp/projA-renamed'));
        await edA.client.updateConfig({ requestedProjectId: 'projA' });
        assert.strictEqual(edA.client.getState().assignedProjectId, 'projA');
        passed.push('5. Explicit routing by slug, Windows path, UUID, stripped projectId & awaited updateConfig reconnect');

        // 6. URL-scoped /mcp/:projectId pinning + escape refusal
        const scopedTools = (await httpRequest('POST', '/mcp/projA', { jsonrpc: '2.0', id: 6, method: 'tools/list' })).json.result.tools;
        assert.ok(scopedTools.some(t => t.name === 'node_manage'));
        assert.strictEqual(scopedTools.find(t => t.name === 'scene_manage').inputSchema.properties.projectId, undefined);

        const escapeRes = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projB' } }
        })).json);
        assert.strictEqual(escapeRes.success, false);
        assert.ok(escapeRes.error.includes('hard-pinned'));
        passed.push('6. URL-scoped /mcp/:projectId pinning & escape refusal');

        // 7. Pure Node Streamable HTTP session lifecycle (initialize -> 202 notifications/initialized -> tools/call -> scope 403 -> 404 -> DELETE)
        const initRes = await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0', id: 8, method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e-2x', version: '1.0' } }
        });
        assert.strictEqual(initRes.status, 200);
        const sid = initRes.headers['mcp-session-id'];
        assert.ok(sid);
        const notifRes = await httpRequest('POST', '/mcp/projB', { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': sid });
        assert.strictEqual(notifRes.status, 202);
        const sessCall = parseMcpToolJson((await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'hierarchy' } }
        }, { 'Mcp-Session-Id': sid })).json);
        assert.strictEqual(sessCall.handledBy, 'projB');
        const wrongScopeDel = await httpRequest('DELETE', '/mcp/projA', undefined, { 'Mcp-Session-Id': sid });
        assert.strictEqual(wrongScopeDel.status, 403);
        const unknownSid = await httpRequest('POST', '/mcp/projB', { jsonrpc: '2.0', id: 10, method: 'tools/list' }, { 'Mcp-Session-Id': 'bad-sid' });
        assert.strictEqual(unknownSid.status, 404);
        const delOk = await httpRequest('DELETE', '/mcp/projB', undefined, { 'Mcp-Session-Id': sid });
        assert.strictEqual(delOk.status, 200);
        passed.push('7. Pure Node Streamable HTTP session + 202 notification + 403/404/DELETE');

        // 8. 80 KiB backpressure + multi-byte UTF-8 + CORS/Host/CSRF/shutdown auth
        const bigBlob = 'A'.repeat(80 * 1024);
        const utf8Note = 'Tiếng Việt 2.4.x 🚀 中文测试';
        const bigRes = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0', id: 11, method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'big', blob: bigBlob, note: utf8Note } }
        })).json);
        assert.strictEqual(bigRes.receivedArgs.blob.length, 80 * 1024);
        assert.strictEqual(bigRes.receivedArgs.note, utf8Note);
        assert.strictEqual((await httpRequest('POST', '/mcp', { jsonrpc: '2.0', id: 12, method: 'tools/list' }, { Origin: 'https://evil.example' })).status, 403);
        assert.strictEqual((await httpRequest('GET', '/health', undefined, { Host: 'evil.example:3122' })).status, 403);
        assert.strictEqual((await httpRequest('POST', '/mcp', '{"jsonrpc":"2.0","id":13,"method":"tools/list"}', { 'Content-Type': 'text/plain' })).status, 415);
        assert.strictEqual((await httpRequest('POST', '/hub/shutdown')).status, 403);
        passed.push('8. 80 KiB NDJSON backpressure, UTF-8, and CORS/Host/CSRF/shutdown guards');

        // 9. Leaderless survival
        edA.client.disconnect();
        edGame1.client.disconnect();
        edGame2.client.disconnect();
        await delay(150);
        const h = (await httpRequest('GET', '/health')).json;
        assert.strictEqual(h.hubPid, hubPid);
        assert.strictEqual(h.connectedEditorCount, 1);
        passed.push('9. Leaderless survival after Editor #1 disconnect');

        // 10. Single-editor auto-route
        const autoRes = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(autoRes.handledBy, 'projB');
        passed.push('10. Single-editor auto-route without projectId');

        // 11. Mismatch fail-closed
        const mismatch = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projA' } }
        })).json);
        assert.strictEqual(mismatch.success, false);
        assert.ok(mismatch.error.includes('not connected'));
        passed.push('11. Mismatched projectId fails closed');

        // 12. Dynamic tool update + resources + /api/p + idle auto-shutdown
        edB.setTools([
            { name: 'scene_manage', description: 'Scene 2.4', inputSchema: { type: 'object', properties: {} } },
            { name: 'ui_builder', description: 'UI 2.4', inputSchema: { type: 'object', properties: {} } }
        ]);
        await delay(100);
        const resRead = (await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0', id: 16, method: 'resources/read', params: { uri: 'cocos://editors' }
        })).json;
        assert.ok(JSON.parse(resRead.result.contents[0].text).editors.some(e => e.projectId === 'projB'));
        const apiRes = (await httpRequest('POST', '/api/p/projB/ui/builder', { action: 'build_tree' })).json;
        assert.strictEqual(apiRes.success, true);

        const regPath = getHubRegistryPath('2x', TEST_PORT);
        assert.strictEqual(fs.existsSync(regPath), true);
        edB.client.disconnect();
        await delay(1200);
        let dead = false;
        try { await httpRequest('GET', '/health'); } catch { dead = true; }
        assert.strictEqual(dead, true, '2x Hub should auto-shutdown after idle timeout');
        assert.strictEqual(fs.existsSync(regPath), false);
        passed.push('12. Dynamic tools, resources/read, /api/p, idle auto-shutdown & registry cleanup');

        // 13. Foreign non-Hub HTTP port conflict fast-fail
        const blockerPort = TEST_PORT + 77;
        const foreign = http.createServer((_req, res) => { res.writeHead(200); res.end('busy'); });
        await new Promise((r) => foreign.listen(blockerPort, '127.0.0.1', r));
        const blockedClient = new EditorHubClient(
            {
                engineFamily: '2x', port: blockerPort, requestedProjectId: 'blocked', projectPath: 'E:/fake-2x/blocked',
                projectUuid: 'u-b', engineVersion: '2.4.5', extensionVersion: '2.0.0-test',
                daemonEntryPath: path.resolve(__dirname, '../dist/hub/hub-daemon.js'), nodeExecPath: process.execPath
            },
            { getTools: () => [], executeToolCall: async () => ({}), readResource: async () => ({}), reloadTools: async () => ({ toolCount: 0 }), getActiveScene: async () => undefined }
        );
        process.env.PTS_MCP_HUB_PIPE = process.platform === 'win32' ? `\\\\.\\pipe\\pts-cc-mcp-2x-blk-${process.pid}` : path.join(TEST_DATA_DIR, 'blk.sock');
        let blockedErr = null;
        try { await blockedClient.connect(); } catch (e) { blockedErr = e; }
        finally {
            process.env.PTS_MCP_HUB_PIPE = TEST_PIPE;
            blockedClient.disconnect();
            await new Promise((r) => foreign.close(r));
        }
        assert.ok(blockedErr && blockedErr.message.includes('non-Hub process'));
        passed.push('13. Foreign non-Hub port conflict fast-fails without spawn loop');

        // 14. Creator 2.4.x Headless .fire AST & 22/23-char UUID roundtrip
        const sampleUuid = 'a1b2c3d4-e5f6-4789-abcd-0123456789ef';
        const cid23 = compressUuid(sampleUuid, false);
        const cid22 = compressUuid(sampleUuid, true);
        assert.strictEqual(cid23.length, 23);
        assert.strictEqual(cid22.length, 22);
        assert.strictEqual(decompressUuid(cid23), sampleUuid);
        assert.strictEqual(decompressUuid(cid22), sampleUuid);

        const fireFile = path.join(TEST_DATA_DIR, 'Test2x.fire');
        fs.writeFileSync(fireFile, JSON.stringify(FireAstDocument.createEmptyFireScene('Test2x'), null, 2), 'utf8');
        const doc = new FireAstDocument(fireFile);
        doc.load();
        const created = doc.createNode({
            name: 'Hero',
            parentPath: 'Canvas',
            position: { x: 120, y: -40, z: 0 },
            size: { width: 150, height: 180 },
            opacity: 200
        });
        doc.addComponent(created.index, 'cc.RigidBody', { enabledContactListener: true });
        doc.save();

        const doc2 = new FireAstDocument(fireFile);
        doc2.load();
        const hero = doc2.findNodes({ pattern: 'Hero' })[0];
        assert.ok(hero);
        assert.strictEqual(hero.position.x, 120);
        assert.strictEqual(hero.size.width, 150);
        assert.strictEqual(hero.opacity, 200);
        assert.strictEqual(hero.components[0].type, 'cc.RigidBody');
        passed.push('14. Creator 2.4.x .fire AST (_trs, cc.Node size/opacity, RigidBody) & 22/23-char UUID');

        // 15. Creator 2.4.x .anim Clip Editor (curveData)
        const animTools = new AnimationTools();
        const animPath = path.join(TEST_DATA_DIR, 'FadeIn.anim');
        const presetRes = await animTools.execute('clip_apply_preset', { animPath, preset: 'fade_in', duration: 0.4 });
        assert.strictEqual(presetRes.success, true);
        const evtRes = await animTools.execute('clip_add_event', { animPath, time: 0.2, func: 'onHalfFade', params: ['ok'] });
        assert.strictEqual(evtRes.success, true);
        const clipJson = JSON.parse(fs.readFileSync(animPath, 'utf8'));
        assert.strictEqual(clipJson.__type__, 'cc.AnimationClip');
        assert.ok(Array.isArray(clipJson.curveData.props.opacity));
        assert.strictEqual(clipJson.events[0].func, 'onHalfFade');
        const graphErr = await animTools.execute('graph_inspect', {});
        assert.strictEqual(graphErr.success, false);
        passed.push('15. Creator 2.4.x .anim curveData clip editor & 3.x-only graph rejection');

        // 16. Real Electron runtime smoke tests on Creator 2.4.5 (Node 12.18) and Creator 2.4.12 (Node 14.16)
        const res245 = await testElectronRuntime('Creator 2.4.5', 'E:/Editor/Creator/2.4.5/CocosCreator.exe', TEST_PORT + 101);
        const res2412 = await testElectronRuntime('Creator 2.4.12', 'E:/Editor/Creator/2.4.12/CocosCreator.exe', TEST_PORT + 102);
        passed.push(`16. Electron runtime smoke tests -> 2.4.5: ${res245} | 2.4.12: ${res2412}`);

        // 17. Regression checks: Creator 2.4 AST component prop mapping, cloneSubtree PrefabInfo root remap, synced prefab child guards, JSON fixer
        const astRegFile = path.join(TEST_DATA_DIR, 'AstRegression.fire');
        fs.writeFileSync(astRegFile, JSON.stringify(FireAstDocument.createEmptyFireScene('AstRegression'), null, 2), 'utf8');
        const astDoc = new FireAstDocument(astRegFile);
        astDoc.load();
        const uiNode = astDoc.createNode({ name: 'LabelNode', parentPath: 'Canvas', size: { width: 200, height: 60 } });
        const lblComp = astDoc.addComponent(uiNode.index, 'cc.Label', { string: 'Hello', fontSize: 36 });
        const btnComp = astDoc.addComponent(uiNode.index, 'cc.Button', { transition: 3 });
        const layComp = astDoc.addComponent(uiNode.index, 'cc.Layout', { type: 2, resizeMode: 1, spacingY: 12 });
        const wdgComp = astDoc.addComponent(uiNode.index, 'cc.Widget', { isAlignTop: true, isAlignLeft: true, top: 24, left: 16 });
        assert.strictEqual(astDoc.objects[lblComp.index]._fontSize, 36);
        assert.strictEqual(astDoc.objects[lblComp.index]._N$string, 'Hello');
        assert.strictEqual(astDoc.objects[btnComp.index]._N$transition, 3);
        assert.strictEqual(astDoc.objects[layComp.index]._N$layoutType, 2);
        assert.strictEqual(astDoc.objects[layComp.index]._resize, 1);
        assert.strictEqual(astDoc.objects[layComp.index]._N$spacingY, 12);
        assert.strictEqual(astDoc.objects[wdgComp.index]._top, 24);
        assert.strictEqual(astDoc.objects[wdgComp.index]._alignFlags, (1 << 0) | (1 << 3));

        // Check cloneSubtree PrefabInfo.root remapping on nested child
        const pRoot = astDoc.createNode({ name: 'UnsyncedPrefab', parentPath: 'Canvas' });
        const pChild = astDoc.createNode({ name: 'InnerChild', parentPath: 'Canvas/UnsyncedPrefab' });
        const pRootInfoIdx = astDoc.objects.length;
        astDoc.objects.push({ __type__: 'cc.PrefabInfo', root: { __id__: pRoot.index }, asset: { __uuid__: 'fake-prefab' }, fileId: 'root1', sync: false });
        astDoc.objects[pRoot.index]._prefab = { __id__: pRootInfoIdx };
        const pChildInfoIdx = astDoc.objects.length;
        astDoc.objects.push({ __type__: 'cc.PrefabInfo', root: { __id__: pRoot.index }, asset: { __uuid__: 'fake-prefab' }, fileId: 'child1', sync: false });
        astDoc.objects[pChild.index]._prefab = { __id__: pChildInfoIdx };
        const dup = astDoc.duplicateNode(pRoot.index, 'ClonedPrefab');
        const clonedRootNode = astDoc.objects[dup.index];
        const clonedChildIdx = clonedRootNode._children[0].__id__;
        const clonedChildPrefab = astDoc.objects[astDoc.objects[clonedChildIdx]._prefab.__id__];
        assert.strictEqual(clonedChildPrefab.root.__id__, dup.index);

        // Check synced prefab child guards
        const sRoot = astDoc.createNode({ name: 'SyncedPrefab', parentPath: 'Canvas' });
        const sChild = astDoc.createNode({ name: 'SyncedChild', parentPath: 'Canvas/SyncedPrefab' });
        const sRootInfoIdx = astDoc.objects.length;
        astDoc.objects.push({ __type__: 'cc.PrefabInfo', root: { __id__: sRoot.index }, asset: { __uuid__: 'fake-sync' }, fileId: 'sroot', sync: true });
        astDoc.objects[sRoot.index]._prefab = { __id__: sRootInfoIdx };
        assert.throws(() => astDoc.deleteNode(sChild.index), /synced prefab/i);
        assert.throws(() => astDoc.transformNode({ target: sChild.index, position: { x: 10 } }), /synced prefab/i);
        assert.throws(() => astDoc.duplicateNode(sChild.index), /synced prefab/i);

        // Check JSON fixer preserves apostrophes & valid multi-line formatting while escaping literal tabs inside strings
        const validMultiline = '{\n  "title": "Don\'t stop",\n  "tab": "\\t"\n}';
        assert.strictEqual(fixCommonJsonIssues(validMultiline), validMultiline);
        const withLiteralTab = '{\n  "title": "Don\'t stop",\n  "tab": "\t"\n}';
        assert.strictEqual(JSON.parse(fixCommonJsonIssues(withLiteralTab)).tab, '\t');
        const fixedBroken = "{\n  'msg': 'Hello \"World\"',\n  'arr': [1, 2,],\n}";
        const parsedFixed = JSON.parse(fixCommonJsonIssues(fixedBroken));
        assert.strictEqual(parsedFixed.msg, 'Hello "World"');
        assert.deepStrictEqual(parsedFixed.arr, [1, 2]);
        passed.push('17. AST prop mapping, PrefabInfo root remap, sync guards & JSON fixer regression checks');

        console.log('==================================================');
        console.log(`ALL ${passed.length}/18 2x BRANCH E2E TESTS PASSED!`);
        for (const p of passed) console.log(`  [PASS] ${p}`);
        console.log('==================================================');
    } finally {
        edA.client.disconnect();
        edB.client.disconnect();
        edGame1.client.disconnect();
        edGame2.client.disconnect();
        await delay(150);
        try { removeDirRecursiveSync(TEST_DATA_DIR); } catch {}
    }
}

run().catch((err) => {
    console.error('[FAIL] 2x E2E test failed:', err);
    process.exit(1);
});
