import * as fs from 'fs';
import * as path from 'path';
import { MCPServerSettings, ToolDefinition } from './types';
import { sanitizeJsonSchemaForGemini } from './utils/schema-compat';
import {
    runWithMcpToolCallContext,
    completeMcpToolCallContext,
    getCurrentToolCallContext,
    McpRequestHeaders
} from './tool-call-context';
import { IntentDispatcher } from './tools/intent-dispatcher';
import { isNexusAvailable } from './utils/nexus-checker';
import { isChromiumAvailable } from './utils/chromium-checker';
import { isEcsAvailable } from './utils/ecs-checker';
import { isPtsAssetAvailable } from './utils/pts-asset-checker';

declare const Editor: any;

/**
 * In-editor tool execution runtime for Cocos Creator 3.x.
 * Separated from MCP HTTP transport so a single detached Hub Daemon can route
 * requests across multiple concurrent Cocos Creator editors.
 */
export class EditorToolRuntime {
    private settings: MCPServerSettings;
    private tools: Record<string, any> = {};
    private intentDispatcher: IntentDispatcher | null = null;
    private toolsList: ToolDefinition[] = [];
    private enabledTools: any[] = [];

    constructor(settings: MCPServerSettings) {
        this.settings = settings;
        this.initializeTools();
        this.setupTools();
    }

    public updateSettings(settings: MCPServerSettings): void {
        this.settings = settings;
    }

    public getSettings(): MCPServerSettings {
        return this.settings;
    }

    public getExtensionVersion(): string {
        try {
            const pkgPath = path.join(__dirname, '..', 'package.json');
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            return pkg.version || '1.9.0';
        } catch {
            return '1.9.0';
        }
    }

    public getProjectIdentity(): {
        projectPath: string;
        projectUuid: string;
        engineVersion: string;
        extensionVersion: string;
    } {
        let projectPath = '';
        let projectUuid = '';
        let engineVersion = '3.8.x';

        if (typeof Editor !== 'undefined') {
            if (Editor.Project?.path) {
                projectPath = Editor.Project.path;
            }
            if (Editor.Project?.uuid) {
                projectUuid = Editor.Project.uuid;
            }
            if (Editor.App?.version) {
                // Editor.versions has no "editor" entry in 3.8; the editor version lives on Editor.App
                engineVersion = String(Editor.App.version);
            } else if (Editor.versions?.editor) {
                engineVersion = String(Editor.versions.editor);
            } else if (Editor.versions?.cocos) {
                engineVersion = String(Editor.versions.cocos);
            }
        }

        if (!projectPath) {
            projectPath = path.resolve(__dirname, '../../..');
        }

        if (!projectUuid) {
            try {
                const projPkgPath = path.join(projectPath, 'package.json');
                if (fs.existsSync(projPkgPath)) {
                    const projPkg = JSON.parse(fs.readFileSync(projPkgPath, 'utf8'));
                    if (projPkg.uuid) projectUuid = String(projPkg.uuid);
                    if (engineVersion === '3.8.x' && projPkg.creator?.version) {
                        engineVersion = String(projPkg.creator.version);
                    }
                }
            } catch {}
        }

        return {
            projectPath,
            projectUuid,
            engineVersion,
            extensionVersion: this.getExtensionVersion()
        };
    }

    public initializeTools(): void {
        try {
            console.log('[EditorToolRuntime] Initializing tools...');
            // Invalidate only tool & utility caches (keep hub/editor-client sockets intact)
            Object.keys(require.cache).forEach(cacheKey => {
                const normalized = cacheKey.replace(/\\/g, '/');
                if (
                    normalized.includes('pts-cc-mcp') &&
                    (normalized.includes('/tools/') || normalized.includes('/utils/'))
                ) {
                    delete require.cache[cacheKey];
                }
            });

            const toolModules: Record<string, string> = {
                scene: './tools/scene-tools',
                node: './tools/node-tools',
                component: './tools/component-tools',
                prefab: './tools/prefab-tools',
                project: './tools/project-tools',
                debug: './tools/debug-tools',
                preferences: './tools/preferences-tools',
                broadcast: './tools/broadcast-tools',
                sceneView: './tools/scene-view-tools',
                referenceImage: './tools/reference-image-tools',
                assetAdvanced: './tools/asset-advanced-tools',
                validation: './tools/validation-tools',
                nexus: './tools/nexus-tools',
                animgraph: './tools/animgraph-tools',
                animation: './tools/animation-tools',
                batch: './tools/batch-tools',
                knowledge: './tools/knowledge-tools',
                uiBuilder: './tools/ui-builder-tools',
                browser: './tools/browser-tools',
                ecs: './tools/ecs-tools',
                ptsAsset: './tools/pts-asset-tools'
            };

            this.tools = {};
            for (const [key, modPath] of Object.entries(toolModules)) {
                try {
                    const resolved = require.resolve(modPath);
                    delete require.cache[resolved];
                    const mod = require(modPath);
                    const exportKey = Object.keys(mod).find(k => k.toLowerCase().endsWith('tools')) || Object.keys(mod)[0];
                    if (exportKey && typeof mod[exportKey] === 'function') {
                        this.tools[key] = new mod[exportKey]();
                    }
                } catch (e) {
                    console.error(`[EditorToolRuntime] Failed to load tool ${key}:`, e);
                }
            }

            try {
                const intentDispPath = require.resolve('./tools/intent-dispatcher');
                delete require.cache[intentDispPath];
                const { IntentDispatcher: FreshIntentDispatcher } = require('./tools/intent-dispatcher');
                this.intentDispatcher = new FreshIntentDispatcher(this.tools);
            } catch {
                this.intentDispatcher = new IntentDispatcher(this.tools);
            }
            console.log('[EditorToolRuntime] Tools & Unified Intent Dispatcher initialized');
        } catch (error) {
            console.error('[EditorToolRuntime] Error initializing tools:', error);
            throw error;
        }
    }

