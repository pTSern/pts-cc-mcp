import { ToolDefinition, ToolResponse, ToolExecutor, ProjectInfo } from '../types';
import { EditorUiManager } from '../utils/editor-ui-manager';
import { checkTypeScript } from '../utils/ts-diagnostics';
import * as fs from 'fs';
import * as path from 'path';
export class ProjectTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'project_manage',
                description: 'PROJECT MANAGEMENT: Core project operations and configuration. COMMON WORKFLOWS: get_info for project details, run for preview testing, build for deployment preparation, get_settings for configuration inspection. Note: Build operations require manual interaction due to API limitations.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['run', 'build', 'get_info', 'get_settings'],
                            description: 'Project operation: "run" = start preview/testing (requires platform) | "build" = prepare for deployment (requires buildPlatform) | "get_info" = project metadata and paths | "get_settings" = configuration by category (requires category)'
                        },
                        // For run action
                        platform: {
                            type: 'string',
                            enum: ['browser', 'simulator', 'preview'],
                            description: 'Preview platform (run action). "browser" = web preview (most common), "simulator" = device simulation, "preview" = editor preview. Recommended: browser for quick testing.',
                            default: 'browser'
                        },
                        // For build action
                        buildPlatform: {
                            type: 'string',
                            enum: ['web-mobile', 'web-desktop', 'ios', 'android', 'windows', 'mac'],
                            description: 'Target deployment platform (REQUIRED for build action). "web-mobile" = mobile web, "web-desktop" = desktop web, "ios" = iPhone/iPad, "android" = Android devices, "windows" = Windows desktop, "mac" = macOS desktop.'
                        },
                        debug: {
                            type: 'boolean',
                            description: 'Build configuration (build action). true = development build with debug info and source maps (larger size, easier debugging), false = optimized production build (smaller size, harder debugging). Recommended: true for testing.',
                            default: true
                        },
                        // For get_settings action
                        category: {
                            type: 'string',
                            enum: ['general', 'physics', 'render', 'assets'],
                            description: 'Configuration category (get_settings action). "general" = basic project settings, "physics" = physics engine config, "render" = rendering settings, "assets" = asset processing. Default: general for basic info.',
                            default: 'general'
                        }
                    },
                    required: ['action']
                }
            },
            {
                name: 'project_build_system',
                description: 'BUILD SYSTEM: Control build panel, check builder status, and manage preview servers. Use this for build-related operations and preview management.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_build_settings', 'open_build_panel', 'check_builder_status'],
                            description: 'Build system action to perform'
                        }
                    },
                    required: ['action']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'project_manage':
                return await this.handleProjectManage(args);
            case 'project_build_system':
                return await this.handleBuildSystem(args);
            case 'preview_query_state':
            case 'preview-query-state':
                return await this.handlePreviewCommand({ action: 'state' });
            case 'preview_start':
            case 'preview-start':
                return await this.handlePreviewCommand({ action: 'start', mode: args?.mode || args?.options?.mode || 'gameView' });
            case 'preview_stop':
            case 'preview-stop':
                return await this.handlePreviewCommand({ action: 'stop' });
            case 'preview_pause':
            case 'preview-pause':
                return await this.handlePreviewCommand({ action: 'pause' });
            case 'preview_resume':
            case 'preview-resume':
                return await this.handlePreviewCommand({ action: 'resume' });
            case 'scripts_check_typescript':
            case 'scripts-check-typescript':
            case 'check_typescript':
                return await this.handleCheckTypeScript(args);
            default:
                throw new Error(`Unknown tool: ${toolName}`);
        }
    }

    // New consolidated handlers
    private async handleProjectManage(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'run':
                return await this.runProject(args.platform);
            case 'build':
                return await this.buildProject({ platform: args.platform || args.buildPlatform, debug: args.debug });
            case 'get_info':
                return await this.getProjectInfo();
            case 'get_settings':
                return await this.getProjectSettings(args.category);
            case 'preview_state':
                return await this.handlePreviewCommand({ action: 'state' });
            case 'preview_start':
                return await this.handlePreviewCommand({ action: 'start', mode: args.mode || 'gameView' });
            case 'preview_stop':
                return await this.handlePreviewCommand({ action: 'stop' });
            case 'preview_pause':
                return await this.handlePreviewCommand({ action: 'pause' });
            case 'preview_resume':
                return await this.handlePreviewCommand({ action: 'resume' });
            case 'check_typescript':
                return await this.handleCheckTypeScript(args);
            case 'compile_extension':
                return await this.compileExtension(args.extensionName || args.path || args.targetPath);
            case 'reload_extension':
                return await this.reloadExtension(args.extensionName || args.name || args.path);
            default:
                return { success: false, error: `Unknown project manage action: ${action}` };
        }
    }

    public async handlePreviewCommand(command: { action: 'state' | 'start' | 'stop' | 'pause' | 'resume'; mode?: 'gameView' | 'browser' | 'simulator' }): Promise<ToolResponse> {
        try {
            if (command.action === 'start') {
                const dirty = await Editor.Message.request('scene', 'query-dirty').catch(() => false);
                if (dirty) {
                    return {
                        success: false,
                        error: 'The open scene has unsaved changes. Save the scene first (scene_manage(action="save")) before starting preview.'
                    };
                }
            }
            const result = await EditorUiManager.executePreviewCommand(command);
            return {
                success: true,
                message: `Preview command '${command.action}' executed successfully`,
                data: result
            };
        } catch (error: any) {
            return {
                success: false,
                error: error.message || String(error)
            };
        }
    }

    public async handleCheckTypeScript(args: any): Promise<ToolResponse> {
        try {
            const options = args?.options || args || {};
            const result = await checkTypeScript({
                maxErrors: options.maxErrors,
                snippetLines: options.snippetLines
            });
            return {
                success: true,
                message: result.ok ? 'TypeScript type check passed without errors' : `TypeScript type check found ${result.errorCount} error(s)`,
                data: result
            };
        } catch (error: any) {
            return {
                success: false,
                error: error.message || String(error)
            };
        }
    }

    private async handleBuildSystem(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'get_build_settings':
                return await this.getBuildSettings();
            case 'open_build_panel':
                return await this.openBuildPanel();
            case 'check_builder_status':
                return await this.checkBuilderStatus();
            default:
                return { success: false, error: `Unknown build system action: ${action}` };
        }
    }

    // Original implementation methods
    private async runProject(platform: string = 'browser'): Promise<ToolResponse> {
        // Note: Preview module is not documented in official API
        // Using fallback approach - open build panel as alternative
        try {
            await Editor.Message.request('builder', 'open');
            return {
                success: true,
                message: `Build panel opened. Nothing was started: use preview_start for an in-editor preview, or start the ${platform} build in the panel.`,
                data: {
                    started: false,
                    platform,
                    instruction: "Use the build panel to configure and start preview manually"
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async buildProject(args: any): Promise<ToolResponse> {
        const buildOptions = {
            platform: args.platform,
            debug: args.debug !== false,
            sourceMaps: args.debug !== false,
            buildPath: `build/${args.platform}`
        };

        // Note: Builder module only supports 'open' and 'query-worker-ready'
        // Building requires manual interaction through the build panel
        try {
            await Editor.Message.request('builder', 'open');
            return {
                success: true,
                message: `Build panel opened${args.platform ? ` for ${args.platform}` : ''}. The build was NOT started: the editor has no message to start a build, so it must be started in the panel.`,
                data: {
                    started: false,
                    platform: args.platform || null,
                    debug: args.debug,
                    instruction: "Use the build panel to configure and start the build process",
                    buildOptions
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async getProjectInfo(): Promise<ToolResponse> {
        const info: ProjectInfo = {
            name: Editor.Project.name,
            path: Editor.Project.path,
            uuid: Editor.Project.uuid,
            version: (Editor.Project as any).version || '1.0.0',
            cocosVersion: (Editor as any).App?.version || (Editor as any).versions?.cocos || 'Unknown'
        };

        // Note: 'query-info' API doesn't exist, using 'query-config' instead
        try {
            const additionalInfo: any = await Editor.Message.request('project', 'query-config', 'project');
            if (additionalInfo) {
                Object.assign(info, { config: additionalInfo });
            }
            return {
                success: true,
                message: `✅ Project info retrieved: ${info.name}`,
                data: info
            };
        } catch {
            // Return basic info even if detailed query fails
            return {
                success: true,
                message: `✅ Basic project info retrieved: ${info.name}`,
                data: info
            };
        }
    }

    private async getProjectSettings(category: string = 'general'): Promise<ToolResponse> {
        const configMap: Record<string, string> = {
            general: 'project',
            physics: 'physics',
            render: 'render',
            assets: 'asset-db'
        };

        void configMap; // project settings all live in the "project" config; a category is a key inside it

        try {
            const all: any = (await Editor.Message.request('project', 'query-config', 'project')) || {};
            const settings: any = category === 'all' ? all : all[category];
            if (settings === undefined) {
                return {
                    success: false,
                    error: `Unknown settings category "${category}". Valid categories: all, ${Object.keys(all).filter(k => !k.startsWith('__')).join(', ')}`
                };
            }
            return {
                success: true,
                message: `✅ ${category} settings retrieved successfully`,
                data: {
                    category: category,
                    config: settings
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async getBuildSettings(): Promise<ToolResponse> {
        try {
            const ready: boolean = await Editor.Message.request('builder', 'query-worker-ready');
            return {
                success: true,
                message: `✅ Build settings status retrieved`,
                data: {
                    builderReady: ready,
                    message: 'Build settings are limited in MCP plugin environment',
                    availableActions: [
                        'Open build panel with project_build_system action "open_build_panel"',
                        'Check builder status with project_build_system action "check_builder_status"'
                    ],
                    limitation: 'Full build configuration requires direct Editor UI access'
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async openBuildPanel(): Promise<ToolResponse> {
        try {
            await Editor.Message.request('builder', 'open');
            return {
                success: true,
                message: '✅ Build panel opened successfully'
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async checkBuilderStatus(): Promise<ToolResponse> {
        try {
            const ready: boolean = await Editor.Message.request('builder', 'query-worker-ready');
            return {
                success: true,
                message: '✅ Builder status checked successfully',
                data: {
                    ready: ready,
                    status: ready ? 'Builder worker is ready' : 'Builder worker is not ready'
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }


    private async compileExtension(targetExtension?: string): Promise<ToolResponse> {
        const projectRoot = (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path)
            ? Editor.Project.path
            : process.cwd();
        
        if (!targetExtension) {
            return { success: false, error: 'extensionName is required (extension folder name under extensions/, or its path)' };
        }
        // An unknown name must fail: falling back to the project root would "compile" the game's tsconfig instead
        let extPath = '';
        if (path.isAbsolute(targetExtension) && fs.existsSync(targetExtension)) {
            extPath = targetExtension;
        } else {
            const candidate = path.join(projectRoot, 'extensions', targetExtension);
            if (fs.existsSync(candidate)) extPath = candidate;
        }
        if (!extPath) {
            return { success: false, error: `Extension "${targetExtension}" not found under ${path.join(projectRoot, 'extensions')}` };
        }

        const tsconfig = path.join(extPath, 'tsconfig.json');
        if (!fs.existsSync(tsconfig)) {
            return { success: false, error: `tsconfig.json not found in "${extPath}"` };
        }

        const { findTscCompiler } = require('../utils/ts-diagnostics');
        const tsc = findTscCompiler(projectRoot);
        if (!tsc) {
            return { success: false, error: 'TypeScript compiler (tsc) not found in project or editor installation' };
        }

        const { execFile } = require('child_process');
        const startTime = Date.now();

        return new Promise((resolve) => {
            execFile(
                process.execPath,
                [tsc, '-p', tsconfig],
                {
                    cwd: extPath,
                    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
                    timeout: 60000
                },
                (error: Error | null, stdout: string, stderr: string) => {
                    const durationMs = Date.now() - startTime;
                    const output = `${stdout || ''}\n${stderr || ''}`.trim();
                    if (error) {
                        resolve({
                            success: false,
                            error: `TypeScript compilation failed (${durationMs}ms): ${error.message}`,
                            data: { output, durationMs }
                        });
                    } else {
                        resolve({
                            success: true,
                            message: `Compiled extension at "${path.basename(extPath)}" in ${durationMs}ms`,
                            data: { extension: path.basename(extPath), durationMs, output }
                        });
                    }
                }
            );
        });
    }

    private async reloadExtension(extensionName?: string): Promise<ToolResponse> {
        try {
            if (!extensionName) {
                return { success: false, error: 'extensionName is required to reload extension' };
            }

            if (typeof Editor !== 'undefined' && Editor.Message) {
                let pkgPath = '';
                // Resolve the package by name or path; the editor silently ignores a path it does not know
                if (typeof Editor.Package !== 'undefined' && typeof Editor.Package.getPackages === 'function') {
                    const pkgs = Editor.Package.getPackages();
                    const wanted = path.normalize(extensionName).toLowerCase();
                    const found = pkgs.find((p: any) =>
                        p.name === extensionName || (p.path && path.normalize(p.path).toLowerCase() === wanted)
                    );
                    if (found && found.path) pkgPath = found.path;
                }
                if (!pkgPath) {
                    return { success: false, error: `Extension "${extensionName}" is not registered in this editor` };
                }

                const res = await Editor.Message.request('extension', 'reload', pkgPath).catch((err: Error) => ({ error: err.message }));
                if (res && res.error) {
                    return { success: false, error: `Failed to reload extension "${extensionName}": ${res.error}` };
                }

                return {
                    success: true,
                    message: `Extension "${extensionName}" reloaded successfully`,
                    data: { extension: extensionName, path: pkgPath }
                };
            }

            return { success: false, error: 'Editor message bus not available' };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to reload extension: ${msg}` };
        }
    }
}