import * as crypto from 'crypto';
import * as path from 'path';
import { ToolDefinition } from '../types';
import { sanitizeJsonSchemaForGemini } from '../utils/schema-compat';
import {
    ConnectedEditorSummary,
    DEFAULT_RPC_TIMEOUT_MS,
    describeHubVersionMismatch,
    EditorRegisterMessage,
    EditorRpcResponseMessage,
    EditorToHubMessage,
    EditorToolsUpdatedMessage,
    EngineFamily,
    formatDisplayPath,
    HUB_FEATURE_SHUTDOWN_IF_IDLE,
    HubRpcMethod,
    HubToEditorMessage,
    normalizeProjectPath,
    sanitizeProjectId
} from './protocol';
import { NdjsonConnection } from './ndjson-socket';

export interface RegisteredEditor {
    key: string; // lowercased assignedProjectId
    assignedProjectId: string;
    requestedProjectId: string;
    projectPath: string;
    canonicalPath: string;
    projectUuid: string;
    engineFamily: EngineFamily;
    engineVersion: string;
    extensionVersion: string;
    /** Hub code fingerprint reported by the editor ('' when the editor did not send one). */
    hubBuildId: string;
    /** Set when this editor's extension code differs from the code the Hub is running. */
    versionWarning: string | null;
    pid: number;
    activeScene?: string;
    tools: ToolDefinition[];
    capabilities: string[];
    connectedAt: number;
    lastPongAt: number;
    conn: NdjsonConnection<EditorToHubMessage, HubToEditorMessage>;
}

interface PendingRpc {
    reqId: string;
    editorKey: string;
    method: HubRpcMethod;
    resolve: (val: any) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
}

export interface TargetResolution {
    editor?: RegisteredEditor;
    error?: string;
}

export class HubRouter {
    private engineFamily: EngineFamily;
    private hubPort: number;
    private hubVersion: string;
    private hubBuildId: string;
    private editors: Map<string, RegisteredEditor> = new Map();
    private pendingRpcs: Map<string, PendingRpc> = new Map();
    private onRosterChangedCallbacks: Array<() => void> = [];

    constructor(engineFamily: EngineFamily, hubPort: number, hubVersion: string, hubBuildId: string = '') {
        this.engineFamily = engineFamily;
        this.hubPort = hubPort;
        this.hubVersion = hubVersion;
        this.hubBuildId = hubBuildId;
    }

    public onRosterChanged(cb: () => void): void {
        this.onRosterChangedCallbacks.push(cb);
    }

    private emitRosterChanged(): void {
        this.broadcastRoster();
        for (const cb of this.onRosterChangedCallbacks) {
            try { cb(); } catch {}
        }
    }

    public getEditorCount(): number {
        return this.editors.size;
    }

    public getEditor(editorKey: string): RegisteredEditor | undefined {
        return this.editors.get(editorKey);
    }

    public getInFlightRpcCount(): number {
        return this.pendingRpcs.size;
    }

    public getRoster(): ConnectedEditorSummary[] {
        const list: ConnectedEditorSummary[] = [];
        for (const ed of this.editors.values()) {
            list.push({
                projectId: ed.assignedProjectId,
                requestedProjectId: ed.requestedProjectId,
                projectPath: ed.projectPath,
                projectUuid: ed.projectUuid,
                engineFamily: ed.engineFamily,
                engineVersion: ed.engineVersion,
                extensionVersion: ed.extensionVersion,
                pid: ed.pid,
                activeScene: ed.activeScene,
                toolCount: ed.tools.length,
                capabilities: ed.capabilities,
                connectedAt: ed.connectedAt
            });
        }
        list.sort((a, b) => a.connectedAt - b.connectedAt);
        return list;
    }

    /**
     * One line per connected editor whose extension code differs from the code this Hub runs
     * (a detached Hub keeps the code it was started with until it is restarted).
     */
    public getVersionWarnings(): string[] {
        const warnings: string[] = [];
        for (const ed of this.editors.values()) {
            if (ed.versionWarning) warnings.push(ed.versionWarning);
        }
        return warnings;
    }

