import * as http from 'http';
import * as net from 'net';
import * as url from 'url';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixCommonJsonIssues } from '../utils/json-utils';
import { EXTENSION_NAME } from '../constants';
import {
    DEFAULT_HUB_PORTS,
    DEFAULT_IDLE_SHUTDOWN_MS,
    EditorToHubMessage,
    EngineFamily,
    getHubDataDir,
    getHubLogPath,
    getHubPipePath,
    getHubRegistryPath,
    HUB_PROTOCOL_VERSION,
    HubRegistryInfo,
    HubToEditorMessage
} from './protocol';
import { NdjsonConnection } from './ndjson-socket';
import { HubRouter } from './hub-router';

interface StreamableSession {
    transport: StreamableHTTPServerTransport;
    server: McpServer;
    scopedProjectId?: string;
    lastActive: number;
}

interface SseSession {
    transport: SSEServerTransport;
    server: McpServer;
    scopedProjectId?: string;
    lastActive: number;
}

export interface HubDaemonOptions {
    engineFamily: EngineFamily;
    port: number;
    pipePath: string;
    idleShutdownMs: number;
    version: string;
    registryPath: string;
    logPath: string;
}

const MAX_LOG_SIZE_BYTES = 1024 * 1024; // 1 MB rotation cap on daemon start
const MAX_HTTP_BODY_BYTES = 64 * 1024 * 1024; // 64 MB cap

// Exit codes for startup diagnostics
export const EXIT_ALREADY_RUNNING = 0;
export const EXIT_FATAL = 1;
export const EXIT_HTTP_PORT_CONFLICT = 2;

export class HubDaemon {
    private opts: HubDaemonOptions;
    private router: HubRouter;
    private pipeServer: net.Server | null = null;
    private httpServer: http.Server | null = null;
    private streamableSessions: Map<string, StreamableSession> = new Map();
    private sseSessions: Map<string, SseSession> = new Map();
    private sessionCleanupTimer: NodeJS.Timeout | null = null;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private idleShutdownTimer: NodeJS.Timeout | null = null;
    private startedAt: number = Date.now();
    private isShuttingDown: boolean = false;
    private controlToken: string = crypto.randomBytes(24).toString('hex');

    constructor(opts: HubDaemonOptions) {
        this.opts = opts;
        this.router = new HubRouter(opts.engineFamily, opts.port, opts.version);
        this.router.onRosterChanged(() => {
            this.writeRegistryFile();
            this.refreshIdleShutdownTimer();
        });
    }

    private log(level: 'INFO' | 'WARN' | 'ERROR', msg: string): void {
        const line = `[${new Date().toISOString()}] [${level}] [Hub:${this.opts.engineFamily}:${process.pid}] ${msg}\n`;
        try {
            fs.mkdirSync(path.dirname(this.opts.logPath), { recursive: true });
            fs.appendFileSync(this.opts.logPath, line, 'utf8');
        } catch {}
    }

    private rotateLogIfNeeded(): void {
        try {
            fs.mkdirSync(path.dirname(this.opts.logPath), { recursive: true });
            if (fs.existsSync(this.opts.logPath)) {
                const stat = fs.statSync(this.opts.logPath);
                if (stat.size > MAX_LOG_SIZE_BYTES) {
                    fs.writeFileSync(this.opts.logPath, '', 'utf8');
                }
            }
        } catch {}
    }

    public async start(): Promise<void> {
        this.rotateLogIfNeeded();
        this.log('INFO', `Starting HubDaemon port=${this.opts.port} pipe=${this.opts.pipePath} idleMs=${this.opts.idleShutdownMs}`);

        // Bind HTTP server FIRST so editors polling Named Pipe only see the pipe once HTTP is ready
        try {
            await this.startHttpServer();
        } catch (err: any) {
            this.log('ERROR', `HTTP server failed to bind port ${this.opts.port}: ${err?.message || err}`);
            if (err && err.code === 'EADDRINUSE') {
                const isExistingHub = await this.probeExistingHubHttp();
                const wrapped: any = new Error(err.message);
                wrapped.code = isExistingHub ? 'HUB_ALREADY_RUNNING' : 'HTTP_PORT_CONFLICT';
                throw wrapped;
            }
            throw err;
        }

        try {
            await this.startPipeServer();
        } catch (err: any) {
            this.log('ERROR', `Pipe server failed to bind ${this.opts.pipePath}: ${err?.message || err}`);
            if (this.httpServer) {
                try { this.httpServer.close(); } catch {}
                this.httpServer = null;
            }
            if (err && err.code === 'EADDRINUSE') {
                const wrapped: any = new Error(err.message);
                wrapped.code = 'HUB_ALREADY_RUNNING';
                throw wrapped;
            }
            throw err;
        }

        this.writeRegistryFile();

        this.sessionCleanupTimer = setInterval(() => this.cleanupStaleSessions(), 5 * 60 * 1000);
        this.heartbeatTimer = setInterval(() => this.router.broadcastPing(), 30_000);
        this.refreshIdleShutdownTimer();

        this.log('INFO', `HubDaemon ready on http://127.0.0.1:${this.opts.port}/mcp`);
    }

