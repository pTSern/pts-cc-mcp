import * as net from 'net';
import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { ToolDefinition } from '../types';
import {
    ConnectedEditorSummary,
    DEFAULT_HUB_PORTS,
    describeHubVersionMismatch,
    EditorToHubMessage,
    EngineFamily,
    formatDisplayPath,
    getHubBuildId,
    getHubDataDir,
    getHubLockPath,
    getHubPipePath,
    getHubRegistryPath,
    HUB_FEATURE_SHUTDOWN_IF_IDLE,
    HUB_PROTOCOL_VERSION,
    HUB_TOKEN_HEADER,
    HubRegisteredMessage,
    HubRpcRequestMessage,
    HubShutdownResultMessage,
    HubToEditorMessage,
    sanitizeProjectId
} from './protocol';
import { NdjsonConnection } from './ndjson-socket';

export interface EditorRpcDelegate {
    getTools(): ToolDefinition[];
    executeToolCall(name: string, args: any, headers?: Record<string, string | string[] | undefined>): Promise<any>;
    readResource(params: any): Promise<any>;
    reloadTools(): Promise<{ toolCount: number }>;
    getActiveScene(): Promise<string | undefined>;
}

export interface EditorHubClientConfig {
    engineFamily: EngineFamily;
    port: number;
    requestedProjectId?: string;
    projectPath: string;
    projectUuid: string;
    engineVersion: string;
    extensionVersion: string;
    daemonEntryPath?: string;
    nodeExecPath?: string;
    idleShutdownMs?: number;
    enableDebugLog?: boolean;
}

export interface EditorHubState {
    connected: boolean;
    connecting: boolean;
    hubRunning: boolean;
    hubPid: number;
    hubPort: number;
    hubVersion: string;
    /** Set when the running Hub was started from other code than this editor's extension (restart the Hub). */
    hubVersionWarning: string | null;
    /** With a warning above: why that Hub was not replaced automatically. */
    hubReplaceRefusal: string | null;
    assignedProjectId: string;
    requestedProjectId: string;
    projectPath: string;
    baseUrl: string;
    scopedUrl: string;
    roster: ConnectedEditorSummary[];
    lastError: string | null;
}

const SPAWN_LOCK_STALE_MS = 8_000;
const CONNECT_TIMEOUT_MS = 6_000;
const CONNECT_RETRY_INTERVAL_MS = 120;
const MAX_CONSECUTIVE_SPAWN_FAILURES = 4;
// Stale Hub replacement: how long to wait for the Hub's answer, for its process to exit,
// and for a spawn lock left by an earlier start to be released
const SHUTDOWN_REPLY_TIMEOUT_MS = 3_000;
const HUB_EXIT_TIMEOUT_MS = 3_000;
const SPAWN_LOCK_WAIT_MS = 2_000;

export class EditorHubClient {
    private config: EditorHubClientConfig;
    private delegate: EditorRpcDelegate;
    private conn: NdjsonConnection<HubToEditorMessage, EditorToHubMessage> | null = null;
    private desiredConnected: boolean = false;
    private connectGeneration: number = 0;
    private connectingPromise: Promise<void> | null = null;
    private connectingPromiseGen: number = -1;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempt: number = 0;
    private consecutiveSpawnFailures: number = 0;
    private cachedControlToken: string = '';
    private cachedControlTokenHubPid: number = 0;
    // Abilities advertised by the Hub this editor is registered with
    private hubFeatures: string[] = [];
    // A stale Hub is replaced at most once per editor start (= per instance): no restart loop
    private staleHubReplaced: boolean = false;
    private replacingHub: boolean = false;
    private pendingShutdownReply: ((msg: HubShutdownResultMessage) => void) | null = null;

    private state: EditorHubState;

    constructor(config: EditorHubClientConfig, delegate: EditorRpcDelegate) {
        this.config = {
            ...config,
            port: config.port || DEFAULT_HUB_PORTS[config.engineFamily],
            projectPath: formatDisplayPath(config.projectPath)
        };
        this.delegate = delegate;

        const slug = sanitizeProjectId(this.config.requestedProjectId, this.config.projectPath);
        this.state = {
            connected: false,
            connecting: false,
            hubRunning: false,
            hubPid: 0,
            hubPort: this.config.port,
            hubVersion: '',
            hubVersionWarning: null,
            hubReplaceRefusal: null,
            assignedProjectId: slug,
            requestedProjectId: slug,
            projectPath: this.config.projectPath,
            baseUrl: `http://127.0.0.1:${this.config.port}/mcp`,
            scopedUrl: `http://127.0.0.1:${this.config.port}/mcp/${encodeURIComponent(slug)}`,
            roster: [],
            lastError: null
        };
    }