    public registerEditor(
        conn: NdjsonConnection<EditorToHubMessage, HubToEditorMessage>,
        msg: EditorRegisterMessage
    ): RegisteredEditor {
        const displayPath = formatDisplayPath(msg.projectPath);
        const canonicalPath = normalizeProjectPath(msg.projectPath);
        const requestedSlug = sanitizeProjectId(msg.requestedProjectId, displayPath);

        // Evict any existing entry on the same socket OR same canonical project path
        let preservedAssignedId: string | null = null;
        for (const [existingKey, existing] of Array.from(this.editors.entries())) {
            const sameConn = existing.conn === conn;
            const samePath = Boolean(canonicalPath && existing.canonicalPath && existing.canonicalPath === canonicalPath);
            if (sameConn || samePath) {
                if (samePath) {
                    preservedAssignedId = existing.assignedProjectId;
                }
                this.editors.delete(existingKey);
                this.rejectPendingForEditor(existingKey, `Editor '${existing.assignedProjectId}' re-registered`);
                if (!sameConn) {
                    existing.conn.destroy();
                }
            }
        }

        // Allocate unique projectId slug (preserving requested slug if free, else slug-2, slug-3, ...)
        let assignedId = requestedSlug;
        if (preservedAssignedId && preservedAssignedId.toLowerCase() === requestedSlug.toLowerCase()) {
            assignedId = preservedAssignedId;
        }
        if (this.editors.has(assignedId.toLowerCase())) {
            let suffix = 2;
            while (this.editors.has(`${requestedSlug}-${suffix}`.toLowerCase())) {
                suffix++;
            }
            assignedId = `${requestedSlug}-${suffix}`;
        }

        const key = assignedId.toLowerCase();
        const tools = Array.isArray(msg.tools) ? msg.tools : [];
        const capabilities = Array.isArray(msg.capabilities)
            ? msg.capabilities
            : tools.map(t => t.name);

        const extensionVersion = msg.extensionVersion || '0.0.0';
        const editorHubBuildId = typeof msg.hubBuildId === 'string' ? msg.hubBuildId : '';
        const versionWarning = describeHubVersionMismatch(
            { version: this.hubVersion, buildId: this.hubBuildId, pid: process.pid },
            { version: extensionVersion, buildId: editorHubBuildId, label: assignedId }
        );

        const now = Date.now();
        const editor: RegisteredEditor = {
            key,
            assignedProjectId: assignedId,
            requestedProjectId: requestedSlug,
            projectPath: displayPath,
            canonicalPath,
            projectUuid: msg.projectUuid || '',
            engineFamily: msg.engineFamily || this.engineFamily,
            engineVersion: msg.engineVersion || 'unknown',
            extensionVersion,
            hubBuildId: editorHubBuildId,
            versionWarning,
            pid: msg.pid || 0,
            activeScene: msg.activeScene,
            tools,
            capabilities,
            connectedAt: now,
            lastPongAt: now,
            conn
        };

        this.editors.set(key, editor);

        const baseUrl = `http://127.0.0.1:${this.hubPort}/mcp`;
        const scopedUrl = `http://127.0.0.1:${this.hubPort}/mcp/${encodeURIComponent(assignedId)}`;

        conn.send({
            type: 'registered',
            assignedProjectId: assignedId,
            hubPid: process.pid,
            hubPort: this.hubPort,
            hubVersion: this.hubVersion,
            hubBuildId: this.hubBuildId,
            features: [HUB_FEATURE_SHUTDOWN_IF_IDLE],
            baseUrl,
            scopedUrl,
            roster: this.getRoster()
        });

        this.emitRosterChanged();
        return editor;
    }

    public updateEditorTools(editorKey: string, msg: EditorToolsUpdatedMessage): void {
        const editor = this.editors.get(editorKey);
        if (!editor) return;
        if (Array.isArray(msg.tools)) {
            editor.tools = msg.tools;
            editor.capabilities = Array.isArray(msg.capabilities)
                ? msg.capabilities
                : msg.tools.map(t => t.name);
        }
        if (msg.activeScene !== undefined) {
            editor.activeScene = msg.activeScene;
        }
        this.emitRosterChanged();
    }

    public markPong(editorKey: string): void {
        const editor = this.editors.get(editorKey);
        if (editor) {
            editor.lastPongAt = Date.now();
        }
    }