    private probeExistingHubHttp(): Promise<boolean> {
        return new Promise((resolve) => {
            const req = http.get(
                { hostname: '127.0.0.1', port: this.opts.port, path: '/health', timeout: 800 },
                (res) => {
                    let raw = '';
                    res.on('data', (c) => { raw += c.toString(); });
                    res.on('end', () => {
                        try {
                            const j = JSON.parse(raw);
                            resolve(j && j.mode === 'hub' && j.engineFamily === this.opts.engineFamily);
                        } catch {
                            resolve(false);
                        }
                    });
                }
            );
            req.on('error', () => resolve(false));
            req.on('timeout', () => {
                try { req.destroy(); } catch {}
                resolve(false);
            });
        });
    }

    private async startPipeServer(): Promise<void> {
        // On POSIX, clean up stale socket file if no listener responds
        if (process.platform !== 'win32' && fs.existsSync(this.opts.pipePath)) {
            const alive = await this.probePipeAlive(this.opts.pipePath);
            if (alive) {
                const err: any = new Error(`Hub pipe already active: ${this.opts.pipePath}`);
                err.code = 'EADDRINUSE';
                throw err;
            }
            try { fs.unlinkSync(this.opts.pipePath); } catch {}
        }

        this.pipeServer = net.createServer((socket) => {
            this.handleEditorSocket(socket);
        });

        await new Promise<void>((resolve, reject) => {
            this.pipeServer!.once('error', (err) => reject(err));
            this.pipeServer!.listen(this.opts.pipePath, () => {
                if (process.platform !== 'win32') {
                    try { fs.chmodSync(this.opts.pipePath, 0o600); } catch {}
                }
                resolve();
            });
        });

        this.pipeServer.on('error', (err) => {
            this.log('ERROR', `Pipe server error: ${err.message}`);
        });
    }

    private probePipeAlive(pipePath: string): Promise<boolean> {
        return new Promise((resolve) => {
            const sock = net.createConnection(pipePath);
            const done = (val: boolean) => {
                try { sock.destroy(); } catch {}
                resolve(val);
            };
            sock.setTimeout(500);
            sock.once('connect', () => done(true));
            sock.once('error', () => done(false));
            sock.once('timeout', () => done(false));
        });
    }

    private handleEditorSocket(socket: net.Socket): void {
        const conn = new NdjsonConnection<EditorToHubMessage, HubToEditorMessage>(socket);
        let registeredKey: string | null = null;

        conn.onMessage((msg) => {
            if (!msg || typeof msg !== 'object') return;
            switch (msg.type) {
                case 'register': {
                    const ed = this.router.registerEditor(conn, msg);
                    registeredKey = ed.key;
                    this.log('INFO', `Registered editor '${ed.assignedProjectId}' (${ed.projectPath}, pid=${ed.pid}, tools=${ed.tools.length})`);
                    break;
                }
                case 'tools_updated': {
                    if (registeredKey) {
                        this.router.updateEditorTools(registeredKey, msg);
                        this.log('INFO', `Updated tools for '${registeredKey}' (count=${msg.tools?.length ?? 0})`);
                    }
                    break;
                }
                case 'rpc_res': {
                    this.router.handleRpcResponse(msg);
                    break;
                }
                case 'pong': {
                    if (registeredKey) {
                        this.router.markPong(registeredKey);
                    }
                    break;
                }
                case 'hub_shutdown': {
                    this.log('INFO', `Shutdown requested by editor '${registeredKey || 'unknown'}': ${msg.reason || 'user request'}`);
                    this.shutdown(msg.reason || 'Requested via pipe');
                    break;
                }
            }
        });

        conn.onClose(() => {
            if (registeredKey) {
                this.log('INFO', `Editor disconnected: '${registeredKey}'`);
                this.router.unregisterEditor(registeredKey, conn);
            }
        });

        conn.onError((err) => {
            this.log('WARN', `Editor socket error (${registeredKey || 'unregistered'}): ${err.message}`);
        });
    }

    private async startHttpServer(): Promise<void> {
        this.httpServer = http.createServer((req, res) => {
            this.handleHttpRequest(req, res).catch((err) => {
                this.log('ERROR', `Unhandled HTTP error: ${err?.message || err}`);
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Internal hub error', details: err?.message }));
                }
            });
        });

