import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ToolDefinition } from '../types';

export type EngineFamily = '3x' | '2x';

export const HUB_PROTOCOL_VERSION = 1;

export const DEFAULT_HUB_PORTS: Record<EngineFamily, number> = {
    '3x': 3121,
    '2x': 3122
};

/**
 * How long the Hub stays up with no editor AND no MCP client session before exiting.
 * Overridable via `--idle-ms` / PTS_MCP_HUB_IDLE_MS (0 or negative disables auto-shutdown).
 */
export const DEFAULT_IDLE_SHUTDOWN_MS = 10 * 60_000;
export const DEFAULT_RPC_TIMEOUT_MS = 120_000;

/** HTTP header carrying the Hub control token (see HubRegistryInfo.controlToken). */
export const HUB_TOKEN_HEADER = 'X-Hub-Token';

export interface ConnectedEditorSummary {
    projectId: string;
    requestedProjectId: string;
    projectPath: string;
    projectUuid: string;
    engineFamily: EngineFamily;
    engineVersion: string;
    extensionVersion: string;
    pid: number;
    activeScene?: string;
    toolCount: number;
    capabilities: string[];
    connectedAt: number;
}

export interface HubRegistryInfo {
    protocolVersion: number;
    engineFamily: EngineFamily;
    hubPid: number;
    port: number;
    pipePath: string;
    version: string;
    entryPath: string;
    startedAt: number;
    updatedAt: number;
    connectedEditors: ConnectedEditorSummary[];
    /** Fingerprint of the compiled hub code this daemon loaded (see getHubBuildId). */
    buildId?: string;
    /**
     * Secret of this Hub process. Required in the X-Hub-Token header by /hub/shutdown and by
     * every HTTP request that carries an Origin header (i.e. every request issued by a web page).
     */
    controlToken?: string;
}

export type HubRpcMethod =
    | 'tool_call'
    | 'resource_read'
    | 'reload_tools'
    | 'get_active_scene';

export interface EditorRegisterMessage {
    type: 'register';
    protocolVersion: number;
    requestedProjectId: string;
    projectPath: string;
    projectUuid: string;
    engineFamily: EngineFamily;
    engineVersion: string;
    extensionVersion: string;
    /** Fingerprint of the hub code shipped with this editor's extension copy (optional: older editors omit it). */
    hubBuildId?: string;
    pid: number;
    activeScene?: string;
    tools: ToolDefinition[];
    capabilities?: string[];
}

export interface EditorToolsUpdatedMessage {
    type: 'tools_updated';
    tools: ToolDefinition[];
    capabilities?: string[];
    activeScene?: string;
}

export interface EditorRpcResponseMessage {
    type: 'rpc_res';
    reqId: string;
    ok: boolean;
    result?: any;
    error?: string;
    errorCode?: number;
}

export interface EditorPongMessage {
    type: 'pong';
    ts: number;
}

export interface EditorHubShutdownMessage {
    type: 'hub_shutdown';
    reason?: string;
}

/**
 * "Exit so that I can start a Hub from my own code, but only if nobody else is using you."
 * The Hub decides and shuts down in one step, and answers with `hub_shutdown_result`.
 * Deliberately a message type of its own, not a flag on `hub_shutdown`: a Hub that predates it
 * ignores an unknown type, whereas it would execute a flagged `hub_shutdown` unconditionally.
 * Only sent to a Hub that advertises HUB_FEATURE_SHUTDOWN_IF_IDLE.
 */
export interface EditorHubShutdownIfIdleMessage {
    type: 'hub_shutdown_if_idle';
    reason?: string;
}

export type EditorToHubMessage =
    | EditorRegisterMessage
    | EditorToolsUpdatedMessage
    | EditorRpcResponseMessage
    | EditorPongMessage
    | EditorHubShutdownMessage
    | EditorHubShutdownIfIdleMessage;

/** Optional abilities a Hub lists in `registered.features` (older hubs send no list). */
export const HUB_FEATURE_SHUTDOWN_IF_IDLE = 'shutdown_if_idle';

export interface HubRegisteredMessage {
    type: 'registered';
    assignedProjectId: string;
    hubPid: number;
    hubPort: number;
    hubVersion: string;
    /** Fingerprint of the hub code the daemon is running (optional: older hubs omit it). */
    hubBuildId?: string;
    /** Optional abilities of this Hub, e.g. HUB_FEATURE_SHUTDOWN_IF_IDLE (older hubs omit it). */
    features?: string[];
    baseUrl: string;
    scopedUrl: string;
    roster: ConnectedEditorSummary[];
}

export interface HubRosterUpdateMessage {
    type: 'roster_update';
    hubPid: number;
    hubPort: number;
    roster: ConnectedEditorSummary[];
}

export interface HubRpcRequestMessage {
    type: 'rpc_req';
    reqId: string;
    method: HubRpcMethod;
    params: any;
    headers?: Record<string, string | string[] | undefined>;
    timeoutMs?: number;
}

export interface HubPingMessage {
    type: 'ping';
    ts: number;
}

export interface HubClosingMessage {
    type: 'hub_closing';
    reason?: string;
}

/** Answer to `hub_shutdown_if_idle`: accepted (the Hub is exiting now) or refused, with the reason. */
export interface HubShutdownResultMessage {
    type: 'hub_shutdown_result';
    accepted: boolean;
    reason?: string;
}

