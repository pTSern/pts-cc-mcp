#!/usr/bin/env node
'use strict';

/**
 * Automated E2E integration test for pts-cc-mcp Detached Hub Daemon & Multi-Project Router.
 * Runs in an isolated temp data dir, dedicated port, and dedicated pipe so it never touches a live editor Hub.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const { EventEmitter } = require('events');

const TEST_PORT = 33121 + Math.floor(Math.random() * 500);
const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pts-mcp-hub-e2e-'));
const TEST_PIPE = process.platform === 'win32'
    ? `\\\\.\\pipe\\pts-cc-mcp-3x-e2e-${process.pid}-${TEST_PORT}`
    : path.join(TEST_DATA_DIR, `hub-e2e-${process.pid}.sock`);

process.env.PTS_MCP_HUB_DATA_DIR = TEST_DATA_DIR;
process.env.PTS_MCP_HUB_PIPE = TEST_PIPE;
process.env.PTS_MCP_HUB_IDLE_MS = '600';
// A Hub started from a copy of the compiled hub code outside the extension folder (the stand-in
// for an older build) must still find the extension's packages: spawned daemons inherit this.
process.env.NODE_PATH = path.resolve(__dirname, '../node_modules');

const REAL_HUB_DIR = path.resolve(__dirname, '../dist/hub');
const REAL_DAEMON_ENTRY = path.join(REAL_HUB_DIR, 'hub-daemon.js');

const { EditorHubClient } = require('../dist/hub/editor-client');
const { getHubRegistryPath, getHubBuildId } = require('../dist/hub/protocol');
const { NdjsonConnection } = require('../dist/hub/ndjson-socket');
const { HubDaemon } = require('../dist/hub/hub-daemon');

const IDLE_MS = 600;
const LIST_CHANGED = '"method":"notifications/tools/list_changed"';
const NO_EDITOR_ERROR = 'No Cocos Creator 3x editor is currently connected';
// Stand-in for a screenshot: large enough that a duplicate in the text part would be obvious
const IMAGE_B64 = Buffer.from('fake-png:' + 'pixel'.repeat(2000)).toString('base64');

function httpRequest(method, urlPath, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: TEST_PORT,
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

function delay(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(predicate, label, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        if (await predicate()) return;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for: ${label}`);
        await delay(25);
    }
}

/**
 * Open a server→client stream (GET /sse, or GET /mcp with a session id) and collect what arrives.
 */
function openStream(urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                hostname: '127.0.0.1',
                port: TEST_PORT,
                path: urlPath,
                method: 'GET',
                headers: { 'Accept': 'text/event-stream', ...headers }
            },
            (res) => {
                const stream = {
                    status: res.statusCode,
                    headers: res.headers,
                    text: '',
                    count(needle) { return this.text.split(needle).length - 1; },
                    waitFor(needle, minCount, label) {
                        return waitUntil(() => this.count(needle) >= minCount, label || `${minCount}x ${needle} on ${urlPath}`);
                    },
                    close() { req.destroy(); }
                };
                res.setEncoding('utf8');
                res.on('data', (c) => { stream.text += c; });
                res.on('error', () => {});
                resolve(stream);
            }
        );
        req.on('error', reject); // no-op once resolved (close() destroys the request)
        req.end();
    });
}

/** Streamable HTTP handshake: returns the Mcp-Session-Id of a new initialized session. */
async function initStreamableSession(urlPath) {
    const initRes = await httpRequest('POST', urlPath, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e-test', version: '1.0.0' } }
    });
    assert.strictEqual(initRes.status, 200, `initialize failed: ${initRes.raw}`);
    const sid = initRes.headers['mcp-session-id'];
    assert.ok(sid, 'Streamable HTTP initialize must return Mcp-Session-Id');
    const ack = await httpRequest('POST', urlPath, { jsonrpc: '2.0', method: 'notifications/initialized' }, { 'Mcp-Session-Id': sid });
    assert.strictEqual(ack.status, 202);
    return sid;
}

/**
 * Register on the Hub pipe with a hand-written `register` frame (to fake other extension builds)
 * and keep the connection for hand-written follow-up frames.
 */
function rawRegister(overrides) {
    return new Promise((resolve, reject) => {
        const sock = net.createConnection(TEST_PIPE);
        const conn = new NdjsonConnection(sock);
        const messages = [];
        const timer = setTimeout(() => {
            conn.destroy();
            reject(new Error('Timed out waiting for raw registration'));
        }, 3000);
        // Send a frame and return the first answer of the given type that arrives after it
        const ask = async (frame, replyType) => {
            const from = messages.length;
            conn.send(frame);
            await waitUntil(() => messages.slice(from).some(m => m.type === replyType), `'${replyType}' answer to '${frame.type}'`);
            return messages.slice(from).find(m => m.type === replyType);
        };
        conn.onError(() => {});
        conn.onMessage((msg) => {
            if (!msg) return;
            messages.push(msg);
            if (msg.type === 'registered') {
                clearTimeout(timer);
                resolve({ conn, registered: msg, messages, ask });
            } else if (msg.type === 'ping') {
                conn.send({ type: 'pong', ts: msg.ts });
            }
        });
        sock.once('error', reject);
        sock.once('connect', () => {
            conn.send({
                type: 'register',
                protocolVersion: 1,
                requestedProjectId: 'rawProj',
                projectPath: 'E:/fake-work/rawProj',
                projectUuid: 'uuid-raw',
                engineFamily: '3x',
                engineVersion: '3.8.8',
                extensionVersion: '1.9.0-test',
                pid: process.pid,
                tools: [],
                ...overrides
            });
        });
    });
}

/**
 * A Hub from before the build-id / `hub_shutdown_if_idle` handshake: it answers `register` without
 * build id or feature list, and records every frame type it receives.
 */
function startLegacyHub(pipePath, hubPort) {
    const received = [];
    const sockets = new Set();
    const server = net.createServer((sock) => {
        sockets.add(sock);
        sock.on('close', () => sockets.delete(sock));
        const conn = new NdjsonConnection(sock);
        conn.onError(() => {});
        conn.onMessage((msg) => {
            if (!msg) return;
            received.push(msg.type);
            if (msg.type === 'register') {
                conn.send({
                    type: 'registered',
                    assignedProjectId: msg.requestedProjectId,
                    hubPid: process.pid,
                    hubPort,
                    hubVersion: msg.extensionVersion,
                    baseUrl: `http://127.0.0.1:${hubPort}/mcp`,
                    scopedUrl: `http://127.0.0.1:${hubPort}/mcp/${msg.requestedProjectId}`,
                    roster: []
                });
            }
        });
    });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(pipePath, () => resolve({
            received,
            close: () => new Promise((done) => {
                for (const sock of sockets) sock.destroy();
                server.close(() => done());
            })
        }));
    });
}

function makeFakeSocket() {
    const sock = new EventEmitter();
    sock.destroyed = false;
    sock.writable = true;
    sock.setEncoding = () => {};
    sock.write = () => true;
    sock.end = () => {};
    sock.destroy = () => {
        if (sock.destroyed) return;
        sock.destroyed = true;
        sock.emit('close', false);
    };
    return sock;
}