    public unregisterEditor(editorKey: string, conn?: NdjsonConnection<EditorToHubMessage, HubToEditorMessage>): void {
        const existing = this.editors.get(editorKey);
        if (!existing) return;
        // Avoid removing a newly re-registered connection if an older socket closes late
        if (conn && existing.conn !== conn) return;

        this.editors.delete(editorKey);
        this.rejectPendingForEditor(
            editorKey,
            `Cocos Editor '${existing.assignedProjectId}' (${existing.projectPath}) disconnected`
        );
        this.emitRosterChanged();
    }

    private rejectPendingForEditor(editorKey: string, reason: string): void {
        for (const [reqId, pending] of this.pendingRpcs.entries()) {
            if (pending.editorKey === editorKey) {
                clearTimeout(pending.timer);
                this.pendingRpcs.delete(reqId);
                pending.reject(new Error(reason));
            }
        }
    }

    public handleRpcResponse(msg: EditorRpcResponseMessage): void {
        const pending = this.pendingRpcs.get(msg.reqId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(msg.reqId);
        if (msg.ok) {
            pending.resolve(msg.result);
        } else {
            pending.reject(new Error(msg.error || `Editor RPC '${pending.method}' failed`));
        }
    }

    public broadcastRoster(): void {
        const roster = this.getRoster();
        for (const editor of this.editors.values()) {
            editor.conn.send({
                type: 'roster_update',
                hubPid: process.pid,
                hubPort: this.hubPort,
                roster
            });
        }
    }

    public broadcastPing(pongTimeoutMs: number = 95_000): void {
        const now = Date.now();
        for (const [key, editor] of Array.from(this.editors.entries())) {
            if (now - editor.lastPongAt > pongTimeoutMs) {
                this.unregisterEditor(key, editor.conn);
                editor.conn.destroy();
                continue;
            }
            editor.conn.send({ type: 'ping', ts: now });
        }
    }

    public closeAll(reason: string): void {
        for (const editor of this.editors.values()) {
            editor.conn.send({ type: 'hub_closing', reason });
            editor.conn.close();
        }
        for (const [reqId, pending] of this.pendingRpcs.entries()) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(reqId);
            pending.reject(new Error(`Hub shutting down: ${reason}`));
        }
        this.editors.clear();
    }

    /**
     * Fail-closed target resolution:
     * - If explicitTarget is given -> match projectId slug, canonical projectPath, or projectUuid; fail if not found.
     * - If explicitTarget is omitted -> auto-route ONLY when exactly 1 editor is connected; fail-closed on 0 or 2+.
     */
    public resolveTarget(explicitTarget?: string): TargetResolution {
        const trimmed = typeof explicitTarget === 'string' ? explicitTarget.trim() : '';

        if (trimmed) {
            const lower = trimmed.toLowerCase();

            // 1. Direct assignedProjectId match (case-insensitive)
            const byId = this.editors.get(lower);
            if (byId) return { editor: byId };

            // 2. Canonical path match (ONLY for absolute paths so '.', '..', or bare names never resolve against Hub CWD)
            const isAbsPath = path.isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);
            const normalizedInputPath = isAbsPath ? normalizeProjectPath(trimmed) : '';
            for (const ed of this.editors.values()) {
                if (isAbsPath && ed.canonicalPath && ed.canonicalPath === normalizedInputPath) {
                    return { editor: ed };
                }
                if (ed.projectUuid && ed.projectUuid.toLowerCase() === lower) {
                    return { editor: ed };
                }
            }

            const rosterDesc = this.formatRosterForError();
            return {
                error: `Target Cocos project '${trimmed}' is not connected to Hub (${this.engineFamily}, port ${this.hubPort}). ${rosterDesc}`
            };
        }

        if (this.editors.size === 0) {
            return {
                error: `No Cocos Creator ${this.engineFamily} editor is currently connected to Hub (port ${this.hubPort}). Open a Cocos project with pts-cc-mcp enabled and connected.`
            };
        }

        if (this.editors.size === 1) {
            const sole = this.editors.values().next().value as RegisteredEditor;
            return { editor: sole };
        }

