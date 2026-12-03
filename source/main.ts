import * as fs from 'fs';
import * as path from 'path';
import { MCPServer } from './mcp-server';
import { readSettings, saveSettings } from './settings';
import { MCPServerSettings } from './types';
import { ToolManager } from './tools/tool-manager';
import { EXTENSION_NAME } from './constants';
import { t } from './utils/i18n';
import { generateAgentsDocContent } from './utils/agents-doc-generator';

let mcpServer: MCPServer | null = null;
let toolManager: ToolManager;

/**
 * @en Registration method for the main process of Extension
 */
export const methods: { [key: string]: (...any: any) => any } = {
    /**
     * @en Open the MCP server panel
     */
    openPanel() {
        Editor.Panel.open(EXTENSION_NAME);
    },
    openToolManager() {
        Editor.Panel.open(EXTENSION_NAME);
    },

    /**
     * @en Start the MCP server
     */
    async startServer() {
        if (mcpServer) {
            // Ensure latest tool configuration is used
            const enabledTools = toolManager.getEnabledTools();
            mcpServer.updateEnabledTools(enabledTools);
            await mcpServer.start();
        } else {
            console.warn(t('mcp_server_not_init'));
        }
    },

    /**
     * @en Stop the MCP server (disconnects this editor from the shared Hub without killing other editors)
     */
    async stopServer() {
        if (mcpServer) {
            mcpServer.stop();
        } else {
            console.warn(t('mcp_server_not_init'));
        }
    },

    /**
     * @en Restart the shared detached Hub daemon (all open editors auto-reconnect)
     */
    async restartHub() {
        if (mcpServer) {
            await mcpServer.restartHub();
            return { success: true, status: mcpServer.getStatus() };
        }
        return { success: false, error: t('mcp_server_not_init') };
    },

    /**
     * @en Return live connected editor roster from Hub
     */
    getHubRoster() {
        return mcpServer ? mcpServer.getRoster() : [];
    },

    /**
     * @en Get server status
     */
    getServerStatus() {
        const status = mcpServer ? mcpServer.getStatus() : { running: false, port: 0 };
        const settings = mcpServer ? mcpServer.getSettings() : readSettings();
        return {
            ...status,
            // The panel (renderer) must send this as X-Hub-Token on its HTTP calls to the Hub
            hubToken: mcpServer ? mcpServer.getHubControlToken() : '',
            settings: settings
        };
    },

    /**
     * @en Update server settings
     */
    async updateSettings(settings: Partial<MCPServerSettings>) {
        const prev = readSettings();
        const rawPort = Number(settings?.port);
        const port = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
            ? Math.floor(rawPort)
            : (prev.port || 3121);
        const rawMaxConn = Number(settings?.maxConnections);
        const maxConnections = Number.isFinite(rawMaxConn) && rawMaxConn >= 1 && rawMaxConn <= 100
            ? Math.floor(rawMaxConn)
            : (prev.maxConnections || 10);
        const projectId = typeof settings?.projectId === 'string'
            ? settings.projectId.trim()
            : (prev.projectId || '');

        const merged: MCPServerSettings = {
            ...prev,
            ...(settings || {}),
            port,
            maxConnections,
            projectId,
            autoStart: settings?.autoStart !== undefined ? Boolean(settings.autoStart) : Boolean(prev.autoStart),
            enableDebugLog: Boolean(
                (settings as any)?.enableDebugLog ?? (settings as any)?.debugLog ?? prev.enableDebugLog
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
        console.log('[pTS MCP] Settings saved:', merged);
        return {
            success: true,
            settings: merged,
            status: mcpServer.getStatus(),
            warning
        };
    },

    /**
     * @en Get tools list
     */
    getToolsList() {
        return mcpServer ? mcpServer.getAvailableTools() : [];
    },

    /**
     * @en Execute tool for testing directly from the panel
     */
    async executeTool(toolName: string, args: any, category?: string) {
        if (!mcpServer) {
            throw new Error(t('mcp_server_not_init'));
        }
        try {
            return await mcpServer.executeToolCall(toolName, args);
        } catch (err: any) {
            if (category && !toolName.startsWith(category + '_')) {
                return await mcpServer.executeToolCall(`${category}_${toolName}`, args);
            }
            throw err;
        }
    },

    /**
     * @en Get server settings
     */
    async getServerSettings() {
        return mcpServer ? mcpServer.getSettings() : readSettings();
    },

    // Tool manager methods
    async getToolManagerState() {
        return toolManager.getToolManagerState();
    },

    async createToolConfiguration(name: string, description?: string) {
        try {
            const config = toolManager.createConfiguration(name, description);
            return { success: true, id: config.id, config };
        } catch (error: any) {
            throw new Error(t('create_config_failed', [error.message]));
        }
    },

    async updateToolConfiguration(configId: string, updates: any) {
        try {
            return toolManager.updateConfiguration(configId, updates);
        } catch (error: any) {
            throw new Error(t('update_config_failed', [error.message]));
        }
    },

    async deleteToolConfiguration(configId: string) {
        try {
            toolManager.deleteConfiguration(configId);
            return { success: true };
        } catch (error: any) {
            throw new Error(t('delete_config_with_reason', [error.message]));
        }
    },

    async setCurrentToolConfiguration(configId: string) {
        try {
            toolManager.setCurrentConfiguration(configId);
            return { success: true };
        } catch (error: any) {
            throw new Error(t('set_current_config_failed', [error.message]));
        }
    },

    async updateToolStatus(category: string, toolName: string, enabled: boolean) {
        try {
            const currentConfig = toolManager.getCurrentConfiguration();
            if (!currentConfig) {
                throw new Error(t('no_current_config'));
            }
            
            toolManager.updateToolStatus(currentConfig.id, category, toolName, enabled);
            
            // Update MCP server tool list
            if (mcpServer) {
                const enabledTools = toolManager.getEnabledTools();
                mcpServer.updateEnabledTools(enabledTools);
            }
            
            return { success: true };
        } catch (error: any) {
            throw new Error(t('update_tool_status_failed', [error.message]));
        }
    },

    async updateToolStatusBatch(updates: any[]) {
        try {
            console.log(`[Main] updateToolStatusBatch called with updates count:`, updates ? updates.length : 0);
            
            const currentConfig = toolManager.getCurrentConfiguration();
            if (!currentConfig) {
                throw new Error(t('no_current_config'));
            }
            
            toolManager.updateToolStatusBatch(currentConfig.id, updates);
            
            // Update MCP server tool list
            if (mcpServer) {
                const enabledTools = toolManager.getEnabledTools();
                mcpServer.updateEnabledTools(enabledTools);
            }
            
            return { success: true };
        } catch (error: any) {
            throw new Error(t('batch_update_tool_status_failed', [error.message]));
        }
    },

    async exportToolConfiguration(configId: string) {
        try {
            return { configJson: toolManager.exportConfiguration(configId) };
        } catch (error: any) {
            throw new Error(t('export_config_failed', [error.message]));
        }
    },

    async importToolConfiguration(configJson: string) {
        try {
            return toolManager.importConfiguration(configJson);
        } catch (error: any) {
            throw new Error(t('import_config_failed', [error.message]));
        }
    },

    async getEnabledTools() {
        return toolManager.getEnabledTools();
    }
};

async function checkAgentsDocBootstrap(): Promise<void> {
    try {
        if (typeof Editor === 'undefined' || !Editor.Project || !Editor.Project.path) {
            return;
        }
        const projectRoot = Editor.Project.path;
        const agentsFilePath = path.join(projectRoot, 'AGENTS.md');
        if (!fs.existsSync(agentsFilePath)) {
            // Asked once per project: a "Cancel" is remembered in settings/mcp-server.json
            if (readSettings().agentsDocPromptDismissed === true) {
                return;
            }
            console.log('[pTS MCP] No AGENTS.md detected in project root, prompting user...');
            if (Editor.Dialog && typeof Editor.Dialog.info === 'function') {
                const res = await Editor.Dialog.info(
                    'No AGENTS.md detected in project root.\n\nWould you like to generate AGENTS.md now? This file provides complete MCP tool specifications and operational rules so AI agents (Cursor, Claude, Gemini, Antigravity) automatically recognize and interact with this Cocos Creator project.',
                    {
                        title: 'pTS Cocos MCP Server - AI Agent Setup',
                        buttons: ['Create AGENTS.md', 'Cancel'],
                        default: 0,
                        cancel: 1
                    }
                );
                if (res && res.response === 0) {
                    fs.writeFileSync(agentsFilePath, generateAgentsDocContent(), 'utf8');
                    console.log('[pTS MCP] ✅ Generated AGENTS.md at project root:', agentsFilePath);
                } else {
                    try {
                        saveSettings({ ...readSettings(), agentsDocPromptDismissed: true });
                    } catch (saveErr) {
                        console.warn('[pTS MCP] Could not remember the AGENTS.md answer:', saveErr);
                    }
                }
            }
        }
    } catch (e) {
        console.warn('[pTS MCP] AGENTS.md bootstrap check skipped:', e);
    }
}

/**
 * @en Method Triggered on Extension Startup
 */
export function load() {
    console.log('Cocos MCP Server extension loaded');
    
    // Check and prompt for AGENTS.md in project root
    checkAgentsDocBootstrap().catch(err => {
        console.warn('[pTS MCP] Bootstrap check failed:', err);
    });

    // Initialize tool manager
    toolManager = new ToolManager();
    
    // Read settings
    const settings = readSettings();
    mcpServer = new MCPServer(settings);
    
    // Initialize MCP server tools list
    const enabledTools = toolManager.getEnabledTools();
    mcpServer.updateEnabledTools(enabledTools);
    
    // If autoStart is enabled, start server
    if (settings.autoStart) {
        mcpServer.start().catch(err => {
            console.error('Failed to auto-start MCP server:', err);
        });
    }
}

/**
 * @en Method triggered when uninstalling the extension
 */
export function unload() {
    if (mcpServer) {
        mcpServer.stop();
        mcpServer = null;
    }
}