export type HubToEditorMessage =
    | HubRegisteredMessage
    | HubRosterUpdateMessage
    | HubRpcRequestMessage
    | HubPingMessage
    | HubClosingMessage
    | HubShutdownResultMessage;

/**
 * Canonical normalized path for cross-platform identity matching.
 */
export function normalizeProjectPath(inputPath: string): string {
    if (!inputPath || typeof inputPath !== 'string') return '';
    const trimmed = inputPath.trim();
    if (!trimmed) return '';
    const resolved = path.resolve(trimmed).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Normalize display path with forward slashes (preserving original casing).
 */
export function formatDisplayPath(inputPath: string): string {
    if (!inputPath || typeof inputPath !== 'string') return '';
    return path.resolve(inputPath.trim()).replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * Sanitize a raw project ID / folder name into a URL-safe slug.
 */
export function sanitizeProjectId(raw: string | undefined, fallbackPath?: string): string {
    const candidate = (raw && raw.trim())
        || (fallbackPath ? path.basename(fallbackPath.replace(/[\\/]+$/, '')) : '')
        || 'cocos-project';
    const cleaned = candidate
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64);
    return cleaned || 'cocos-project';
}

export function getHubDataDir(): string {
    if (process.env.PTS_MCP_HUB_DATA_DIR && process.env.PTS_MCP_HUB_DATA_DIR.trim()) {
        return path.resolve(process.env.PTS_MCP_HUB_DATA_DIR.trim());
    }
    return path.join(os.homedir(), '.pts-cc-mcp');
}

function getHubInstanceSuffix(family: EngineFamily, port?: number): string {
    const defaultPort = DEFAULT_HUB_PORTS[family];
    if (port && port !== defaultPort) {
        return `${family}-${port}`;
    }
    return family;
}

export function getHubPipePath(family: EngineFamily, port?: number): string {
    if (process.env.PTS_MCP_HUB_PIPE && process.env.PTS_MCP_HUB_PIPE.trim()) {
        return process.env.PTS_MCP_HUB_PIPE.trim();
    }
    const suffix = getHubInstanceSuffix(family, port);
    if (process.platform === 'win32') {
        return `\\\\.\\pipe\\pts-cc-mcp-${suffix}`;
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    return path.join(os.tmpdir(), `pts-cc-mcp-${uid}-${suffix}.sock`);
}

export function getHubRegistryPath(family: EngineFamily, port?: number): string {
    const suffix = getHubInstanceSuffix(family, port);
    return path.join(getHubDataDir(), `hub-${suffix}.json`);
}

export function getHubLogPath(family: EngineFamily, port?: number): string {
    const suffix = getHubInstanceSuffix(family, port);
    return path.join(getHubDataDir(), `hub-${suffix}.log`);
}

export function getHubLockPath(family: EngineFamily, port?: number): string {
    const suffix = getHubInstanceSuffix(family, port);
    return path.join(getHubDataDir(), `hub-${suffix}.spawn.lock`);
}

// Every extension module the daemon process loads (paths relative to the compiled hub folder)
const HUB_BUILD_FILES = [
    'hub-daemon.js',
    'hub-router.js',
    'protocol.js',
    'ndjson-socket.js',
    '../constants.js',
    '../utils/json-utils.js',
    '../utils/schema-compat.js'
];

/**
 * Fingerprint of the compiled hub code found in `hubDir` (defaults to this module's folder).
 * The extension version only changes on a release, so it cannot tell a freshly rebuilt
 * extension from the code a long-running detached Hub loaded earlier; this hash can.
 * Read from disk on every call: the daemon calls it once at startup (= the code it loaded),
 * editors call it when registering (= the code a restarted Hub would load).
 * Returns '' when nothing could be read.
 */
export function getHubBuildId(hubDir: string = __dirname): string {
    const hash = crypto.createHash('sha1');
    let found = 0;
    for (const name of HUB_BUILD_FILES) {
        try {
            const content = fs.readFileSync(path.join(hubDir, name));
            hash.update(name);
            hash.update(content);
            found++;
        } catch {}
    }
    return found > 0 ? hash.digest('hex').slice(0, 12) : '';
}

/**
 * Describe a hub/editor code mismatch, or return null when both run the same code.
 * Build ids are only compared when both sides reported one.
 */
export function describeHubVersionMismatch(
    hub: { version: string; buildId?: string; pid?: number },
    editor: { version: string; buildId?: string; label?: string }
): string | null {
    const versionDiffers = Boolean(hub.version && editor.version && hub.version !== editor.version);
    const buildDiffers = Boolean(hub.buildId && editor.buildId && hub.buildId !== editor.buildId);
    if (!versionDiffers && !buildDiffers) return null;

    const hubDesc = `v${hub.version}${buildDiffers ? ` (build ${hub.buildId})` : ''}`;
    const editorDesc = `v${editor.version}${buildDiffers ? ` (build ${editor.buildId})` : ''}`;
    const hubLabel = hub.pid ? `Hub (PID ${hub.pid})` : 'Hub';
    const editorLabel = editor.label ? `editor '${editor.label}'` : 'editor';
    return `${hubLabel} runs ${hubDesc}, ${editorLabel} has ${editorDesc}: restart the hub to load the new code.`;
}
