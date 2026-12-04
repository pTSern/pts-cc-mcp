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
    getHubBuildId,
    getHubDataDir,
    getHubLogPath,
    getHubPipePath,
    getHubRegistryPath,
    HUB_PROTOCOL_VERSION,
    HUB_TOKEN_HEADER,
    HubRegistryInfo,
    HubToEditorMessage
} from './protocol';
import { NdjsonConnection } from './ndjson-socket';
import { HubRouter } from './hub-router';

interface StreamableSession {
    transport: StreamableHTTPServerTransport;
    server: McpServer;
    scopedProjectId?: string;
    /** Number of GET /mcp server→client streams currently open for this session. */
    openStreams: number;
    lastActive: number;
}

interface SseSession {
    transport: SSEServerTransport;
    server: McpServer;
    scopedProjectId?: string;
    /** The GET /sse response: the session's server→client stream. */
    res: http.ServerResponse;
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
// A session without an open server→client stream cannot be told apart from an abandoned one:
// keep it long enough for a client that only POSTs once in a while (a work day), then reap it.
const STREAMLESS_SESSION_MAX_IDLE_MS = 12 * 60 * 60 * 1000;
// Memory bound for clients that initialize a session per call and never DELETE it: an idle session
// holds ~30 KB and is now kept for hours, so beyond this count the least recently used ones go first.
const MAX_STREAMLESS_SESSIONS = 500;
// Coalesce bursts of roster changes (several editors (re)connecting at once) into one notification
const TOOL_LIST_CHANGED_DEBOUNCE_MS = 100;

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
    // Every open editor pipe connection, registered or not yet
    private editorConns: Set<NdjsonConnection<EditorToHubMessage, HubToEditorMessage>> = new Set();
    // HTTP requests whose response has not completed yet
    private activeHttpRequests: number = 0;
    private sessionCleanupTimer: NodeJS.Timeout | null = null;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private idleShutdownTimer: NodeJS.Timeout | null = null;
    private toolListChangedTimer: NodeJS.Timeout | null = null;
    private startedAt: number = Date.now();
    private isShuttingDown: boolean = false;
    private controlToken: string = crypto.randomBytes(24).toString('hex');
    // Fingerprint of the hub code this process loaded (compared with what registering editors ship)
    private buildId: string = getHubBuildId();

