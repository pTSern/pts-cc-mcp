import * as fs from 'fs';
import * as path from 'path';
import { ToolConfig, ToolConfiguration, ToolManagerSettings } from '../types';
import { randomUuidV4 } from '../utils/compat-uuid';
import { getProjectRootPath } from '../utils/ipc-bridge';
import { isChromiumAvailable } from '../utils/chromium-checker';
import { t } from '../utils/i18n';
import { IntentDispatcher } from './intent-dispatcher';

export class ToolManager {
    private settings: ToolManagerSettings;
    private availableTools: ToolConfig[] = [];

    constructor() {
        this.settings = this.readToolManagerSettings();
        this.initializeAvailableTools();

        if (this.settings.configurations.length === 0) {
            this.createConfiguration(t('default_config_name'), t('default_config_desc'));
        } else {
            this.syncAvailableToolsToConfigurations();
        }
    }

    private getToolManagerSettingsPath(): string {
        return path.join(getProjectRootPath(), 'settings', 'tool-manager.json');
    }

    private ensureSettingsDir(): void {
        const dir = path.dirname(this.getToolManagerSettingsPath());
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    private readToolManagerSettings(): ToolManagerSettings {
        const fallback: ToolManagerSettings = {
            configurations: [],
            currentConfigId: '',
            maxConfigSlots: 5
        };
        try {
            this.ensureSettingsDir();
            const file = this.getToolManagerSettingsPath();
            if (fs.existsSync(file)) {
                return { ...fallback, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
            }
        } catch (e) {
            console.error('[ToolManager] Failed to read tool-manager.json:', e);
        }
        return fallback;
    }

    private saveSettings(): void {
        try {
            this.ensureSettingsDir();
            fs.writeFileSync(this.getToolManagerSettingsPath(), JSON.stringify(this.settings, null, 2), 'utf8');
        } catch (e) {
            console.error('[ToolManager] Failed to save tool-manager.json:', e);
        }
    }

    private initializeAvailableTools(): void {
        const dispatcher = new IntentDispatcher({});
        const intentTools = dispatcher.getIntentTools();
        const chromiumActive = isChromiumAvailable();

        this.availableTools = intentTools.map((tool) => {
            const category = tool.name.split('_')[0];
            const isBrowser = tool.name === 'browser_manage';
            return {
                category,
                name: tool.name,
                enabled: isBrowser ? chromiumActive : true,
                description: tool.description,
                inputSchema: tool.inputSchema
            };
        });
    }

    private syncAvailableToolsToConfigurations(): void {
        let changed = false;
        const chromiumActive = isChromiumAvailable();
        const availableNames = new Set(this.availableTools.map(t => t.name));

        for (const config of this.settings.configurations) {
            const prevLen = config.tools.length;
            config.tools = config.tools.filter(t => availableNames.has(t.name));
            if (config.tools.length !== prevLen) changed = true;

            const existingNames = new Set(config.tools.map(t => t.name));
            for (const tool of this.availableTools) {
                if (!existingNames.has(tool.name)) {
                    config.tools.push({ ...tool });
                    changed = true;
                } else {
                    const existing = config.tools.find(t => t.name === tool.name);
                    if (existing) {
                        existing.description = tool.description;
                        existing.inputSchema = tool.inputSchema;
                        if (tool.name === 'browser_manage' && !chromiumActive && existing.enabled) {
                            existing.enabled = false;
                            changed = true;
                        }
                    }
                }
            }
        }
        if (changed) this.saveSettings();
    }

    public getCurrentConfiguration(): ToolConfiguration | null {
        if (!this.settings.currentConfigId && this.settings.configurations.length > 0) {
            this.settings.currentConfigId = this.settings.configurations[0].id;
            this.saveSettings();
        }
        return this.settings.configurations.find(c => c.id === this.settings.currentConfigId) || null;
    }

    public getToolManagerState(): {
        success: boolean;
        availableTools: ToolConfig[];
        currentConfiguration: ToolConfiguration | null;
        configurations: ToolConfiguration[];
    } {
        const cur = this.getCurrentConfiguration();
        const enabledSet = new Set((cur ? cur.tools : this.availableTools).filter(t => t.enabled).map(t => t.name));
        const merged = this.availableTools.map(t => ({ ...t, enabled: enabledSet.has(t.name) }));
        return {
            success: true,
            availableTools: merged,
            currentConfiguration: cur,
            configurations: this.settings.configurations
        };
    }

    public createConfiguration(name: string, description?: string): ToolConfiguration {
        if (this.settings.configurations.length >= this.settings.maxConfigSlots) {
            throw new Error(t('max_config_slots_reached', [this.settings.maxConfigSlots]));
        }
        const now = new Date().toISOString();
        const cfg: ToolConfiguration = {
            id: randomUuidV4(),
            name: name || 'Default',
            description: description || '',
            tools: this.availableTools.map(tool => ({ ...tool })),
            createdAt: now,
            updatedAt: now
        };
        this.settings.configurations.push(cfg);
        this.settings.currentConfigId = cfg.id;
        this.saveSettings();
        return cfg;
    }

    public updateConfiguration(configId: string, updates: Partial<ToolConfiguration>): ToolConfiguration {
        const cfg = this.settings.configurations.find(c => c.id === configId);
        if (!cfg) throw new Error(t('config_not_found'));
        if (updates.name !== undefined) cfg.name = updates.name;
        if (updates.description !== undefined) cfg.description = updates.description;
        if (Array.isArray(updates.tools)) cfg.tools = updates.tools;
        cfg.updatedAt = new Date().toISOString();
        this.saveSettings();
        return cfg;
    }

    public deleteConfiguration(configId: string): void {
        const idx = this.settings.configurations.findIndex(c => c.id === configId);
        if (idx === -1) throw new Error(t('config_not_found'));
        this.settings.configurations.splice(idx, 1);
        if (this.settings.currentConfigId === configId) {
            this.settings.currentConfigId = this.settings.configurations[0]?.id || '';
        }
        this.saveSettings();
    }

    public setCurrentConfiguration(configId: string): void {
        const cfg = this.settings.configurations.find(c => c.id === configId);
        if (!cfg) throw new Error(t('config_not_found'));
        this.settings.currentConfigId = cfg.id;
        this.saveSettings();
    }

    public updateToolStatus(configId: string, category: string, name: string, enabled: boolean): void {
        const cfg = this.settings.configurations.find(c => c.id === configId);
        if (!cfg) throw new Error(t('config_not_found'));
        const tool = cfg.tools.find(t => (t.name === name && (!category || t.category === category)) || `${t.category}_${t.name}` === name);
        if (!tool) throw new Error(t('tool_not_found'));
        tool.enabled = Boolean(enabled);
        cfg.updatedAt = new Date().toISOString();
        this.saveSettings();
    }

    public updateToolStatusBatch(configId: string, updates: Array<{ category?: string; name: string; enabled: boolean }>): void {
        const cfg = this.settings.configurations.find(c => c.id === configId);
        if (!cfg) throw new Error(t('config_not_found'));
        for (const u of (updates || [])) {
            const tool = cfg.tools.find(t => t.name === u.name || `${t.category}_${t.name}` === u.name);
            if (tool) tool.enabled = Boolean(u.enabled);
        }
        cfg.updatedAt = new Date().toISOString();
        this.saveSettings();
    }

    public exportConfiguration(configId: string): string {
        const cfg = this.settings.configurations.find(c => c.id === configId);
        if (!cfg) throw new Error(t('config_not_found'));
        return JSON.stringify(cfg, null, 2);
    }

    public importConfiguration(configJson: string): ToolConfiguration {
        const parsed = JSON.parse(configJson);
        if (!parsed || !parsed.name || !Array.isArray(parsed.tools)) {
            throw new Error(t('invalid_config_format'));
        }
        const now = new Date().toISOString();
        const cfg: ToolConfiguration = {
            id: randomUuidV4(),
            name: parsed.name,
            description: parsed.description || '',
            tools: parsed.tools,
            createdAt: now,
            updatedAt: now
        };
        this.settings.configurations.push(cfg);
        this.settings.currentConfigId = cfg.id;
        this.saveSettings();
        return cfg;
    }

    public getEnabledTools(): ToolConfig[] {
        const cur = this.getCurrentConfiguration();
        const list = cur ? cur.tools : this.availableTools;
        return list.filter(t => t.enabled);
    }
}
