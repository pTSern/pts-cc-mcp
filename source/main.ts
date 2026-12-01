import * as fs from 'fs';
import * as path from 'path';
import { MCPServer } from './mcp-server';
import { readSettings, saveSettings } from './settings';
import { MCPServerSettings } from './types';
import { ToolManager } from './tools/tool-manager';
import { BroadcastTools } from './tools/broadcast-tools';
import { EXTENSION_NAME } from './constants';
import { getProjectRootPath } from './utils/ipc-bridge';
import { generateAgentsDocContent } from './utils/agents-doc-generator';
import { t } from './utils/i18n';

let mcpServer: MCPServer | null = null;
let toolManager: ToolManager | null = null;

function replyOk(event: any, data?: any): void {
    if (event && typeof event.reply === 'function') {
        event.reply(null, data);
    }
}

function replyErr(event: any, err: any): void {
    const error = err instanceof Error ? err : new Error(String(err?.message || err));
    if (event && typeof event.reply === 'function') {
        event.reply(error);
    }
}

function recordBroadcast(channel: string, data?: any): void {
    const bt = BroadcastTools.getInstance();
    if (bt) bt.recordEvent(channel, data);
}

function checkAgentsDocBootstrap(): void {
    try {
        const projectRoot = getProjectRootPath();
        const agentsFilePath = path.join(projectRoot, 'AGENTS.md');
        if (!fs.existsSync(agentsFilePath) && typeof Editor !== 'undefined' && Editor.Dialog?.messageBox) {
            const btn = Editor.Dialog.messageBox({
                type: 'info',
                buttons: ['Create AGENTS.md', 'Cancel'],
                defaultId: 0,
                cancelId: 1,
                title: 'pTS Cocos 2.4 MCP - AI Agent Setup',
                message: 'No AGENTS.md detected in project root.\n\nGenerate AGENTS.md with Creator 2.4.x MCP tool instructions & multi-project Hub routing?'
            });
            if (btn === 0) {
                fs.writeFileSync(agentsFilePath, generateAgentsDocContent(), 'utf8');
                Editor.log('[pts-cc-mcp] Generated AGENTS.md at:', agentsFilePath);
            }
        }
    } catch (e) {
        console.warn('[pts-cc-mcp] AGENTS.md bootstrap check skipped:', e);
    }
}