    public setupTools(): void {
        this.toolsList = [];

        if (this.intentDispatcher) {
            const intentTools = this.intentDispatcher.getIntentTools();
            if (!this.enabledTools || this.enabledTools.length === 0) {
                this.toolsList = [...intentTools];
            } else {
                // The enable list holds legacy names ("node_create", category "node"); an intent tool is listed
                // when its own name, or the legacy category it is built on, is enabled.
                const enabledNames = new Set<string>();
                for (const t of this.enabledTools) {
                    if (t?.name) enabledNames.add(String(t.name));
                    if (t?.category) enabledNames.add(String(t.category));
                    if (t?.category && t?.name) enabledNames.add(`${t.category}_${t.name}`);
                }
                // Intent tools whose name does not start with their legacy category
                const categoryOf: Record<string, string[]> = {
                    batch_execute: ['batch'],
                    anim_manage: ['animation', 'animgraph'],
                    asset_manage: ['asset', 'assetAdvanced'],
                    ui_builder: ['ui', 'uiBuilder'],
                    scene_view_control: ['scene', 'sceneView', 'referenceImage'],
                    knowledge_query: ['knowledge'],
                    pts_asset_manage: ['pts', 'ptsAsset'],
                    spine_manage: ['spine', 'component']
                };
                this.toolsList = intentTools.filter(tool => {
                    if (enabledNames.has(tool.name)) return true;
                    const categories = categoryOf[tool.name] || [tool.name.split('_')[0]];
                    for (const en of enabledNames) {
                        if (categories.some(category => en === category || en.startsWith(`${category}_`))) return true;
                    }
                    return false;
                });
                if (this.toolsList.length === 0) {
                    this.toolsList = [...intentTools];
                }
            }
        } else {
            for (const [category, toolSet] of Object.entries(this.tools)) {
                const tools = toolSet.getTools();
                for (const tool of tools) {
                    this.toolsList.push({
                        name: `${category}_${tool.name}`,
                        description: tool.description,
                        inputSchema: tool.inputSchema
                    });
                }
            }
        }

        this.toolsList = this.filterOptionalTools(this.toolsList);
    }

    private filterOptionalTools(list: ToolDefinition[]): ToolDefinition[] {
        const nexusActive = isNexusAvailable();
        const chromiumActive = isChromiumAvailable();
        const ecsActive = isEcsAvailable();
        const ptsAssetActive = isPtsAssetAvailable();

        return list.filter(tool =>
            (nexusActive || tool.name !== 'nexus_manage') &&
            (chromiumActive || tool.name !== 'browser_manage') &&
            (ecsActive || tool.name !== 'ecs_manage') &&
            (ptsAssetActive || tool.name !== 'pts_asset_manage')
        );
    }

