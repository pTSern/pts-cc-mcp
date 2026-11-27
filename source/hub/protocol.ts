import * as os from 'os';
import * as path from 'path';
import { ToolDefinition } from '../types';

export type EngineFamily = '3x' | '2x';

export const HUB_PROTOCOL_VERSION = 1;

export const DEFAULT_HUB_PORTS: Record<EngineFamily, number> = {
    '3x': 3121,
    '2x': 3122
};

export const DEFAULT_IDLE_SHUTDOWN_MS = 60_000;
export const DEFAULT_RPC_TIMEOUT_MS = 120_000;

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

export type EditorToHubMessage =
    | EditorRegisterMessage
    | EditorToolsUpdatedMessage
    | EditorRpcResponseMessage
    | EditorPongMessage
    | EditorHubShutdownMessage;

export interface HubRegisteredMessage {
    type: 'registered';
    assignedProjectId: string;
    hubPid: number;
    hubPort: number;
    hubVersion: string;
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

export type HubToEditorMessage =
    | HubRegisteredMessage
    | HubRosterUpdateMessage
    | HubRpcRequestMessage
    | HubPingMessage
    | HubClosingMessage;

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