    public getState(): EditorHubState {
        return {
            ...this.state,
            roster: [...this.state.roster]
        };
    }

    public async updateConfig(partial: Partial<EditorHubClientConfig>): Promise<void> {
        const prevPort = this.config.port;
        const prevSlug = (this.config.requestedProjectId || '').trim();
        const portChanged = partial.port !== undefined && partial.port !== prevPort;
        const nextReqId = partial.requestedProjectId !== undefined ? partial.requestedProjectId.trim() : prevSlug;
        const idChanged = partial.requestedProjectId !== undefined && nextReqId !== prevSlug;
        this.config = { ...this.config, ...partial };
        const slug = sanitizeProjectId(this.config.requestedProjectId, this.config.projectPath);
        this.state.requestedProjectId = slug;
        this.state.hubPort = this.config.port;
        this.state.baseUrl = `http://127.0.0.1:${this.config.port}/mcp`;
        if (!this.state.connected) {
            this.state.assignedProjectId = slug;
            this.state.scopedUrl = `http://127.0.0.1:${this.config.port}/mcp/${encodeURIComponent(slug)}`;
        }
        if ((portChanged || idChanged) && this.desiredConnected) {
            await this.reconnectNow();
        }
    }

    public async connect(): Promise<void> {
        this.desiredConnected = true;
        this.consecutiveSpawnFailures = 0;
        this.clearReconnectTimer();

        if (this.state.connected && this.conn && !this.conn.isClosed()) {
            return;
        }
        if (this.connectingPromise && this.connectingPromiseGen === this.connectGeneration) {
            return this.connectingPromise;
        }

        const gen = ++this.connectGeneration;
        this.state.connecting = true;
        this.state.lastError = null;
        const promise = this.performConnect(gen).finally(() => {
            if (this.connectingPromiseGen === gen) {
                this.state.connecting = false;
                this.connectingPromise = null;
            }
        });
        this.connectingPromiseGen = gen;
        this.connectingPromise = promise;
        return promise;
    }

    public disconnect(): void {
        this.desiredConnected = false;
        this.connectGeneration++;
        this.clearReconnectTimer();
        if (this.conn) {
            const old = this.conn;
            this.conn = null;
            old.close();
        }
        this.state.connected = false;
        this.state.connecting = false;
        this.state.hubVersionWarning = null;
        this.state.hubReplaceRefusal = null;
    }

    public async reconnectNow(): Promise<void> {
        const wasDesired = this.desiredConnected;
        this.disconnect();
        if (wasDesired) {
            await this.connect();
        }
    }

    public async restartHub(): Promise<void> {
        const wasDesired = this.desiredConnected;
        this.desiredConnected = false;
        this.connectGeneration++;
        this.clearReconnectTimer();

        if (this.conn && !this.conn.isClosed()) {
            this.conn.send({ type: 'hub_shutdown', reason: 'Manual restart requested from Editor panel' });
            this.conn.close();
            this.conn = null;
        } else {
            await this.httpPostShutdown().catch(() => {});
        }

        this.state.connected = false;
        this.state.hubRunning = false;
        await this.delay(350);

        if (wasDesired) {
            await this.connect();
        }
    }

    /**
     * Control token of the running Hub, read from its registry file ('' when unavailable).
     * The Hub requires it in the X-Hub-Token header for /hub/shutdown and for every HTTP request
     * that carries an Origin header, i.e. any fetch() issued by an editor panel (renderer).
     * The token never changes during the life of a Hub process, so it is cached per Hub PID.
     */
    public getHubControlToken(): string {
        const hubPid = this.state.connected ? this.state.hubPid : 0;
        if (hubPid && this.cachedControlToken && this.cachedControlTokenHubPid === hubPid) {
            return this.cachedControlToken;
        }
        try {
            const regPath = getHubRegistryPath(this.config.engineFamily, this.config.port);
            if (fs.existsSync(regPath)) {
                const info = JSON.parse(fs.readFileSync(regPath, 'utf8'));
                if (typeof info.controlToken === 'string' && info.controlToken) {
                    if (hubPid && info.hubPid === hubPid) {
                        this.cachedControlToken = info.controlToken;
                        this.cachedControlTokenHubPid = hubPid;
                    }
                    return info.controlToken;
                }
            }
        } catch {}
        return '';
    }

