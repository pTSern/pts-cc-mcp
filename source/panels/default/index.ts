import * as fs from 'fs';
import * as path from 'path';
import { EXTENSION_NAME } from '../../constants';
import { enDict, zhDict, viDict } from '../../utils/i18n';

interface PanelToolItem {
    category: string;
    name: string;
    enabled: boolean;
    description: string;
    inputSchema?: any;
}

interface PanelState {
    lang: string;
    activeTab: 'server' | 'tools';
    running: boolean;
    connecting: boolean;
    hubPid: number;
    clients: number;
    port: number;
    projectIdSetting: string;
    assignedProjectId: string;
    autoStart: boolean;
    debugLog: boolean;
    maxConnections: number;
    httpUrl: string;
    scopedUrl: string;
    connectedEditors: any[];
    lastError: string | null;
    pingStatus: string | null;
    copyBaseOk: boolean;
    copyScopedOk: boolean;
    settingsChanged: boolean;
    savingSettings: boolean;
    saveJustSucceeded: boolean;
    saveStatus: { ok: boolean; text: string } | null;
    searchQuery: string;
    tools: PanelToolItem[];
    testModal: {
        visible: boolean;
        tool: PanelToolItem | null;
        paramsJson: string;
        running: boolean;
        result: string;
        error: string;
        execMs: number | null;
    };
}

const translations: Record<string, Record<string, string>> = {
    en: enDict,
    zh: zhDict,
    vi: viDict
};

function ipcMain(msg: string, ...args: any[]): Promise<any> {
    return new Promise((resolve, reject) => {
        Editor.Ipc.sendToMain(`${EXTENSION_NAME}:${msg}`, ...args, (err: any, res: any) => {
            if (err) reject(err);
            else resolve(res);
        });
    });
}

function escapeHtml(raw: any): string {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function copyToClipboard(text: string): Promise<boolean> {
    if (!text) return Promise.resolve(false);
    try {
        const electron = require('electron');
        if (electron && electron.clipboard && typeof electron.clipboard.writeText === 'function') {
            electron.clipboard.writeText(text);
            return Promise.resolve(true);
        }
    } catch {}
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        return navigator.clipboard.writeText(text).then(() => true).catch(() => fallbackExecCopy(text));
    }
    return Promise.resolve(fallbackExecCopy(text));
}

function fallbackExecCopy(text: string): boolean {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return Boolean(ok);
    } catch {
        return false;
    }
}

const panelControllers = new WeakMap<any, { destroy: () => void }>();