        await new Promise<void>((resolve, reject) => {
            this.httpServer!.once('error', (err) => reject(err));
            this.httpServer!.listen(this.opts.port, '127.0.0.1', () => {
                resolve();
            });
        });
    }

    private safeDecodeUriComponent(raw: string): string | null {
        try {
            return decodeURIComponent(raw);
        } catch {
            return null;
        }
    }

    private isAllowedHostHeader(hostHeader: string | undefined): boolean {
        if (!hostHeader) return true;
        const h = hostHeader.trim().toLowerCase();
        return (
            h === `127.0.0.1:${this.opts.port}` ||
            h === `localhost:${this.opts.port}` ||
            h === `[::1]:${this.opts.port}` ||
            h === '127.0.0.1' ||
            h === 'localhost' ||
            h === '[::1]'
        );
    }

    /**
     * Protect against cross-origin browser CSRF & DNS rebinding attacks while allowing:
     * - Non-browser MCP clients (no Origin header)
     * - Electron Cocos Creator Editor panels (Origin: 'null', 'file://', 'app://')
     * - Local loopback dev tools (http(s)://127.0.0.1, localhost, [::1])
     */
    private isAllowedOrigin(origin: string | undefined): boolean {
        if (!origin) return true;
        const o = origin.trim().toLowerCase();
        if (o === 'null' || o.startsWith('file://') || o.startsWith('app://') || o.startsWith('vscode-webview://')) {
            return true;
        }
        try {
            const u = new URL(o);
            const host = u.hostname.toLowerCase();
            return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
        } catch {
            return false;
        }
    }

    private scopesMatch(a?: string, b?: string): boolean {
        if (!a && !b) return true;
        if (!a || !b) return false;
        return a.toLowerCase() === b.toLowerCase();
    }

    private createMcpServerInstance(scopedProjectId?: string): McpServer {
        const server = new McpServer({
            name: `${EXTENSION_NAME}-hub-${this.opts.engineFamily}`,
            version: this.opts.version
        }, {
            capabilities: {
                tools: {
                    listChanged: true
                },
                resources: {
                    subscribe: true,
                    listChanged: true
                },
                logging: {}
            }
        });

        server.server.setRequestHandler(ListToolsRequestSchema, async () => {
            return { tools: this.router.getAggregatedTools(scopedProjectId) };
        });

        server.server.setRequestHandler(CallToolRequestSchema, async (request, extra: any) => {
            const { name, arguments: args } = request.params;
            const headers: Record<string, string | string[] | undefined> | undefined = extra?.requestInfo?.headers;
            const headerTarget = this.extractHeaderTarget(headers);

            const toolResult = await this.dispatchToolCall(name, args, {
                scopedProjectId,
                headerTarget,
                headers
            });
            return this.formatMcpToolContent(toolResult);
        });

        this.setupResources(server, scopedProjectId);
        return server;
    }

    private setupResources(server: McpServer, scopedProjectId?: string): void {
        server.resource(
            'connected-editors',
            'cocos://editors',
            {
                title: 'Connected Cocos Creator Editors',
                description: 'List of all Cocos Creator editors currently connected to this MCP Hub',
                mimeType: 'application/json'
            },
            async (uri: URL) => {
                const payload = await this.router.executeEditorListTool({ action: 'list' }, scopedProjectId);
                return {
                    contents: [{
                        uri: uri.href,
                        mimeType: 'application/json',
                        text: JSON.stringify(payload.data || payload, null, 2)
                    }]
                };
            }
        );

        server.resource(
            'project-assets-by-type',
            new ResourceTemplate('cocos://assets/{ccType}', { list: undefined }),
            {
                title: 'Project Assets by Type',
                description: 'Query project assets filtered by ccType, e.g. cc.ImageAsset, cc.Prefab, cc.Material, cc.SceneAsset, cc.Script',
                mimeType: 'application/json'
            },
            async (uri: URL, variables: Record<string, any>) => {
                const ccType = String(variables.ccType || '');
                return await this.readRemoteResource(uri.href, scopedProjectId, { kind: 'assets', ccType });
            }
        );

        server.resource(
            'current-scene-hierarchy',
            'cocos://scene/hierarchy',
            {
                title: 'Current Scene Hierarchy',
                description: 'Snapshot of active scene node tree and hierarchy',
                mimeType: 'application/json'
            },
            async (uri: URL) => {
                return await this.readRemoteResource(uri.href, scopedProjectId, { kind: 'scene_hierarchy' });
            }
        );

        server.resource(
            'scoped-project-assets-by-type',
            new ResourceTemplate('cocos://{projectId}/assets/{ccType}', { list: undefined }),
            {
                title: 'Scoped Project Assets by Type',
                description: 'Query assets for a specific connected Cocos project by projectId',
                mimeType: 'application/json'
            },
            async (uri: URL, variables: Record<string, any>) => {
                const decoded = this.safeDecodeUriComponent(String(variables.projectId || ''));
                if (!decoded) return this.resourceError(uri.href, 'Malformed projectId in URI');
                const ccType = String(variables.ccType || '');
                if (scopedProjectId && scopedProjectId.toLowerCase() !== decoded.toLowerCase()) {
                    return this.resourceError(uri.href, `Session is pinned to '${scopedProjectId}' and cannot read '${decoded}'`);
                }
                return await this.readRemoteResource(uri.href, decoded, { kind: 'assets', ccType });
            }
        );

        server.resource(
            'scoped-scene-hierarchy',
            new ResourceTemplate('cocos://{projectId}/scene/hierarchy', { list: undefined }),
            {
                title: 'Scoped Scene Hierarchy',
                description: 'Snapshot of active scene node tree for a specific connected Cocos project by projectId',
                mimeType: 'application/json'
            },
            async (uri: URL, variables: Record<string, any>) => {
                const decoded = this.safeDecodeUriComponent(String(variables.projectId || ''));
                if (!decoded) return this.resourceError(uri.href, 'Malformed projectId in URI');
                if (scopedProjectId && scopedProjectId.toLowerCase() !== decoded.toLowerCase()) {
                    return this.resourceError(uri.href, `Session is pinned to '${scopedProjectId}' and cannot read '${decoded}'`);
                }
                return await this.readRemoteResource(uri.href, decoded, { kind: 'scene_hierarchy' });
            }
        );
    }

    private async readRemoteResource(uriHref: string, targetProjectId: string | undefined, params: any): Promise<any> {
        const resolved = this.router.resolveTarget(targetProjectId);
        if (!resolved.editor) {
            return this.resourceError(uriHref, resolved.error || 'Editor not found');
        }
        try {
            const data = await this.router.invokeEditor(resolved.editor, 'resource_read', params);
            return {
                contents: [{
                    uri: uriHref,
                    mimeType: 'application/json',
                    text: typeof data === 'string' ? data : JSON.stringify(data ?? {}, null, 2)
                }]
            };
        } catch (err: any) {
            return this.resourceError(uriHref, err?.message || String(err));
        }
    }

    private resourceError(uriHref: string, message: string): any {
        return {
            contents: [{
                uri: uriHref,
                mimeType: 'application/json',
                text: JSON.stringify({ error: message })
            }]
        };
    }

    private extractHeaderTarget(headers?: Record<string, string | string[] | undefined>): string | undefined {
        if (!headers) return undefined;
        for (const [k, v] of Object.entries(headers)) {
            const lower = k.toLowerCase();
            if (lower === 'x-cocos-project-id' || lower === 'x-cocos-target') {
                const val = Array.isArray(v) ? v[0] : v;
                if (typeof val === 'string' && val.trim()) {
                    return val.trim();
                }
            }
        }
        return undefined;
    }

    private async dispatchToolCall(
        toolName: string,
        rawArgs: any,
        ctx: {
            scopedProjectId?: string;
            headerTarget?: string;
            queryTarget?: string;
            headers?: Record<string, string | string[] | undefined>;
        }
    ): Promise<any> {
        if (toolName === 'editor_list') {
            return await this.router.executeEditorListTool(rawArgs, ctx.scopedProjectId);
        }

        const { projectId: argProjectId, cleanArgs } = this.router.extractAndStripProjectId(rawArgs);

        let effectiveTarget: string | undefined;
        if (ctx.scopedProjectId) {
            if (argProjectId && argProjectId.toLowerCase() !== ctx.scopedProjectId.toLowerCase()) {
                return {
                    success: false,
                    error: `This MCP session is hard-pinned to project '${ctx.scopedProjectId}' and cannot route to '${argProjectId}'.`
                };
            }
            if (ctx.headerTarget && ctx.headerTarget.toLowerCase() !== ctx.scopedProjectId.toLowerCase()) {
                return {
                    success: false,
                    error: `This MCP session is hard-pinned to project '${ctx.scopedProjectId}' and cannot route via header to '${ctx.headerTarget}'.`
                };
            }
            effectiveTarget = ctx.scopedProjectId;
        } else {
            effectiveTarget = ctx.headerTarget || ctx.queryTarget || argProjectId;
        }

        const resolved = this.router.resolveTarget(effectiveTarget);
        if (!resolved.editor) {
            return {
                success: false,
                error: resolved.error
            };
        }

        try {
            return await this.router.invokeEditor(
                resolved.editor,
                'tool_call',
                { name: toolName, args: cleanArgs },
                ctx.headers
            );
        } catch (err: any) {
            return {
                success: false,
                error: err?.message || String(err),
                projectId: resolved.editor.assignedProjectId
            };
        }
    }

    private formatMcpToolContent(toolResult: any): { content: any[] } {
        const content: any[] = [];
        const img = (toolResult && toolResult.__image) || (toolResult && toolResult.data && toolResult.data.__image);
        if (img && img.data) {
            content.push({
                type: 'image',
                data: img.data,
                mimeType: img.mimeType || 'image/png'
            });
        }
        content.push({
            type: 'text' as const,
            text: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult, null, 2)
        });
        return { content };
    }

    private parseScopedRoute(
        pathname: string,
        prefix: '/mcp' | '/sse'
    ): { matched: boolean; scopedProjectId?: string; malformed?: boolean } {
        const clean = pathname.length > 1 && pathname.endsWith('/')
            ? pathname.slice(0, -1)
            : pathname;
        if (clean === prefix) {
            return { matched: true, scopedProjectId: undefined };
        }
        if (clean.startsWith(`${prefix}/`)) {
            const rest = clean.slice(prefix.length + 1);
            if (rest && !rest.includes('/')) {
                const decoded = this.safeDecodeUriComponent(rest);
                if (decoded === null) {
                    return { matched: true, malformed: true };
                }
                return { matched: true, scopedProjectId: decoded };
            }
        }
        return { matched: false };
    }

    private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const hostHeader = req.headers['host'];
        if (!this.isAllowedHostHeader(hostHeader)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden Host header (DNS rebinding protection)' }));
            return;
        }

        const originHeader = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
        if (!this.isAllowedOrigin(originHeader)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Forbidden cross-origin request from '${originHeader}'` }));
            return;
        }

        // Reflect only validated loopback/editor origins (never wildcard '*')
        if (originHeader) {
            res.setHeader('Access-Control-Allow-Origin', originHeader);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader(
            'Access-Control-Allow-Headers',
            'Content-Type, Authorization, Accept, X-Requested-With, Mcp-Session-Id, mcp-session-id, Mcp-Protocol-Version, mcp-protocol-version, X-Cocos-Project-Id, X-Cocos-Target, X-Hub-Token'
        );
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, mcp-session-id');

        if (req.method === 'OPTIONS') {
            res.writeHead(200);
            res.end();
            return;
        }

        const parsedUrl = url.parse(req.url || '', true);
        const pathname = parsedUrl.pathname || '/';

        // Require JSON Content-Type on mutating POST endpoints to block browser simple-form/text-plain CSRF
        if (req.method === 'POST' && pathname !== '/reload' && pathname !== '/api/reload' && pathname !== '/hub/shutdown') {
            const ct = String(req.headers['content-type'] || '').toLowerCase();
            if (ct && !ct.includes('application/json') && !ct.includes('+json')) {
                res.writeHead(415, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Unsupported Media Type: expected application/json' }));
                return;
            }
        }

        const sseMatch = this.parseScopedRoute(pathname, '/sse');
        if (sseMatch.matched) {
            if (sseMatch.malformed) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Malformed percent-encoding in /sse projectId' }));
                return;
            }
            if (req.method === 'GET') {
                await this.handleSSERequest(req, res, sseMatch.scopedProjectId);
            } else {
                res.writeHead(405, { 'Allow': 'GET, OPTIONS', 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Method Not Allowed. Use GET for /sse endpoint' }));
            }
            return;
        }

        if (pathname === '/messages') {
            if (req.method === 'POST') {
                await this.handleSSEPostMessage(req, res, parsedUrl);
            } else {
                res.writeHead(405, { 'Allow': 'POST, OPTIONS', 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Method Not Allowed. Use POST for /messages endpoint' }));
            }
            return;
        }

        const mcpMatch = this.parseScopedRoute(pathname, '/mcp');
        if (mcpMatch.matched) {
            if (mcpMatch.malformed) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Malformed percent-encoding in /mcp projectId' }));
                return;
            }
            if (req.method === 'GET') {
                await this.handleStreamableHttpGet(req, res, parsedUrl, mcpMatch.scopedProjectId);
            } else if (req.method === 'POST') {
                await this.handleMCPRequest(req, res, parsedUrl, mcpMatch.scopedProjectId);
            } else if (req.method === 'DELETE') {
                await this.handleStreamableHttpDelete(req, res, parsedUrl, mcpMatch.scopedProjectId);
            } else {
                res.writeHead(405, { 'Allow': 'GET, POST, DELETE, OPTIONS', 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Method Not Allowed. Use GET, POST, or DELETE for /mcp endpoint' }));
            }
            return;
        }

        if ((pathname === '/health' || pathname === '/api/health') && req.method === 'GET') {
            const tools = this.router.getAggregatedTools();
            const roster = this.router.getRoster().map(ed => ({
                ...ed,
                scopedUrl: `http://127.0.0.1:${this.opts.port}/mcp/${encodeURIComponent(ed.projectId)}`
            }));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 'ok',
                mode: 'hub',
                engineFamily: this.opts.engineFamily,
                hubPid: process.pid,
                port: this.opts.port,
                pipePath: this.opts.pipePath,
                tools: tools.length,
                intentTools: tools.length,
                transport: 'streamable_http',
                activeSseSessions: this.sseSessions.size,
                activeStreamableSessions: this.streamableSessions.size,
                connectedEditorCount: roster.length,
                connectedEditors: roster,
                version: this.opts.version
            }));
            return;
        }

        if ((pathname === '/reload' || pathname === '/api/reload') && (req.method === 'GET' || req.method === 'POST')) {
            const target = (parsedUrl.query.projectId as string) || this.extractHeaderTarget(req.headers);
            const result = await this.router.executeEditorListTool({ action: 'reload', projectId: target });
            res.writeHead(result.success ? 200 : 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
        }

        if (pathname === '/hub/shutdown' && req.method === 'POST') {
            const providedToken = String(req.headers['x-hub-token'] || '');
            if (!providedToken || providedToken !== this.controlToken) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Forbidden: missing or invalid X-Hub-Token' }));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: 'Hub daemon shutting down' }));
            setImmediate(() => this.shutdown('Authenticated HTTP /hub/shutdown'));
            return;
        }

        if (pathname === '/api/tools' && req.method === 'GET') {
            const target = (parsedUrl.query.projectId as string) || undefined;
            const tools = this.router.getAggregatedTools(target);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ tools }));
            return;
        }

        if (pathname.startsWith('/api/') && req.method === 'POST') {
            await this.handleSimpleAPIRequest(req, res, pathname, parsedUrl);
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
    }

    private async handleSSERequest(
        _req: http.IncomingMessage,
        res: http.ServerResponse,
        scopedProjectId?: string
    ): Promise<void> {
        try {
            const transport = new SSEServerTransport('/messages', res);
            const server = this.createMcpServerInstance(scopedProjectId);
            const sessionId = transport.sessionId;

            this.sseSessions.set(sessionId, {
                transport,
                server,
                scopedProjectId,
                lastActive: Date.now()
            });

            transport.onclose = () => {
                this.sseSessions.delete(sessionId);
            };

            await server.connect(transport);
        } catch (error: any) {
            this.log('ERROR', `Failed to establish SSE connection: ${error?.message || error}`);
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Failed to establish SSE connection: ${error?.message}` }));
            }
        }
    }

    private async handleSSEPostMessage(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        parsedUrl: url.UrlWithParsedQuery
    ): Promise<void> {
        const sessionId = (parsedUrl.query.sessionId as string) || (req.headers['mcp-session-id'] as string);
        if (!sessionId || !this.sseSessions.has(sessionId)) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: `Session not found: ${sessionId || 'missing'}` }));
            return;
        }

        const session = this.sseSessions.get(sessionId)!;
        session.lastActive = Date.now();

        let body: string;
        try {
            body = await this.readRequestBody(req);
        } catch (readErr: any) {
            res.writeHead(readErr?.statusCode || 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: readErr?.message || 'Failed to read request body' }));
            return;
        }
        const parsedBody = this.parseJsonLenient(body);

        try {
            await session.transport.handlePostMessage(req, res, parsedBody);
        } catch (err: any) {
            if (!res.headersSent) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: err?.message || String(err) }));
            }
        }
    }

    private async handleStreamableHttpGet(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        parsedUrl: url.UrlWithParsedQuery,
        scopedProjectId?: string
    ): Promise<void> {
        const sessionId = (req.headers['mcp-session-id'] as string) || (parsedUrl.query.sessionId as string);
        if (sessionId) {
            const session = this.streamableSessions.get(sessionId);
            if (!session) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Unknown or expired MCP session: ${sessionId}` }));
                return;
            }
            if (!this.scopesMatch(session.scopedProjectId, scopedProjectId)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'MCP session scope mismatch' }));
                return;
            }
            session.lastActive = Date.now();
            await session.transport.handleRequest(req, res);
            return;
        }

        res.writeHead(405, { 'Allow': 'POST, DELETE, OPTIONS', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'GET on /mcp requires a valid Mcp-Session-Id from POST initialize' }));
    }

    private async handleStreamableHttpDelete(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        parsedUrl: url.UrlWithParsedQuery,
        scopedProjectId?: string
    ): Promise<void> {
        const sessionId = (req.headers['mcp-session-id'] as string) || (parsedUrl.query.sessionId as string);
        if (sessionId && this.streamableSessions.has(sessionId)) {
            const session = this.streamableSessions.get(sessionId)!;
            if (!this.scopesMatch(session.scopedProjectId, scopedProjectId)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Cannot delete an MCP session belonging to a different project scope' }));
                return;
            }
            try { await session.transport.close(); } catch {}
            this.streamableSessions.delete(sessionId);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, message: `Session ${sessionId} closed` }));
            return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Session not found' }));
    }

    private async handleMCPRequest(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        parsedUrl: url.UrlWithParsedQuery,
        scopedProjectId?: string
    ): Promise<void> {
        let body: string;
        try {
            body = await this.readRequestBody(req);
        } catch (readErr: any) {
            res.writeHead(readErr?.statusCode || 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: readErr?.message || 'Failed to read request body' }));
            return;
        }

        const parsedMessage = this.parseJsonLenient(body);
        const sessionId = (req.headers['mcp-session-id'] as string) || (parsedUrl.query.sessionId as string);

        // 1. Caller supplied a session ID -> must match an existing session AND its exact scope (404/403 per MCP spec)
        if (sessionId) {
            const session = this.streamableSessions.get(sessionId);
            if (!session) {
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: parsedMessage?.id ?? null,
                    error: { code: -32001, message: `Session not found or expired: ${sessionId}` }
                }));
                return;
            }
            if (!this.scopesMatch(session.scopedProjectId, scopedProjectId)) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: parsedMessage?.id ?? null,
                    error: { code: -32002, message: 'MCP session project scope mismatch' }
                }));
                return;
            }
            session.lastActive = Date.now();
            try {
                await session.transport.handleRequest(req, res, parsedMessage);
            } catch (err: any) {
                this.log('WARN', `Streamable session ${sessionId} error: ${err?.message}`);
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        jsonrpc: '2.0',
                        id: parsedMessage?.id ?? null,
                        error: { code: -32603, message: err?.message || 'Session request error' }
                    }));
                }
            }
            return;
        }

        // 2. Initialize request -> create new Streamable HTTP session only once SDK confirms initialization
        const isInit = parsedMessage && (
            parsedMessage.method === 'initialize' ||
            (Array.isArray(parsedMessage) && parsedMessage.some((m: any) => m.method === 'initialize'))
        );

        if (isInit) {
            let initializedId: string | null = null;
            try {
                const newSessionId = crypto.randomUUID();
                const server = this.createMcpServerInstance(scopedProjectId);
                const transport = new StreamableHTTPServerTransport({
                    sessionIdGenerator: () => newSessionId,
                    enableJsonResponse: true,
                    onsessioninitialized: (sid: string) => {
                        initializedId = sid;
                        this.streamableSessions.set(sid, {
                            transport,
                            server,
                            scopedProjectId,
                            lastActive: Date.now()
                        });
                    }
                });

                transport.onclose = () => {
                    if (initializedId) {
                        this.streamableSessions.delete(initializedId);
                    }
                };

                await server.connect(transport);
                await transport.handleRequest(req, res, parsedMessage);
                return;
            } catch (initErr: any) {
                if (initializedId) {
                    this.streamableSessions.delete(initializedId);
                }
                if (res.headersSent) {
                    return;
                }
                this.log('WARN', `Streamable init fallback to direct JSON-RPC: ${initErr?.message}`);
            }
        }

        // 3. Stateless direct JSON-RPC 2.0 fallback (Cursor, CLI, panel test modal)
        try {
            if (!parsedMessage) {
                throw new Error('Empty or invalid JSON request body');
            }
            const queryTarget = typeof parsedUrl.query.projectId === 'string'
                ? parsedUrl.query.projectId
                : undefined;
            const headerTarget = this.extractHeaderTarget(req.headers);

            const response = await this.handleDirectJsonRpc(parsedMessage, {
                scopedProjectId,
                headerTarget,
                queryTarget,
                headers: req.headers
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(response));
        } catch (error: any) {
            if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    jsonrpc: '2.0',
                    id: parsedMessage?.id ?? null,
                    error: {
                        code: -32700,
                        message: `Parse error: ${error?.message || error}`
                    }
                }));
            }
        }
    }

    private async handleDirectJsonRpc(
        message: any,
        ctx: {
            scopedProjectId?: string;
            headerTarget?: string;
            queryTarget?: string;
            headers?: Record<string, string | string[] | undefined>;
        }
    ): Promise<any> {
        const { id, method, params } = message;
        try {
            let result: any;
            switch (method) {
                case 'tools/list':
                    result = { tools: this.router.getAggregatedTools(ctx.scopedProjectId) };
                    break;
                case 'tools/call': {
                    const { name, arguments: args } = params || {};
                    const toolResult = await this.dispatchToolCall(name, args, ctx);
                    result = this.formatMcpToolContent(toolResult);
                    break;
                }
                case 'ping':
                    result = {};
                    break;
                case 'initialize':
                    result = {
                        protocolVersion: '2024-11-05',
                        capabilities: {
                            tools: { listChanged: true },
                            resources: { subscribe: true, listChanged: true, templates: true }
                        },
                        serverInfo: {
                            name: `${EXTENSION_NAME}-hub-${this.opts.engineFamily}`,
                            version: this.opts.version
                        }
                    };
                    break;
                default:
                    throw new Error(`Unknown method: ${method}`);
            }
            return { jsonrpc: '2.0', id, result };
        } catch (error: any) {
            return {
                jsonrpc: '2.0',
                id,
                error: {
                    code: -32603,
                    message: error?.message || String(error)
                }
            };
        }
    }

    private async handleSimpleAPIRequest(
        req: http.IncomingMessage,
        res: http.ServerResponse,
        pathname: string,
        parsedUrl: url.UrlWithParsedQuery
    ): Promise<void> {
        let body: string;
        try {
            body = await this.readRequestBody(req);
        } catch (readErr: any) {
            res.writeHead(readErr?.statusCode || 400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: readErr?.message || 'Failed to read request body' }));
            return;
        }

        const pathParts = pathname.split('/').filter(Boolean);

        // Support both /api/{category}/{tool} and /api/p/{projectId}/{category}/{tool}
        let scopedProjectId: string | undefined;
        let category: string;
        let toolName: string;

        if (pathParts.length >= 5 && pathParts[1] === 'p') {
            const decoded = this.safeDecodeUriComponent(pathParts[2]);
            if (decoded === null) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Malformed percent-encoding in /api/p/{projectId}' }));
                return;
            }
            scopedProjectId = decoded;
            category = pathParts[3];
            toolName = pathParts[4];
        } else if (pathParts.length >= 3) {
            category = pathParts[1];
            toolName = pathParts[2];
        } else {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Invalid API path. Use /api/{category}/{tool_name} or /api/p/{projectId}/{category}/{tool_name}' }));
            return;
        }

        let params: any = {};
        if (body && body.trim()) {
            params = this.parseJsonLenient(body);
            if (params === null) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON in request body' }));
                return;
            }
        }

        const fullToolName = `${category}_${toolName}`;
        const queryTarget = typeof parsedUrl.query.projectId === 'string' ? parsedUrl.query.projectId : undefined;
        const headerTarget = this.extractHeaderTarget(req.headers);

        const result = await this.dispatchToolCall(fullToolName, params, {
            scopedProjectId,
            headerTarget,
            queryTarget,
            headers: req.headers
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: result?.success !== false,
            tool: fullToolName,
            result
        }));
    }

    /**
     * Collect raw Buffer chunks with size cap and decode UTF-8 once to prevent
     * corrupting multi-byte UTF-8 sequences (Vietnamese/Chinese) split across TCP frames.
     */
    private readRequestBody(req: http.IncomingMessage): Promise<string> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let settled = false;

            req.on('data', (chunk: Buffer | string) => {
                if (settled) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
                totalBytes += buf.length;
                if (totalBytes > MAX_HTTP_BODY_BYTES) {
                    settled = true;
                    const err: any = new Error(`Request body exceeded ${MAX_HTTP_BODY_BYTES} bytes`);
                    err.statusCode = 413;
                    req.resume();
                    reject(err);
                    return;
                }
                chunks.push(buf);
            });

            req.on('end', () => {
                if (settled) return;
                settled = true;
                resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
            });

            req.on('error', (err) => {
                if (settled) return;
                settled = true;
                reject(err);
            });
        });
    }

    private parseJsonLenient(raw: string): any {
        if (!raw || !raw.trim()) return null;
        try {
            return JSON.parse(raw);
        } catch {
            try {
                return JSON.parse(fixCommonJsonIssues(raw));
            } catch {
                return null;
            }
        }
    }

    private cleanupStaleSessions(): void {
        const now = Date.now();
        const MAX_IDLE_MS = 30 * 60 * 1000;
        for (const [id, session] of this.streamableSessions.entries()) {
            if (now - session.lastActive > MAX_IDLE_MS) {
                try { session.transport.close(); } catch {}
                this.streamableSessions.delete(id);
            }
        }
        for (const [id, session] of this.sseSessions.entries()) {
            if (now - session.lastActive > MAX_IDLE_MS) {
                try { session.transport.close(); } catch {}
                this.sseSessions.delete(id);
            }
        }
    }

    private refreshIdleShutdownTimer(): void {
        if (this.idleShutdownTimer) {
            clearTimeout(this.idleShutdownTimer);
            this.idleShutdownTimer = null;
        }
        if (this.opts.idleShutdownMs <= 0) return;
        if (this.router.getEditorCount() > 0) return;

        this.idleShutdownTimer = setTimeout(() => {
            if (this.router.getEditorCount() === 0 && this.router.getInFlightRpcCount() === 0) {
                this.log('INFO', `No editors connected for ${this.opts.idleShutdownMs}ms; exiting cleanly.`);
                this.shutdown('Idle auto-shutdown');
            } else {
                this.refreshIdleShutdownTimer();
            }
        }, this.opts.idleShutdownMs);
    }

    private writeRegistryFile(): void {
        const info: HubRegistryInfo & { controlToken?: string } = {
            protocolVersion: HUB_PROTOCOL_VERSION,
            engineFamily: this.opts.engineFamily,
            hubPid: process.pid,
            port: this.opts.port,
            pipePath: this.opts.pipePath,
            version: this.opts.version,
            entryPath: __filename,
            startedAt: this.startedAt,
            updatedAt: Date.now(),
            connectedEditors: this.router.getRoster(),
            controlToken: this.controlToken
        };
        try {
            fs.mkdirSync(path.dirname(this.opts.registryPath), { recursive: true });
            const tmp = `${this.opts.registryPath}.${process.pid}.tmp`;
            fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmp, this.opts.registryPath);
        } catch (err: any) {
            this.log('WARN', `Failed to write registry file: ${err?.message}`);
        }
    }

    private removeRegistryFile(): void {
        try {
            if (fs.existsSync(this.opts.registryPath)) {
                const raw = JSON.parse(fs.readFileSync(this.opts.registryPath, 'utf8'));
                if (raw.hubPid === process.pid) {
                    fs.unlinkSync(this.opts.registryPath);
                }
            }
        } catch {}
    }

    public shutdown(reason: string): void {
        if (this.isShuttingDown) return;
        this.isShuttingDown = true;
        this.log('INFO', `Shutting down HubDaemon: ${reason}`);

        if (this.sessionCleanupTimer) clearInterval(this.sessionCleanupTimer);
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        if (this.idleShutdownTimer) clearTimeout(this.idleShutdownTimer);

        this.router.closeAll(reason);

        for (const session of this.streamableSessions.values()) {
            try { session.transport.close(); } catch {}
        }
        this.streamableSessions.clear();

        for (const session of this.sseSessions.values()) {
            try { session.transport.close(); } catch {}
        }
        this.sseSessions.clear();

        if (this.httpServer) {
            try { this.httpServer.close(); } catch {}
            this.httpServer = null;
        }
        if (this.pipeServer) {
            try { this.pipeServer.close(); } catch {}
            this.pipeServer = null;
        }
        if (process.platform !== 'win32') {
            try { if (fs.existsSync(this.opts.pipePath)) fs.unlinkSync(this.opts.pipePath); } catch {}
        }

        this.removeRegistryFile();
        setTimeout(() => process.exit(0), 50).unref();
    }
}