    /** Folder of the compiled hub code this editor would start a Hub from. */
    private getHubCodeDir(): string {
        return path.dirname(this.config.daemonEntryPath || path.join(__dirname, 'hub-daemon.js'));
    }

    /**
     * A detached Hub keeps running the code it was started with, even after this extension was
     * updated or rebuilt. Compare what the Hub reports with this editor's own extension.
     */
    private detectStaleHub(msg: HubRegisteredMessage, ownBuildId: string): string | null {
        const mismatch = describeHubVersionMismatch(
            { version: msg.hubVersion, buildId: msg.hubBuildId, pid: msg.hubPid },
            { version: this.config.extensionVersion, buildId: ownBuildId, label: msg.assignedProjectId }
        );
        if (mismatch) return mismatch;
        if (ownBuildId && !msg.hubBuildId) {
            // Hubs started from code older than the build-id handshake do not report one
            return `Hub (PID ${msg.hubPid}) runs v${msg.hubVersion} from an older build that reports no build id, editor '${msg.assignedProjectId}' has v${this.config.extensionVersion} (build ${ownBuildId}): restart the hub to load the new code.`;
        }
        return null;
    }

    public notifyToolsChanged(activeScene?: string): void {
        if (!this.state.connected || !this.conn || this.conn.isClosed()) return;
        const tools = this.delegate.getTools();
        this.conn.send({
            type: 'tools_updated',
            tools,
            capabilities: tools.map(t => t.name),
            activeScene
        });
    }

    private isStaleAttempt(gen: number): boolean {
        return !this.desiredConnected || gen !== this.connectGeneration;
    }

    private async performConnect(gen: number): Promise<void> {
        await this.connectAndRegister(gen);
        if (this.isStaleAttempt(gen) || !this.state.connected) return;

        // The Hub runs other code than this editor's extension: have it replaced, provided the Hub
        // itself confirms that nobody else is using it. Otherwise only the warning remains.
        if (this.state.hubVersionWarning) {
            const replaced = await this.replaceStaleHub(gen);
            if (this.isStaleAttempt(gen)) return;
            if (replaced) {
                await this.connectAndRegister(gen);
                if (this.isStaleAttempt(gen)) return;
                if (this.state.connected && this.state.hubVersionWarning) {
                    this.state.hubReplaceRefusal = 'a stale Hub was already replaced once since this editor started';
                }
            }
            if (!this.state.connected) {
                // The Hub went away meanwhile (not on this editor's request): normal retry
                this.scheduleReconnect();
                return;
            }
        }

        console.log(
            `[MCPHubClient] ✅ Connected to ${this.config.engineFamily} Hub (PID ${this.state.hubPid}, :${this.state.hubPort}) as '${this.state.assignedProjectId}' -> ${this.state.scopedUrl}`
        );
        if (this.state.hubVersionWarning) {
            const why = this.state.hubReplaceRefusal ? ` Not replaced automatically: ${this.state.hubReplaceRefusal}.` : '';
            console.warn(`[MCPHubClient] ⚠️ ${this.state.hubVersionWarning}${why}`);
        }
    }

