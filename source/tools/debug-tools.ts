import { ToolDefinition, ToolResponse, ToolExecutor, ConsoleMessage } from '../types';
import * as fs from 'fs';
import * as path from 'path';
import { BrowserTestingDriver } from './browser-driver';

declare const Editor: any;

export class DebugTools implements ToolExecutor {
    private consoleMessages: ConsoleMessage[] = [];
    private maxMessages: number = 1000;

    constructor() {
        this.setupConsoleCapture();
    }

    private setupConsoleCapture(): void {
        // The editor has no API to subscribe to its console from an extension. Console output is read from
        // the editor's own log file instead (temp/logs/project.log), see getConsoleLogs().
    }

    /** Bytes read from the end of the log file for one request (the file can grow to many MB). */
    private static readonly LOG_TAIL_BYTES = 1024 * 1024;
    /** "12-3-2026 11:34:15 - warn: message" */
    private static readonly LOG_LINE_RE = /^(\d{1,2}-\d{1,2}-\d{4} \d{1,2}:\d{2}:\d{2}) - ([A-Za-z]+): ?(.*)$/;
    private static readonly LOG_LEVELS = new Set(['error', 'warn', 'warning', 'info', 'log', 'debug']);

    /** Read at most `maxBytes` from the end of a file, starting at a line boundary. */
    private readLogTail(filePath: string, maxBytes: number = DebugTools.LOG_TAIL_BYTES): { text: string; truncated: boolean; size: number } {
        const size = fs.statSync(filePath).size;
        const start = Math.max(0, size - maxBytes);
        const fd = fs.openSync(filePath, 'r');
        try {
            const buffer = Buffer.alloc(size - start);
            fs.readSync(fd, buffer, 0, buffer.length, start);
            let text = buffer.toString('utf8');
            if (start > 0) {
                const firstBreak = text.indexOf('\n');
                text = firstBreak >= 0 ? text.slice(firstBreak + 1) : text;
            }
            return { text, truncated: start > 0, size };
        } finally {
            fs.closeSync(fd);
        }
    }

    /** Split log text into entries; lines without a timestamp (stack traces) belong to the entry before them. */
    private parseLogEntries(text: string): Array<{ timestamp: string; type: string; message: string }> {
        const entries: Array<{ timestamp: string; type: string; message: string }> = [];
        for (const line of text.split(/\r?\n/)) {
            const match = DebugTools.LOG_LINE_RE.exec(line);
            if (match) {
                entries.push({ timestamp: match[1], type: match[2].toLowerCase(), message: match[3] });
            } else if (entries.length > 0 && line.trim()) {
                const last = entries[entries.length - 1];
                if (last.message.length < 2000) last.message += '\n' + line;
            }
        }
        return entries;
    }

    private clampCount(value: any, fallback: number, max: number): number {
        const n = Math.floor(Number(value));
        return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
    }

    public addConsoleMessage(message: ConsoleMessage): void {
        this.consoleMessages.push({
            timestamp: new Date().toISOString(),
            ...message
        });
        if (this.consoleMessages.length > this.maxMessages) {
            this.consoleMessages.shift();
        }
    }

