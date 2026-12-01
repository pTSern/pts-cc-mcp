import * as path from 'path';
import { MCPServerSettings, ServerStatus, ToolDefinition } from './types';
import { EditorToolRuntime } from './editor-runtime';
import { EditorHubClient } from './hub/editor-client';
import { ConnectedEditorSummary, DEFAULT_HUB_PORTS } from './hub/protocol';
import { findSystemNodeBinary } from './utils/chromium-checker';

/**
 * Facade managing the Creator 2.4.x EditorToolRuntime + connection to the shared
 * detached 2x MCP Hub Daemon (port 3122).
 */
export class MCPServer {
    private static instance: MCPServer | null = null;
    private settings: MCPServerSettings;
    private runtime: EditorToolRuntime;
    private hubClient: EditorHubClient;

    constructor(settings: MCPServerSettings) {
        MCPServer.instance = this;
        this.settings = settings;
        this.runtime = new EditorToolRuntime(settings);

        const identity = this.runtime.getProjectIdentity();
        // Prefer system Node >= 18 if available, else Creator's Electron binary with ELECTRON_RUN_AS_NODE=1
        // (hub-daemon.ts is 100% Node 12.18+ compatible so both work identically!).
        const nodeExecPath = findSystemNodeBinary() || process.execPath;

        this.hubClient = new EditorHubClient(
            {
                engineFamily: '2x',
                port: settings.port || DEFAULT_HUB_PORTS['2x'],
                requestedProjectId: settings.projectId,
                projectPath: identity.projectPath,
                projectUuid: identity.projectUuid,
                engineVersion: identity.engineVersion,
                extensionVersion: identity.extensionVersion,
                daemonEntryPath: path.join(__dirname, 'hub', 'hub-daemon.js'),
                nodeExecPath,
                enableDebugLog: settings.enableDebugLog
            },
            {
                getTools: () => this.runtime.getAvailableTools(),
                executeToolCall: (name, args, headers) => this.runtime.executeToolCall(name, args, headers),
                readResource: (params) => this.runtime.readResource(params),
                reloadTools: () => this.runtime.reloadTools(),
                getActiveScene: () => this.runtime.getActiveScene()
            }
        );
    }

    public static getInstance(): MCPServer | null {
        return MCPServer.instance;
    }

    public async start(): Promise<void> {
        await this.hubClient.connect();
    }

    public stop(): void {
        this.hubClient.disconnect();
        this.runtime.dispose();
    }

    public async restartHub(): Promise<void> {
        await this.hubClient.restartHub();
    }

    public async executeToolCall(toolName: string, args: any): Promise<any> {
        return await this.runtime.executeToolCall(toolName, args);
    }

    public getAvailableTools(): ToolDefinition[] {
        return this.runtime.getAvailableTools();
    }

    public updateEnabledTools(enabledTools: any[]): void {
        this.runtime.updateEnabledTools(enabledTools);
        this.hubClient.notifyToolsChanged();
    }

    public getSettings(): MCPServerSettings {
        return this.settings;
    }

    public async updateSettings(settings: MCPServerSettings): Promise<void> {
        this.settings = { ...this.settings, ...settings };
        this.runtime.updateSettings(this.settings);
        await this.hubClient.updateConfig({
            port: this.settings.port || DEFAULT_HUB_PORTS['2x'],
            requestedProjectId: this.settings.projectId,
            enableDebugLog: this.settings.enableDebugLog
        });
    }

    public getRoster(): ConnectedEditorSummary[] {
        return this.hubClient.getState().roster;
    }

    public getStatus(): ServerStatus {
        const hubState = this.hubClient.getState();
        return {
            running: hubState.connected,
            port: hubState.hubPort,
            mode: 'hub',
            connected: hubState.connected,
            connecting: hubState.connecting,
            hubRunning: hubState.hubRunning,
            hubPid: hubState.hubPid,
            hubVersion: hubState.hubVersion,
            projectId: hubState.assignedProjectId,
            requestedProjectId: hubState.requestedProjectId,
            projectPath: hubState.projectPath,
            baseUrl: hubState.baseUrl,
            scopedUrl: hubState.scopedUrl,
            clients: hubState.roster.length,
            connectedEditors: hubState.roster,
            lastError: hubState.lastError
        };
    }
}