function makeFakeEditor({
    requestedProjectId,
    projectPath,
    projectUuid,
    extraTools = [],
    extensionVersion = '1.9.0-test',
    daemonEntryPath = REAL_DAEMON_ENTRY
}) {
    const calls = [];
    let dynamicTools = [
        {
            name: 'scene_manage',
            description: 'Fake scene tool',
            inputSchema: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] }
        },
        ...extraTools
    ];
    let reloadCount = 0;

    const client = new EditorHubClient(
        {
            engineFamily: '3x',
            port: TEST_PORT,
            requestedProjectId,
            projectPath,
            projectUuid,
            engineVersion: '3.8.8',
            extensionVersion,
            daemonEntryPath,
            nodeExecPath: process.execPath,
            idleShutdownMs: IDLE_MS
        },
        {
            getTools: () => dynamicTools,
            executeToolCall: async (name, args) => {
                calls.push({ name, args });
                if (args && args.action === 'screenshot') {
                    // Shape of an intent tool wrapping a capture: { success, data: { ..., __image } }
                    return {
                        success: true,
                        data: {
                            target: 'scene',
                            width: 4,
                            height: 2,
                            __image: { data: IMAGE_B64, mimeType: 'image/png', width: 4, height: 2 }
                        }
                    };
                }
                if (args && args.action === 'screenshot_top') {
                    // Shape of a raw capture result: __image at the top level
                    return { target: 'game', file: 'E:/fake/capture.png', __image: { data: IMAGE_B64, mimeType: 'image/jpeg' } };
                }
                return {
                    success: true,
                    handledBy: client.getState().assignedProjectId,
                    projectPath,
                    tool: name,
                    receivedArgs: args
                };
            },
            readResource: async (params) => ({
                handledBy: client.getState().assignedProjectId,
                params
            }),
            reloadTools: async () => {
                reloadCount++;
                return { toolCount: dynamicTools.length, reloadCount };
            },
            getActiveScene: async () => `db://assets/scenes/${requestedProjectId || 'main'}.scene`
        }
    );

    return {
        client,
        calls,
        getReloadCount: () => reloadCount,
        setTools: (tools) => {
            dynamicTools = tools;
            client.notifyToolsChanged();
        }
    };
}

