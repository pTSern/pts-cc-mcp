/* eslint-disable vue/one-component-per-file */

import { readFileSync } from 'fs-extra';
import { join } from 'path';
import { createApp, App, defineComponent, ref, computed, onMounted, onUnmounted } from 'vue';
import { EXTENSION_NAME } from '../../constants';
import { enDict, zhDict, viDict } from '../../utils/i18n';

const panelDataMap = new WeakMap<any, App>();

// Tool configuration interface
interface ToolConfig {
    category: string;
    name: string;
    enabled: boolean;
    description: string;
    inputSchema?: any;
}

export interface ToolPropertyDef {
    name: string;
    type: string;
    description: string;
    required: boolean;
    enum?: string[];
    default?: any;
    placeholder?: string;
}

export interface TestModalState {
    visible: boolean;
    mode: 'default' | 'manual';
    tool: ToolConfig | null;
    properties: ToolPropertyDef[];
    params: Record<string, any>;
    isRunning: boolean;
    result: any | null;
    error: string | null;
    execTime: number | null;
}

// Server settings interface
interface ServerSettings {
    port: number;
    projectId: string;
    autoStart: boolean;
    debugLog: boolean;
    maxConnections: number;
}

interface RosterEditorItem {
    projectId: string;
    projectPath: string;
    engineVersion: string;
    toolCount: number;
    pid: number;
    activeScene?: string;
}

function parseToolProperties(inputSchema: any): ToolPropertyDef[] {
    if (!inputSchema) return [];
    let schema = inputSchema;
    if (typeof schema === 'string') {
        try {
            schema = JSON.parse(schema);
        } catch {
            return [];
        }
    }
    const propertiesObj = schema.properties || {};
    const requiredList = Array.isArray(schema.required) ? schema.required : [];
    const result: ToolPropertyDef[] = [];

    for (const [key, prop] of Object.entries<any>(propertiesObj)) {
        if (!prop) continue;
        const type = prop.type || (Array.isArray(prop.enum) ? 'string' : 'string');
        const enumValues = Array.isArray(prop.enum) ? prop.enum : undefined;
        let placeholder = '';
        if (type === 'string') {
            if (key.toLowerCase().includes('path')) placeholder = 'e.g. db://assets/Scene/main.scene';
            else if (key.toLowerCase().includes('uuid')) placeholder = 'e.g. root or node-uuid';
            else placeholder = prop.description ? prop.description.slice(0, 40) : '';
        } else if (type === 'number') {
            placeholder = '0';
        } else if (type === 'object') {
            placeholder = '{}';
        } else if (type === 'array') {
            placeholder = '[]';
        }

        result.push({
            name: key,
            type: type,
            description: prop.description || key,
            required: requiredList.includes(key),
            enum: enumValues,
            default: prop.default,
            placeholder: placeholder
        });
    }

    result.sort((a, b) => {
        if (a.name === 'action') return -1;
        if (b.name === 'action') return 1;
        if (a.required && !b.required) return -1;
        if (!a.required && b.required) return 1;
        return a.name.localeCompare(b.name);
    });

    return result;
}