export = Editor.Panel.extend({
    template: fs.readFileSync(path.join(__dirname, '../../../static/template/default/index.html'), 'utf8'),
    style: fs.readFileSync(path.join(__dirname, '../../../static/style/default/index.css'), 'utf8'),

    $: {
        app: '#app'
    },

    ready() {
        const rootEl: HTMLElement | null = this.$app || null;
        if (!rootEl) return;

        const savedLang = (typeof localStorage !== 'undefined' && localStorage.getItem('pts-mcp-2x-lang')) || 'en';
        const state: PanelState = {
            lang: savedLang,
            activeTab: 'server',
            running: false,
            connecting: false,
            hubPid: 0,
            clients: 0,
            port: 3122,
            projectIdSetting: '',
            assignedProjectId: '',
            autoStart: false,
            debugLog: false,
            maxConnections: 10,
            httpUrl: '',
            scopedUrl: '',
            connectedEditors: [],
            lastError: null,
            pingStatus: null,
            copyBaseOk: false,
            copyScopedOk: false,
            settingsChanged: false,
            savingSettings: false,
            saveJustSucceeded: false,
            saveStatus: null,
            searchQuery: '',
            tools: [],
            testModal: {
                visible: false,
                tool: null,
                paramsJson: '{}',
                running: false,
                result: '',
                error: '',
                execMs: null
            }
        };

        const tr = (key: string): string => {
            const dict = translations[state.lang] || translations.en || {};
            return dict[key] || key;
        };

        let pollTimer: any = null;
        let saveFeedbackTimer: any = null;
        let destroyed = false;
        let lastStatusDigest = '';
        let pendingRender = false;

        const clearSaveFeedbackTimer = () => {
            if (saveFeedbackTimer) {
                clearTimeout(saveFeedbackTimer);
                saveFeedbackTimer = null;
            }
        };

        const applyStatus = (st: any, syncSettings: boolean = false) => {
            if (!st) return;
            state.running = Boolean(st.running);
            state.connecting = Boolean(st.connecting);
            state.hubPid = st.hubPid || 0;
            state.clients = st.clients || (Array.isArray(st.connectedEditors) ? st.connectedEditors.length : 0);
            state.assignedProjectId = st.projectId || '';
            state.httpUrl = st.running ? (st.baseUrl || `http://127.0.0.1:${st.port}/mcp`) : '';
            state.scopedUrl = st.running ? (st.scopedUrl || state.httpUrl) : '';
            state.connectedEditors = Array.isArray(st.connectedEditors) ? st.connectedEditors : [];
            state.lastError = st.lastError || null;
            if (syncSettings && st.settings) {
                state.port = st.settings.port || 3122;
                state.projectIdSetting = st.settings.projectId || '';
                state.autoStart = Boolean(st.settings.autoStart);
                state.debugLog = Boolean(st.settings.enableDebugLog);
                state.maxConnections = st.settings.maxConnections || 10;
                state.settingsChanged = false;
            }
        };

        const computeStatusDigest = (st: any): string => {
            const editors = Array.isArray(st?.connectedEditors)
                ? st.connectedEditors.map((e: any) => `${e.projectId}:${e.toolCount}:${e.engineVersion}`).join('|')
                : '';
            return JSON.stringify([
                Boolean(st?.running),
                Boolean(st?.connecting),
                st?.hubPid || 0,
                st?.port || 3122,
                st?.projectId || '',
                st?.baseUrl || '',
                st?.scopedUrl || '',
                st?.lastError || '',
                editors
            ]);
        };

        const refreshStatus = async (syncSettings: boolean = false) => {
            try {
                const st = await ipcMain('get-server-status');
                const digest = computeStatusDigest(st);
                if (!syncSettings && digest === lastStatusDigest) {
                    return;
                }
                lastStatusDigest = digest;
                applyStatus(st, syncSettings);
                if (!destroyed) render(!syncSettings);
            } catch {}
        };

        const loadTools = async () => {
            try {
                const tm = await ipcMain('getToolManagerState');
                if (tm && tm.success) {
                    state.tools = tm.availableTools || [];
                    if (!destroyed) render();
                }
            } catch {}
        };

        const isEditingInput = (): boolean => {
            const rootNode = rootEl.getRootNode() as any;
            const active = rootNode?.activeElement || document.activeElement;
            if (!active || !rootEl.contains(active)) return false;
            const tag = String(active.tagName || '').toUpperCase();
            return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        };

        const render = (fromPoll: boolean = false) => {
            if (destroyed) return;
            if (fromPoll && (state.savingSettings || state.testModal.visible || isEditingInput())) {
                pendingRender = true;
                return;
            }
            pendingRender = false;
            const prevScrollTop = (rootEl.querySelector('.tools-scroll-container') as HTMLElement | null)?.scrollTop || 0;
            const enabledCount = state.tools.filter(x => x.enabled).length;
            const totalCount = state.tools.length;
            const q = state.searchQuery.trim().toLowerCase();
            const filteredTools = q
                ? state.tools.filter(x => x.name.toLowerCase().includes(q) || (x.description || '').toLowerCase().includes(q))
                : state.tools;

            const statusText = state.running
                ? `${escapeHtml(state.assignedProjectId)} @ :${state.port}`
                : escapeHtml(tr('stopped'));

            const connectBtnLabel = state.running
                ? tr('disconnect_hub')
                : (state.connecting ? tr('cancel') : tr('connect_hub'));

            const rosterHtml = state.connectedEditors.map((ed) => {
                const isSelf = ed.projectId === state.assignedProjectId;
                return `
                    <div class="roster-item ${isSelf ? 'is-current' : ''}">
                        <div class="roster-item-top">
                            <span class="roster-id font-mono">${escapeHtml(ed.projectId)}</span>
                            ${isSelf ? '<span class="roster-this-badge">THIS EDITOR</span>' : ''}
                            <span class="roster-ver font-mono">v${escapeHtml(ed.engineVersion)}</span>
                            <span class="roster-tools font-mono">${ed.toolCount} tools</span>
                        </div>
                        <div class="roster-path font-mono">${escapeHtml(ed.projectPath)}</div>
                    </div>`;
            }).join('');

            const toolsHtml = filteredTools.length === 0
                ? `<div class="empty-search-state"><div class="empty-text">${escapeHtml(tr('no_tools_found'))}</div></div>`
                : filteredTools.map((tool) => `
                    <div class="tool-item-row ${tool.enabled ? '' : 'is-disabled'}">
                        <div class="tool-checkbox-col">
                            <input type="checkbox" data-tool-toggle="${escapeHtml(tool.name)}" data-tool-cat="${escapeHtml(tool.category)}" ${tool.enabled ? 'checked' : ''} />
                        </div>
                        <div class="tool-content-col">
                            <div class="tool-name-line">
                                <span class="tool-name-text font-mono">${escapeHtml(tool.name)}</span>
                                <div class="tool-status-flex-group">
                                    ${tool.enabled ? `<span class="pill-active">${escapeHtml(tr('enabled'))}</span>` : ''}
                                    <button type="button" class="btn-tool-test" data-tool-test="${escapeHtml(tool.name)}">⚡ ${escapeHtml(tr('tool_test'))}</button>
                                </div>
                            </div>
                            <div class="tool-desc-text">${escapeHtml(tool.description)}</div>
                        </div>
                    </div>`).join('');

            const modalHtml = state.testModal.visible ? `
                <div class="test-modal-backdrop" id="modalBackdrop">
                    <div class="test-modal-dialog">
                        <div class="test-modal-header">
                            <div class="test-modal-title">
                                <span class="test-modal-icon">⚡</span>
                                <span class="test-modal-name font-mono">${escapeHtml(state.testModal.tool?.name || '')}</span>
                            </div>
                            <button type="button" class="test-modal-close-btn" id="btnCloseModal">&times;</button>
                        </div>
                        <div class="test-modal-body">
                            <label class="endpoint-label">Arguments JSON (sent to ${escapeHtml(state.scopedUrl || `:${state.port}/mcp`)})</label>
                            <textarea id="modalArgsInput" class="font-mono" style="width:100%;min-height:110px;background:#090c14;color:#f1f5f9;border:1px solid rgba(255,255,255,0.12);border-radius:6px;padding:8px;box-sizing:border-box;">${escapeHtml(state.testModal.paramsJson)}</textarea>
                            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:8px;">
                                <button type="button" class="pts-btn btn-primary" id="btnRunTest" ${state.testModal.running ? 'disabled' : ''}>${state.testModal.running ? escapeHtml(tr('executing')) : escapeHtml(tr('invoke'))}</button>
                            </div>
                            ${state.testModal.execMs !== null ? `<div style="font-size:11px;color:#94a3b8;margin-top:6px;">Duration: ${state.testModal.execMs}ms</div>` : ''}
                            ${state.testModal.error ? `<div class="result-output-box error-box" style="margin-top:8px;"><pre class="result-pre">${escapeHtml(state.testModal.error)}</pre></div>` : ''}
                            ${state.testModal.result ? `<div class="result-output-box success-box" style="margin-top:8px;"><pre class="result-pre">${escapeHtml(state.testModal.result)}</pre></div>` : ''}
                        </div>
                    </div>
                </div>` : '';

            rootEl.innerHTML = `
                <div class="mcp-app">
                    <header class="brand-header">
                        <div class="brand-info">
                            <div class="brand-badge">pTS</div>
                            <div class="brand-details">
                                <div class="brand-title-row">
                                    <span class="brand-name">${escapeHtml(tr('brand_name'))}</span>
                                    <span class="brand-tag">${escapeHtml(tr('brand_tag'))}</span>
                                </div>
                                <div class="brand-subtitle">${escapeHtml(tr('brand_slogan'))}</div>
                            </div>
                            <div class="status-pill ${state.running ? 'is-running' : 'is-stopped'}">
                                <span class="status-dot"></span>
                                <span class="status-text">${statusText}</span>
                            </div>
                        </div>
                        <div class="brand-actions">
                            <button class="header-action-btn ping-btn" id="btnPing" ${state.running ? '' : 'disabled'}>⚡ ${escapeHtml(state.pingStatus || tr('test_connection'))}</button>
                            <select class="language-selector" id="langSelect">
                                <option value="en" ${state.lang === 'en' ? 'selected' : ''}>English</option>
                                <option value="zh" ${state.lang === 'zh' ? 'selected' : ''}>中文</option>
                                <option value="vi" ${state.lang === 'vi' ? 'selected' : ''}>Tiếng Việt</option>
                            </select>
                        </div>
                    </header>

                    <nav class="tab-navigation">
                        <button class="tab-button ${state.activeTab === 'server' ? 'active' : ''}" id="tabServer">⚙️ ${escapeHtml(tr('tab_server'))}</button>
                        <button class="tab-button ${state.activeTab === 'tools' ? 'active' : ''}" id="tabTools">🧰 ${escapeHtml(tr('tab_tools'))} <span class="tab-counter">${enabledCount}/${totalCount}</span></button>
                    </nav>

                    <div class="tab-content" style="display:${state.activeTab === 'server' ? 'flex' : 'none'}">
                        <section class="pts-card hero-status-card">
                            <div class="hero-status-main">
                                <div class="hero-status-indicator ${state.running ? 'online' : 'offline'}">
                                    <div class="indicator-ring"></div><div class="indicator-core"></div>
                                </div>
                                <div class="hero-status-meta">
                                    <div class="hero-state-title">${escapeHtml(state.running ? tr('hub_connected') : tr('hub_disconnected'))}</div>
                                    <div class="hero-state-desc">
                                        ${state.running
                                            ? `2x Hub <strong>:${state.port}</strong> (PID ${state.hubPid}) &bull; ID: <strong class="font-mono">${escapeHtml(state.assignedProjectId)}</strong>`
                                            : escapeHtml(state.lastError || 'Disconnected from shared 2x MCP Hub.')}
                                    </div>
                                </div>
                                <div class="hero-status-toggle hero-actions-group">
                                    <button class="pts-btn toggle-server-btn ${(state.running || state.connecting) ? 'btn-danger' : 'btn-primary'}" id="btnToggle">${escapeHtml(connectBtnLabel)}</button>
                                    ${state.running ? `<button class="pts-btn btn-secondary restart-hub-btn" id="btnRestartHub">↻ ${escapeHtml(tr('restart_hub'))}</button>` : ''}
                                </div>
                            </div>
                            <div class="hero-stats-grid">
                                <div class="stat-cell"><div class="stat-label">${escapeHtml(tr('port'))}</div><div class="stat-value font-mono">${state.port}</div></div>
                                <div class="stat-cell"><div class="stat-label">${escapeHtml(tr('connected_editors'))}</div><div class="stat-value font-mono">${state.clients}</div></div>
                                <div class="stat-cell"><div class="stat-label">${escapeHtml(tr('available_tools'))}</div><div class="stat-value font-mono">${enabledCount} / ${totalCount}</div></div>
                                <div class="stat-cell"><div class="stat-label">${escapeHtml(tr('project_id'))}</div><div class="stat-value font-mono">${escapeHtml(state.assignedProjectId || '-')}</div></div>
                            </div>
                        </section>

                        ${state.running ? `
                        <section class="pts-card">
                            <div class="card-header"><h3>${escapeHtml(tr('connection_info'))}</h3><span class="endpoint-badge">MULTI-PROJECT 2x HUB</span></div>
                            <div class="endpoint-group">
                                <div class="endpoint-field">
                                    <label class="endpoint-label">${escapeHtml(tr('scoped_url'))} <span class="scoped-badge">PINNED</span></label>
                                    <div class="endpoint-input-box">
                                        <input type="text" class="endpoint-input font-mono" value="${escapeHtml(state.scopedUrl)}" readonly />
                                        <button class="pts-btn btn-secondary copy-btn ${state.copyScopedOk ? 'copied' : ''}" id="btnCopyScoped">${escapeHtml(state.copyScopedOk ? tr('copied') : tr('copy'))}</button>
                                    </div>
                                </div>
                                <div class="endpoint-field" style="margin-top:8px;">
                                    <label class="endpoint-label">${escapeHtml(tr('http_url'))}</label>
                                    <div class="endpoint-input-box">
                                        <input type="text" class="endpoint-input font-mono" value="${escapeHtml(state.httpUrl)}" readonly />
                                        <button class="pts-btn btn-secondary copy-btn ${state.copyBaseOk ? 'copied' : ''}" id="btnCopyBase">${escapeHtml(state.copyBaseOk ? tr('copied') : tr('copy'))}</button>
                                    </div>
                                </div>
                            </div>
                        </section>
                        <section class="pts-card">
                            <div class="card-header"><h3>${escapeHtml(tr('connected_editors'))} (${state.connectedEditors.length})</h3><span class="endpoint-badge">2x HUB ROSTER</span></div>
                            <div class="roster-list">${rosterHtml}</div>
                        </section>` : ''}

                        <section class="pts-card">
                            <div class="card-header"><h3>${escapeHtml(tr('server_settings'))}</h3></div>
                            <div class="settings-form">
                                <div class="setting-row">
                                    <div class="setting-desc"><div class="setting-title">${escapeHtml(tr('project_id'))}</div><div class="setting-subtitle">${escapeHtml(tr('project_id_desc'))}</div></div>
                                    <div class="setting-control"><input type="text" id="inputProjectId" class="project-id-input font-mono" value="${escapeHtml(state.projectIdSetting)}" placeholder="${escapeHtml(state.assignedProjectId || 'auto')}" /></div>
                                </div>
                                <div class="setting-row">
                                    <div class="setting-desc"><div class="setting-title">${escapeHtml(tr('port'))}</div><div class="setting-subtitle">Shared 2x Hub MCP port (default 3122)</div></div>
                                    <div class="setting-control"><input type="number" id="inputPort" class="project-id-input font-mono" min="1024" max="65535" value="${state.port}" ${state.running ? 'disabled' : ''} /></div>
                                </div>
                                <div class="setting-row">
                                    <div class="setting-desc"><div class="setting-title">${escapeHtml(tr('auto_start'))}</div></div>
                                    <div class="setting-control"><input type="checkbox" id="inputAutoStart" ${state.autoStart ? 'checked' : ''} /></div>
                                </div>
                                <div class="setting-row">
                                    <div class="setting-desc"><div class="setting-title">${escapeHtml(tr('debug_log'))}</div></div>
                                    <div class="setting-control"><input type="checkbox" id="inputDebugLog" ${state.debugLog ? 'checked' : ''} /></div>
                                </div>
                                <div class="setting-row">
                                    <div class="setting-desc"><div class="setting-title">${escapeHtml(tr('max_connections'))}</div></div>
                                    <div class="setting-control"><input type="number" id="inputMaxConnections" class="project-id-input font-mono" min="1" max="100" value="${state.maxConnections}" /></div>
                                </div>
                            </div>
                            <div class="card-footer">
                                <span class="save-feedback ${state.saveStatus ? (state.saveStatus.ok ? 'is-ok' : 'is-err') : ''}">${state.saveStatus ? escapeHtml(state.saveStatus.text) : ''}</span>
                                <button type="button" class="pts-btn btn-primary" id="btnSaveSettings" ${(state.savingSettings || !state.settingsChanged) ? 'disabled' : ''}>${escapeHtml(state.savingSettings ? tr('loading') : (state.saveJustSucceeded ? `✓ ${tr('saved')}` : tr('save_settings')))}</button>
                            </div>
                        </section>
                    </div>

                    <div class="tab-content" style="display:${state.activeTab === 'tools' ? 'flex' : 'none'}">
                        <section class="pts-card tool-registry-card">
                            <div class="tool-registry-sticky-header">
                                <div class="tool-registry-header">
                                    <div class="registry-title-block"><h3>${escapeHtml(tr('tool_management'))} (${enabledCount}/${totalCount})</h3></div>
                                    <div class="registry-actions">
                                        <button class="pts-btn btn-sm btn-secondary" id="btnEnableAll">${escapeHtml(tr('select_all'))}</button>
                                        <button class="pts-btn btn-sm btn-secondary" id="btnDisableAll">${escapeHtml(tr('deselect_all'))}</button>
                                    </div>
                                </div>
                                <div class="search-bar-row">
                                    <input type="text" id="inputSearch" class="search-input" value="${escapeHtml(state.searchQuery)}" placeholder="${escapeHtml(tr('search_placeholder'))}" />
                                </div>
                            </div>
                            <div class="tools-scroll-container"><div class="tool-list">${toolsHtml}</div></div>
                        </section>
                    </div>
                    ${modalHtml}
                </div>
            `;

            const toolsScroll = rootEl.querySelector('.tools-scroll-container') as HTMLElement | null;
            if (toolsScroll && prevScrollTop > 0) {
                toolsScroll.scrollTop = prevScrollTop;
            }

            bindEvents();
        };

        const bindEvents = () => {
            const byId = (id: string) => rootEl.querySelector(`#${id}`) as HTMLElement | null;

            byId('tabServer')?.addEventListener('click', () => { state.activeTab = 'server'; render(); });
            byId('tabTools')?.addEventListener('click', () => { state.activeTab = 'tools'; loadTools(); render(); });

            byId('langSelect')?.addEventListener('change', (e: any) => {
                state.lang = e.target.value;
                if (typeof localStorage !== 'undefined') localStorage.setItem('pts-mcp-2x-lang', state.lang);
                render();
            });

            byId('btnToggle')?.addEventListener('click', async () => {
                if (state.running || state.connecting) {
                    await ipcMain('stop-server').catch(() => {});
                } else {
                    await ipcMain('update-settings', {
                        port: state.port,
                        projectId: state.projectIdSetting,
                        autoStart: state.autoStart,
                        enableDebugLog: state.debugLog,
                        maxConnections: state.maxConnections
                    }).catch(() => {});
                    await ipcMain('start-server').catch((err) => { state.lastError = err?.message || String(err); });
                }
                await refreshStatus(false);
            });

            byId('btnRestartHub')?.addEventListener('click', async () => {
                await ipcMain('restart-hub').catch(() => {});
                await refreshStatus(false);
            });

            byId('btnPing')?.addEventListener('click', async () => {
                state.pingStatus = '...';
                render();
                try {
                    const res = await fetch(`http://127.0.0.1:${state.port}/health`);
                    const data = await res.json();
                    state.pingStatus = `2x Hub OK (PID ${data.hubPid} · ${data.connectedEditorCount} Editors)`;
                } catch {
                    state.pingStatus = 'Offline';
                }
                render();
                setTimeout(() => { state.pingStatus = null; if (!destroyed) render(); }, 3500);
            });

            byId('btnCopyScoped')?.addEventListener('click', async () => {
                if (await copyToClipboard(state.scopedUrl)) {
                    state.copyScopedOk = true;
                    render();
                    setTimeout(() => { state.copyScopedOk = false; if (!destroyed) render(); }, 1800);
                }
            });

            byId('btnCopyBase')?.addEventListener('click', async () => {
                if (await copyToClipboard(state.httpUrl)) {
                    state.copyBaseOk = true;
                    render();
                    setTimeout(() => { state.copyBaseOk = false; if (!destroyed) render(); }, 1800);
                }
            });

            const schedulePendingFlush = () => {
                setTimeout(() => {
                    if (!destroyed && pendingRender && !state.testModal.visible && !isEditingInput()) {
                        render(false);
                    }
                }, 150);
            };

            const markDirty = () => {
                state.settingsChanged = true;
                state.saveJustSucceeded = false;
                state.saveStatus = null;
                clearSaveFeedbackTimer();
                const feedbackEl = rootEl.querySelector('.save-feedback') as HTMLElement | null;
                if (feedbackEl) {
                    feedbackEl.textContent = '';
                    feedbackEl.className = 'save-feedback';
                }
                const btn = byId('btnSaveSettings') as HTMLButtonElement | null;
                if (btn) {
                    btn.disabled = false;
                    btn.textContent = tr('save_settings');
                }
            };
            byId('inputProjectId')?.addEventListener('input', (e: any) => { state.projectIdSetting = e.target.value; markDirty(); });
            byId('inputProjectId')?.addEventListener('blur', schedulePendingFlush);
            byId('inputPort')?.addEventListener('input', (e: any) => { state.port = Number(e.target.value) || 3122; markDirty(); });
            byId('inputPort')?.addEventListener('blur', schedulePendingFlush);
            byId('inputAutoStart')?.addEventListener('change', (e: any) => { state.autoStart = Boolean(e.target.checked); markDirty(); });
            byId('inputDebugLog')?.addEventListener('change', (e: any) => { state.debugLog = Boolean(e.target.checked); markDirty(); });
            byId('inputMaxConnections')?.addEventListener('input', (e: any) => { state.maxConnections = Number(e.target.value) || 10; markDirty(); });
            byId('inputMaxConnections')?.addEventListener('blur', schedulePendingFlush);

            byId('btnSaveSettings')?.addEventListener('click', async () => {
                if (state.savingSettings) return;
                pendingRender = false;
                clearSaveFeedbackTimer();

                const projInput = byId('inputProjectId') as HTMLInputElement | null;
                const portInput = byId('inputPort') as HTMLInputElement | null;
                const autoInput = byId('inputAutoStart') as HTMLInputElement | null;
                const dbgInput = byId('inputDebugLog') as HTMLInputElement | null;
                const maxConnInput = byId('inputMaxConnections') as HTMLInputElement | null;

                if (projInput) state.projectIdSetting = projInput.value.trim();
                if (portInput) {
                    const p = Number(portInput.value);
                    if (Number.isFinite(p) && p >= 1024 && p <= 65535) state.port = Math.floor(p);
                }
                if (autoInput) state.autoStart = Boolean(autoInput.checked);
                if (dbgInput) state.debugLog = Boolean(dbgInput.checked);
                if (maxConnInput) {
                    const mc = Number(maxConnInput.value);
                    if (Number.isFinite(mc) && mc >= 1 && mc <= 100) state.maxConnections = Math.floor(mc);
                }

                state.savingSettings = true;
                state.saveJustSucceeded = false;
                state.saveStatus = null;
                render(false);

                try {
                    const res = await ipcMain('update-settings', {
                        port: state.port,
                        projectId: state.projectIdSetting,
                        autoStart: state.autoStart,
                        enableDebugLog: state.debugLog,
                        maxConnections: state.maxConnections
                    });
                    if (!res || res.success === false) {
                        throw new Error(res?.error || tr('failed_to_save'));
                    }
                    if (res.status) {
                        applyStatus({ ...res.status, settings: res.settings }, true);
                        lastStatusDigest = computeStatusDigest(res.status);
                    } else if (res.settings) {
                        state.port = res.settings.port || state.port;
                        state.projectIdSetting = res.settings.projectId || '';
                        state.autoStart = Boolean(res.settings.autoStart);
                        state.debugLog = Boolean(res.settings.enableDebugLog);
                        state.maxConnections = res.settings.maxConnections || state.maxConnections;
                    }
                    state.settingsChanged = false;
                    state.saveJustSucceeded = true;
                    state.saveStatus = {
                        ok: !res.warning,
                        text: res.warning ? `${tr('settings_saved')} (${res.warning})` : tr('settings_saved')
                    };
                    saveFeedbackTimer = setTimeout(() => {
                        state.saveJustSucceeded = false;
                        if (state.saveStatus?.ok) {
                            state.saveStatus = null;
                        }
                        if (!destroyed) render(true);
                    }, 3000);
                } catch (err: any) {
                    console.error('[MCPPanel:2x] Failed to save settings:', err);
                    state.saveStatus = {
                        ok: false,
                        text: `${tr('failed_to_save')}: ${err?.message || String(err)}`
                    };
                } finally {
                    state.savingSettings = false;
                    if (!destroyed) render(false);
                }
            });

            byId('inputSearch')?.addEventListener('input', (e: any) => {
                state.searchQuery = e.target.value;
                render();
                const inp = byId('inputSearch') as HTMLInputElement | null;
                if (inp) { inp.focus(); inp.setSelectionRange(inp.value.length, inp.value.length); }
            });
            byId('inputSearch')?.addEventListener('blur', schedulePendingFlush);

            byId('btnEnableAll')?.addEventListener('click', async () => {
                state.tools.forEach(x => { x.enabled = true; });
                await ipcMain('updateToolStatusBatch', state.tools.map(x => ({ category: x.category, name: x.name, enabled: true }))).catch(() => {});
                render();
            });

            byId('btnDisableAll')?.addEventListener('click', async () => {
                state.tools.forEach(x => { x.enabled = false; });
                await ipcMain('updateToolStatusBatch', state.tools.map(x => ({ category: x.category, name: x.name, enabled: false }))).catch(() => {});
                render();
            });

            rootEl.querySelectorAll('[data-tool-toggle]').forEach((el) => {
                el.addEventListener('change', async (e: any) => {
                    const name = el.getAttribute('data-tool-toggle') || '';
                    const cat = el.getAttribute('data-tool-cat') || '';
                    const enabled = Boolean(e.target.checked);
                    const item = state.tools.find(x => x.name === name);
                    if (item) item.enabled = enabled;
                    await ipcMain('updateToolStatus', cat, name, enabled).catch(() => {});
                    render();
                });
            });

            rootEl.querySelectorAll('[data-tool-test]').forEach((el) => {
                el.addEventListener('click', () => {
                    const name = el.getAttribute('data-tool-test') || '';
                    const tool = state.tools.find(x => x.name === name) || null;
                    const firstAction = tool?.inputSchema?.properties?.action?.enum?.[0];
                    state.testModal = {
                        visible: true,
                        tool,
                        paramsJson: JSON.stringify(firstAction ? { action: firstAction } : {}, null, 2),
                        running: false,
                        result: '',
                        error: '',
                        execMs: null
                    };
                    render();
                });
            });

            byId('btnCloseModal')?.addEventListener('click', () => { state.testModal.visible = false; pendingRender = false; render(); });
            byId('modalArgsInput')?.addEventListener('input', (e: any) => { state.testModal.paramsJson = e.target.value; });
            byId('btnRunTest')?.addEventListener('click', async () => {
                if (!state.testModal.tool) return;
                state.testModal.running = true;
                state.testModal.result = '';
                state.testModal.error = '';
                const start = Date.now();
                render();
                try {
                    const args = JSON.parse(state.testModal.paramsJson || '{}');
                    const endpoint = state.scopedUrl || `http://127.0.0.1:${state.port}/mcp`;
                    let out: any;
                    let httpOk = false;
                    let rpc: any = null;
                    try {
                        const res = await fetch(endpoint, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method: 'tools/call', params: { name: state.testModal.tool.name, arguments: args } })
                        });
                        rpc = await res.json();
                        httpOk = true;
                    } catch {
                        out = await ipcMain('executeTool', state.testModal.tool.name, args);
                    }
                    if (httpOk) {
                        const text = rpc?.result?.content?.[0]?.text;
                        if (typeof text === 'string') {
                            try { out = JSON.parse(text); } catch { out = text; }
                        } else {
                            out = rpc;
                        }
                    }
                    state.testModal.result = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
                } catch (err: any) {
                    state.testModal.error = err?.message || String(err);
                } finally {
                    state.testModal.running = false;
                    state.testModal.execMs = Date.now() - start;
                    render();
                }
            });
        };

        render();
        refreshStatus(true);
        loadTools();
        pollTimer = setInterval(() => refreshStatus(false), 2000);

        panelControllers.set(this, {
            destroy: () => {
                destroyed = true;
                if (pollTimer) clearInterval(pollTimer);
                clearSaveFeedbackTimer();
            }
        });
    },

    close() {
        const ctrl = panelControllers.get(this);
        if (ctrl) ctrl.destroy();
    }
});
