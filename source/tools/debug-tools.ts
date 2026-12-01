import * as fs from 'fs';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { sendToMain } from '../utils/ipc-bridge';

export class DebugTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Console logs, compiler diagnostics & system info for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'get_logs').toLowerCase();
        try {
            switch (action) {
                case 'get_logs':
                case 'search_logs': {
                    // Creator 2.4 maintains the full console buffer via editor:console-query
                    const logs: any[] = await sendToMain('editor:console-query').catch(() => []);
                    const limit = typeof args?.limit === 'number' ? args.limit : 100;
                    const levelFilter = args?.level ? String(args.level).toLowerCase() : '';
                    const query = args?.query || args?.pattern ? String(args.query || args.pattern).toLowerCase() : '';

                    let filtered = Array.isArray(logs) ? logs : [];
                    if (levelFilter) filtered = filtered.filter(l => String(l.type || '').toLowerCase() === levelFilter);
                    if (query) filtered = filtered.filter(l => String(l.message || '').toLowerCase().includes(query));
                    return {
                        success: true,
                        data: {
                            total: filtered.length,
                            logs: filtered.slice(-limit)
                        }
                    };
                }
                case 'clear_logs': {
                    if (typeof Editor?.clearLog === 'function') Editor.clearLog();
                    else Editor?.Ipc?.sendToMain('console:clear');
                    return { success: true, message: 'Console cleared' };
                }
                case 'read_log_file': {
                    const logPath = Editor?.logfile || '';
                    if (!logPath || !fs.existsSync(logPath)) {
                        return { success: false, error: 'Editor.logfile not found' };
                    }
                    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/);
                    const tail = typeof args?.lines === 'number' ? args.lines : 200;
                    return { success: true, data: { logPath, content: lines.slice(-tail).join('\n') } };
                }
                case 'system_info': {
                    return {
                        success: true,
                        data: {
                            platform: process.platform,
                            arch: process.arch,
                            nodeVersion: process.versions.node,
                            electronVersion: process.versions.electron || '',
                            editorVersions: Editor?.versions || {}
                        }
                    };
                }
                case 'compile_status': {
                    const compiler = Editor?.ProjectCompiler;
                    const errors = compiler && compiler.errorScripts ? compiler.errorScripts : {};
                    return {
                        success: true,
                        data: {
                            compiling: Boolean(compiler?.compiling),
                            errorCount: Object.keys(errors).length,
                            errorScripts: errors
                        }
                    };
                }
                case 'profiler_snapshot': {
                    return {
                        success: true,
                        data: {
                            memoryUsage: process.memoryUsage(),
                            uptimeSec: process.uptime(),
                            previewPort: Editor?.PreviewServer?.previewPort ?? 7456
                        }
                    };
                }
                default:
                    return { success: false, error: `Unknown debug_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
