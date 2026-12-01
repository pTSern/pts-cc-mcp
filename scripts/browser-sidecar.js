#!/usr/bin/env node
'use strict';

/**
 * System-Node Playwright Chromium sidecar for Cocos Creator 2.4.x browser_manage.
 * Runs outside Creator 2.4's Node 12/14 Electron runtime using system Node (>= 18).
 * Communicates over stdin/stdout NDJSON.
 */

const readline = require('readline');

let playwrightPkg = null;
let browser = null;
let page = null;
const consoleLogs = [];

function getPlaywright() {
    if (playwrightPkg) return playwrightPkg;
    const pwPath = process.env.PTS_PLAYWRIGHT_PATH;
    playwrightPkg = pwPath ? require(pwPath) : require('playwright-core');
    return playwrightPkg;
}

async function handleCommand(cmd) {
    const { action, args = {} } = cmd;
    switch (action) {
        case 'status':
            return {
                launched: Boolean(browser && browser.isConnected()),
                hasPage: Boolean(page && !page.isClosed()),
                url: page && !page.isClosed() ? page.url() : null
            };
        case 'launch': {
            const pw = getPlaywright();
            if (browser) {
                try { await browser.close(); } catch {}
            }
            const launchOpts = {
                headless: args.headless !== false,
                ...(process.env.PTS_CHROMIUM_PATH ? { executablePath: process.env.PTS_CHROMIUM_PATH } : {})
            };
            browser = await pw.chromium.launch(launchOpts);
            const context = await browser.newContext({
                viewport: { width: args.width || 1280, height: args.height || 720 }
            });
            page = await context.newPage();
            consoleLogs.length = 0;
            page.on('console', (msg) => {
                consoleLogs.push({ type: msg.type(), text: msg.text(), ts: Date.now() });
                if (consoleLogs.length > 500) consoleLogs.shift();
            });
            page.on('pageerror', (err) => {
                consoleLogs.push({ type: 'pageerror', text: err.message, ts: Date.now() });
            });
            const targetUrl = args.url || 'http://127.0.0.1:7456';
            await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
            await page.waitForFunction(() => Boolean(window.cc && window.cc.director && window.cc.director.getScene()), { timeout: 30000 }).catch(() => {});
            return { launched: true, url: page.url() };
        }
        case 'navigate': {
            if (!page) throw new Error('Browser not launched');
            await page.goto(args.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
            return { url: page.url() };
        }
        case 'tap': {
            if (!page) throw new Error('Browser not launched');
            await page.mouse.click(Number(args.x || 0), Number(args.y || 0));
            return { tapped: { x: args.x, y: args.y } };
        }
        case 'swipe': {
            if (!page) throw new Error('Browser not launched');
            const sx = Number(args.startX || 0), sy = Number(args.startY || 0);
            const ex = Number(args.endX || 0), ey = Number(args.endY || 0);
            await page.mouse.move(sx, sy);
            await page.mouse.down();
            await page.mouse.move(ex, ey, { steps: args.steps || 12 });
            await page.mouse.up();
            return { swiped: { startX: sx, startY: sy, endX: ex, endY: ey } };
        }
        case 'tap_node': {
            if (!page) throw new Error('Browser not launched');
            const pt = await page.evaluate((nodePath) => {
                const cc = window.cc;
                if (!cc) throw new Error('window.cc unavailable');
                const node = cc.find(nodePath);
                if (!node) throw new Error('Node not found: ' + nodePath);
                const wp = node.convertToWorldSpaceAR(cc.v2(0, 0));
                const cam = cc.Camera && cc.Camera.findCamera ? cc.Camera.findCamera(node) : (cc.Camera && cc.Camera.main);
                const sp = cam && cam.getWorldToScreenPoint ? cam.getWorldToScreenPoint(wp) : wp;
                const canvas = document.querySelector('#GameCanvas') || document.querySelector('canvas');
                const rect = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
                const viewSize = cc.view.getFrameSize();
                const x = rect.left + (sp.x / viewSize.width) * rect.width;
                const y = rect.top + ((viewSize.height - sp.y) / viewSize.height) * rect.height;
                return { x, y };
            }, args.nodePath);
            await page.mouse.click(pt.x, pt.y);
            return { tappedNode: args.nodePath, screen: pt };
        }
        case 'load_scene': {
            if (!page) throw new Error('Browser not launched');
            await page.evaluate((sceneName) => new Promise((resolve, reject) => {
                window.cc.director.loadScene(sceneName, (err) => err ? reject(err) : resolve(true));
            }), args.scene);
            return { loadedScene: args.scene };
        }
        case 'eval': {
            if (!page) throw new Error('Browser not launched');
            const result = await page.evaluate((code) => eval(code), String(args.code || ''));
            return { result };
        }
        case 'screenshot': {
            if (!page) throw new Error('Browser not launched');
            const buf = await page.screenshot({ type: 'png' });
            return { __image: { data: buf.toString('base64'), mimeType: 'image/png' } };
        }
        case 'get_logs':
            return { count: consoleLogs.length, logs: consoleLogs.slice(-(args.limit || 100)) };
        case 'close': {
            if (browser) {
                try { await browser.close(); } catch {}
                browser = null;
                page = null;
            }
            return { closed: true };
        }
        default:
            throw new Error(`Unknown browser action: ${action}`);
    }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
        req = JSON.parse(trimmed);
    } catch {
        return;
    }
    try {
        const result = await handleCommand(req);
        process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\n');
    } catch (err) {
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: err.message || String(err) }) + '\n');
    }
});