        const rosterDesc = this.formatRosterForError();
        return {
            error: `Ambiguous target: ${this.editors.size} Cocos Creator ${this.engineFamily} editors are connected. Pass projectId (slug, project path, or UUID) in tool arguments, or connect to a scoped endpoint (http://127.0.0.1:${this.hubPort}/mcp/<projectId>). ${rosterDesc}`
        };
    }

    private formatRosterForError(): string {
        if (this.editors.size === 0) {
            return 'Connected editors: none.';
        }
        const entries = this.getRoster().map(
            e => `${e.projectId} (${e.projectPath}, v${e.engineVersion})`
        );
        return `Connected editors: [${entries.join('; ')}]. Call editor_list for full details.`;
    }

    /**
     * Extract projectId from tool args and return a shallow copy without projectId
     * so downstream tool handlers never see an unexpected parameter.
     */
    public extractAndStripProjectId(args: any): { projectId?: string; cleanArgs: any } {
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
            return { projectId: undefined, cleanArgs: args };
        }
        if (typeof args.projectId === 'string' && args.projectId.trim()) {
            const { projectId, ...rest } = args;
            return { projectId: projectId.trim(), cleanArgs: rest };
        }
        if ('projectId' in args) {
            const { projectId: _unused, ...rest } = args;
            return { projectId: undefined, cleanArgs: rest };
        }
        return { projectId: undefined, cleanArgs: args };
    }

    public invokeEditor(
        editor: RegisteredEditor,
        method: HubRpcMethod,
        params: any,
        headers?: Record<string, string | string[] | undefined>,
        timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS
    ): Promise<any> {
        if (editor.conn.isClosed()) {
            return Promise.reject(
                new Error(`Cocos Editor '${editor.assignedProjectId}' connection is closed`)
            );
        }

        const reqId = crypto.randomUUID();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingRpcs.delete(reqId);
                reject(
                    new Error(
                        `RPC '${method}' to editor '${editor.assignedProjectId}' timed out after ${timeoutMs}ms`
                    )
                );
            }, timeoutMs);

            this.pendingRpcs.set(reqId, {
                reqId,
                editorKey: editor.key,
                method,
                resolve,
                reject,
                timer
            });

            const sent = editor.conn.send({
                type: 'rpc_req',
                reqId,
                method,
                params,
                headers,
                timeoutMs
            });

            if (!sent) {
                clearTimeout(timer);
                this.pendingRpcs.delete(reqId);
                reject(new Error(`Failed to write RPC '${method}' to editor '${editor.assignedProjectId}'`));
            }
        });
    }

    public getEditorListToolDefinition(): ToolDefinition {
        return {
            name: 'editor_list',
            description: `MULTI-PROJECT HUB ROUTER: List all Cocos Creator ${this.engineFamily} editors currently connected to this MCP Hub (port ${this.hubPort}), ping an editor, or trigger tool reload. Always call this first if multiple projects are open to obtain the exact projectId or projectPath.`,
            inputSchema: sanitizeJsonSchemaForGemini({
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['list', 'ping', 'reload'],
                        default: 'list',
                        description: 'list = return all connected editors & scoped URLs; ping = check connectivity/active scene of a target editor; reload = hot-reload tool modules on target or all editors.'
                    },
                    projectId: {
                        type: 'string',
                        description: 'Optional target project ID slug, project path, or UUID (for ping/reload actions).'
                    }
                }
            })
        };
    }

    public async executeEditorListTool(args: any, scopedProjectId?: string): Promise<any> {
        const action = (args && typeof args.action === 'string' ? args.action : 'list').toLowerCase();
        const argTarget = (args && typeof args.projectId === 'string' && args.projectId.trim())
            ? args.projectId.trim()
            : undefined;

        if (scopedProjectId && argTarget && argTarget.toLowerCase() !== scopedProjectId.toLowerCase()) {
            return {
                success: false,
                error: `This MCP session is hard-pinned to project '${scopedProjectId}' and cannot target '${argTarget}'.`
            };
        }
        const requestedTarget = scopedProjectId || argTarget;

        if (action === 'ping') {
            const res = this.resolveTarget(requestedTarget);
            if (!res.editor) {
                return { success: false, error: res.error };
            }
            const start = Date.now();
            const sceneInfo = await this.invokeEditor(res.editor, 'get_active_scene', {}, undefined, 10_000);
            if (sceneInfo?.activeScene) {
                res.editor.activeScene = sceneInfo.activeScene;
            }
            return {
                success: true,
                data: {
                    projectId: res.editor.assignedProjectId,
                    projectPath: res.editor.projectPath,
                    engineVersion: res.editor.engineVersion,
                    activeScene: res.editor.activeScene || null,
                    latencyMs: Date.now() - start,
                    scopedUrl: `http://127.0.0.1:${this.hubPort}/mcp/${encodeURIComponent(res.editor.assignedProjectId)}`
                }
            };
        }

        if (action === 'reload') {
            const targets: RegisteredEditor[] = [];
            if (requestedTarget) {
                const res = this.resolveTarget(requestedTarget);
                if (!res.editor) return { success: false, error: res.error };
                targets.push(res.editor);
            } else {
                targets.push(...this.editors.values());
            }

            const reloaded: any[] = [];
            for (const ed of targets) {
                try {
                    const r = await this.invokeEditor(ed, 'reload_tools', {}, undefined, 30_000);
                    reloaded.push({ projectId: ed.assignedProjectId, success: true, ...r });
                } catch (err: any) {
                    reloaded.push({ projectId: ed.assignedProjectId, success: false, error: err?.message || String(err) });
                }
            }
            return {
                success: reloaded.every(r => r.success),
                data: { reloaded }
            };
        }

        // Default: list
        const roster = this.getRoster().map(ed => ({
            ...ed,
            scopedUrl: `http://127.0.0.1:${this.hubPort}/mcp/${encodeURIComponent(ed.projectId)}`
        }));
        return {
            success: true,
            data: {
                mode: 'hub',
                engineFamily: this.engineFamily,
                hubPid: process.pid,
                hubPort: this.hubPort,
                hubVersion: this.hubVersion,
                hubBuildId: this.hubBuildId,
                baseUrl: `http://127.0.0.1:${this.hubPort}/mcp`,
                scopedSessionProjectId: scopedProjectId || null,
                editorCount: roster.length,
                editors: roster,
                warnings: this.getVersionWarnings()
            }
        };
    }

    /**
     * Build the MCP tools/list response:
     * - Scoped session (/mcp/:projectId): returns editor_list + ONLY that editor's tools (no projectId param injected).
     * - Unscoped session (/mcp): returns editor_list + union of connected editors' tools with optional `projectId` injected.
     */
    public getAggregatedTools(scopedProjectId?: string): ToolDefinition[] {
        const result: ToolDefinition[] = [this.getEditorListToolDefinition()];

        if (scopedProjectId) {
            const resolved = this.resolveTarget(scopedProjectId);
            if (!resolved.editor) {
                return result;
            }
            for (const tool of resolved.editor.tools) {
                result.push({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: sanitizeJsonSchemaForGemini(tool.inputSchema)
                });
            }
            return result;
        }

        const seen = new Set<string>(['editor_list']);
        for (const ed of this.editors.values()) {
            for (const tool of ed.tools) {
                if (seen.has(tool.name)) continue;
                seen.add(tool.name);
                result.push({
                    name: tool.name,
                    description: tool.description,
                    inputSchema: this.injectProjectIdProperty(sanitizeJsonSchemaForGemini(tool.inputSchema))
                });
            }
        }
        return result;
    }

    private injectProjectIdProperty(schema: any): any {
        if (!schema || typeof schema !== 'object') {
            return {
                type: 'object',
                properties: {
                    projectId: {
                        type: 'string',
                        description: 'Target Cocos project ID slug, project path, or UUID (required when 2+ editors are connected; call editor_list to view connected editors).'
                    }
                }
            };
        }
        const properties = { ...(schema.properties || {}) };
        if (!properties.projectId) {
            properties.projectId = {
                type: 'string',
                description: 'Target Cocos project ID slug, project path, or UUID (required when 2+ editors are connected; call editor_list to view connected editors).'
            };
        }
        return {
            ...schema,
            type: schema.type || 'object',
            properties
        };
    }
}