function createDefaultParams(properties: ToolPropertyDef[]): Record<string, any> {
    const params: Record<string, any> = {};
    const safeActions = [
        'query', 'get_current', 'get_list', 'get_info', 'info', 'inspect', 'list', 'status',
        'check_ready', 'check_scene', 'history', 'get_stats', 'get', 'resolve', 'manifest',
        'generate_url', 'check_assets', 'check_viewport', 'list_snapshots', 'compile_watch',
        'query_tool', 'query_pivot', 'query_coordinate', 'query_view_mode', 'query_2d_3d',
        'query_grid', 'query_3d_mode', 'query_size', 'get_status', 'get_tree_graph', 'list_scenes', 'list_workflows'
    ];

    for (const prop of properties) {
        if (prop.default !== undefined) {
            params[prop.name] = prop.default;
        } else if (prop.enum && prop.enum.length > 0) {
            if (prop.name === 'action') {
                const foundSafe = prop.enum.find(e =>
                    safeActions.includes(e) ||
                    e.startsWith('query') ||
                    e.startsWith('get') ||
                    e.startsWith('list') ||
                    e.startsWith('check') ||
                    e.includes('status')
                );
                params[prop.name] = foundSafe || prop.enum[0];
            } else {
                params[prop.name] = prop.enum[0];
            }
        } else if (prop.type === 'boolean') {
            if (prop.name === 'includeUiNodes') params[prop.name] = true;
            else params[prop.name] = false;
        } else if (prop.type === 'number') {
            if (prop.name === 'maxDepth') params[prop.name] = 5;
            else if (prop.name === 'sample') params[prop.name] = 60;
            else if (prop.name === 'speed') params[prop.name] = 1;
            else if (prop.name === 'duration') params[prop.name] = 50;
            else if (prop.name === 'x' || prop.name === 'startX') params[prop.name] = 100;
            else if (prop.name === 'y' || prop.name === 'startY') params[prop.name] = 100;
            else if (prop.name === 'endX' || prop.name === 'endY') params[prop.name] = 200;
            else if (prop.name === 'size') params[prop.name] = 30;
            else params[prop.name] = 0;
        } else if (prop.type === 'object') {
            if (prop.name === 'tree') {
                params[prop.name] = '{"name":"NewUI","components":[{"type":"cc.UITransform"}]}';
            } else {
                params[prop.name] = '';
            }
        } else if (prop.type === 'array') {
            params[prop.name] = '[]';
        } else {
            if (prop.name === 'action') {
                params[prop.name] = 'get';
            } else if (prop.name === 'folder') {
                params[prop.name] = 'db://assets';
            } else if (prop.name === 'code') {
                params[prop.name] = 'cc.director.getScene()?.name || "Scene Loaded"';
            } else if (prop.name === 'target') {
                params[prop.name] = 'Canvas';
            } else if (prop.name.toLowerCase().includes('path')) {
                params[prop.name] = 'db://assets/Scene/main.scene';
            } else if (prop.name.toLowerCase().includes('uuid')) {
                params[prop.name] = '';
            } else {
                params[prop.name] = '';
            }
        }
    }
    return params;
}

function prepareCallArgs(properties: ToolPropertyDef[], rawParams: Record<string, any>): Record<string, any> {
    const cleanArgs: Record<string, any> = {};
    for (const prop of properties) {
        const val = rawParams[prop.name];
        if (val === undefined || val === null || val === '') {
            if (prop.required && prop.type === 'boolean') {
                cleanArgs[prop.name] = false;
            }
            continue;
        }

        if (prop.type === 'number') {
            cleanArgs[prop.name] = Number(val);
        } else if (prop.type === 'boolean') {
            cleanArgs[prop.name] = Boolean(val);
        } else if (prop.type === 'object' || prop.type === 'array') {
            if (typeof val === 'string') {
                try {
                    cleanArgs[prop.name] = JSON.parse(val);
                } catch {
                    cleanArgs[prop.name] = val;
                }
            } else {
                cleanArgs[prop.name] = val;
            }
        } else {
            cleanArgs[prop.name] = val;
        }
    }
    return cleanArgs;
}

