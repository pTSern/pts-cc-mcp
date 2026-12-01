import * as path from 'path';
import { ChildProcess, spawn } from 'child_process';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import {
    findInstalledChromium,
    findPlaywrightCorePath,
    findSystemNodeBinary,
    getChromiumInfo
} from '../utils/chromium-checker';
import { randomUuidV4 } from '../utils/compat-uuid';

export class BrowserTools implements ToolExecutor {
    private sidecar: ChildProcess | null = null;
    private buffer: string = '';
    private pending: Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = new Map();

    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Playwright Chromium browser testing via system-Node sidecar for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'status').toLowerCase();
        if (action === 'status' && !this.sidecar) {
            return { success: true, data: { ...getChromiumInfo(), launched: false } };
        }

        try {
            const previewPort = typeof Editor !== 'undefined' && Editor?.PreviewServer?.previewPort
                ? Editor.PreviewServer.previewPort
                : 7456;
            const enrichedArgs = action === 'launch' && !args?.url
                ? { ...args, url: `http://127.0.0.1:${previewPort}` }
                : (args || {});

            const res = await this.invokeSidecar(action, enrichedArgs);
            if (action === 'close') {
                this.killSidecar();
            }
            if (res && res.__image) {
                const { __image, ...rest } = res;
                return { success: true, data: rest, __image };
            }
            return { success: true, data: res };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private ensureSidecar(): ChildProcess {
        if (this.sidecar && !this.sidecar.killed) return this.sidecar;

        const nodeBin = findSystemNodeBinary();
        const pwPath = findPlaywrightCorePath();
        const chromiumPath = findInstalledChromium();
        if (!nodeBin || !pwPath) {
            throw new Error('Playwright sidecar requires system Node >= 18 and playwright-core installed');
        }

        const sidecarScript = path.resolve(__dirname, '../../scripts/browser-sidecar.js');
        const child = spawn(nodeBin, [sidecarScript], {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: {
                ...process.env,
                PTS_PLAYWRIGHT_PATH: pwPath,
                ...(chromiumPath ? { PTS_CHROMIUM_PATH: chromiumPath } : {})
            }
        });

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
            this.buffer += chunk;
            let nl = this.buffer.indexOf('\n');
            while (nl !== -1) {
                const line = this.buffer.slice(0, nl).trim();
                this.buffer = this.buffer.slice(nl + 1);
                nl = this.buffer.indexOf('\n');
                if (!line) continue;
                try {
                    const msg = JSON.parse(line);
                    const p = this.pending.get(msg.id);
                    if (p) {
                        clearTimeout(p.timer);
                        this.pending.delete(msg.id);
                        if (msg.ok) p.resolve(msg.result);
                        else p.reject(new Error(msg.error || 'Browser sidecar error'));
                    }
                } catch {}
            }
        });

        child.on('error', (err: Error) => {
            for (const [id, p] of this.pending.entries()) {
                clearTimeout(p.timer);
                this.pending.delete(id);
                p.reject(new Error(`Browser sidecar spawn error: ${err.message}`));
            }
            if (this.sidecar === child) this.sidecar = null;
        });

        child.on('exit', () => {
            for (const [id, p] of this.pending.entries()) {
                clearTimeout(p.timer);
                this.pending.delete(id);
                p.reject(new Error('Browser sidecar exited'));
            }
            if (this.sidecar === child) this.sidecar = null;
        });

        this.sidecar = child;
        return child;
    }

    private invokeSidecar(action: string, args: any): Promise<any> {
        const child = this.ensureSidecar();
        const id = randomUuidV4();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Browser sidecar action '${action}' timed out`));
            }, 45_000);
            this.pending.set(id, { resolve, reject, timer });
            try {
                if (!child.stdin || !child.stdin.writable) {
                    throw new Error('Browser sidecar stdin is not writable');
                }
                child.stdin.write(JSON.stringify({ id, action, args }) + '\n', (writeErr?: Error | null) => {
                    if (writeErr) {
                        clearTimeout(timer);
                        this.pending.delete(id);
                        reject(new Error(`Browser sidecar write error: ${writeErr.message}`));
                    }
                });
            } catch (writeErr: any) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
            }
        });
    }

    public killSidecar(): void {
        if (this.sidecar) {
            try { this.sidecar.kill(); } catch {}
            this.sidecar = null;
        }
    }
}