async function run() {
    const passed = [];
    const edA = makeFakeEditor({
        requestedProjectId: 'projA',
        projectPath: 'E:/fake-work/projA',
        projectUuid: 'uuid-proj-a',
        extraTools: [{ name: 'ecs_manage', description: 'ECS only on A', inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }]
    });
    const edB = makeFakeEditor({
        requestedProjectId: 'projB',
        projectPath: 'E:/fake-work/projB',
        projectUuid: 'uuid-proj-b'
    });
    const edGame1 = makeFakeEditor({
        requestedProjectId: '',
        projectPath: 'D:/fake-one/game',
        projectUuid: 'uuid-game-1'
    });
    const edGame2 = makeFakeEditor({
        requestedProjectId: '',
        projectPath: 'E:/fake-two/game',
        projectUuid: 'uuid-game-2'
    });

    try {
        // 1. Concurrent dual-spawn race -> single Hub daemon survives
        await Promise.all([edA.client.connect(), edB.client.connect()]);
        const stA = edA.client.getState();
        const stB = edB.client.getState();
        assert.strictEqual(stA.connected, true);
        assert.strictEqual(stB.connected, true);
        assert.ok(stA.hubPid > 0, 'Hub PID should be positive');
        assert.strictEqual(stA.hubPid, stB.hubPid, 'Both editors must connect to the same single Hub daemon');
        const hubPid = stA.hubPid;
        passed.push('1. Concurrent dual-spawn race resolved to single Hub daemon');

        // 2. Duplicate folder-name disambiguation (game -> game, game-2)
        await edGame1.client.connect();
        await edGame2.client.connect();
        assert.strictEqual(edGame1.client.getState().assignedProjectId, 'game');
        assert.strictEqual(edGame2.client.getState().assignedProjectId, 'game-2');
        passed.push('2. Duplicate basename auto-disambiguated (game & game-2)');

        // 3. editor_list tool returns complete roster
        const listRes = await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'editor_list', arguments: { action: 'list' } }
        });
        assert.strictEqual(listRes.status, 200);
        const listData = parseMcpToolJson(listRes.json);
        assert.strictEqual(listData.success, true);
        assert.strictEqual(listData.data.editorCount, 4);
        assert.strictEqual(listData.data.hubPid, hubPid);
        assert.deepStrictEqual(listData.data.warnings, [], 'Editors built from the same code as the Hub must not raise version warnings');
        passed.push('3. editor_list returned all 4 connected editors & hubPid');

        const regPath = getHubRegistryPath('3x', TEST_PORT);
        const hubToken = JSON.parse(fs.readFileSync(regPath, 'utf8')).controlToken;
        assert.ok(typeof hubToken === 'string' && hubToken.length >= 32, 'Registry file must publish the Hub control token');

        // 4. Fail-closed on unscoped /mcp without projectId when 4 editors connected
        const ambigRes = await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        });
        const ambigData = parseMcpToolJson(ambigRes.json);
        assert.strictEqual(ambigData.success, false);
        assert.ok(ambigData.error.includes('Ambiguous target'), `Expected Ambiguous target error, got: ${ambigData.error}`);
        passed.push('4. Fail-closed rejected ambiguous unscoped call with 4 editors');

        // 5. Explicit routing by slug, canonical path, and UUID + strips projectId before forwarding
        const callA = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projA' } }
        })).json);
        assert.strictEqual(callA.handledBy, 'projA');
        assert.strictEqual('projectId' in callA.receivedArgs, false, 'projectId must be stripped before reaching tool');

        const callBPath = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'E:\\fake-work\\projB\\' } }
        })).json);
        assert.strictEqual(callBPath.handledBy, 'projB');

        const callGame2Uuid = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'uuid-game-2' } }
        })).json);
        assert.strictEqual(callGame2Uuid.handledBy, 'game-2');
        passed.push('5. Explicit routing by slug, canonical Windows path, and UUID + stripped projectId');

        // 6. URL-scoped /mcp/projA hard-pinning & escape refusal
        const scopedList = (await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/list',
            params: {}
        })).json;
        const scopedToolNames = scopedList.result.tools.map(t => t.name);
        assert.ok(scopedToolNames.includes('ecs_manage'), 'Scoped projA should include ecs_manage');
        const sceneSchemaScoped = scopedList.result.tools.find(t => t.name === 'scene_manage').inputSchema;
        assert.strictEqual(sceneSchemaScoped.properties.projectId, undefined, 'Scoped session should not inject projectId');

        const scopedListB = (await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/list',
            params: {}
        })).json;
        assert.strictEqual(scopedListB.result.tools.some(t => t.name === 'ecs_manage'), false, 'Scoped projB should NOT expose projA-only ecs_manage');

        const scopedCall = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(scopedCall.handledBy, 'projA');

        const escapeCall = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 9,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projB' } }
        })).json);
        assert.strictEqual(escapeCall.success, false);
        assert.ok(escapeCall.error.includes('hard-pinned'), `Expected hard-pinned error, got: ${escapeCall.error}`);
        passed.push('6. URL-scoped /mcp/:projectId pinning, tool projection, and escape refusal');

        // 7. Streamable HTTP MCP SDK session handshake (initialize -> tools/call -> DELETE)
        const initRes = await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0',
            id: 10,
            method: 'initialize',
            params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'e2e-test', version: '1.0.0' }
            }
        });
        assert.strictEqual(initRes.status, 200);
        const sessionId = initRes.headers['mcp-session-id'];
        assert.ok(sessionId, 'Streamable HTTP initialize must return Mcp-Session-Id');
        const sessCallRes = await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0',
            id: 11,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'hierarchy' } }
        }, { 'Mcp-Session-Id': sessionId });
        assert.strictEqual(sessCallRes.status, 200);
        const sessCallData = parseMcpToolJson(sessCallRes.json);
        assert.strictEqual(sessCallData.handledBy, 'projB');
        const delWrongScope = await httpRequest('DELETE', '/mcp/projA', undefined, { 'Mcp-Session-Id': sessionId });
        assert.strictEqual(delWrongScope.status, 403, 'Cross-scope DELETE on projA for projB session must return 403');
        const postWrongScope = await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 110,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'hierarchy' } }
        }, { 'Mcp-Session-Id': sessionId });
        assert.strictEqual(postWrongScope.status, 403, 'Cross-scope POST must return 403');
        const unknownSidPost = await httpRequest('POST', '/mcp/projB', {
            jsonrpc: '2.0',
            id: 111,
            method: 'tools/list',
            params: {}
        }, { 'Mcp-Session-Id': '00000000-0000-0000-0000-000000000000' });
        assert.strictEqual(unknownSidPost.status, 404, 'Unknown Mcp-Session-Id POST must return 404');
        const unknownSidGet = await httpRequest('GET', '/mcp/projB', undefined, { 'Mcp-Session-Id': '00000000-0000-0000-0000-000000000000' });
        assert.strictEqual(unknownSidGet.status, 404, 'Unknown Mcp-Session-Id GET must return 404');

        const delRes = await httpRequest('DELETE', '/mcp/projB', undefined, { 'Mcp-Session-Id': sessionId });
        assert.strictEqual(delRes.status, 200);
        passed.push('7. Full MCP SDK Streamable HTTP session + scope isolation (403) + unknown session (404)');

        // 7b. Regression: >64 KiB backpressure payload + multi-byte UTF-8 (Vietnamese/Chinese) roundtrip
        const bigBlob = 'X'.repeat(80 * 1024);
        const utf8Text = 'Xin chào Tiếng Việt 🚀 你好世界 Cocos Creator';
        const bigRes = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 112,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'big_payload', blob: bigBlob, note: utf8Text } }
        })).json);
        assert.strictEqual(bigRes.handledBy, 'projA');
        assert.strictEqual(bigRes.receivedArgs.blob.length, 80 * 1024, '80 KiB payload must survive NDJSON backpressure');
        assert.strictEqual(bigRes.receivedArgs.note, utf8Text, 'UTF-8 multi-byte characters must survive intact');

        // 7c. Regression: relative path '.', trailing slash /mcp/projA/, malformed %ZZ, editor_list scope conflict
        const relDot = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 113,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: '.' } }
        })).json);
        assert.strictEqual(relDot.success, false, 'Relative "." projectId must fail closed');
        const trailingSlash = parseMcpToolJson((await httpRequest('POST', '/mcp/projA/', {
            jsonrpc: '2.0',
            id: 114,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(trailingSlash.handledBy, 'projA');
        const badPct = await httpRequest('POST', '/mcp/%ZZ', { jsonrpc: '2.0', id: 115, method: 'tools/list' });
        assert.strictEqual(badPct.status, 400);
        const listConflict = parseMcpToolJson((await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 116,
            method: 'tools/call',
            params: { name: 'editor_list', arguments: { action: 'ping', projectId: 'projB' } }
        })).json);
        assert.strictEqual(listConflict.success, false, 'editor_list must reject conflicting projectId on scoped session');

        // 7d. Security regression: cross-origin 403, bad Host 403, text/plain CSRF 415, unauth shutdown 403
        const evilOrigin = await httpRequest('POST', '/mcp', { jsonrpc: '2.0', id: 117, method: 'tools/list' }, { Origin: 'https://evil.example' });
        assert.strictEqual(evilOrigin.status, 403, 'External Origin must return 403');
        const evilHost = await httpRequest('GET', '/health', undefined, { Host: 'evil.example:3121' });
        assert.strictEqual(evilHost.status, 403, 'Non-loopback Host must return 403');
        const textCsrf = await httpRequest('POST', '/mcp', '{"jsonrpc":"2.0","id":118,"method":"tools/list"}', { 'Content-Type': 'text/plain' });
        assert.strictEqual(textCsrf.status, 415, 'text/plain POST to /mcp must return 415');
        const unauthShutdown = await httpRequest('POST', '/hub/shutdown');
        assert.strictEqual(unauthShutdown.status, 403, 'Unauthenticated /hub/shutdown must return 403');
        passed.push('12. Regressions: 80KiB NDJSON backpressure, UTF-8, relative ".", trailing slash, CORS/Host/CSRF/shutdown auth');

        // 14. Any request carrying an Origin header needs the control token (no origin is trusted by value)
        const rpcToolsList = { jsonrpc: '2.0', id: 200, method: 'tools/list' };
        const browserOrigins = [
            'null',
            'file://',
            'app://editor',
            'vscode-webview://panel',
            'http://localhost:5173',
            `http://127.0.0.1:${TEST_PORT}`,
            'https://evil.example'
        ];
        for (const origin of browserOrigins) {
            const postNoToken = await httpRequest('POST', '/mcp', rpcToolsList, { Origin: origin });
            assert.strictEqual(postNoToken.status, 403, `Origin '${origin}' without token must be rejected (POST /mcp)`);
            assert.strictEqual(postNoToken.headers['access-control-allow-origin'], undefined, 'A rejected origin must not be granted CORS access');
            const getNoToken = await httpRequest('GET', '/health', undefined, { Origin: origin });
            assert.strictEqual(getNoToken.status, 403, `Origin '${origin}' without token must be rejected (GET /health)`);
            const sseNoToken = await httpRequest('GET', '/sse', undefined, { Origin: origin });
            assert.strictEqual(sseNoToken.status, 403, `Origin '${origin}' without token must be rejected (GET /sse)`);
            const apiNoToken = await httpRequest('POST', '/api/p/projA/scene/manage', { action: 'stats' }, { Origin: origin });
            assert.strictEqual(apiNoToken.status, 403, `Origin '${origin}' without token must be rejected (POST /api)`);
            const badToken = await httpRequest('POST', '/mcp', rpcToolsList, { Origin: origin, 'X-Hub-Token': 'f'.repeat(hubToken.length) });
            assert.strictEqual(badToken.status, 403, `Origin '${origin}' with a wrong token must be rejected`);

            const withToken = await httpRequest('POST', '/mcp', rpcToolsList, { Origin: origin, 'X-Hub-Token': hubToken });
            assert.strictEqual(withToken.status, 200, `Origin '${origin}' with a valid token must be accepted`);
            assert.ok(Array.isArray(withToken.json.result.tools), 'Authenticated origin must get the tool list');
            assert.strictEqual(withToken.headers['access-control-allow-origin'], origin, 'Authenticated origin must be reflected for CORS');
            const healthWithToken = await httpRequest('GET', '/health', undefined, { Origin: origin, 'X-Hub-Token': hubToken });
            assert.strictEqual(healthWithToken.status, 200);
        }
        assert.strictEqual(edA.calls.some(c => c.args && c.args.action === 'stats'), false, 'A rejected origin must never reach an editor');

        // CORS preflight carries no token and must succeed so that a page can then send it
        const requestedHeaders = ['content-type', 'x-hub-token', 'mcp-session-id', 'mcp-protocol-version', 'accept', 'last-event-id'];
        const preflight = await httpRequest('OPTIONS', '/mcp', undefined, {
            Origin: 'null',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': requestedHeaders.join(', ')
        });
        assert.strictEqual(preflight.status, 200, 'CORS preflight must succeed without a token');
        assert.strictEqual(preflight.headers['access-control-allow-origin'], 'null');
        assert.ok(/\bPOST\b/.test(preflight.headers['access-control-allow-methods']));
        const allowedHeaders = preflight.headers['access-control-allow-headers'].toLowerCase().split(',').map(h => h.trim());
        for (const h of requestedHeaders) {
            assert.ok(allowedHeaders.includes(h), `Preflight must allow the '${h}' header`);
        }
        passed.push('14. Origin (null/file/app/webview/localhost/remote) -> 403 without X-Hub-Token, 200 with it; preflight allowed');

        // 15. No state change over GET: /reload is POST only, and token-protected for pages
        const reloadsBefore = edA.getReloadCount() + edB.getReloadCount();
        for (const reloadPath of ['/reload', '/api/reload', '/reload?projectId=projB']) {
            const getReload = await httpRequest('GET', reloadPath);
            assert.strictEqual(getReload.status, 405, `GET ${reloadPath} must return 405`);
            assert.ok(/\bPOST\b/.test(getReload.headers['allow'] || ''), '405 must advertise POST');
        }
        const reloadNoToken = await httpRequest('POST', '/reload?projectId=projB', undefined, { Origin: 'null' });
        assert.strictEqual(reloadNoToken.status, 403, 'POST /reload from a page without token must return 403');
        assert.strictEqual(edA.getReloadCount() + edB.getReloadCount(), reloadsBefore, 'Rejected /reload calls must not reload any editor');
        const reloadWithToken = await httpRequest('POST', '/reload?projectId=projB', undefined, { Origin: 'null', 'X-Hub-Token': hubToken });
        assert.strictEqual(reloadWithToken.status, 200);
        assert.strictEqual(reloadWithToken.json.success, true);
        assert.strictEqual(edB.getReloadCount(), 1, 'Authenticated POST /reload must reload the target editor');
        assert.strictEqual(edA.getReloadCount(), 0);
        passed.push('15. GET /reload & /api/reload -> 405; POST /reload needs the token when an Origin is present');

        // 16. Screenshot result: image part once, base64 absent from the text part, compact JSON text
        const imageSid = await initStreamableSession('/mcp/projA');
        const imageCalls = [
            { label: 'direct JSON-RPC', headers: {} },
            { label: 'SDK session', headers: { 'Mcp-Session-Id': imageSid } }
        ];
        for (const { label, headers } of imageCalls) {
            const shotRes = await httpRequest('POST', '/mcp/projA', {
                jsonrpc: '2.0',
                id: 300,
                method: 'tools/call',
                params: { name: 'scene_manage', arguments: { action: 'screenshot' } }
            }, headers);
            assert.strictEqual(shotRes.status, 200);
            const shotContent = shotRes.json.result.content;
            assert.strictEqual(shotContent.length, 2, `${label}: expected exactly one image part and one text part`);
            assert.deepStrictEqual(shotContent[0], { type: 'image', data: IMAGE_B64, mimeType: 'image/png' });
            assert.strictEqual(shotContent[1].type, 'text');
            const shotText = shotContent[1].text;
            assert.strictEqual(shotText.includes(IMAGE_B64), false, `${label}: base64 payload must not be repeated in the text part`);
            assert.strictEqual(shotRes.raw.split(IMAGE_B64).length - 1, 1, `${label}: base64 payload must travel exactly once`);
            const shotJson = JSON.parse(shotText);
            assert.deepStrictEqual(shotJson, {
                success: true,
                data: { target: 'scene', width: 4, height: 2, __image: { mimeType: 'image/png', width: 4, height: 2 } }
            }, `${label}: every field except __image.data must be kept`);
            assert.strictEqual(shotText, JSON.stringify(shotJson), `${label}: text part must be compact JSON`);
            assert.strictEqual(/\n/.test(shotText), false, `${label}: text part must not be pretty-printed`);
        }
        await httpRequest('DELETE', '/mcp/projA', undefined, { 'Mcp-Session-Id': imageSid });

        const topShot = (await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 301,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'screenshot_top' } }
        })).json.result.content;
        assert.deepStrictEqual(topShot[0], { type: 'image', data: IMAGE_B64, mimeType: 'image/jpeg' });
        assert.deepStrictEqual(JSON.parse(topShot[1].text), { target: 'game', file: 'E:/fake/capture.png', __image: { mimeType: 'image/jpeg' } });

        const plainText = (await httpRequest('POST', '/mcp/projA', {
            jsonrpc: '2.0',
            id: 302,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', nested: { a: [1, 2] } } }
        })).json.result.content;
        assert.strictEqual(plainText.length, 1, 'A result without __image has a single text part');
        assert.strictEqual(plainText[0].text, JSON.stringify(JSON.parse(plainText[0].text)), 'Ordinary results must be compact JSON too');
        passed.push('16. __image result: one image part, base64 not duplicated in text, compact JSON text');

        // 17. notifications/tools/list_changed reaches every initialized session that has a server->client stream
        const sse = await openStream('/sse');
        assert.strictEqual(sse.status, 200);
        await sse.waitFor('event: endpoint', 1, 'SSE endpoint event');
        const ssePostPath = /data: (\/messages\?sessionId=[^\s]+)/.exec(sse.text)[1];
        const sseInit = await httpRequest('POST', ssePostPath, {
            jsonrpc: '2.0',
            id: 400,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e-sse', version: '1.0.0' } }
        });
        assert.strictEqual(sseInit.status, 202);
        await sse.waitFor('"id":400', 1, 'SSE initialize response');
        assert.ok(sse.text.includes('"listChanged":true'), 'Server must declare tools.listChanged');

        const streamSid = await initStreamableSession('/mcp');
        const getStream = await openStream('/mcp', { 'Mcp-Session-Id': streamSid });
        assert.strictEqual(getStream.status, 200);
        assert.ok(String(getStream.headers['content-type']).includes('text/event-stream'));

        // An SSE client that has not sent `initialize` yet must not be notified
        const sseUninitialized = await openStream('/sse');
        await sseUninitialized.waitFor('event: endpoint', 1, 'second SSE endpoint event');

        const edC = makeFakeEditor({ requestedProjectId: 'projC', projectPath: 'E:/fake-work/projC', projectUuid: 'uuid-proj-c' });
        await edC.client.connect();
        await sse.waitFor(LIST_CHANGED, 1, 'tools/list_changed on SSE after an editor registered');
        await getStream.waitFor(LIST_CHANGED, 1, 'tools/list_changed on the streamable GET stream after an editor registered');

        edC.setTools([{ name: 'projc_only_tool', description: 'Pushed live', inputSchema: { type: 'object', properties: {} } }]);
        await sse.waitFor(LIST_CHANGED, 2, 'tools/list_changed on SSE after tools_updated');
        await getStream.waitFor(LIST_CHANGED, 2, 'tools/list_changed on the streamable GET stream after tools_updated');
        const toolsAfterPush = (await httpRequest('POST', '/mcp', { jsonrpc: '2.0', id: 401, method: 'tools/list' }, { 'Mcp-Session-Id': streamSid })).json.result.tools;
        assert.ok(toolsAfterPush.some(t => t.name === 'projc_only_tool'), 'tools/list after the notification must contain the pushed tool');

        edC.client.disconnect();
        await sse.waitFor(LIST_CHANGED, 3, 'tools/list_changed on SSE after an editor disconnected');
        await getStream.waitFor(LIST_CHANGED, 3, 'tools/list_changed on the streamable GET stream after an editor disconnected');
        assert.strictEqual(sseUninitialized.count(LIST_CHANGED), 0, 'A session that never initialized must not receive notifications');
        assert.ok(/^event: message\ndata: \{[^\n]*notifications\/tools\/list_changed[^\n]*\}\n\n/m.test(getStream.text), 'Notification must be a well-formed SSE message event');

        sse.close();
        sseUninitialized.close();
        getStream.close();
        await httpRequest('DELETE', '/mcp', undefined, { 'Mcp-Session-Id': streamSid });
        await waitUntil(async () => {
            const h = (await httpRequest('GET', '/health')).json;
            return h.activeSseSessions === 0 && h.activeStreamableSessions === 0 && h.connectedEditorCount === 4;
        }, 'client sessions released after their streams closed');
        passed.push('17. tools/list_changed delivered over SSE and streamable GET streams on editor register / tools_updated / disconnect');

        // 18. Stale-hub detection: an editor whose extension differs from the Hub's code raises a warning
        const hubHealth = (await httpRequest('GET', '/health')).json;
        assert.deepStrictEqual(hubHealth.warnings, [], 'No warning expected while every editor matches the Hub');
        assert.strictEqual(hubHealth.version, '1.9.0-test');
        assert.strictEqual(hubHealth.buildId, getHubBuildId(path.resolve(__dirname, '../dist/hub')), 'Hub must report the fingerprint of the code it loaded');
        assert.ok(/^[0-9a-f]{12}$/.test(hubHealth.buildId));
        assert.strictEqual(edA.client.getState().hubVersionWarning, null);

        const edOther = makeFakeEditor({
            requestedProjectId: 'projOther',
            projectPath: 'E:/fake-work/projOther',
            projectUuid: 'uuid-proj-other',
            extensionVersion: '9.9.9-other'
        });
        await edOther.client.connect();
        const expectedVersionWarning = `Hub (PID ${hubPid}) runs v1.9.0-test, editor 'projOther' has v9.9.9-other: restart the hub to load the new code.`;
        assert.deepStrictEqual((await httpRequest('GET', '/health')).json.warnings, [expectedVersionWarning]);
        const listWithWarning = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 500,
            method: 'tools/call',
            params: { name: 'editor_list', arguments: { action: 'list' } }
        })).json);
        assert.deepStrictEqual(listWithWarning.data.warnings, [expectedVersionWarning]);
        assert.strictEqual(edOther.client.getState().hubVersionWarning, expectedVersionWarning, 'The editor side must detect the mismatch too');
        assert.strictEqual(edOther.client.getState().hubReplaceRefusal, '4 other editor(s) connected', 'A Hub shared with other editors must not be replaced');
        assert.strictEqual(edOther.client.getState().hubPid, hubPid);
        edOther.client.disconnect();
        await waitUntil(async () => (await httpRequest('GET', '/health')).json.warnings.length === 0, 'warning cleared after the mismatching editor left');

        // Same version string, different code on disk (a rebuilt extension): only the build id tells
        const rawOtherBuild = await rawRegister({ hubBuildId: 'feedfacecafe' });
        assert.strictEqual(rawOtherBuild.registered.hubBuildId, hubHealth.buildId, 'Hub must report its build id to registering editors');
        const buildWarnings = (await httpRequest('GET', '/health')).json.warnings;
        assert.deepStrictEqual(buildWarnings, [
            `Hub (PID ${hubPid}) runs v1.9.0-test (build ${hubHealth.buildId}), editor 'rawProj' has v1.9.0-test (build feedfacecafe): restart the hub to load the new code.`
        ]);
        assert.deepStrictEqual(rawOtherBuild.registered.features, ['shutdown_if_idle'], 'Hub must advertise the conditional shutdown');
        const refusedShared = await rawOtherBuild.ask({ type: 'hub_shutdown_if_idle' }, 'hub_shutdown_result');
        assert.strictEqual(refusedShared.accepted, false);
        assert.strictEqual(refusedShared.reason, '4 other editor(s) connected');
        rawOtherBuild.conn.destroy();
        await waitUntil(async () => (await httpRequest('GET', '/health')).json.connectedEditorCount === 4, 'raw editor removed');

        // An editor from before the build-id handshake (no hubBuildId) with the same version: no false alarm
        const rawLegacy = await rawRegister({});
        assert.deepStrictEqual((await httpRequest('GET', '/health')).json.warnings, []);
        const refusedSameCode = await rawLegacy.ask({ type: 'hub_shutdown_if_idle' }, 'hub_shutdown_result');
        assert.strictEqual(refusedSameCode.accepted, false);
        assert.strictEqual(refusedSameCode.reason, 'Hub already runs the same code as this editor');
        assert.strictEqual((await httpRequest('GET', '/health')).json.hubPid, hubPid, 'Refused requests must leave the Hub running');
        rawLegacy.conn.destroy();
        await waitUntil(async () => (await httpRequest('GET', '/health')).json.connectedEditorCount === 4, 'legacy raw editor removed');
        passed.push('18. Version / build mismatch between Hub and editor is reported in /health and editor_list');

        // 8. Leaderless survival: disconnect Editor #1 (projA) + game + game-2 -> Hub stays alive & projB keeps working
        edA.client.disconnect();
        edGame1.client.disconnect();
        edGame2.client.disconnect();
        await delay(150);
        const healthAfter = (await httpRequest('GET', '/health')).json;
        assert.strictEqual(healthAfter.hubPid, hubPid);
        assert.strictEqual(healthAfter.connectedEditorCount, 1);
        assert.strictEqual(healthAfter.connectedEditors[0].projectId, 'projB');
        passed.push('8. Leaderless survival: disconnecting Editor #1 leaves Hub & projB unaffected');

        // 9. Single-editor auto-route: unscoped /mcp WITHOUT projectId auto-routes to sole editor projB
        const autoRes = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 12,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(autoRes.handledBy, 'projB');
        passed.push('9. Single-editor backward-compat auto-route works without projectId');

        // 10. Mismatch fail-closed: targeting disconnected projA while projB is sole editor fails closed
        const mismatchRes = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 13,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current', projectId: 'projA' } }
        })).json);
        assert.strictEqual(mismatchRes.success, false);
        assert.ok(mismatchRes.error.includes('not connected'), `Expected not connected error, got: ${mismatchRes.error}`);
        passed.push('10. Mismatched projectId fails closed (never silently redirects to wrong editor)');

        // 11. Dynamic tool update + Simple API + /reload + Idle auto-shutdown & registry cleanup
        edB.setTools([
            { name: 'scene_manage', description: 'Fake scene', inputSchema: { type: 'object', properties: {} } },
            { name: 'node_manage', description: 'Added live', inputSchema: { type: 'object', properties: {} } }
        ]);
        await delay(100);
        const updatedTools = (await httpRequest('GET', '/api/tools?projectId=projB')).json.tools.map(t => t.name);
        assert.ok(updatedTools.includes('node_manage'), 'Dynamic tools_updated should reflect immediately on Hub');

        const apiRes = (await httpRequest('POST', '/api/p/projB/scene/manage', { action: 'stats' })).json;
        assert.strictEqual(apiRes.success, true);
        assert.strictEqual(apiRes.result.handledBy, 'projB');

        const reloadRes = (await httpRequest('POST', '/reload')).json;
        assert.strictEqual(reloadRes.success, true);

        assert.strictEqual(fs.existsSync(regPath), true, 'Registry file should exist while Hub is alive');

        // 19. The Hub outlives its last editor for as long as an MCP client session is alive
        const keepSid = await initStreamableSession('/mcp');
        const keepStream = await openStream('/mcp', { 'Mcp-Session-Id': keepSid });
        assert.strictEqual(keepStream.status, 200);
        const sessionCall = (id, action) => httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action } }
        }, { 'Mcp-Session-Id': keepSid });

        await delay(250); // let the notification of the /reload above pass
        const notifiedBefore = keepStream.count(LIST_CHANGED);
        edB.client.disconnect();
        await keepStream.waitFor(LIST_CHANGED, notifiedBefore + 1, 'tools/list_changed after the last editor left');
        await delay(IDLE_MS * 2.5); // well past the idle limit: only the client session keeps the Hub up
        const orphanHealth = await httpRequest('GET', '/health');
        assert.strictEqual(orphanHealth.status, 200, 'Hub must stay up while an MCP client session is alive');
        assert.strictEqual(orphanHealth.json.hubPid, hubPid);
        assert.strictEqual(orphanHealth.json.connectedEditorCount, 0);
        assert.strictEqual(orphanHealth.json.activeStreamableSessions, 1);
        assert.strictEqual(orphanHealth.json.openStreamableStreams, 1, 'The open GET stream of the session must be tracked');

        const noEditorSession = parseMcpToolJson((await sessionCall(600, 'get_current')).json);
        assert.strictEqual(noEditorSession.success, false);
        assert.ok(noEditorSession.error.includes(NO_EDITOR_ERROR), `Expected a clear no-editor error, got: ${noEditorSession.error}`);
        const noEditorDirect = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 601,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.ok(noEditorDirect.error.includes(NO_EDITOR_ERROR), `Expected a clear no-editor error, got: ${noEditorDirect.error}`);
        const orphanTools = (await httpRequest('POST', '/mcp', { jsonrpc: '2.0', id: 602, method: 'tools/list' }, { 'Mcp-Session-Id': keepSid })).json.result.tools;
        assert.deepStrictEqual(orphanTools.map(t => t.name), ['editor_list'], 'With no editor only editor_list is offered');

        // Stream closed but session not terminated: it still counts as a live session
        keepStream.close();
        await delay(IDLE_MS * 2);
        const streamlessHealth = await httpRequest('GET', '/health');
        assert.strictEqual(streamlessHealth.status, 200, 'A session without an open stream must still keep the Hub up');
        assert.strictEqual(streamlessHealth.json.activeStreamableSessions, 1);
        assert.strictEqual(streamlessHealth.json.openStreamableStreams, 0, 'A closed GET stream must be released');

        // The editor comes back: same Hub process, and the client session carries on
        await edB.client.connect();
        assert.strictEqual(edB.client.getState().hubPid, hubPid, 'Returning editor must find the same Hub');
        const resumed = parseMcpToolJson((await sessionCall(603, 'get_current')).json);
        assert.strictEqual(resumed.handledBy, 'projB', 'Session opened before the editor restart must keep working');
        passed.push('19. Hub outlives the last editor while an MCP session is alive (clear no-editor error, session survives editor restart)');

        // No editor and no client session -> Hub exits after the 600ms idle timeout, not before
        edB.client.disconnect();
        const delKeep = await httpRequest('DELETE', '/mcp', undefined, { 'Mcp-Session-Id': keepSid });
        assert.strictEqual(delKeep.status, 200);
        await delay(200);
        assert.strictEqual((await httpRequest('GET', '/health')).status, 200, 'Hub must not exit before the idle timeout elapsed');
        await delay(1200);
        let dead = false;
        try {
            await httpRequest('GET', '/health');
        } catch {
            dead = true;
        }
        assert.strictEqual(dead, true, 'Hub daemon should auto-exit after idle timeout when 0 editors and 0 sessions remain');
        assert.strictEqual(fs.existsSync(regPath), false, 'Registry file should be cleaned up on Hub exit');
        passed.push('11. Dynamic tool sync, /api/p, /reload, and idle auto-shutdown + registry cleanup');

        // 13. Regression: Foreign non-Hub HTTP server holding port must fail fast (no infinite spawn storm)
        const blockerPort = TEST_PORT + 77;
        const foreignServer = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('foreign-service');
        });
        await new Promise((r) => foreignServer.listen(blockerPort, '127.0.0.1', r));
        const blockedClient = new EditorHubClient(
            {
                engineFamily: '3x',
                port: blockerPort,
                requestedProjectId: 'blockedProj',
                projectPath: 'E:/fake-work/blocked',
                projectUuid: 'uuid-blocked',
                engineVersion: '3.8.8',
                extensionVersion: '1.9.0-test',
                daemonEntryPath: path.resolve(__dirname, '../dist/hub/hub-daemon.js'),
                nodeExecPath: process.execPath
            },
            {
                getTools: () => [],
                executeToolCall: async () => ({ success: true }),
                readResource: async () => ({}),
                reloadTools: async () => ({ toolCount: 0 }),
                getActiveScene: async () => undefined
            }
        );
        const origPipeEnv = process.env.PTS_MCP_HUB_PIPE;
        process.env.PTS_MCP_HUB_PIPE = process.platform === 'win32'
            ? `\\\\.\\pipe\\pts-cc-mcp-3x-blocked-${process.pid}-${blockerPort}`
            : path.join(TEST_DATA_DIR, `hub-blocked-${process.pid}.sock`);
        let blockedErr = null;
        try {
            await blockedClient.connect();
        } catch (err) {
            blockedErr = err;
        } finally {
            process.env.PTS_MCP_HUB_PIPE = origPipeEnv;
            blockedClient.disconnect();
            await new Promise((r) => foreignServer.close(r));
        }
        assert.ok(blockedErr && blockedErr.message.includes('non-Hub process'), `Expected non-Hub port conflict error, got: ${blockedErr}`);
        passed.push('13. Foreign non-Hub HTTP port conflict fails fast without spawn loop');

        // ---- Automatic replacement of a stale Hub (cases 22-28) ----
        // A copy of the compiled hub code with one line appended stands in for "an older build":
        // an editor whose hub code lives there starts a Hub with another build id than the real dist.
        const realBuildId = getHubBuildId(REAL_HUB_DIR);
        const staleRoot = path.join(TEST_DATA_DIR, 'stale-dist');
        const hubCodeFiles = [
            'hub/hub-daemon.js', 'hub/hub-router.js', 'hub/protocol.js', 'hub/ndjson-socket.js',
            'constants.js', 'utils/json-utils.js', 'utils/schema-compat.js'
        ];
        for (const rel of hubCodeFiles) {
            const target = path.join(staleRoot, rel);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.copyFileSync(path.resolve(__dirname, '../dist', rel), target);
        }
        fs.appendFileSync(path.join(staleRoot, 'hub/protocol.js'), '\n// e2e: stands in for an older build\n');
        const staleBuildId = getHubBuildId(path.join(staleRoot, 'hub'));
        assert.notStrictEqual(staleBuildId, realBuildId, 'The stand-in build must have another build id');

        const edStale = makeFakeEditor({
            requestedProjectId: 'projStale',
            projectPath: 'E:/fake-work/projStale',
            projectUuid: 'uuid-proj-stale',
            daemonEntryPath: path.join(staleRoot, 'hub/hub-daemon.js')
        });
        const edNew = makeFakeEditor({ requestedProjectId: 'projNew', projectPath: 'E:/fake-work/projNew', projectUuid: 'uuid-proj-new' });
        const health = async () => (await httpRequest('GET', '/health')).json;
        const editorsLeft = (count) => waitUntil(async () => (await health()).connectedEditorCount === count, `${count} editor(s) left on the Hub`);
        const isAlive = (pid) => {
            try { process.kill(pid, 0); return true; } catch { return false; }
        };
        const ALREADY_REPLACED = 'a stale Hub was already replaced once since this editor started';

        // 22. Same build id -> nothing happens
        await edStale.client.connect();
        const stalePid = edStale.client.getState().hubPid;
        assert.ok(stalePid > 0);
        assert.strictEqual((await health()).buildId, staleBuildId, 'The first Hub must run the stand-in older build');
        await edStale.client.reconnectNow();
        assert.strictEqual(edStale.client.getState().hubPid, stalePid, 'A Hub that runs the editor\'s own code must be left alone');
        assert.strictEqual(edStale.client.getState().hubVersionWarning, null);
        assert.strictEqual(edStale.client.getState().hubReplaceRefusal, null);
        assert.strictEqual(isAlive(stalePid), true);
        passed.push('22. Same build id: lone editor reconnects, Hub is left alone');

        // 23. Different build id, but a second editor is connected -> not replaced, warning shown
        await edNew.client.connect();
        const staleWarning = `Hub (PID ${stalePid}) runs v1.9.0-test (build ${staleBuildId}), editor 'projNew' has v1.9.0-test (build ${realBuildId}): restart the hub to load the new code.`;
        let stNew = edNew.client.getState();
        assert.strictEqual(stNew.hubPid, stalePid, 'A Hub that serves another editor must not be replaced');
        assert.strictEqual(stNew.hubVersionWarning, staleWarning);
        assert.strictEqual(stNew.hubReplaceRefusal, '1 other editor(s) connected');
        const sharedHealth = await health();
        assert.strictEqual(sharedHealth.hubPid, stalePid);
        assert.strictEqual(sharedHealth.connectedEditorCount, 2);
        assert.deepStrictEqual(sharedHealth.warnings, [staleWarning]);
        passed.push('23. Stale Hub with a second editor connected: not replaced, warning shown');

        // 24. Lone editor, different build id, but an MCP client session exists -> not replaced, warning shown
        edStale.client.disconnect();
        await editorsLeft(1);
        const guardSid = await initStreamableSession('/mcp');
        await edNew.client.reconnectNow();
        stNew = edNew.client.getState();
        assert.strictEqual(stNew.hubPid, stalePid, 'A Hub with a live MCP client session must not be replaced');
        assert.strictEqual(stNew.hubVersionWarning, staleWarning);
        assert.strictEqual(stNew.hubReplaceRefusal, '1 MCP client session(s) open');
        const guardList = await httpRequest('POST', '/mcp', { jsonrpc: '2.0', id: 700, method: 'tools/list' }, { 'Mcp-Session-Id': guardSid });
        assert.strictEqual(guardList.status, 200, 'The client session must still be served by the same Hub');
        assert.deepStrictEqual((await health()).warnings, [staleWarning]);
        passed.push('24. Stale Hub with an MCP client session: not replaced, session keeps working, warning shown');

        // 25. Lone editor, different build id, no session -> Hub replaced by one from the editor's own dist
        assert.strictEqual((await httpRequest('DELETE', '/mcp', undefined, { 'Mcp-Session-Id': guardSid })).status, 200);
        await edNew.client.reconnectNow();
        stNew = edNew.client.getState();
        const replacedPid = stNew.hubPid;
        assert.strictEqual(stNew.connected, true, 'The editor must be registered again');
        assert.ok(replacedPid > 0 && replacedPid !== stalePid, `Expected a new Hub process, still on PID ${replacedPid}`);
        assert.strictEqual(stNew.hubVersionWarning, null, 'No warning may be left once the Hub runs the editor\'s code');
        assert.strictEqual(stNew.hubReplaceRefusal, null);
        assert.strictEqual(isAlive(stalePid), false, 'The stale Hub process must be gone');
        const replacedHealth = await health();
        assert.strictEqual(replacedHealth.hubPid, replacedPid);
        assert.strictEqual(replacedHealth.buildId, realBuildId, 'The new Hub must run the editor\'s own build');
        assert.deepStrictEqual(replacedHealth.warnings, []);
        assert.deepStrictEqual(replacedHealth.connectedEditors.map(e => e.projectId), ['projNew']);
        assert.strictEqual(JSON.parse(fs.readFileSync(regPath, 'utf8')).hubPid, replacedPid, 'Registry file must describe the new Hub');
        const afterReplace = parseMcpToolJson((await httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 701,
            method: 'tools/call',
            params: { name: 'scene_manage', arguments: { action: 'get_current' } }
        })).json);
        assert.strictEqual(afterReplace.handledBy, 'projNew', 'Tool calls must reach the editor through the new Hub');
        passed.push('25. Lone editor + different build id + no session: Hub replaced (new PID), editor registered again, no warning');

        // 26. At most one replacement per editor start: no restart loop when the Hub differs again
        edNew.client.disconnect();
        await editorsLeft(0);
        await edStale.client.connect(); // another lone editor with the other build: it may replace once too
        const flippedPid = edStale.client.getState().hubPid;
        assert.ok(flippedPid !== replacedPid, 'The second editor must have replaced the Hub with its own build');
        assert.strictEqual((await health()).buildId, staleBuildId);
        edStale.client.disconnect();
        await editorsLeft(0);
        await edNew.client.connect();
        stNew = edNew.client.getState();
        assert.strictEqual(stNew.hubPid, flippedPid, 'An editor that already replaced a Hub must not replace another one');
        assert.strictEqual(stNew.hubReplaceRefusal, ALREADY_REPLACED);
        assert.ok(stNew.hubVersionWarning && stNew.hubVersionWarning.includes(`Hub (PID ${flippedPid})`), 'The warning must remain');
        assert.strictEqual(isAlive(flippedPid), true);
        passed.push('26. A stale Hub is replaced at most once per editor start (no restart loop)');

        // 27. Protocol level: refused while a tool call is in flight, accepted when idle, exit at once
        edNew.client.disconnect();
        await editorsLeft(0);
        const rawStale = await rawRegister({
            hubBuildId: 'feedfacecafe',
            tools: [{ name: 'slow_tool', description: 'Answers when the test says so', inputSchema: { type: 'object', properties: {} } }]
        });
        const slowCall = httpRequest('POST', '/mcp', {
            jsonrpc: '2.0',
            id: 702,
            method: 'tools/call',
            params: { name: 'slow_tool', arguments: {} }
        });
        await waitUntil(() => rawStale.messages.some(m => m.type === 'rpc_req'), 'tool call forwarded to the raw editor');
        const refusedBusy = await rawStale.ask({ type: 'hub_shutdown_if_idle' }, 'hub_shutdown_result');
        assert.strictEqual(refusedBusy.accepted, false);
        assert.strictEqual(refusedBusy.reason, '1 tool call(s) in progress');
        const pendingRpc = rawStale.messages.find(m => m.type === 'rpc_req');
        rawStale.conn.send({ type: 'rpc_res', reqId: pendingRpc.reqId, ok: true, result: { success: true, finished: true } });
        assert.strictEqual(parseMcpToolJson((await slowCall).json).finished, true, 'The in-flight tool call must complete normally');
        await delay(50);
        const acceptedIdle = await rawStale.ask({ type: 'hub_shutdown_if_idle' }, 'hub_shutdown_result');
        assert.strictEqual(acceptedIdle.accepted, true, `An idle stale Hub must agree to exit, got: ${acceptedIdle.reason}`);
        await waitUntil(() => !isAlive(flippedPid), 'Hub process exits right after agreeing');
        assert.strictEqual(fs.existsSync(regPath), false, 'Registry file must be removed by the exiting Hub');
        rawStale.conn.destroy();
        passed.push('27. hub_shutdown_if_idle: refused during a tool call, accepted when idle, Hub exits at once');

        // 28. A Hub from before this handshake is never asked to shut down (its shutdown is unconditional)
        const legacyPort = TEST_PORT + 55;
        const legacyPipe = process.platform === 'win32'
            ? `\\\\.\\pipe\\pts-cc-mcp-3x-legacy-${process.pid}-${legacyPort}`
            : path.join(TEST_DATA_DIR, `hub-legacy-${process.pid}.sock`);
        const legacyHub = await startLegacyHub(legacyPipe, legacyPort);
        const edLegacyUser = new EditorHubClient(
            {
                engineFamily: '3x',
                port: legacyPort,
                requestedProjectId: 'projLegacyUser',
                projectPath: 'E:/fake-work/projLegacyUser',
                projectUuid: 'uuid-legacy-user',
                engineVersion: '3.8.8',
                extensionVersion: '1.9.0-test',
                daemonEntryPath: REAL_DAEMON_ENTRY,
                nodeExecPath: process.execPath
            },
            {
                getTools: () => [],
                executeToolCall: async () => ({ success: true }),
                readResource: async () => ({}),
                reloadTools: async () => ({ toolCount: 0 }),
                getActiveScene: async () => undefined
            }
        );
        const pipeEnvBeforeLegacy = process.env.PTS_MCP_HUB_PIPE;
        process.env.PTS_MCP_HUB_PIPE = legacyPipe;
        try {
            await edLegacyUser.connect();
            await delay(150);
            const stLegacy = edLegacyUser.getState();
            assert.strictEqual(stLegacy.connected, true);
            assert.ok(stLegacy.hubVersionWarning && stLegacy.hubVersionWarning.includes('reports no build id'), `Expected the no-build-id warning, got: ${stLegacy.hubVersionWarning}`);
            assert.strictEqual(stLegacy.hubReplaceRefusal, 'this Hub is too old to check by itself that nobody else is using it');
            assert.deepStrictEqual(legacyHub.received, ['register'], 'An older Hub must receive no shutdown request of any kind');
        } finally {
            process.env.PTS_MCP_HUB_PIPE = pipeEnvBeforeLegacy;
            edLegacyUser.disconnect();
            await legacyHub.close();
        }
        passed.push('28. A Hub without the handshake (older code) is never sent a shutdown: warning only');

        // 20. Session reaping rules (in-process, on the daemon's own session tables: 12 h cannot be waited for)
        const reaper = new HubDaemon({
            engineFamily: '3x',
            port: TEST_PORT + 99,
            pipePath: 'unused',
            idleShutdownMs: 0,
            version: '1.9.0-test',
            registryPath: path.join(TEST_DATA_DIR, 'reaper.json'),
            logPath: path.join(TEST_DATA_DIR, 'reaper.log')
        });
        const HOUR = 60 * 60 * 1000;
        const reaped = [];
        const fakeSession = (id, openStreams, idleMs, extra = {}) => ({
            transport: { close: async () => { reaped.push(id); } },
            server: {},
            openStreams,
            lastActive: Date.now() - idleMs,
            ...extra
        });
        reaper.streamableSessions.set('stream-open-13h', fakeSession('stream-open-13h', 1, 13 * HOUR));
        reaper.streamableSessions.set('no-stream-31min', fakeSession('no-stream-31min', 0, 31 * 60 * 1000));
        reaper.streamableSessions.set('no-stream-11h', fakeSession('no-stream-11h', 0, 11 * HOUR));
        reaper.streamableSessions.set('no-stream-13h', fakeSession('no-stream-13h', 0, 13 * HOUR));
        reaper.sseSessions.set('sse-open-13h', fakeSession('sse-open-13h', 0, 13 * HOUR, { res: { destroyed: false, writableEnded: false } }));
        reaper.sseSessions.set('sse-gone', fakeSession('sse-gone', 0, 1000, { res: { destroyed: true, writableEnded: true } }));
        reaper.cleanupStaleSessions();
        await delay(20);
        assert.deepStrictEqual(
            [...reaper.streamableSessions.keys()].sort(),
            ['no-stream-11h', 'no-stream-31min', 'stream-open-13h'],
            'Only a stream-less session idle for more than 12 h may be dropped'
        );
        assert.deepStrictEqual([...reaper.sseSessions.keys()], ['sse-open-13h'], 'An SSE session with a live stream must never be dropped');
        assert.deepStrictEqual(reaped.sort(), ['no-stream-13h', 'sse-gone']);

        // Memory bound: at most 500 stream-less sessions, least recently used dropped first
        reaper.streamableSessions.clear();
        reaped.length = 0;
        reaper.streamableSessions.set('oldest-but-streaming', fakeSession('oldest-but-streaming', 1, 10 * HOUR));
        for (let i = 0; i < 505; i++) {
            // lru-0 is the least recently used, lru-504 the most recent
            reaper.streamableSessions.set(`lru-${i}`, fakeSession(`lru-${i}`, 0, (600 - i) * 1000));
        }
        reaper.evictExcessStreamlessSessions();
        await delay(20);
        assert.strictEqual(reaper.streamableSessions.size, 501, '500 stream-less sessions + the streaming one must remain');
        assert.ok(reaper.streamableSessions.has('oldest-but-streaming'), 'A session with an open stream is never evicted');
        assert.deepStrictEqual(reaped.sort(), ['lru-0', 'lru-1', 'lru-2', 'lru-3', 'lru-4']);
        passed.push('20. Client sessions: kept while a stream is open, stream-less ones reaped only after 12 h idle (max 500 kept)');

        // 29. A Hub that is exiting answers 503 instead of opening a session it would drop (in-process)
        reaper.isShuttingDown = true;
        const lateAnswer = {};
        await reaper.handleHttpRequest(
            { headers: { host: '127.0.0.1' }, method: 'POST', url: '/mcp' },
            {
                setHeader: () => {},
                writeHead: (status, headers) => { lateAnswer.status = status; lateAnswer.headers = headers; },
                end: (body) => { lateAnswer.body = JSON.parse(body); }
            }
        );
        reaper.isShuttingDown = false;
        assert.strictEqual(lateAnswer.status, 503);
        assert.strictEqual(lateAnswer.headers['Connection'], 'close');
        assert.strictEqual(lateAnswer.body.mode, 'hub', 'Probes must still recognise an exiting Hub as a Hub');
        assert.strictEqual(lateAnswer.body.shuttingDown, true);
        passed.push('29. Exiting Hub answers late HTTP requests with 503 (no session is opened and then dropped)');

        // 21. NDJSON framing (in-process, fake socket): split frames, per-frame byte limit, linear cost
        const framed = [{ a: 1 }, { text: 'Xin chào 🚀 你好' }, { b: [1, 2, 3] }, { c: 'x'.repeat(5000) }];
        const wire = `${JSON.stringify(framed[0])}\n${JSON.stringify(framed[1])}\r\n\n${JSON.stringify(framed[2])}\n${JSON.stringify(framed[3])}\n`;
        for (const chunkSize of [1, 7, 4096, wire.length]) {
            const sock = makeFakeSocket();
            const conn = new NdjsonConnection(sock);
            const got = [];
            const errors = [];
            conn.onMessage((m) => got.push(m));
            conn.onError((e) => errors.push(e.message));
            for (let i = 0; i < wire.length; i += chunkSize) sock.emit('data', wire.slice(i, i + chunkSize));
            assert.deepStrictEqual(got, framed, `Frames must survive ${chunkSize}-char chunking`);
            assert.deepStrictEqual(errors, []);
        }

        const badSock = makeFakeSocket();
        const badConn = new NdjsonConnection(badSock);
        const badGot = [];
        const badErrors = [];
        badConn.onMessage((m) => badGot.push(m));
        badConn.onError((e) => badErrors.push(e.message));
        badSock.emit('data', '{"ok":1}\n{broken\n{"ok":2}\n');
        assert.deepStrictEqual(badGot, [{ ok: 1 }, { ok: 2 }], 'A malformed frame must not swallow its neighbours');
        assert.strictEqual(badErrors.length, 1);

        const limitSock = makeFakeSocket();
        const limitConn = new NdjsonConnection(limitSock, 1000);
        const limitGot = [];
        const limitErrors = [];
        limitConn.onMessage((m) => limitGot.push(m));
        limitConn.onError((e) => limitErrors.push(e.message));
        // Ten 300-byte frames in one chunk: each is under the 1000-byte frame limit
        const smallFrame = JSON.stringify({ pad: 'p'.repeat(288) });
        limitSock.emit('data', `${smallFrame}\n`.repeat(10));
        assert.strictEqual(limitGot.length, 10, 'The limit applies per frame, not per chunk');
        // 400 two-byte characters = 800 bytes (fine), 150 more = 1100 bytes (over), although only 550 characters
        limitSock.emit('data', 'é'.repeat(400));
        assert.deepStrictEqual(limitErrors, []);
        assert.strictEqual(limitConn.isClosed(), false);
        limitSock.emit('data', 'é'.repeat(150));
        assert.strictEqual(limitErrors.length, 1, 'An oversized frame must be reported');
        assert.ok(limitErrors[0].includes('exceeded max limit'));
        assert.strictEqual(limitConn.isClosed(), true, 'An oversized frame must close the connection');

        // One 24 MB frame in 16 KiB chunks: milliseconds when bytes are counted incrementally,
        // tens of seconds when the whole buffer is re-measured and re-scanned for every chunk
        const bigSock = makeFakeSocket();
        const bigConn = new NdjsonConnection(bigSock);
        let bigFrameLength = 0;
        bigConn.onMessage((m) => { bigFrameLength = m.result.__image.data.length; });
        const bigWire = `${JSON.stringify({ type: 'rpc_res', result: { __image: { data: 'A'.repeat(24 * 1024 * 1024) } } })}\n`;
        const bigStart = Date.now();
        for (let i = 0; i < bigWire.length; i += 16384) bigSock.emit('data', bigWire.slice(i, i + 16384));
        const bigElapsedMs = Date.now() - bigStart;
        assert.strictEqual(bigFrameLength, 24 * 1024 * 1024);
        assert.ok(bigElapsedMs < 4000, `24 MB frame took ${bigElapsedMs} ms: NDJSON framing must stay linear`);
        passed.push(`21. NDJSON framing: split/CRLF/UTF-8 frames, per-frame byte limit, 24 MB frame in ${bigElapsedMs} ms`);

        console.log('==================================================');
        console.log(`ALL ${passed.length}/${passed.length} HUB E2E TESTS PASSED!`);
        for (const p of passed) console.log(`  [PASS] ${p}`);
        console.log('==================================================');
    } finally {
        edA.client.disconnect();
        edB.client.disconnect();
        edGame1.client.disconnect();
        edGame2.client.disconnect();
        try {
            const regPath = getHubRegistryPath('3x', TEST_PORT);
            if (fs.existsSync(regPath)) {
                const info = JSON.parse(fs.readFileSync(regPath, 'utf8'));
                if (info.controlToken) {
                    await httpRequest('POST', '/hub/shutdown', undefined, { 'X-Hub-Token': info.controlToken });
                }
            }
        } catch {}
        await delay(150);
        try { fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true }); } catch {}
    }
}

run().catch((err) => {
    console.error('[FAIL] Hub E2E test failed:', err);
    process.exit(1);
});