module.exports = Editor.Panel.define({
    listeners: {
        show() { 
            console.log('[pTS MCP Panel] Panel shown'); 
        },
        hide() { 
            console.log('[pTS MCP Panel] Panel hidden'); 
        },
    },
    template: readFileSync(join(__dirname, '../../../static/template/default/index.html'), 'utf-8'),
    style: readFileSync(join(__dirname, '../../../static/style/default/index.css'), 'utf-8'),
    $: {
        app: '#app',
        panelTitle: '#panelTitle',
    },
    ready() {
        if (this.$.app) {
            const app = createApp({});
            app.config.compilerOptions.isCustomElement = (tag) => tag.startsWith('ui-');
            
            // Main application component
            app.component('McpServerApp', defineComponent({
                setup() {
                    // ==================== i18n System ====================
                    const translations: Record<string, Record<string, string>> = {
                        en: enDict,
                        zh: zhDict,
                        vi: viDict
                    };

                    // Language state - English default
                    const currentLanguage = ref(
                        (typeof localStorage !== 'undefined' && localStorage.getItem('pts-mcp-language')) || 'en'
                    );

                    const t = (key: string): string => {
                        const dict = translations[currentLanguage.value] || translations['en'] || {};
                        return dict[key] || key;
                    };

                    const switchLanguage = (lang: string) => {
                        currentLanguage.value = lang;
                        if (typeof localStorage !== 'undefined') {
                            localStorage.setItem('pts-mcp-language', lang);
                        }
                    };

                    // ==================== Reactive State ====================
                    const activeTab = ref('server');
                    const serverRunning = ref(false);
                    const serverConnecting = ref(false);
                    const connectedClients = ref(0);
                    const httpUrl = ref('');
                    const scopedUrl = ref('');
                    const assignedProjectId = ref('');
                    const currentProjectPath = ref('');
                    const hubPid = ref(0);
                    const connectedEditors = ref<RosterEditorItem[]>([]);
                    const lastHubError = ref<string | null>(null);
                    const isProcessing = ref(false);
                    const isRestartingHub = ref(false);
                    const copySuccess = ref(false);
                    const copyScopedSuccess = ref(false);
                    const pingStatus = ref<string | null>(null);
                    const searchQuery = ref('');
                    // Hub control token (from the main process): a panel fetch() carries an Origin header,
                    // which the Hub only accepts together with X-Hub-Token
                    let hubToken = '';
                    const hubAuthHeaders = (): Record<string, string> => (hubToken ? { 'X-Hub-Token': hubToken } : {});

                    const settings = ref<ServerSettings>({
                        port: 3121,
                        projectId: '',
                        autoStart: false,
                        debugLog: false,
                        maxConnections: 10
                    });

                    const availableTools = ref<ToolConfig[]>([]);
                    const toolCategories = ref<string[]>([]);
                    const settingsChanged = ref(false);
                    const isSavingSettings = ref(false);
                    const saveJustSucceeded = ref(false);
                    const saveStatus = ref<{ ok: boolean; text: string } | null>(null);
                    let saveFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

                    // Computed properties
                    const statusClass = computed(() => ({
                        'status-running': serverRunning.value,
                        'status-stopped': !serverRunning.value
                    }));
                    
                    const totalTools = computed(() => availableTools.value.length);
                    const enabledTools = computed(() => availableTools.value.filter(t => t.enabled).length);
                    const disabledTools = computed(() => totalTools.value - enabledTools.value);

                    const filteredTotalCount = computed(() => {
                        if (!searchQuery.value || !searchQuery.value.trim()) {
                            return availableTools.value.length;
                        }
                        const q = searchQuery.value.trim().toLowerCase();
                        return availableTools.value.filter(t =>
                            t.name.toLowerCase().includes(q) ||
                            (t.description && t.description.toLowerCase().includes(q))
                        ).length;
                    });

                    // Methods
                    const switchTab = (tabName: string) => {
                        activeTab.value = tabName;
                        if (tabName === 'tools') {
                            loadToolManagerState();
                        }
                    };
                    
                    const toggleServer = async () => {
                        if (isProcessing.value) return;
                        isProcessing.value = true;
                        try {
                            if (serverRunning.value || serverConnecting.value) {
                                await Editor.Message.request(EXTENSION_NAME, 'stop-server');
                            } else {
                                const currentSettings = {
                                    port: settings.value.port,
                                    projectId: settings.value.projectId,
                                    autoStart: settings.value.autoStart,
                                    enableDebugLog: settings.value.debugLog,
                                    maxConnections: settings.value.maxConnections
                                };
                                await Editor.Message.request(EXTENSION_NAME, 'update-settings', currentSettings);
                                await Editor.Message.request(EXTENSION_NAME, 'start-server');
                            }
                            console.log('[Vue App] Hub connection toggled');
                            const freshStatus = await Editor.Message.request(EXTENSION_NAME, 'get-server-status').catch(() => null);
                            if (freshStatus) {
                                applyServerStatus(freshStatus);
                            }
                        } catch (error) {
                            console.error('[Vue App] Failed to toggle Hub connection:', error);
                        } finally {
                            isProcessing.value = false;
                        }
                    };

                    const restartHub = async () => {
                        if (isRestartingHub.value) return;
                        isRestartingHub.value = true;
                        try {
                            await Editor.Message.request(EXTENSION_NAME, 'restart-hub');
                            console.log('[Vue App] Hub daemon restarted');
                        } catch (error) {
                            console.error('[Vue App] Failed to restart Hub daemon:', error);
                        } finally {
                            isRestartingHub.value = false;
                        }
                    };

                    const testHealth = async () => {
                        pingStatus.value = '...';
                        try {
                            const port = settings.value.port || 3121;
                            const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: hubAuthHeaders() });
                            if (res.ok) {
                                const data = await res.json();
                                const edCount = data.connectedEditorCount ?? 1;
                                pingStatus.value = `Hub Online (PID ${data.hubPid || '?'} · ${edCount} Editor${edCount === 1 ? '' : 's'} · ${data.intentTools || data.tools || 16} APIs)`;
                            } else {
                                pingStatus.value = `HTTP ${res.status}`;
                            }
                        } catch (e) {
                            pingStatus.value = 'Offline';
                        }
                        setTimeout(() => {
                            pingStatus.value = null;
                        }, 4000);
                    };
                    
                    const clearSaveFeedbackTimer = () => {
                        if (saveFeedbackTimer) {
                            clearTimeout(saveFeedbackTimer);
                            saveFeedbackTimer = null;
                        }
                    };

                    const markSettingsDirty = () => {
                        settingsChanged.value = true;
                        saveJustSucceeded.value = false;
                        saveStatus.value = null;
                        clearSaveFeedbackTimer();
                    };

                    const onPortChange = (e: any) => {
                        const raw = Number(e?.target?.value);
                        if (Number.isFinite(raw) && raw > 0) {
                            settings.value.port = Math.max(1024, Math.min(65535, Math.floor(raw)));
                        }
                        markSettingsDirty();
                    };

                    const onAutoStartChange = (e: any) => {
                        settings.value.autoStart = Boolean(e?.target?.value ?? e?.target?.checked);
                        markSettingsDirty();
                    };

                    const onDebugLogChange = (e: any) => {
                        settings.value.debugLog = Boolean(e?.target?.value ?? e?.target?.checked);
                        markSettingsDirty();
                    };

                    const onMaxConnectionsChange = (e: any) => {
                        const raw = Number(e?.target?.value);
                        if (Number.isFinite(raw) && raw > 0) {
                            settings.value.maxConnections = Math.max(1, Math.min(100, Math.floor(raw)));
                        }
                        markSettingsDirty();
                    };

                    const saveSettings = async () => {
                        if (isSavingSettings.value) return;
                        isSavingSettings.value = true;
                        saveJustSucceeded.value = false;
                        saveStatus.value = null;
                        clearSaveFeedbackTimer();
                        try {
                            const rawPort = Number(settings.value.port);
                            const normalizedPort = Number.isFinite(rawPort) && rawPort >= 1024 && rawPort <= 65535
                                ? Math.floor(rawPort)
                                : 3121;
                            const rawMaxConn = Number(settings.value.maxConnections);
                            const normalizedMaxConn = Number.isFinite(rawMaxConn) && rawMaxConn >= 1 && rawMaxConn <= 100
                                ? Math.floor(rawMaxConn)
                                : 10;
                            const normalizedProjectId = String(settings.value.projectId || '').trim();

                            const settingsData = {
                                port: normalizedPort,
                                projectId: normalizedProjectId,
                                autoStart: Boolean(settings.value.autoStart),
                                enableDebugLog: Boolean(settings.value.debugLog),
                                maxConnections: normalizedMaxConn
                            };

                            const result = await Editor.Message.request(EXTENSION_NAME, 'update-settings', settingsData);
                            console.log('[Vue App] Save settings result:', result);
                            if (!result || result.success === false) {
                                throw new Error(result?.error || t('failed_to_save'));
                            }

                            if (result.settings) {
                                settings.value = {
                                    port: result.settings.port || normalizedPort,
                                    projectId: result.settings.projectId || '',
                                    autoStart: Boolean(result.settings.autoStart),
                                    debugLog: Boolean(result.settings.enableDebugLog),
                                    maxConnections: result.settings.maxConnections || normalizedMaxConn
                                };
                            }
                            if (result.status) {
                                applyServerStatus(result.status);
                            }

                            settingsChanged.value = false;
                            saveJustSucceeded.value = true;
                            saveStatus.value = {
                                ok: !result.warning,
                                text: result.warning
                                    ? `${t('settings_saved')} (${result.warning})`
                                    : t('settings_saved')
                            };
                            saveFeedbackTimer = setTimeout(() => {
                                saveJustSucceeded.value = false;
                                if (saveStatus.value?.ok) {
                                    saveStatus.value = null;
                                }
                            }, 3000);
                        } catch (error: any) {
                            console.error('[Vue App] Failed to save settings:', error);
                            saveStatus.value = {
                                ok: false,
                                text: `${t('failed_to_save')}: ${error?.message || String(error)}`
                            };
                        } finally {
                            isSavingSettings.value = false;
                        }
                    };
                    
                    const copyUrl = async () => {
                        try {
                            const target = httpUrl.value || `http://127.0.0.1:${settings.value.port}/mcp`;
                            await navigator.clipboard.writeText(target);
                            copySuccess.value = true;
                            setTimeout(() => { copySuccess.value = false; }, 2000);
                        } catch (error) {
                            console.error('[Vue App] Failed to copy URL:', error);
                        }
                    };

                    const copyScopedUrl = async () => {
                        try {
                            const target = scopedUrl.value || httpUrl.value || `http://127.0.0.1:${settings.value.port}/mcp`;
                            await navigator.clipboard.writeText(target);
                            copyScopedSuccess.value = true;
                            setTimeout(() => { copyScopedSuccess.value = false; }, 2000);
                        } catch (error) {
                            console.error('[Vue App] Failed to copy scoped URL:', error);
                        }
                    };
                    
                    const loadToolManagerState = async () => {
                        try {
                            const result = await Editor.Message.request(EXTENSION_NAME, 'getToolManagerState');
                            if (result && result.success) {
                                availableTools.value = result.availableTools || [];
                                const categories = new Set(availableTools.value.map(tool => tool.category));
                                toolCategories.value = Array.from(categories);
                            }
                        } catch (error) {
                            console.error('[Vue App] Failed to load tool manager state:', error);
                        }
                    };
                    
                    const updateToolStatus = async (category: string, name: string, enabled: boolean) => {
                        try {
                            const toolIndex = availableTools.value.findIndex(t => t.category === category && t.name === name);
                            if (toolIndex !== -1) {
                                availableTools.value[toolIndex].enabled = enabled;
                                availableTools.value = [...availableTools.value];
                            }
                            
                            const result = await Editor.Message.request(EXTENSION_NAME, 'updateToolStatus', category, name, enabled);
                            if (!result || !result.success) {
                                if (toolIndex !== -1) {
                                    availableTools.value[toolIndex].enabled = !enabled;
                                    availableTools.value = [...availableTools.value];
                                }
                            }
                        } catch (error) {
                            const toolIndex = availableTools.value.findIndex(t => t.category === category && t.name === name);
                            if (toolIndex !== -1) {
                                availableTools.value[toolIndex].enabled = !enabled;
                                availableTools.value = [...availableTools.value];
                            }
                            console.error('[Vue App] Failed to update tool status:', error);
                        }
                    };
                    
                    const selectAllTools = async () => {
                        try {
                            availableTools.value.forEach(tool => tool.enabled = true);
                            await saveChanges();
                        } catch (error) {
                            console.error('[Vue App] Failed to select all tools:', error);
                        }
                    };
                    
                    const deselectAllTools = async () => {
                        try {
                            availableTools.value.forEach(tool => tool.enabled = false);
                            await saveChanges();
                        } catch (error) {
                            console.error('[Vue App] Failed to deselect all tools:', error);
                        }
                    };
                    
                    const saveChanges = async () => {
                        try {
                            const updates = availableTools.value.map(tool => ({
                                category: String(tool.category),
                                name: String(tool.name),
                                enabled: Boolean(tool.enabled)
                            }));
                            
                            await Editor.Message.request(EXTENSION_NAME, 'updateToolStatusBatch', updates);
                        } catch (error) {
                            console.error('[Vue App] Failed to save tool changes:', error);
                        }
                    };
                    
                    const toggleCategoryTools = async (category: string, enabled: boolean) => {
                        try {
                            availableTools.value.forEach(tool => {
                                if (tool.category === category) {
                                    tool.enabled = enabled;
                                }
                            });
                            await saveChanges();
                        } catch (error) {
                            console.error('[Vue App] Failed to toggle category tools:', error);
                        }
                    };
                    
                    const getToolsByCategory = (category: string) => {
                        let tools = availableTools.value.filter(tool => tool.category === category);
                        if (searchQuery.value && searchQuery.value.trim()) {
                            const q = searchQuery.value.trim().toLowerCase();
                            tools = tools.filter(t =>
                                t.name.toLowerCase().includes(q) ||
                                (t.description && t.description.toLowerCase().includes(q))
                            );
                        }
                        return tools;
                    };

                    const getCategoryToolCount = (category: string) => {
                        return availableTools.value.filter(tool => tool.category === category).length;
                    };

                    const getCategoryEnabledCount = (category: string) => {
                        return availableTools.value.filter(tool => tool.category === category && tool.enabled).length;
                    };
                    
                    const getCategoryDisplayName = (category: string): string => {
                        return t('cat_' + category);
                    };

                    let statusPollTimer: ReturnType<typeof setInterval> | null = null;

                    const applyServerStatus = (result: any) => {
                        if (!result) return;
                        if (typeof result.hubToken === 'string') hubToken = result.hubToken;
                        serverRunning.value = Boolean(result.running);
                        serverConnecting.value = Boolean(result.connecting);
                        connectedClients.value = result.clients || (Array.isArray(result.connectedEditors) ? result.connectedEditors.length : 0);
                        hubPid.value = result.hubPid || 0;
                        assignedProjectId.value = result.projectId || '';
                        currentProjectPath.value = result.projectPath || '';
                        connectedEditors.value = Array.isArray(result.connectedEditors) ? result.connectedEditors : [];
                        lastHubError.value = result.lastError || null;
                        httpUrl.value = result.running ? (result.baseUrl || `http://127.0.0.1:${result.port}/mcp`) : '';
                        scopedUrl.value = result.running ? (result.scopedUrl || httpUrl.value) : '';
                    };

                    onMounted(async () => {
                        await loadToolManagerState();
                        
                        try {
                            const serverStatus = await Editor.Message.request(EXTENSION_NAME, 'get-server-status');
                            if (serverStatus && serverStatus.settings) {
                                settings.value = {
                                    port: serverStatus.settings.port || 3121,
                                    projectId: serverStatus.settings.projectId || '',
                                    autoStart: serverStatus.settings.autoStart || false,
                                    debugLog: serverStatus.settings.enableDebugLog || false,
                                    maxConnections: serverStatus.settings.maxConnections || 10
                                };
                                settingsChanged.value = false;
                            } else if (serverStatus && serverStatus.port) {
                                settings.value.port = serverStatus.port;
                            }
                            applyServerStatus(serverStatus);
                        } catch (error) {
                            console.error('[Vue App] Failed to get server status:', error);
                        }
                        
                        statusPollTimer = setInterval(async () => {
                            try {
                                const result = await Editor.Message.request(EXTENSION_NAME, 'get-server-status');
                                applyServerStatus(result);
                            } catch (error) {
                                // Silent retry
                            }
                        }, 2000);
                    });

                    onUnmounted(() => {
                        if (statusPollTimer) {
                            clearInterval(statusPollTimer);
                            statusPollTimer = null;
                        }
                        clearSaveFeedbackTimer();
                    });
                    
                    // ==================== Test Modal State ====================
                    const testModal = ref<TestModalState>({
                        visible: false,
                        mode: 'default',
                        tool: null,
                        properties: [],
                        params: {},
                        isRunning: false,
                        result: null,
                        error: null,
                        execTime: null
                    });

                    const openTestModal = (tool: ToolConfig) => {
                        const properties = parseToolProperties(tool.inputSchema);
                        const params = createDefaultParams(properties);

                        testModal.value = {
                            visible: true,
                            mode: 'default',
                            tool: tool,
                            properties: properties,
                            params: params,
                            isRunning: false,
                            result: null,
                            error: null,
                            execTime: null
                        };
                    };

                    const closeTestModal = () => {
                        testModal.value.visible = false;
                        testModal.value.tool = null;
                        testModal.value.result = null;
                        testModal.value.error = null;
                    };

                    const switchToManualMode = () => {
                        testModal.value.mode = 'manual';
                    };

                    const switchToDefaultMode = () => {
                        testModal.value.mode = 'default';
                    };

                    const executeViaStreamableHttp = async (tool: ToolConfig, cleanArgs: any): Promise<any> => {
                        const port = settings.value.port || 3121;
                        const endpoint = scopedUrl.value || (
                            assignedProjectId.value
                                ? `http://127.0.0.1:${port}/mcp/${encodeURIComponent(assignedProjectId.value)}`
                                : `http://127.0.0.1:${port}/mcp`
                        );

                        const rpcBody = {
                            jsonrpc: '2.0',
                            id: Date.now(),
                            method: 'tools/call',
                            params: {
                                name: tool.name,
                                arguments: cleanArgs
                            }
                        };

                        try {
                            const response = await fetch(endpoint, {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'Accept': 'application/json',
                                    ...hubAuthHeaders()
                                },
                                body: JSON.stringify(rpcBody)
                            });

                            if (!response.ok) {
                                throw new Error(`Streamable HTTP ${response.status} ${response.statusText}`);
                            }

                            const jsonRpcRes = await response.json();
                            if (jsonRpcRes.error) {
                                throw new Error(jsonRpcRes.error.message || JSON.stringify(jsonRpcRes.error));
                            }

                            let outputResult: any = jsonRpcRes.result;
                            if (outputResult && Array.isArray(outputResult.content) && outputResult.content[0]?.text) {
                                try {
                                    outputResult = JSON.parse(outputResult.content[0].text);
                                } catch {
                                    outputResult = outputResult.content[0].text;
                                }
                            }
                            return outputResult;
                        } catch (fetchErr: any) {
                            const isConnError = fetchErr.message && (
                                fetchErr.message.includes('fetch') ||
                                fetchErr.message.includes('Network') ||
                                fetchErr.message.includes('ECONNREFUSED') ||
                                fetchErr.message.includes('Failed to fetch')
                            );
                            if (isConnError) {
                                console.warn(`[Streamable HTTP] Server offline at ${endpoint}, falling back to Editor IPC`);
                                return await Editor.Message.request(EXTENSION_NAME, 'executeTool', tool.name, cleanArgs, tool.category);
                            }
                            throw fetchErr;
                        }
                    };

                    const runQuickTest = async () => {
                        if (!testModal.value.tool) return;
                        const tool = testModal.value.tool;
                        testModal.value.isRunning = true;
                        testModal.value.result = null;
                        testModal.value.error = null;
                        testModal.value.execTime = null;

                        const startTime = Date.now();
                        try {
                            const cleanArgs = prepareCallArgs(testModal.value.properties, testModal.value.params);
                            console.log(`[TestModal] Quick executing via Streamable HTTP: ${tool.name}`, cleanArgs);
                            const res = await executeViaStreamableHttp(tool, cleanArgs);
                            testModal.value.execTime = Date.now() - startTime;
                            testModal.value.result = res;
                        } catch (err: any) {
                            testModal.value.execTime = Date.now() - startTime;
                            testModal.value.error = err?.message || String(err);
                            console.error(`[TestModal] Execution failed:`, err);
                        } finally {
                            testModal.value.isRunning = false;
                        }
                    };

                    const invokeManualTool = async () => {
                        if (!testModal.value.tool) return;
                        const tool = testModal.value.tool;
                        testModal.value.isRunning = true;
                        testModal.value.result = null;
                        testModal.value.error = null;
                        testModal.value.execTime = null;

                        const startTime = Date.now();
                        try {
                            const cleanArgs = prepareCallArgs(testModal.value.properties, testModal.value.params);
                            console.log(`[TestModal] Manual invoking via Streamable HTTP: ${tool.name}`, cleanArgs);
                            const res = await executeViaStreamableHttp(tool, cleanArgs);
                            testModal.value.execTime = Date.now() - startTime;
                            testModal.value.result = res;
                        } catch (err: any) {
                            testModal.value.execTime = Date.now() - startTime;
                            testModal.value.error = err?.message || String(err);
                            console.error(`[TestModal] Manual execution failed:`, err);
                        } finally {
                            testModal.value.isRunning = false;
                        }
                    };

                    const formatResult = (val: any): string => {
                        if (val === null || val === undefined) return '';
                        if (typeof val === 'string') return val;
                        try {
                            return JSON.stringify(val, null, 2);
                        } catch {
                            return String(val);
                        }
                    };

                    return {
                        // i18n
                        currentLanguage,
                        t,
                        switchLanguage,

                        // Data
                        activeTab,
                        serverRunning,
                        serverConnecting,
                        connectedClients,
                        httpUrl,
                        scopedUrl,
                        assignedProjectId,
                        currentProjectPath,
                        hubPid,
                        connectedEditors,
                        lastHubError,
                        isProcessing,
                        isRestartingHub,
                        copySuccess,
                        copyScopedSuccess,
                        pingStatus,
                        searchQuery,
                        settings,
                        availableTools,
                        toolCategories,
                        settingsChanged,
                        isSavingSettings,
                        saveJustSucceeded,
                        saveStatus,
                        testModal,

                        // Computed
                        statusClass,
                        totalTools,
                        enabledTools,
                        disabledTools,
                        filteredTotalCount,

                        // Methods
                        switchTab,
                        toggleServer,
                        restartHub,
                        testHealth,
                        markSettingsDirty,
                        onPortChange,
                        onAutoStartChange,
                        onDebugLogChange,
                        onMaxConnectionsChange,
                        saveSettings,
                        copyUrl,
                        copyScopedUrl,
                        loadToolManagerState,
                        updateToolStatus,
                        selectAllTools,
                        deselectAllTools,
                        saveChanges,
                        toggleCategoryTools,
                        getToolsByCategory,
                        getCategoryToolCount,
                        getCategoryEnabledCount,
                        getCategoryDisplayName,

                        // Tester Methods
                        openTestModal,
                        closeTestModal,
                        switchToManualMode,
                        switchToDefaultMode,
                        runQuickTest,
                        invokeManualTool,
                        formatResult
                    };
                },
                template: readFileSync(join(__dirname, '../../../static/template/vue/mcp-server-app.html'), 'utf-8'),
            }));
            
            app.mount(this.$.app);
            panelDataMap.set(this, app);
            
            console.log('[pTS MCP Panel] Vue3 app mounted successfully');
        }
    },
    beforeClose() { },
    close() {
        const app = panelDataMap.get(this);
        if (app) {
            app.unmount();
        }
    },
});