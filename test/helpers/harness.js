'use strict';
// Shared test harness: a fake `Editor` on top of an empty temp project, plus a tiny test runner.
// Nothing here talks to a real editor, starts a browser, or touches a real project.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIST = path.join(__dirname, '..', '..', 'dist');

if (!fs.existsSync(path.join(DIST, 'tools', 'intent-dispatcher.js'))) {
    console.error('dist/ is missing. Build first: npm run build');
    process.exit(1);
}

function createTempProject(prefix) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'pts-mcp-test-'));
    for (const dir of ['assets', 'extensions', 'settings', 'temp', 'library']) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    return root;
}

/**
 * Install a fake global `Editor`.
 *   onRequest(channel, message, ...args) may return a value; `undefined` means "the editor had nothing to say".
 * Returns { projectRoot, requests, restore }.
 */
function installFakeEditor(options) {
    const opts = options || {};
    const projectRoot = opts.projectRoot || createTempProject();
    const requests = [];
    const stub = () => undefined;
    global.Editor = {
        Project: { path: projectRoot, name: 'test', uuid: '00000000-0000-0000-0000-000000000000', tmpDir: path.join(projectRoot, 'temp') },
        App: { version: '3.8.8', path: projectRoot, home: projectRoot, temp: path.join(projectRoot, 'temp') },
        Message: {
            request: async (channel, message, ...args) => {
                requests.push(`${channel}:${message}`);
                return opts.onRequest ? opts.onRequest(channel, message, ...args) : undefined;
            },
            send: (channel, message) => { requests.push(`send:${channel}:${message}`); },
            broadcast: (message) => { requests.push(`broadcast:${message}`); },
            addBroadcastListener: stub,
            removeBroadcastListener: stub
        },
        Panel: { open: stub, close: stub, has: async () => false },
        Dialog: {
            info: async () => ({ response: 1 }),
            warn: async () => ({ response: 1 }),
            error: async () => ({ response: 1 }),
            select: async () => ({ filePaths: [] })
        },
        Selection: { getSelected: () => [], select: stub, unselect: stub, clear: stub, getLastSelectedType: () => '' },
        I18n: { t: key => key, getLanguage: () => 'en' },
        Profile: {
            getProject: async () => undefined, setProject: async () => undefined,
            getConfig: async () => undefined, setConfig: async () => undefined, removeConfig: async () => undefined
        },
        Package: { getPackages: () => [], getPath: () => '' },
        versions: {}
    };
    return {
        projectRoot,
        requests,
        restore() {
            delete global.Editor;
            try { fs.rmSync(projectRoot, { recursive: true, force: true }); } catch (_) { /* temp dir */ }
        }
    };
}

/** No test may start a process (TypeScript checks, builds, browsers). */
function blockChildProcesses() {
    const cp = require('child_process');
    const blocked = [];
    for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
        cp[name] = (...args) => {
            blocked.push(`${name} ${String(args[0]).slice(0, 60)}`);
            throw new Error('child_process is blocked in tests');
        };
    }
    return blocked;
}

const TOOL_MODULES = {
    scene: 'scene-tools', node: 'node-tools', component: 'component-tools', prefab: 'prefab-tools', project: 'project-tools',
    debug: 'debug-tools', preferences: 'preferences-tools', broadcast: 'broadcast-tools', sceneView: 'scene-view-tools',
    referenceImage: 'reference-image-tools', assetAdvanced: 'asset-advanced-tools', validation: 'validation-tools',
    nexus: 'nexus-tools', animgraph: 'animgraph-tools', animation: 'animation-tools', batch: 'batch-tools',
    knowledge: 'knowledge-tools', uiBuilder: 'ui-builder-tools', ecs: 'ecs-tools', ptsAsset: 'pts-asset-tools'
};

/** The tool classes and the dispatcher, built the way editor-runtime.ts builds them. */
function loadDispatcher() {
    const tools = {};
    for (const [key, file] of Object.entries(TOOL_MODULES)) {
        const mod = require(path.join(DIST, 'tools', `${file}.js`));
        const exportKey = Object.keys(mod).find(name => name.toLowerCase().endsWith('tools')) || Object.keys(mod)[0];
        tools[key] = new mod[exportKey]();
    }
    const { IntentDispatcher } = require(path.join(DIST, 'tools', 'intent-dispatcher.js'));
    return { tools, dispatcher: new IntentDispatcher(tools) };
}

/** Keep the tools' own console output out of the test report. */
function silenceConsole() {
    const saved = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
    console.log = console.warn = console.error = console.info = console.debug = () => undefined;
    return () => Object.assign(console, saved);
}

function createRunner(title) {
    const cases = [];
    return {
        test(name, fn) { cases.push({ name, fn }); },
        async run() {
            const out = process.stdout.write.bind(process.stdout);
            let failed = 0;
            out(`\n${title}\n`);
            for (const item of cases) {
                const unmute = silenceConsole();
                try {
                    await item.fn();
                    unmute();
                    out(`  ok   ${item.name}\n`);
                } catch (err) {
                    unmute();
                    failed++;
                    out(`  FAIL ${item.name}\n       ${String((err && err.stack) || err).split('\n').slice(0, 6).join('\n       ')}\n`);
                }
            }
            out(`${title}: ${cases.length - failed} passed, ${failed} failed\n`);
            return failed;
        }
    };
}

module.exports = { DIST, createTempProject, installFakeEditor, blockChildProcesses, loadDispatcher, createRunner, silenceConsole };