    public getAvailableTools(): ToolDefinition[] {
        return this.filterOptionalTools(this.toolsList).map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: sanitizeJsonSchemaForGemini(tool.inputSchema)
        }));
    }

    public updateEnabledTools(enabledTools: any[]): void {
        this.enabledTools = enabledTools || [];
        this.setupTools();
    }

    public async reloadTools(): Promise<{ toolCount: number }> {
        this.initializeTools();
        this.setupTools();
        return { toolCount: this.getAvailableTools().length };
    }

    public async getActiveScene(): Promise<string | undefined> {
        try {
            if (typeof Editor !== 'undefined' && Editor.Message) {
                const uuid = await Editor.Message.request('scene', 'query-current-scene');
                if (uuid) {
                    const info = await Editor.Message.request('asset-db', 'query-asset-info', uuid);
                    return info?.url || info?.name || String(uuid);
                }
            }
        } catch {}
        return undefined;
    }

    public async readResource(params: any): Promise<any> {
        if (typeof Editor === 'undefined' || !Editor.Message) {
            return { error: 'Editor IPC unavailable' };
        }
        const kind = params?.kind;
        if (kind === 'assets') {
            const ccType = String(params?.ccType || '');
            const assets = await Editor.Message.request('asset-db', 'query-assets', { ccType });
            return assets || [];
        }
        if (kind === 'scene_hierarchy') {
            const tree = await Editor.Message.request('scene', 'query-node-tree');
            return tree || {};
        }
        return { error: `Unknown resource kind: ${kind}` };
    }

    public async executeToolCall(
        toolName: string,
        args: any,
        headers?: McpRequestHeaders
    ): Promise<any> {
        // Reuse active outer context for nested internal calls (e.g., BatchTools / PrefabTools)
        // so outer request headers and finalizers are preserved.
        const activeCtx = getCurrentToolCallContext();
        if (activeCtx && activeCtx.lifecycleState === 'running' && headers === undefined) {
            return await this.dispatchToolCallInternal(toolName, args);
        }

        return await this.runInTurn(toolName, () => runWithMcpToolCallContext(headers, async () => {
            try {
                return await this.dispatchToolCallInternal(toolName, args);
            } finally {
                try {
                    await completeMcpToolCallContext();
                } catch (finErr) {
                    console.error('[EditorToolRuntime] Tool finalization failed:', finErr);
                }
            }
        }));
    }

    /** Tools that never touch the scene or the asset database: they may run beside anything else. */
    private static readonly UNQUEUED_TOOLS = new Set(['browser_manage', 'knowledge_query']);
    /**
     * A call that has not answered after this long is answered with an error and gives its turn away.
     * Just under the Hub's own 120 s limit, so the client reads this message instead of a bare timeout.
     */
    private static readonly TURN_LIMIT_MS = 110_000;
    private turnQueue: Promise<void> = Promise.resolve();

    /**
     * One editor call at a time, in the order the calls arrived.
     * An AI client often sends several calls together; run side by side they interleave inside the editor
     * ("enter prefab, edit, save, exit" mixed with another edit). Calls made from inside a call (batch steps)
     * do not come through here, so they cannot wait on their own caller.
     */
    private runInTurn<T>(toolName: string, run: () => Promise<T>): Promise<T> {
        if (EditorToolRuntime.UNQUEUED_TOOLS.has(toolName)) {
            return run();
        }
        const previous = this.turnQueue;
        let endTurn: () => void = () => undefined;
        const turn = new Promise<void>(resolve => { endTurn = resolve; });
        this.turnQueue = previous.then(() => turn);
        return previous.then(() => new Promise<T>((resolve, reject) => {
            let settled = false;
            const finish = (action: () => void) => {
                if (settled) return;
                settled = true;
                clearTimeout(limit);
                endTurn();
                action();
            };
            // A frozen scene process never answers: say so, and let the next call have its turn
            const limit = setTimeout(() => finish(() => resolve({
                success: false,
                error: `${toolName} got no answer from the editor within ${Math.round(EditorToolRuntime.TURN_LIMIT_MS / 1000)} s. `
                    + 'The scene process may be busy or frozen; if the scene view does not respond, reload the editor (Developer > Reload).'
            } as any)), EditorToolRuntime.TURN_LIMIT_MS);
            run().then(value => finish(() => resolve(value)), err => finish(() => reject(err)));
        }));
    }

    private async dispatchToolCallInternal(toolName: string, args: any): Promise<any> {
        if (this.intentDispatcher) {
            const start = Date.now();
            try {
                const result = await this.intentDispatcher.execute(toolName, args);
                if (this.settings.enableDebugLog) {
                    console.log(`[EditorToolRuntime] Executed ${toolName} via IntentDispatcher in ${Date.now() - start}ms`);
                }
                return result;
            } catch (err: any) {
                console.error(`[EditorToolRuntime] Failed ${toolName} in ${Date.now() - start}ms:`, err);
                throw err;
            }
        }

        if (toolName === 'editor_batch_execute' || toolName === 'batch_execute') {
            if (this.tools['batch']) {
                return await this.tools['batch'].execute('execute', args);
            }
        }
        if (toolName === 'animgraph_manage' && this.tools['animgraph']) {
            return await this.tools['animgraph'].execute('manage', args);
        }
        if ((toolName === 'editor_compile_status' || toolName === 'compile_status') && this.tools['debug']) {
            return await this.tools['debug'].execute('compile_status', args);
        }
        if (toolName === 'spine_setup' && this.tools['component']) {
            return await this.tools['component'].execute('spine_setup', args);
        }

        const parts = toolName.split('_');
        const category = parts[0];
        const toolMethodName = parts.slice(1).join('_');

        if (this.tools[category]) {
            return await this.tools[category].execute(toolMethodName, args);
        }

        throw new Error(`Tool ${toolName} not found`);
    }
}
