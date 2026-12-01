import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { getProjectName, getProjectRootPath, getProjectUuid, queryAssetDb, sendToMain } from '../utils/ipc-bridge';
import { checkTypeScript } from '../utils/ts-diagnostics';

export class ProjectTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Project, build, preview server & TS tools for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'get_info').toLowerCase();
        try {
            switch (action) {
                case 'get_info': {
                    const previewPort = Editor?.PreviewServer?.previewPort ?? 7456;
                    const dirtyRes = await this.queryDirtySafe();
                    return {
                        success: true,
                        data: {
                            name: getProjectName(),
                            uuid: getProjectUuid(),
                            path: getProjectRootPath(),
                            editorVersion: Editor?.versions?.editor || Editor?.versions?.CocosCreator || '2.4.x',
                            previewPort,
                            previewUrl: `http://127.0.0.1:${previewPort}`,
                            sceneDirty: dirtyRes
                        }
                    };
                }
                case 'get_settings': {
                    const profile = Editor?.Profile?.load('project://project.json');
                    return { success: true, data: profile ? profile.getSelfData() : {} };
                }
                case 'update_settings': {
                    const profile = Editor?.Profile?.load('project://project.json');
                    if (!profile) return { success: false, error: 'project://project.json profile unavailable' };
                    for (const [k, v] of Object.entries(args?.settings || args?.updates || {})) {
                        profile.set(k, v);
                    }
                    profile.save();
                    Editor.Ipc?.sendToAll('editor:project-profile-updated');
                    return { success: true, data: profile.getSelfData() };
                }
                case 'open_build_panel': {
                    Editor?.Ipc?.sendToMain('builder:open');
                    return { success: true, message: 'Opened Builder panel' };
                }
                case 'build': {
                    let baseOpts: any = {};
                    let buildUtils: any = null;
                    try {
                        buildUtils = Editor?.require?.('app://editor/share/build-utils');
                        if (buildUtils && typeof buildUtils.getOptions === 'function') {
                            baseOpts = { ...(buildUtils.getOptions() || {}) };
                        }
                    } catch {}
                    if (!baseOpts || Object.keys(baseOpts).length === 0) {
                        try {
                            const projBuilder = Editor?.Profile?.load('project://builder.json')?.getSelfData?.() || {};
                            const localBuilder = Editor?.Profile?.load('local://builder.json')?.getSelfData?.() || {};
                            baseOpts = { ...projBuilder, ...localBuilder };
                        } catch {}
                    }

                    const overrides: any = { ...(args?.options || {}) };
                    for (const key of ['platform', 'actualPlatform', 'debug', 'buildPath', 'startScene', 'scenes', 'title']) {
                        if (args && args[key] !== undefined && overrides[key] === undefined) {
                            overrides[key] = args[key];
                        }
                    }
                    const merged: any = {
                        ...baseOpts,
                        ...overrides
                    };
                    if (!merged.platform) merged.platform = 'web-mobile';
                    if (!merged.actualPlatform) merged.actualPlatform = merged.platform;
                    if (!merged.buildPath) merged.buildPath = 'build';

                    if (!Array.isArray(merged.scenes) || merged.scenes.length === 0) {
                        const sceneAssets = await queryAssetDb<any[]>('queryAssets', 'db://assets/**/*.fire', 'scene').catch(() => []);
                        merged.scenes = (sceneAssets || []).map((s: any) => s?.uuid).filter(Boolean);
                    }
                    if (!Array.isArray(merged.scenes) || merged.scenes.length === 0) {
                        return { success: false, error: 'No scene (.fire) assets found in project for build' };
                    }
                    if (!merged.startScene || merged.scenes.indexOf(merged.startScene) === -1) {
                        merged.startScene = merged.scenes[0];
                    }
                    try {
                        buildUtils?.updateOptions?.(merged);
                    } catch {}

                    const state = await new Promise<any>((resolve, reject) => {
                        if (Editor?.Builder && typeof Editor.Builder.build === 'function') {
                            Editor.Builder.build(merged, (err: any) => err ? reject(err) : resolve({ built: true, options: merged }));
                        } else {
                            Editor?.Ipc?.sendToMain('builder:start-task', 'build', merged);
                            resolve({ started: true, options: merged });
                        }
                    });
                    return { success: true, data: state };
                }
                case 'run':
                case 'preview_start': {
                    Editor?.Ipc?.sendToPanel('scene', 'scene:play-on-device');
                    const port = Editor?.PreviewServer?.previewPort ?? 7456;
                    return { success: true, data: { previewUrl: `http://127.0.0.1:${port}` } };
                }
                case 'preview_state': {
                    const port = Editor?.PreviewServer?.previewPort ?? 7456;
                    return { success: true, data: { port, url: `http://127.0.0.1:${port}` } };
                }
                case 'preview_reload': {
                    Editor?.PreviewServer?.browserReload();
                    return { success: true, message: 'Triggered preview browser reload' };
                }
                case 'compile_watch': {
                    if (Editor?.ProjectCompiler && typeof Editor.ProjectCompiler.compileAndReload === 'function') {
                        Editor.ProjectCompiler.compileAndReload();
                        return { success: true, message: 'Triggered quick-compile & reload' };
                    }
                    await sendToMain('app:compile-project', args?.options || {}).catch(() => {});
                    return { success: true, message: 'Compile requested' };
                }
                case 'check_typescript': {
                    const result = await checkTypeScript({ maxErrors: args?.maxErrors, snippetLines: args?.snippetLines });
                    return { success: result.ok, data: result };
                }
                case 'reload_extension': {
                    const name = args?.extensionName || args?.name || 'pts-cc-mcp';
                    const pkgPath = Editor?.Package?.packagePath ? Editor.Package.packagePath(name) : null;
                    if (!pkgPath) return { success: false, error: `Package '${name}' not found` };
                    await new Promise<void>((resolve) => Editor.Package.reload(pkgPath, () => resolve()));
                    return { success: true, message: `Reloaded package '${name}'` };
                }
                default:
                    return { success: false, error: `Unknown project_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private queryDirtySafe(): Promise<boolean> {
        return new Promise((resolve) => {
            if (!Editor?.Ipc?.sendToPanel) return resolve(false);
            Editor.Ipc.sendToPanel('scene', 'scene:query-dirty-state', (err: any, state: any) => {
                resolve(!err && Boolean(state?.dirty));
            });
        });
    }
}