function readPackageVersion(): string {
    const candidates = [
        path.join(__dirname, '../../package.json'),
        path.join(__dirname, '../../../package.json')
    ];
    for (const p of candidates) {
        try {
            if (fs.existsSync(p)) {
                const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (pkg.version) return pkg.version;
            }
        } catch {}
    }
    return '1.9.0';
}

function parseCliOptions(): HubDaemonOptions {
    const argv = process.argv.slice(2);
    const argMap: Record<string, string> = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--') && i + 1 < argv.length) {
            argMap[argv[i].slice(2)] = argv[i + 1];
            i++;
        }
    }

    const familyRaw = argMap.family || process.env.PTS_MCP_HUB_FAMILY || '3x';
    const engineFamily: EngineFamily = familyRaw === '2x' ? '2x' : '3x';
    const port = Number(argMap.port || process.env.PTS_MCP_HUB_PORT || DEFAULT_HUB_PORTS[engineFamily]);
    const idleRaw = argMap['idle-ms'] ?? process.env.PTS_MCP_HUB_IDLE_MS;
    const idleShutdownMs = idleRaw !== undefined ? Number(idleRaw) : DEFAULT_IDLE_SHUTDOWN_MS;
    const pipePath = argMap.pipe || getHubPipePath(engineFamily, port);
    const registryPath = argMap.registry || getHubRegistryPath(engineFamily, port);
    const logPath = argMap.log || getHubLogPath(engineFamily, port);
    const version = argMap.version || readPackageVersion();

    try { fs.mkdirSync(getHubDataDir(), { recursive: true }); } catch {}

    return {
        engineFamily,
        port,
        pipePath,
        idleShutdownMs: Number.isFinite(idleShutdownMs) ? idleShutdownMs : DEFAULT_IDLE_SHUTDOWN_MS,
        version,
        registryPath,
        logPath
    };
}

// Standalone daemon entrypoint
if (require.main === module) {
    const opts = parseCliOptions();
    const daemon = new HubDaemon(opts);

    process.on('SIGINT', () => daemon.shutdown('SIGINT'));
    process.on('SIGTERM', () => daemon.shutdown('SIGTERM'));
    process.on('uncaughtException', (err) => {
        try {
            fs.appendFileSync(
                opts.logPath,
                `[${new Date().toISOString()}] [ERROR] Uncaught exception: ${err?.stack || err}\n`
            );
        } catch {}
    });

    daemon.start().catch((err: any) => {
        if (err && err.code === 'HUB_ALREADY_RUNNING') {
            process.exit(EXIT_ALREADY_RUNNING);
        }
        const exitCode = err && err.code === 'HTTP_PORT_CONFLICT' ? EXIT_HTTP_PORT_CONFLICT : EXIT_FATAL;
        try {
            fs.appendFileSync(
                opts.logPath,
                `[${new Date().toISOString()}] [ERROR] Fatal HubDaemon start error (${err?.code || 'ERR'}): ${err?.stack || err}\n`
            );
        } catch {}
        process.exit(exitCode);
    });
}