const messages: Record<string, (event: any, ...args: any[]) => void> = {
    'open-panel'() {
        Editor.Panel.open(EXTENSION_NAME);
    },

    'start-server'(event: any) {
        if (!mcpServer) return replyErr(event, t('mcp_server_not_init'));
        if (toolManager) {
            mcpServer.updateEnabledTools(toolManager.getEnabledTools());
        }
        mcpServer.start()
            .then(() => replyOk(event, { success: true, status: mcpServer?.getStatus() }))
            .catch((err) => replyErr(event, err));
    },

    'stop-server'(event: any) {
        if (!mcpServer) return replyErr(event, t('mcp_server_not_init'));
        mcpServer.stop();
        replyOk(event, { success: true });
    },

    'restart-hub'(event: any) {
        if (!mcpServer) return replyErr(event, t('mcp_server_not_init'));
        mcpServer.restartHub()
            .then(() => replyOk(event, { success: true, status: mcpServer?.getStatus() }))
            .catch((err) => replyErr(event, err));
    },

    'get-hub-roster'(event: any) {
        replyOk(event, mcpServer ? mcpServer.getRoster() : []);
    },

    'get-server-status'(event: any) {
        const status = mcpServer ? mcpServer.getStatus() : { running: false, port: 3122 };
        const settings = mcpServer ? mcpServer.getSettings() : readSettings();
        replyOk(event, { ...status, settings });
    },

    'update-settings'(event: any, rawSettings: Partial<MCPServerSettings>) {
        Promise.resolve().then(async () => {
            const prev = readSettings();
            const rawPort = Number(rawSettings?.port);
            const port = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
                ? Math.floor(rawPort)
                : (prev.port || 3122);
            const rawMaxConn = Number(rawSettings?.maxConnections);
            const maxConnections = Number.isFinite(rawMaxConn) && rawMaxConn >= 1 && rawMaxConn <= 100
                ? Math.floor(rawMaxConn)
                : (prev.maxConnections || 10);
            const projectId = typeof rawSettings?.projectId === 'string'
                ? rawSettings.projectId.trim()
                : (prev.projectId || '');

            const merged: MCPServerSettings = {
                ...prev,
                ...(rawSettings || {}),
                port,
                maxConnections,
                projectId,
                autoStart: rawSettings?.autoStart !== undefined ? Boolean(rawSettings.autoStart) : Boolean(prev.autoStart),
                enableDebugLog: Boolean(
                    (rawSettings as any)?.enableDebugLog ?? (rawSettings as any)?.debugLog ?? prev.enableDebugLog
                )
            };

            saveSettings(merged);
            let warning: string | undefined;
            if (mcpServer) {
                try {
                    await mcpServer.updateSettings(merged);
                } catch (e: any) {
                    warning = e?.message || String(e);
                }
            } else {
                mcpServer = new MCPServer(merged);
            }
            console.log('[pts-cc-mcp:2x] Settings saved:', merged);
            replyOk(event, {
                success: true,
                settings: merged,
                status: mcpServer.getStatus(),
                warning
            });
        }).catch((err) => {
            replyErr(event, err);
        });
    },

    'getToolsList'(event: any) {
        replyOk(event, mcpServer ? mcpServer.getAvailableTools() : []);
    },

    'executeTool'(event: any, toolName: string, args: any) {
        if (!mcpServer) return replyErr(event, t('mcp_server_not_init'));
        mcpServer.executeToolCall(toolName, args)
            .then((res) => replyOk(event, res))
            .catch((err) => replyErr(event, err));
    },

    'get-server-settings'(event: any) {
        replyOk(event, mcpServer ? mcpServer.getSettings() : readSettings());
    },

    'getToolManagerState'(event: any) {
        if (!toolManager) return replyErr(event, 'ToolManager not initialized');
        replyOk(event, toolManager.getToolManagerState());
    },

    'updateToolStatus'(event: any, category: string, toolName: string, enabled: boolean) {
        try {
            if (!toolManager) throw new Error('ToolManager not initialized');
            const cur = toolManager.getCurrentConfiguration();
            if (!cur) throw new Error(t('no_current_config'));
            toolManager.updateToolStatus(cur.id, category, toolName, enabled);
            if (mcpServer) mcpServer.updateEnabledTools(toolManager.getEnabledTools());
            replyOk(event, { success: true });
        } catch (err) {
            replyErr(event, err);
        }
    },

    'updateToolStatusBatch'(event: any, updates: any[]) {
        try {
            if (!toolManager) throw new Error('ToolManager not initialized');
            const cur = toolManager.getCurrentConfiguration();
            if (!cur) throw new Error(t('no_current_config'));
            toolManager.updateToolStatusBatch(cur.id, updates);
            if (mcpServer) mcpServer.updateEnabledTools(toolManager.getEnabledTools());
            replyOk(event, { success: true });
        } catch (err) {
            replyErr(event, err);
        }
    },

    'getEnabledTools'(event: any) {
        replyOk(event, toolManager ? toolManager.getEnabledTools() : []);
    },

    // Capture live Creator 2.4 broadcasts for BroadcastTools
    'scene:saved'(_event: any, ...args: any[]) { recordBroadcast('scene:saved', args); },
    'asset-db:assets-created'(_event: any, ...args: any[]) { recordBroadcast('asset-db:assets-created', args); },
    'asset-db:assets-deleted'(_event: any, ...args: any[]) { recordBroadcast('asset-db:assets-deleted', args); },
    'asset-db:assets-moved'(_event: any, ...args: any[]) { recordBroadcast('asset-db:assets-moved', args); },
    'compiler:state-changed'(_event: any, ...args: any[]) { recordBroadcast('compiler:state-changed', args); },
    'builder:state-changed'(_event: any, ...args: any[]) { recordBroadcast('builder:state-changed', args); },
    'selection:selected'(_event: any, ...args: any[]) { recordBroadcast('selection:selected', args); }
};

function load(): void {
    console.log('[pts-cc-mcp:2x] Loading Creator 2.4.x MCP package...');
    setTimeout(() => checkAgentsDocBootstrap(), 1500);

    toolManager = new ToolManager();
    const settings = readSettings();
    mcpServer = new MCPServer(settings);
    mcpServer.updateEnabledTools(toolManager.getEnabledTools());

    if (settings.autoStart) {
        mcpServer.start().catch((err) => {
            console.error('[pts-cc-mcp:2x] Auto-connect to 2x Hub failed:', err?.message || err);
        });
    }
}

function unload(): void {
    if (mcpServer) {
        mcpServer.stop();
        mcpServer = null;
    }
}

export = {
    load,
    unload,
    messages
};