    /**
     * Ask a stale Hub to exit so that the next connect starts one from this editor's own code.
     * Returns true only when the Hub agreed and is gone. The Hub takes the decision itself, in the
     * same step as its shutdown (see `hub_shutdown_if_idle`): it refuses while another editor, an
     * MCP client session or any request is using it, and then nothing is restarted.
     */
    private async replaceStaleHub(gen: number): Promise<boolean> {
        const conn = this.conn;
        const staleHubPid = this.state.hubPid;
        if (!conn || conn.isClosed()) return false;

        if (this.staleHubReplaced) {
            this.state.hubReplaceRefusal = 'a stale Hub was already replaced once since this editor started';
            return false;
        }
        if (!this.hubFeatures.includes(HUB_FEATURE_SHUTDOWN_IF_IDLE)) {
            // Such a Hub only knows the unconditional `hub_shutdown`, which would cut off its other users
            this.state.hubReplaceRefusal = 'this Hub is too old to check by itself that nobody else is using it';
            return false;
        }

        this.replacingHub = true;
        try {
            const reply = await this.requestHubShutdownIfIdle(conn);
            if (!reply.accepted) {
                this.state.hubReplaceRefusal = reply.reason;
                return false;
            }

            this.staleHubReplaced = true;
            console.log(`[MCPHubClient] ♻️ Stale Hub (PID ${staleHubPid}) made way; starting a Hub from this editor's code`);
            await this.waitForConnClosed(conn, HUB_EXIT_TIMEOUT_MS);
            await this.waitForHubExit(staleHubPid, HUB_EXIT_TIMEOUT_MS);
            await this.waitForSpawnLockClear(SPAWN_LOCK_WAIT_MS);
            return !this.isStaleAttempt(gen);
        } finally {
            this.replacingHub = false;
        }
    }