    constructor(opts: HubDaemonOptions) {
        this.opts = opts;
        this.router = new HubRouter(opts.engineFamily, opts.port, opts.version, this.buildId);
        // Fired when an editor registers, disconnects, or pushes a new tool list
        this.router.onRosterChanged(() => {
            this.writeRegistryFile();
            this.refreshIdleShutdownTimer();
            this.scheduleToolListChanged();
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
        this.log('INFO', `Starting HubDaemon v${this.opts.version} build=${this.buildId || 'unknown'} port=${this.opts.port} pipe=${this.opts.pipePath} idleMs=${this.opts.idleShutdownMs}`);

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
        this.editorConns.add(conn);

        conn.onMessage((msg) => {
            if (!msg || typeof msg !== 'object') return;
            switch (msg.type) {
                case 'register': {
                    const ed = this.router.registerEditor(conn, msg);
                    registeredKey = ed.key;
                    this.log('INFO', `Registered editor '${ed.assignedProjectId}' (${ed.projectPath}, pid=${ed.pid}, tools=${ed.tools.length})`);
                    if (ed.versionWarning) {
                        this.log('WARN', ed.versionWarning);
                    }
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
                case 'hub_shutdown_if_idle': {
                    // Decision and shutdown happen in this one synchronous step: nothing (a new client
                    // session, another editor) can slip in between "nobody else uses me" and the exit.
                    const refusal = this.getShutdownIfIdleRefusal(registeredKey, conn);
                    if (refusal) {
                        this.log('INFO', `Refused to make way for editor '${registeredKey || 'unregistered'}': ${refusal}`);
                        conn.send({ type: 'hub_shutdown_result', accepted: false, reason: refusal });
                    } else {
                        this.log('INFO', `Making way for editor '${registeredKey}': ${msg.reason || 'stale Hub replacement'}`);
                        conn.send({ type: 'hub_shutdown_result', accepted: true });
                        this.shutdown(`Replaced by editor '${registeredKey}'`);
                    }
                    break;
                }
            }
        });

        conn.onClose(() => {
            this.editorConns.delete(conn);
            if (registeredKey) {
                this.log('INFO', `Editor disconnected: '${registeredKey}'`);
                this.router.unregisterEditor(registeredKey, conn);
            }
        });

        conn.onError((err) => {
            this.log('WARN', `Editor socket error (${registeredKey || 'unregistered'}): ${err.message}`);
        });
    }

    /**
     * Why this Hub may NOT exit to be replaced by the asking editor, or null when it may:
     * the editor's code differs from this Hub's and nobody else is using the Hub right now
     * (no other editor, connected or connecting; no MCP client session; nothing in flight).
     */
    private getShutdownIfIdleRefusal(
        editorKey: string | null,
        conn: NdjsonConnection<EditorToHubMessage, HubToEditorMessage>
    ): string | null {
        if (this.isShuttingDown) return 'Hub is already shutting down';
        const editor = editorKey ? this.router.getEditor(editorKey) : undefined;
        if (!editor || editor.conn !== conn) return 'requester is not a registered editor';
        if (!editor.versionWarning) return 'Hub already runs the same code as this editor';

        const otherEditors = this.router.getEditorCount() - 1;
        if (otherEditors > 0) return `${otherEditors} other editor(s) connected`;
        if (this.editorConns.size > 1) return 'another editor is connecting';

        const sessions = this.getClientSessionCount();
        if (sessions > 0) return `${sessions} MCP client session(s) open`;
        const rpcs = this.router.getInFlightRpcCount();
        if (rpcs > 0) return `${rpcs} tool call(s) in progress`;
        if (this.activeHttpRequests > 0) return `${this.activeHttpRequests} HTTP request(s) in progress`;
        return null;
    }

    private async startHttpServer(): Promise<void> {
        this.httpServer = http.createServer((req, res) => {
            this.activeHttpRequests++;
            res.once('close', () => {
                this.activeHttpRequests = Math.max(0, this.activeHttpRequests - 1);
            });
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
     * Constant-time check of the X-Hub-Token header against this Hub's control token
     * (published only in the 0600 registry file, so only local processes of this user know it).
     */
    private isValidControlToken(headerValue: string | string[] | undefined): boolean {
        const provided = Array.isArray(headerValue) ? headerValue[0] : headerValue;
        if (typeof provided !== 'string' || !provided) return false;
        const a = Buffer.from(provided, 'utf8');
        const b = Buffer.from(this.controlToken, 'utf8');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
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

    /**
     * Build the MCP `content` array of a tool result.
     * A screenshot travels once, as an image part: its base64 payload is removed from the JSON
     * text part (the other `__image` fields such as mimeType/width/height stay). The text part
     * is compact JSON: indentation only costs tokens on the client side.
     */
    private formatMcpToolContent(toolResult: any): { content: any[] } {
        const content: any[] = [];
        let textPayload: any = toolResult;

        const topLevelImg = toolResult && toolResult.__image;
        const img = topLevelImg || (toolResult && toolResult.data && toolResult.data.__image);
        if (img && img.data) {
            content.push({
                type: 'image',
                data: img.data,
                mimeType: img.mimeType || 'image/png'
            });
            // Shallow copies only: the editor's result object is left untouched
            const { data: _base64, ...imageMeta } = img;
            textPayload = topLevelImg
                ? { ...toolResult, __image: imageMeta }
                : { ...toolResult, data: { ...toolResult.data, __image: imageMeta } };
        }

        content.push({
            type: 'text' as const,
            text: typeof textPayload === 'string' ? textPayload : (JSON.stringify(textPayload) ?? 'null')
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
        // A request that still arrives on a kept-alive connection while the Hub is exiting must not
        // open a session that dies a moment later: tell the client to come back instead.
        if (this.isShuttingDown) {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Connection': 'close', 'Retry-After': '1' });
            res.end(JSON.stringify({
                error: 'Hub is shutting down; retry in a moment',
                mode: 'hub',
                engineFamily: this.opts.engineFamily,
                shuttingDown: true
            }));
            return;
        }

        const hostHeader = req.headers['host'];
        if (!this.isAllowedHostHeader(hostHeader)) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Forbidden Host header (DNS rebinding protection)' }));
            return;
        }

        // An Origin header means the request was issued by a web page (browser tab, webview, Electron
        // renderer). This server exposes code-execution tools, so no origin is trusted by its value
        // ('null', file://, localhost, ... can all be produced by hostile content): a page must prove it
        // can read this user's Hub registry file by sending the control token. Clients that send no
        // Origin (MCP clients, curl, Node) are not browsers and are unaffected.
        const originHeader = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
        const hasOrigin = originHeader !== undefined;
        // A CORS preflight never carries custom headers: it is answered so that the page can then
        // send the real request with the token, and it changes no state.
        const isPreflight = req.method === 'OPTIONS';

        if (hasOrigin && !isPreflight && !this.isValidControlToken(req.headers['x-hub-token'])) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                error: `Forbidden: requests carrying an Origin header ('${originHeader}') require a valid ${HUB_TOKEN_HEADER} header`
            }));
            return;
        }

        // Reflect the caller's origin (never wildcard '*'): preflight, or request authenticated above
        if (originHeader) {
            res.setHeader('Access-Control-Allow-Origin', originHeader);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        res.setHeader(
            'Access-Control-Allow-Headers',
            'Content-Type, Authorization, Accept, X-Requested-With, Mcp-Session-Id, mcp-session-id, Mcp-Protocol-Version, mcp-protocol-version, Last-Event-ID, X-Cocos-Project-Id, X-Cocos-Target, X-Hub-Token'
        );
        res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, mcp-session-id');

        if (isPreflight) {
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
                openStreamableStreams: Array.from(this.streamableSessions.values()).filter(s => s.openStreams > 0).length,
                connectedEditorCount: roster.length,
                connectedEditors: roster,
                version: this.opts.version,
                buildId: this.buildId,
                // e.g. "Hub (PID 1) runs vX, editor 'p' has vY: restart the hub to load the new code."
                warnings: this.router.getVersionWarnings()
            }));
            return;
        }

        // Hot-reloading tool modules changes editor state: POST only, never over GET
        // (a GET can be fired by any <img>/link without an Origin header or a preflight).
        if (pathname === '/reload' || pathname === '/api/reload') {
            if (req.method !== 'POST') {
                res.writeHead(405, { 'Allow': 'POST, OPTIONS', 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: `Method Not Allowed. Use POST for ${pathname} endpoint` }));
                return;
            }
            const target = (parsedUrl.query.projectId as string) || this.extractHeaderTarget(req.headers);
            const result = await this.router.executeEditorListTool({ action: 'reload', projectId: target });
            res.writeHead(result.success ? 200 : 500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(result));
            return;
        }

        if (pathname === '/hub/shutdown' && req.method === 'POST') {
            // Always token-protected, with or without an Origin header
            if (!this.isValidControlToken(req.headers['x-hub-token'])) {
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
                res,
                lastActive: Date.now()
            });
            // A live client session keeps the Hub up even with no editor connected
            this.refreshIdleShutdownTimer();

            transport.onclose = () => {
                this.sseSessions.delete(sessionId);
                this.refreshIdleShutdownTimer();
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
            // Track the server→client stream: while it is open the session is in use (never reaped)
            // and it receives notifications such as tools/list_changed.
            session.openStreams++;
            let released = false;
            const release = () => {
                if (released) return;
                released = true;
                session.openStreams = Math.max(0, session.openStreams - 1);
                session.lastActive = Date.now();
            };
            res.once('close', release);
            try {
                await session.transport.handleRequest(req, res);
            } catch (err) {
                release();
                throw err;
            }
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
            this.refreshIdleShutdownTimer();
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
                            openStreams: 0,
                            lastActive: Date.now()
                        });
                        this.evictExcessStreamlessSessions();
                        // A live client session keeps the Hub up even with no editor connected
                        this.refreshIdleShutdownTimer();
                    }
                });

                transport.onclose = () => {
                    if (initializedId) {
                        this.streamableSessions.delete(initializedId);
                        this.refreshIdleShutdownTimer();
                    }
                };

                await server.connect(transport);
                await transport.handleRequest(req, res, parsedMessage);
                return;
            } catch (initErr: any) {
                if (initializedId) {
                    this.streamableSessions.delete(initializedId);
                    this.refreshIdleShutdownTimer();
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

    /**
     * Reap abandoned client sessions.
     * - A session whose server→client stream is open is in use, however long it has been silent
     *   (an agent may think for an hour between two tool calls): never dropped here.
     * - A session without a stream is dropped after STREAMLESS_SESSION_MAX_IDLE_MS without a request.
     */
    private cleanupStaleSessions(): void {
        const now = Date.now();
        for (const [id, session] of Array.from(this.streamableSessions.entries())) {
            if (session.openStreams > 0) continue;
            if (now - session.lastActive > STREAMLESS_SESSION_MAX_IDLE_MS) {
                this.streamableSessions.delete(id);
                Promise.resolve().then(() => session.transport.close()).catch(() => {});
            }
        }
        for (const [id, session] of Array.from(this.sseSessions.entries())) {
            // An SSE session IS its stream; transport.onclose removes it when the client goes away.
            // Only entries whose response is already gone (missed close event) are left to reap.
            if (!session.res.destroyed && !session.res.writableEnded) continue;
            this.sseSessions.delete(id);
            Promise.resolve().then(() => session.transport.close()).catch(() => {});
        }
        this.refreshIdleShutdownTimer();
    }

    /**
     * Keep at most MAX_STREAMLESS_SESSIONS sessions that have no open stream, dropping the least
     * recently used first. Sessions with an open stream are never touched.
     */
    private evictExcessStreamlessSessions(): void {
        const streamless = Array.from(this.streamableSessions.entries()).filter(([, s]) => s.openStreams <= 0);
        const excess = streamless.length - MAX_STREAMLESS_SESSIONS;
        if (excess <= 0) return;
        streamless.sort((a, b) => a[1].lastActive - b[1].lastActive);
        for (const [id, session] of streamless.slice(0, excess)) {
            this.streamableSessions.delete(id);
            Promise.resolve().then(() => session.transport.close()).catch(() => {});
        }
        this.log('WARN', `Dropped ${excess} least recently used MCP session(s) without a stream (limit ${MAX_STREAMLESS_SESSIONS}).`);
    }

    private getClientSessionCount(): number {
        return this.streamableSessions.size + this.sseSessions.size;
    }

    /**
     * (Re)arm the idle auto-shutdown. The Hub only exits after `idleShutdownMs` with no editor
     * AND no MCP client session: a client must keep getting a clear "no editor connected" answer
     * (not a refused connection) while its editor is closed or restarting.
     * Call whenever the editor roster or the set of client sessions changes.
     */
    private refreshIdleShutdownTimer(): void {
        if (this.idleShutdownTimer) {
            clearTimeout(this.idleShutdownTimer);
            this.idleShutdownTimer = null;
        }
        if (this.isShuttingDown) return;
        if (this.opts.idleShutdownMs <= 0) return;
        if (this.router.getEditorCount() > 0) return;
        if (this.getClientSessionCount() > 0) return;

        this.idleShutdownTimer = setTimeout(() => {
            this.idleShutdownTimer = null;
            if (
                this.router.getEditorCount() === 0 &&
                this.getClientSessionCount() === 0 &&
                this.router.getInFlightRpcCount() === 0
            ) {
                this.log('INFO', `No editors and no MCP client sessions for ${this.opts.idleShutdownMs}ms; exiting cleanly.`);
                this.shutdown('Idle auto-shutdown');
            } else {
                this.refreshIdleShutdownTimer();
            }
        }, this.opts.idleShutdownMs);
    }

    /**
     * Announce `notifications/tools/list_changed` (declared in the server capabilities) shortly
     * after the aggregated tool list may have changed.
     */
    private scheduleToolListChanged(): void {
        if (this.toolListChangedTimer || this.isShuttingDown) return;
        this.toolListChangedTimer = setTimeout(() => {
            this.toolListChangedTimer = null;
            this.broadcastToolListChanged();
        }, TOOL_LIST_CHANGED_DEBOUNCE_MS);
    }

    /**
     * Send the notification to every initialized session that has a server→client stream:
     * legacy SSE sessions (the GET /sse response) and streamable-HTTP sessions with an open GET /mcp
     * stream. It goes through each session's own MCP server, so the transport frames it.
     */
    private broadcastToolListChanged(): void {
        const notify = (server: McpServer, label: string) => {
            // Never notify before the client's `initialize` request (MCP lifecycle)
            if (!server.server.getClientCapabilities()) return;
            server.server.sendToolListChanged().catch((err: any) => {
                this.log('WARN', `tools/list_changed not delivered to ${label}: ${err?.message || err}`);
            });
        };

        for (const [id, session] of this.streamableSessions.entries()) {
            if (session.openStreams > 0) notify(session.server, `streamable session ${id}`);
        }
        for (const [id, session] of this.sseSessions.entries()) {
            if (!session.res.destroyed && !session.res.writableEnded) notify(session.server, `SSE session ${id}`);
        }
    }

    private writeRegistryFile(): void {
        const info: HubRegistryInfo = {
            protocolVersion: HUB_PROTOCOL_VERSION,
            engineFamily: this.opts.engineFamily,
            hubPid: process.pid,
            port: this.opts.port,
            pipePath: this.opts.pipePath,
            version: this.opts.version,
            buildId: this.buildId,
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
        if (this.toolListChangedTimer) clearTimeout(this.toolListChangedTimer);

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
