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
import { getProjectRootPath, getProjectUuid, queryAssetDb } from './utils/ipc-bridge';
import { isChromiumAvailable } from './utils/chromium-checker';
import { IntentDispatcher } from './tools/intent-dispatcher';
import { SceneTools } from './tools/scene-tools';
import { NodeTools } from './tools/node-tools';
import { ComponentTools } from './tools/component-tools';
import { PrefabTools } from './tools/prefab-tools';
import { UIBuilderTools } from './tools/ui-builder-tools';
import { AnimationTools } from './tools/animation-tools';
import { AssetAdvancedTools } from './tools/asset-advanced-tools';
import { ValidationTools } from './tools/validation-tools';
import { BatchTools } from './tools/batch-tools';
import { ProjectTools } from './tools/project-tools';
import { SceneViewTools } from './tools/scene-view-tools';
import { DebugTools } from './tools/debug-tools';
import { PreferencesTools } from './tools/preferences-tools';
import { BroadcastTools } from './tools/broadcast-tools';
import { KnowledgeTools } from './tools/knowledge-tools';
import { BrowserTools } from './tools/browser-tools';

/**
 * In-editor tool execution runtime for Cocos Creator 2.4.x (v2.4.5 - v2.4.12+).
 * Separated from HTTP transport so the shared 2x Hub Daemon can route calls across
 * multiple concurrent Creator 2.4 editors.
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
            return pkg.version || '2.0.0';
        } catch {
            return '2.0.0';
        }
    }

    public getProjectIdentity(): {
        projectPath: string;
        projectUuid: string;
        engineVersion: string;
        extensionVersion: string;
    } {
        const projectPath = getProjectRootPath();
        let projectUuid = getProjectUuid();
        let engineVersion = '2.4.x';

        if (typeof Editor !== 'undefined' && Editor.versions) {
            const v = Editor.versions.CocosCreator || Editor.versions.editor || Editor.versions.cocos;
            if (v) engineVersion = String(v);
        }

        try {
            const projJsonPath = path.join(projectPath, 'project.json');
            if (fs.existsSync(projJsonPath)) {
                const pj = JSON.parse(fs.readFileSync(projJsonPath, 'utf8'));
                if (!projectUuid && pj.id) projectUuid = String(pj.id);
                if (engineVersion === '2.4.x' && pj.version) engineVersion = String(pj.version);
            }
        } catch {}

        return {
            projectPath,
            projectUuid,
            engineVersion,
            extensionVersion: this.getExtensionVersion()
        };
    }

    public initializeTools(): void {
        this.tools = {
            scene: new SceneTools(),
            node: new NodeTools(),
            component: new ComponentTools(),
            prefab: new PrefabTools(),
            uiBuilder: new UIBuilderTools(),
            animation: new AnimationTools(),
            assetAdvanced: new AssetAdvancedTools(),
            validation: new ValidationTools(),
            batch: new BatchTools(),
            project: new ProjectTools(),
            sceneView: new SceneViewTools(),
            debug: new DebugTools(),
            preferences: new PreferencesTools(),
            broadcast: new BroadcastTools(),
            knowledge: new KnowledgeTools(),
            browser: new BrowserTools()
        };
        this.intentDispatcher = new IntentDispatcher(this.tools);
    }

    public setupTools(): void {
        const all = this.intentDispatcher ? this.intentDispatcher.getIntentTools() : [];
        if (!this.enabledTools || this.enabledTools.length === 0) {
            this.toolsList = [...all];
        } else {
            const enabledNames = new Set(this.enabledTools.map(t => t.name || `${t.category}_${t.name}`));
            this.toolsList = all.filter(t => enabledNames.has(t.name));
            if (this.toolsList.length === 0) {
                this.toolsList = [...all];
            }
        }
        const chromiumActive = isChromiumAvailable();
        this.toolsList = this.toolsList.filter(t => chromiumActive || t.name !== 'browser_manage');
    }

    public getAvailableTools(): ToolDefinition[] {
        const chromiumActive = isChromiumAvailable();
        return this.toolsList
            .filter(t => chromiumActive || t.name !== 'browser_manage')
            .map(tool => ({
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
            if (typeof Editor !== 'undefined' && Editor.currentSceneUuid) {
                const url = Editor.assetdb?.uuidToUrl ? Editor.assetdb.uuidToUrl(Editor.currentSceneUuid) : '';
                return url || String(Editor.currentSceneUuid);
            }
        } catch {}
        return undefined;
    }

    public async readResource(params: any): Promise<any> {
        const kind = params?.kind;
        if (kind === 'assets') {
            const ccType = params?.ccType ? String(params.ccType) : null;
            const res = await queryAssetDb<any[]>('queryAssets', 'db://assets/**/*', ccType).catch(() => []);
            return res || [];
        }
        if (kind === 'scene_hierarchy') {
            const res = await this.tools.scene.execute('hierarchy', { maxDepth: 10, includeComponents: true });
            return res?.data || res || {};
        }
        return { error: `Unknown resource kind: ${kind}` };
    }

    public async executeToolCall(
        toolName: string,
        args: any,
        headers?: McpRequestHeaders
    ): Promise<any> {
        const activeCtx = getCurrentToolCallContext();
        if (activeCtx && activeCtx.lifecycleState === 'running' && headers === undefined) {
            return await this.dispatchInternal(toolName, args);
        }

        return await runWithMcpToolCallContext(headers, async () => {
            try {
                return await this.dispatchInternal(toolName, args);
            } finally {
                try {
                    await completeMcpToolCallContext();
                } catch (finErr) {
                    console.error('[EditorToolRuntime] Tool finalization failed:', finErr);
                }
            }
        });
    }

    private async dispatchInternal(toolName: string, args: any): Promise<any> {
        if (!this.intentDispatcher) {
            throw new Error('IntentDispatcher not initialized');
        }
        const start = Date.now();
        try {
            const result = await this.intentDispatcher.execute(toolName, args);
            if (this.settings.enableDebugLog) {
                console.log(`[EditorToolRuntime:2x] Executed ${toolName} in ${Date.now() - start}ms`);
            }
            return result;
        } catch (err: any) {
            console.error(`[EditorToolRuntime:2x] Failed ${toolName} in ${Date.now() - start}ms:`, err);
            throw err;
        }
    }

    public dispose(): void {
        try {
            this.tools?.browser?.killSidecar?.();
        } catch {}
    }
}