    private requestHubShutdownIfIdle(
        conn: NdjsonConnection<HubToEditorMessage, EditorToHubMessage>
    ): Promise<{ accepted: boolean; reason: string }> {
        return new Promise((resolve) => {
            let done = false;
            const finish = (accepted: boolean, reason: string) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                this.pendingShutdownReply = null;
                resolve({ accepted, reason });
            };
            const timer = setTimeout(() => finish(false, 'the Hub did not answer the request'), SHUTDOWN_REPLY_TIMEOUT_MS);
            this.pendingShutdownReply = (msg) => finish(msg.accepted === true, msg.reason || 'refused by the Hub');
            conn.onClose(() => finish(false, 'the Hub connection closed before it answered'));

            const sent = conn.send({
                type: 'hub_shutdown_if_idle',
                reason: `editor '${this.state.assignedProjectId}' has other hub code`
            });
            if (!sent) finish(false, 'could not write to the Hub pipe');
        });
    }

    private waitForConnClosed(
        conn: NdjsonConnection<HubToEditorMessage, EditorToHubMessage>,
        timeoutMs: number
    ): Promise<void> {
        return new Promise((resolve) => {
            const timer = setTimeout(() => conn.destroy(), timeoutMs);
            conn.onClose(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    /** Wait until the Hub process is gone: only then are its pipe name and port free again. */
    private async waitForHubExit(hubPid: number, timeoutMs: number): Promise<void> {
        if (!hubPid) {
            await this.delay(350);
            return;
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && this.isProcessAlive(hubPid)) {
            await this.delay(25);
        }
    }

    private isProcessAlive(pid: number): boolean {
        try {
            process.kill(pid, 0);
            return true;
        } catch (err: any) {
            return Boolean(err && err.code === 'EPERM');
        }
    }

    /**
     * A spawn lock younger than its release delay makes ensureHubSpawned() assume that somebody
     * else is starting a Hub. After a replacement it may just be left over from the Hub that exited.
     */
    private async waitForSpawnLockClear(timeoutMs: number): Promise<void> {
        const lockPath = getHubLockPath(this.config.engineFamily, this.config.port);
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && fs.existsSync(lockPath)) {
            await this.delay(50);
        }
    }

    /**
     * Connect to the Hub pipe (starting a Hub when none is running) and register this editor.
     * Returns without registering when the attempt was cancelled meanwhile.
     */
    private async connectAndRegister(gen: number): Promise<void> {
        const pipePath = getHubPipePath(this.config.engineFamily, this.config.port);

        // Fast path: Hub Daemon is already running
        let socket = await this.tryConnectPipe(pipePath, 600);
        if (this.isStaleAttempt(gen)) {
            if (socket) try { socket.destroy(); } catch {}
            return;
        }

        if (!socket) {
            const portBlockedByForeignApp = await this.isPortHeldByNonHubProcess();
            if (this.isStaleAttempt(gen)) return;

            if (portBlockedByForeignApp) {
                const err = new Error(
                    `Port ${this.config.port} is already occupied by a non-Hub process. Change the MCP port in Settings and reconnect.`
                );
                this.state.lastError = err.message;
                this.desiredConnected = false;
                throw err;
            }

            if (this.consecutiveSpawnFailures >= MAX_CONSECUTIVE_SPAWN_FAILURES) {
                const err = new Error(
                    `Stopped retrying after ${MAX_CONSECUTIVE_SPAWN_FAILURES} consecutive Hub Daemon startup failures (port ${this.config.port}). Check Hub log and click Connect to retry.`
                );
                this.state.lastError = err.message;
                this.desiredConnected = false;
                throw err;
            }

            this.consecutiveSpawnFailures++;
            this.ensureHubSpawned(pipePath);

            const deadline = Date.now() + CONNECT_TIMEOUT_MS;
            while (!socket && Date.now() < deadline && !this.isStaleAttempt(gen)) {
                await this.delay(CONNECT_RETRY_INTERVAL_MS);
                if (this.isStaleAttempt(gen)) break;
                socket = await this.tryConnectPipe(pipePath, 500);
            }

            if (this.isStaleAttempt(gen)) {
                if (socket) try { socket.destroy(); } catch {}
                return;
            }
        }

        if (!socket) {
            const err = new Error(`Failed to connect to pts-cc-mcp Hub (${this.config.engineFamily}, port ${this.config.port}) at ${pipePath}`);
            this.state.lastError = err.message;
            this.scheduleReconnect();
            throw err;
        }

        // Gather activeScene BEFORE registering socket handlers so no early socket close is missed
        let activeScene: string | undefined;
        try {
            activeScene = await this.delegate.getActiveScene();
        } catch {}

        if (this.isStaleAttempt(gen) || socket.destroyed) {
            try { socket.destroy(); } catch {}
            if (!this.isStaleAttempt(gen)) {
                this.scheduleReconnect();
                throw new Error('Hub socket closed before registration');
            }
            return;
        }

        const conn = new NdjsonConnection<HubToEditorMessage, EditorToHubMessage>(socket);
        this.conn = conn;
        this.reconnectAttempt = 0;

        const tools = this.delegate.getTools();
        const requestedSlug = sanitizeProjectId(this.config.requestedProjectId, this.config.projectPath);
        // Read from disk now: this is the code a (re)started Hub would load
        const ownHubBuildId = getHubBuildId(this.getHubCodeDir());

        try {
            await new Promise<void>((resolve, reject) => {
                let settled = false;
                const fail = (err: Error) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(regTimer);
                    reject(err);
                };

                const regTimer = setTimeout(() => {
                    conn.destroy();
                    fail(new Error('Timed out waiting for Hub registration acknowledgment'));
                }, 5_000);

                conn.onMessage((msg) => {
                    if (!msg || typeof msg !== 'object') return;
                    if (msg.type === 'registered') {
                        if (this.isStaleAttempt(gen)) {
                            conn.close();
                            fail(new Error('Connection cancelled during registration'));
                            return;
                        }
                        this.consecutiveSpawnFailures = 0;
                        this.state.connected = true;
                        this.state.hubRunning = true;
                        this.state.hubPid = msg.hubPid;
                        this.state.hubPort = msg.hubPort;
                        this.state.hubVersion = msg.hubVersion;
                        this.state.hubVersionWarning = this.detectStaleHub(msg, ownHubBuildId);
                        this.state.hubReplaceRefusal = null;
                        this.hubFeatures = Array.isArray(msg.features) ? msg.features : [];
                        this.state.assignedProjectId = msg.assignedProjectId;
                        this.state.baseUrl = msg.baseUrl;
                        this.state.scopedUrl = msg.scopedUrl;
                        this.state.roster = msg.roster || [];
                        this.state.lastError = null;
                        if (!settled) {
                            settled = true;
                            clearTimeout(regTimer);
                            resolve();
                        }
                        return;
                    }
                    this.handleHubMessage(conn, msg);
                });

                conn.onClose(() => {
                    if (this.conn === conn) {
                        this.conn = null;
                        this.state.connected = false;
                        // While a stale Hub is being replaced, performConnect() reconnects by itself
                        if (!this.isStaleAttempt(gen) && !this.replacingHub) {
                            this.scheduleReconnect();
                        }
                    }
                    fail(new Error('Hub pipe closed during registration'));
                });

                conn.onError((err) => {
                    this.state.lastError = err.message;
                });

                const sent = conn.send({
                    type: 'register',
                    protocolVersion: HUB_PROTOCOL_VERSION,
                    requestedProjectId: requestedSlug,
                    projectPath: this.config.projectPath,
                    projectUuid: this.config.projectUuid,
                    engineFamily: this.config.engineFamily,
                    engineVersion: this.config.engineVersion,
                    extensionVersion: this.config.extensionVersion,
                    hubBuildId: ownHubBuildId,
                    pid: process.pid,
                    activeScene,
                    tools,
                    capabilities: tools.map(t => t.name)
                });
                if (!sent) {
                    conn.destroy();
                    fail(new Error('Failed to write register frame to Hub pipe'));
                }
            });
        } catch (regErr: any) {
            if (!this.isStaleAttempt(gen)) {
                this.state.lastError = regErr?.message || String(regErr);
                this.scheduleReconnect();
            }
            throw regErr;
        }
    }

    private handleHubMessage(
        conn: NdjsonConnection<HubToEditorMessage, EditorToHubMessage>,
        msg: HubToEditorMessage
    ): void {
        switch (msg.type) {
            case 'roster_update':
                this.state.hubPid = msg.hubPid;
                this.state.hubPort = msg.hubPort;
                this.state.roster = msg.roster || [];
                break;
            case 'ping':
                conn.send({ type: 'pong', ts: msg.ts });
                break;
            case 'hub_closing':
                this.state.hubRunning = false;
                break;
            case 'hub_shutdown_result':
                if (this.pendingShutdownReply) this.pendingShutdownReply(msg);
                break;
            case 'rpc_req':
                this.handleRpcRequest(conn, msg).catch(() => {});
                break;
        }
    }

    private async handleRpcRequest(
        conn: NdjsonConnection<HubToEditorMessage, EditorToHubMessage>,
        req: HubRpcRequestMessage
    ): Promise<void> {
        try {
            let result: any;
            switch (req.method) {
                case 'tool_call':
                    result = await this.delegate.executeToolCall(
                        req.params?.name,
                        req.params?.args,
                        req.headers
                    );
                    break;
                case 'resource_read':
                    result = await this.delegate.readResource(req.params);
                    break;
                case 'reload_tools': {
                    result = await this.delegate.reloadTools();
                    this.notifyToolsChanged();
                    break;
                }
                case 'get_active_scene': {
                    const activeScene = await this.delegate.getActiveScene();
                    result = { activeScene };
                    break;
                }
                default:
                    throw new Error(`Unknown Hub RPC method: ${req.method}`);
            }

            conn.send({
                type: 'rpc_res',
                reqId: req.reqId,
                ok: true,
                result
            });
        } catch (err: any) {
            conn.send({
                type: 'rpc_res',
                reqId: req.reqId,
                ok: false,
                error: err?.message || String(err)
            });
        }
    }

    private tryConnectPipe(pipePath: string, timeoutMs: number): Promise<net.Socket | null> {
        return new Promise((resolve) => {
            const sock = net.createConnection(pipePath);
            let done = false;
            const finish = (result: net.Socket | null) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                sock.removeAllListeners('connect');
                sock.removeAllListeners('error');
                if (!result) {
                    try { sock.destroy(); } catch {}
                }
                resolve(result);
            };
            const timer = setTimeout(() => finish(null), timeoutMs);
            sock.once('connect', () => finish(sock));
            sock.once('error', () => finish(null));
        });
    }

    /**
     * Detect if the target HTTP port is already bound by an unrelated (non-Hub) service,
     * preventing an infinite Hub Daemon spawn loop.
     */
    private isPortHeldByNonHubProcess(): Promise<boolean> {
        return new Promise((resolve) => {
            const sock = net.createConnection({ host: '127.0.0.1', port: this.config.port });
            let settled = false;
            const done = (val: boolean) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                try { sock.destroy(); } catch {}
                resolve(val);
            };
            const timer = setTimeout(() => done(false), 300);
            sock.once('error', () => done(false));
            sock.once('connect', () => {
                // Something IS listening on the port; verify if it's our Hub
                try { sock.destroy(); } catch {}
                clearTimeout(timer);
                const req = http.get(
                    { hostname: '127.0.0.1', port: this.config.port, path: '/health', timeout: 500 },
                    (res) => {
                        let raw = '';
                        res.on('data', (c) => { raw += c.toString(); });
                        res.on('end', () => {
                            try {
                                const j = JSON.parse(raw);
                                const isOurHub = Boolean(j && j.mode === 'hub' && j.engineFamily === this.config.engineFamily);
                                done(!isOurHub);
                            } catch {
                                done(true);
                            }
                        });
                    }
                );
                req.on('error', () => done(true));
                req.on('timeout', () => {
                    try { req.destroy(); } catch {}
                    done(true);
                });
            });
        });
    }

    private ensureHubSpawned(pipePath: string): void {
        const lockPath = getHubLockPath(this.config.engineFamily, this.config.port);
        try {
            fs.mkdirSync(getHubDataDir(), { recursive: true });
        } catch {}

        try {
            if (fs.existsSync(lockPath)) {
                const stat = fs.statSync(lockPath);
                if (Date.now() - stat.mtimeMs > SPAWN_LOCK_STALE_MS) {
                    fs.unlinkSync(lockPath);
                }
            }
        } catch {}

        // Atomic spawn lock so concurrent editors don't launch duplicate daemons
        let lockAcquired = false;
        let lockFd: number | null = null;
        try {
            lockFd = fs.openSync(lockPath, 'wx');
            lockAcquired = true;
            fs.writeSync(lockFd, `${process.pid}\n`);
        } catch (err: any) {
            if (err && err.code === 'EEXIST') {
                return;
            }
            // Non-EEXIST open error (e.g. permission error): do not unlink another process's lock
            this.state.lastError = `Failed to acquire Hub spawn lock: ${err?.message || err}`;
            return;
        } finally {
            if (lockFd !== null) {
                try { fs.closeSync(lockFd); } catch {}
                lockFd = null;
            }
        }

        const daemonEntry = this.config.daemonEntryPath || path.join(__dirname, 'hub-daemon.js');
        const execPath = this.config.nodeExecPath || process.execPath;

        const args = [
            daemonEntry,
            '--family', this.config.engineFamily,
            '--port', String(this.config.port),
            '--pipe', pipePath,
            '--version', this.config.extensionVersion
        ];
        if (this.config.idleShutdownMs !== undefined) {
            args.push('--idle-ms', String(this.config.idleShutdownMs));
        }

        try {
            const child = spawn(execPath, args, {
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                env: {
                    ...process.env,
                    ELECTRON_RUN_AS_NODE: '1',
                    PTS_MCP_HUB_FAMILY: this.config.engineFamily,
                    PTS_MCP_HUB_PORT: String(this.config.port),
                    PTS_MCP_HUB_PIPE: pipePath
                }
            });
            // Prevent unhandled 'error' event (ENOENT/EACCES) from crashing the Cocos Editor main process
            child.on('error', (spawnAsyncErr: Error) => {
                this.state.lastError = `Failed to spawn Hub Daemon: ${spawnAsyncErr.message}`;
                console.error('[MCPHubClient]', this.state.lastError);
            });
            child.unref();
            console.log(`[MCPHubClient] 🚀 Spawned detached ${this.config.engineFamily} Hub Daemon (PID ${child.pid}) on :${this.config.port}`);
        } catch (spawnErr: any) {
            this.state.lastError = `Failed to spawn Hub Daemon: ${spawnErr?.message || spawnErr}`;
            console.error('[MCPHubClient]', this.state.lastError);
        } finally {
            if (lockAcquired) {
                setTimeout(() => {
                    try { if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath); } catch {}
                }, 1_500).unref();
            }
        }
    }

    private scheduleReconnect(): void {
        if (!this.desiredConnected || this.reconnectTimer) return;
        const delayMs = Math.min(300 * Math.pow(2, this.reconnectAttempt), 5_000);
        this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 5);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.desiredConnected && !this.state.connected) {
                this.connect().catch(() => {});
            }
        }, delayMs);
    }

    private clearReconnectTimer(): void {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
    }

    private httpPostShutdown(): Promise<void> {
        const token = this.getHubControlToken();

        return new Promise((resolve) => {
            const req = http.request(
                {
                    hostname: '127.0.0.1',
                    port: this.config.port,
                    path: '/hub/shutdown',
                    method: 'POST',
                    headers: token ? { [HUB_TOKEN_HEADER]: token } : {},
                    timeout: 1_500
                },
                (res) => {
                    res.resume();
                    resolve();
                }
            );
            req.on('error', () => resolve());
            req.on('timeout', () => {
                try { req.destroy(); } catch {}
                resolve();
            });
            req.end();
        });
    }

    private delay(ms: number): Promise<void> {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }
}