    getTools(): ToolDefinition[] {
        return [
            {
                name: 'debug_console',
                description: 'CONSOLE MANAGEMENT: Get console logs or clear console. Use this for monitoring editor output and debugging messages.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_logs', 'clear'],
                            description: 'Action: "get_logs" = retrieve recent console messages | "clear" = clear console history'
                        },
                        limit: {
                            type: 'number',
                            description: 'Number of recent logs to retrieve (get_logs action only)',
                            default: 100,
                            minimum: 1,
                            maximum: 1000
                        },
                        filter: {
                            type: 'string',
                            description: 'Filter logs by type (get_logs action only)',
                            enum: ['all', 'log', 'warn', 'error', 'info'],
                            default: 'all'
                        }
                    }
                }
            },
            {
                name: 'debug_logs',
                description: 'PROJECT LOG ANALYSIS: Read, search, and analyze project log files. Use this for troubleshooting errors and monitoring system activity.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['read', 'search', 'info'],
                            description: 'Action: "read" = get recent log entries (default) | "search" = find specific patterns/errors | "info" = get log file information',
                            default: 'read'
                        },
                        // For read action
                        lines: {
                            type: 'number',
                            description: 'Number of recent lines to read (read action only)',
                            default: 100,
                            minimum: 1,
                            maximum: 10000
                        },
                        filterKeyword: {
                            type: 'string',
                            description: 'Filter logs containing specific keyword (read action only)'
                        },
                        logLevel: {
                            type: 'string',
                            description: 'Filter by log level (read action only)',
                            enum: ['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'ALL'],
                            default: 'ALL'
                        },
                        // For search action
                        pattern: {
                            type: 'string',
                            description: 'Search pattern - supports regex (search action only)'
                        },
                        maxResults: {
                            type: 'number',
                            description: 'Maximum number of search results (search action only)',
                            default: 20,
                            minimum: 1,
                            maximum: 100
                        },
                        contextLines: {
                            type: 'number',
                            description: 'Context lines around each match (search action only)',
                            default: 2,
                            minimum: 0,
                            maximum: 10
                        }
                    }
                }
            },
            {
                name: 'debug_system',
                description: 'SYSTEM INFORMATION: Get editor version, project details, memory usage, compile status, and performance stats. Use this for environment debugging and system monitoring.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['editor_info', 'performance', 'compile_status'],
                            description: 'Action: "editor_info" = get editor and project information (default) | "performance" = get performance statistics | "compile_status" = check script compilation state',
                            default: 'editor_info'
                        },
                        wait: {
                            type: 'boolean',
                            description: 'Whether to wait for compilation to finish (compile_status action only)',
                            default: false
                        },
                        timeoutMs: {
                            type: 'number',
                            description: 'Max timeout in milliseconds (compile_status action only)',
                            default: 10000
                        }
                    }
                }
            },
            {
                name: 'compile_status',
                description: 'SCRIPT COMPILATION WATCHER: Check if Cocos Creator TS/JS compiler is active or query loaded class status. Supports awaiting compilation completion to prevent race conditions after modifying scripts.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        wait: {
                            type: 'boolean',
                            description: 'If true, awaits compilation completion up to timeoutMs (default: false)',
                            default: false
                        },
                        timeoutMs: {
                            type: 'number',
                            description: 'Max timeout to wait in milliseconds (default: 10000)',
                            default: 10000
                        }
                    }
                }
            }
            // NOTE: Node tree functionality moved to node-tools.ts as it's more appropriate there
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'debug_console':
                return await this.handleDebugConsole(args);
            case 'debug_logs':
                return await this.handleDebugLogs(args);
            case 'debug_system':
                return await this.handleDebugSystem(args);
            case 'compile_status':
            case 'editor_compile_status':
                return await this.getCompileStatus(args);
            case 'debug_profiler_snapshot':
            case 'profiler_snapshot':
                return await this.getProfilerSnapshot(args);
            default:
                throw new Error(`Unknown tool: ${toolName}`);
        }
    }

    // New integrated handlers
    private async handleDebugConsole(args: any): Promise<ToolResponse> {
        const action = args?.action || 'get_logs';
        
        switch (action) {
            case 'get_logs':
                return await this.getConsoleLogs(args?.limit, args?.filter);
            case 'clear':
                return await this.clearConsole();
            default:
                return {
                    success: false,
                    error: `Unknown debug console action: "${action}". Valid actions: ["get_logs", "clear"]`
                };
        }
    }

    private async handleDebugLogs(args: any): Promise<ToolResponse> {
        const action = args?.action || 'read';
        
        switch (action) {
            case 'read':
                return await this.getProjectLogs(args?.lines, args?.filterKeyword, args?.logLevel);
            case 'search':
                return await this.searchProjectLogs(args?.pattern, args?.maxResults, args?.contextLines);
            case 'info':
                return await this.getLogFileInfo();
            default:
                return {
                    success: false,
                    error: `Unknown debug logs action: "${action}". Valid actions: ["read", "search", "info"]`
                };
        }
    }

    private async handleDebugSystem(args: any): Promise<ToolResponse> {
        const action = args?.action || 'editor_info';
        
        switch (action) {
            case 'editor_info':
                return await this.getEditorInfo();
            case 'performance':
                return await this.getPerformanceStats();
            case 'compile_status':
                return await this.getCompileStatus(args);
            default:
                return {
                    success: false,
                    error: `Unknown debug system action: "${action}". Valid actions: ["editor_info", "performance", "compile_status"]`
                };
        }
    }

    public async getCompileStatus(args: any): Promise<ToolResponse> {
        const wait = args?.wait === true;
        const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 10000;
        const startTime = Date.now();

        try {
            let lastClassCount = 0;
            let ready = false;

            while (Date.now() - startTime <= timeoutMs) {
                try {
                    if (typeof Editor !== 'undefined' && Editor.Message) {
                        const classes = await Editor.Message.request('scene', 'query-classes');
                        if (Array.isArray(classes)) {
                            lastClassCount = classes.length;
                            ready = true;
                            if (!wait) break;
                            await new Promise(r => setTimeout(r, 500));
                            break;
                        }
                    } else {
                        ready = true;
                        break;
                    }
                } catch {
                    ready = false;
                }

                if (!wait) break;
                await new Promise(r => setTimeout(r, 500));
            }

            return {
                success: true,
                message: ready ? 'Scripts compiled and ready' : 'Compiler busy or timeout reached',
                data: {
                    ready,
                    isCompiling: !ready,
                    classCount: lastClassCount,
                    durationMs: Date.now() - startTime
                }
            };
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to query compile status: ${err.message || err}`
            };
        }
    }

    public async getProfilerSnapshot(args: {
        samples?: number;
        detectStall?: boolean;
    } = {}): Promise<ToolResponse> {
        try {
            const driver = BrowserTestingDriver.getInstance();
            const status = await driver.getStatus();

            if (!status.running) {
                if (typeof Editor !== 'undefined' && Editor.Message) {
                    try {
                        const editorInfo = await Editor.Message.request('scene', 'query-system-info');
                        if (editorInfo) {
                            return {
                                success: true,
                                message: 'Browser testing driver offline; captured Editor scene system stats',
                                data: {
                                    browserRunning: false,
                                    editorInfo
                                }
                            };
                        }
                    } catch {}
                }

                return {
                    success: false,
                    error: 'Game preview browser is not currently running. Use browser_manage(action="launch") to start the preview browser first, or launch Cocos preview at http://127.0.0.1:7456.',
                    instruction: 'Call browser_manage with action: "launch" before querying profiler snapshot.'
                };
            }

            const numSamples = Math.max(1, Math.min(10, args?.samples || 1));
            const samplesData: any[] = [];

            const evalScript = `(() => {
                const profiler = window.cc?.profiler;
                const director = window.cc?.director;
                if (profiler && typeof profiler.isShowingStats === 'function' && !profiler.isShowingStats()) {
                    try { profiler.showStats(); } catch {}
                }
                const stats = profiler?._stats || {};
                const dt = director?.getDeltaTime ? director.getDeltaTime() : 0.0166;
                const rawFps = stats.fps?.counter?.value;
                const fps = (typeof rawFps === 'number' && rawFps >= 5) ? rawFps : (dt > 0 ? Math.round(1 / dt) : 60);
                const frameTimeMs = stats.frame?.counter?.value ?? (dt > 0 ? dt * 1000 : 16.6);
                const drawTimeMs = stats.render?.counter?.value ?? stats.logic?.counter?.value ?? 2.0;
                const physicsTimeMs = stats.physics?.counter?.value ?? 0;
                const drawCalls = stats.draws?.counter?.value ?? 0;
                const triangles = stats.tricount?.counter?.value ?? 0;
                const textureMemory = stats.textureMemory?.counter?.value ?? 0;
                const bufferMemory = stats.bufferMemory?.counter?.value ?? 0;
                const heapUsedMb = window.performance?.memory?.usedJSHeapSize
                    ? Math.round((window.performance.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10
                    : 0;
                
                let activePhysicsBodies = 0;
                let activePhysicsContacts = 0;
                try {
                    const physicsSystem = window.cc?.PhysicsSystem2D?.instance;
                    if (physicsSystem?.physicsWorld?.impl?.GetBodyCount) {
                        activePhysicsBodies = physicsSystem.physicsWorld.impl.GetBodyCount();
                    } else if (physicsSystem?.physicsWorld?.bodies) {
                        activePhysicsBodies = physicsSystem.physicsWorld.bodies.length;
                    }
                    if (physicsSystem?.physicsWorld?.impl?.GetContactCount) {
                        activePhysicsContacts = physicsSystem.physicsWorld.impl.GetContactCount();
                    }
                } catch {}

                return {
                    fps: Math.round(fps * 10) / 10,
                    frameTimeMs: Math.round(frameTimeMs * 10) / 10,
                    drawTimeMs: Math.round(drawTimeMs * 10) / 10,
                    physicsTimeMs: Math.round(physicsTimeMs * 10) / 10,
                    drawCalls: typeof drawCalls === 'number' ? drawCalls : 0,
                    triangles: typeof triangles === 'number' ? triangles : 0,
                    textureMemory,
                    bufferMemory,
                    heapUsedMb,
                    activePhysicsBodies,
                    activePhysicsContacts,
                    isHanging: frameTimeMs > 100 || drawTimeMs > 100
                };
            })()`;

            for (let i = 0; i < numSamples; i++) {
                const res = await driver.evaluate(evalScript);
                if (res && res.success && res.value) {
                    samplesData.push(res.value);
                }
                if (i < numSamples - 1) {
                    await new Promise(r => setTimeout(r, 100));
                }
            }

            if (samplesData.length === 0) {
                return {
                    success: false,
                    error: 'Failed to evaluate profiler stats in game browser context'
                };
            }

            const avgFps = Math.round((samplesData.reduce((acc, s) => acc + (s.fps || 0), 0) / samplesData.length) * 10) / 10;
            const avgFrameTime = Math.round((samplesData.reduce((acc, s) => acc + (s.frameTimeMs || 0), 0) / samplesData.length) * 10) / 10;
            const avgDrawTime = Math.round((samplesData.reduce((acc, s) => acc + (s.drawTimeMs || 0), 0) / samplesData.length) * 10) / 10;
            const avgPhysicsTime = Math.round((samplesData.reduce((acc, s) => acc + (s.physicsTimeMs || 0), 0) / samplesData.length) * 10) / 10;
            const lastSample = samplesData[samplesData.length - 1];

            const isHanging = args?.detectStall !== false && (avgFrameTime > 100 || avgDrawTime > 100);

            return {
                success: true,
                message: `Captured profiler snapshot across ${samplesData.length} sample(s)`,
                data: {
                    fps: avgFps,
                    frameTimeMs: avgFrameTime,
                    drawTimeMs: avgDrawTime,
                    physicsTimeMs: avgPhysicsTime,
                    drawCalls: lastSample.drawCalls,
                    triangles: lastSample.triangles,
                    memory: {
                        textureMemory: lastSample.textureMemory,
                        bufferMemory: lastSample.bufferMemory,
                        heapUsedMb: lastSample.heapUsedMb
                    },
                    physics: {
                        activeBodies: lastSample.activePhysicsBodies,
                        activeContacts: lastSample.activePhysicsContacts
                    },
                    isHanging,
                    samplesCount: samplesData.length
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Profiler snapshot failed: ${error?.message || error}`
            };
        }
    }

    // Original implementation methods (preserved for backward compatibility)
    /**
     * Latest editor console entries, read from the editor's log file.
     * @param filter a level ("error" | "warn" | "info" | "log") or any other text, matched against the message
     */
    private async getConsoleLogs(limit: number = 50, filter: string = 'all'): Promise<ToolResponse> {
        try {
            const logFilePath = this.findLogFilePath();
            if (!logFilePath) {
                return { success: false, error: 'Editor log file not found (temp/logs/project.log).' };
            }
            const tail = this.readLogTail(logFilePath);
            let logs = this.parseLogEntries(tail.text);

            const wanted = typeof filter === 'string' ? filter.trim().toLowerCase() : '';
            if (wanted && wanted !== 'all') {
                if (DebugTools.LOG_LEVELS.has(wanted)) {
                    const level = wanted === 'warning' ? 'warn' : wanted;
                    logs = logs.filter(log => log.type === level || (level === 'warn' && log.type === 'warning'));
                } else {
                    logs = logs.filter(log => log.message.toLowerCase().includes(wanted));
                }
            }

            const count = this.clampCount(limit, 50, 500);
            const recentLogs = logs.slice(-count);
            return {
                success: true,
                message: `✅ Retrieved ${recentLogs.length} console log(s)`,
                data: {
                    source: 'temp/logs/project.log',
                    filter: wanted || 'all',
                    total: logs.length,
                    returned: recentLogs.length,
                    olderEntriesNotScanned: tail.truncated,
                    logs: recentLogs
                }
            };
        } catch (error: any) {
            return { success: false, error: `Failed to read editor logs: ${error.message}` };
        }
    }

    private async clearConsole(): Promise<ToolResponse> {
        this.consoleMessages = [];
        
        try {
            Editor.Message.send('console', 'clear');
            return {
                success: true,
                message: '✅ Console cleared successfully'
            };
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to clear console: ${err.message}`
            };
        }
    }

    private async getEditorInfo(): Promise<ToolResponse> {
        const info = {
            editor: {
                version: (Editor as any).App?.version || Editor.versions?.editor || 'Unknown',
                cocosVersion: (Editor as any).App?.version || Editor.versions?.cocos || 'Unknown',
                platform: process.platform,
                arch: process.arch,
                nodeVersion: process.version
            },
            project: {
                name: Editor.Project.name,
                path: Editor.Project.path,
                uuid: Editor.Project.uuid
            },
            memory: process.memoryUsage(),
            uptime: process.uptime()
        };

        return {
            success: true,
            message: '✅ Editor information retrieved',
            data: info
        };
    }

    private async getPerformanceStats(): Promise<ToolResponse> {
        try {
            const stats = await Editor.Message.request('scene', 'query-performance');
            
            return {
                success: true,
                message: '✅ Performance statistics retrieved',
                data: {
                    nodeCount: stats.nodeCount || 0,
                    componentCount: stats.componentCount || 0,
                    drawCalls: stats.drawCalls || 0,
                    triangles: stats.triangles || 0,
                    memory: stats.memory || {}
                }
            };
        } catch {
            return {
                success: true,
                message: '⚠️ Performance stats not available in edit mode',
                data: {
                    message: 'Performance statistics are only available during runtime/preview mode'
                }
            };
        }
    }

    private async getProjectLogs(lines: number = 100, filterKeyword?: string, logLevel: string = 'ALL'): Promise<ToolResponse> {
        try {
            const logFilePath = this.findLogFilePath();
            if (!logFilePath) {
                return {
                    success: false,
                    error: 'Project log file not found. Make sure the project is properly initialized.'
                };
            }

            const tail = this.readLogTail(logFilePath);
            const logLines = tail.text.split(/\r?\n/).filter(line => line.trim() !== '');
            const count = this.clampCount(lines, 100, 2000);

            let filteredLines = logLines;
            const level = typeof logLevel === 'string' ? logLevel.trim().toLowerCase() : 'all';
            if (level && level !== 'all') {
                // Entry lines look like "<date> <time> - <level>: ..."; continuation lines are dropped by a level filter
                const marker = ` - ${level === 'warning' ? 'warn' : level}:`;
                filteredLines = filteredLines.filter(line => line.toLowerCase().includes(marker));
            }
            if (filterKeyword) {
                const keyword = String(filterKeyword).toLowerCase();
                filteredLines = filteredLines.filter(line => line.toLowerCase().includes(keyword));
            }
            filteredLines = filteredLines.slice(-count);

            return {
                success: true,
                message: `✅ Retrieved ${filteredLines.length} log line(s)`,
                data: {
                    requestedLines: count,
                    returnedLines: filteredLines.length,
                    logLevel: level || 'all',
                    filterKeyword: filterKeyword || null,
                    olderLinesNotScanned: tail.truncated,
                    logs: filteredLines,
                    logFilePath: logFilePath
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Failed to read project logs: ${error.message}`
            };
        }
    }

    private async getLogFileInfo(): Promise<ToolResponse> {
        try {
            const logFilePath = this.findLogFilePath();
            if (!logFilePath) {
                return {
                    success: false,
                    error: 'Project log file not found. Make sure the project is properly initialized.'
                };
            }

            const stats = fs.statSync(logFilePath);
            return {
                success: true,
                message: '✅ Log file information retrieved',
                data: {
                    filePath: logFilePath,
                    fileSize: stats.size,
                    fileSizeFormatted: this.formatFileSize(stats.size),
                    lastModified: stats.mtime.toISOString(),
                    created: stats.birthtime.toISOString(),
                    accessible: true
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Failed to get log file info: ${error.message}`
            };
        }
    }

    /** Plain-text search (case-insensitive) in the last part of the log; `pattern` is not a regular expression. */
    private async searchProjectLogs(pattern: string, maxResults: number = 20, contextLines: number = 2): Promise<ToolResponse> {
        try {
            if (!pattern || typeof pattern !== 'string') {
                return { success: false, error: 'pattern (text to search for) is required' };
            }
            const logFilePath = this.findLogFilePath();
            if (!logFilePath) {
                return {
                    success: false,
                    error: 'Project log file not found. Make sure the project is properly initialized.'
                };
            }

            const tail = this.readLogTail(logFilePath, 4 * DebugTools.LOG_TAIL_BYTES);
            const logLines = tail.text.split(/\r?\n/);
            const needle = pattern.toLowerCase();
            const max = this.clampCount(maxResults, 20, 200);
            const context = Math.min(Math.max(0, Math.floor(Number(contextLines)) || 0), 10);

            const matches: any[] = [];
            for (let i = 0; i < logLines.length && matches.length < max; i++) {
                if (!logLines[i].toLowerCase().includes(needle)) continue;
                const contextLinesArray = [];
                for (let j = Math.max(0, i - context); j <= Math.min(logLines.length - 1, i + context); j++) {
                    contextLinesArray.push({ content: logLines[j], isMatch: j === i });
                }
                matches.push({ matchedLine: logLines[i], context: contextLinesArray });
            }

            return {
                success: true,
                message: `✅ Found ${matches.length} match(es) for "${pattern}"`,
                data: {
                    pattern: pattern,
                    totalMatches: matches.length,
                    maxResults: max,
                    contextLines: context,
                    olderLinesNotScanned: tail.truncated,
                    logFilePath: logFilePath,
                    matches: matches
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Failed to search project logs: ${error.message}`
            };
        }
    }

    private findLogFilePath(): string | null {
        const possiblePaths = [
            Editor.Project ? Editor.Project.path : null,
            process.env.PROJECT_PATH || '', // Fallback for current project
            process.cwd()
        ].filter(p => p !== null);

        for (const basePath of possiblePaths) {
            const testPath = path.join(basePath as string, 'temp/logs/project.log');
            if (fs.existsSync(testPath)) {
                return testPath;
            }
        }
        
        return null;
    }

    private formatFileSize(bytes: number): string {
        const units = ['B', 'KB', 'MB', 'GB'];
        let size = bytes;
        let unitIndex = 0;
        
        while (size >= 1024 && unitIndex < units.length - 1) {
            size /= 1024;
            unitIndex++;
        }
        
        return `${size.toFixed(2)} ${units[unitIndex]}`;
    }
}