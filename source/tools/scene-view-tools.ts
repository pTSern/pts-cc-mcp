import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { callSceneScript } from '../utils/ipc-bridge';

export class SceneViewTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Scene view camera, gizmos, selection & screenshots for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();
        try {
            switch (action) {
                case 'camera_focus':
                case 'camera_view':
                case 'grid_toggle':
                case 'gizmo_mode': {
                    const data = await callSceneScript('sceneViewControl', { ...args, action });
                    return { success: true, data };
                }
                case 'selection_query': {
                    const type = args?.type === 'asset' ? 'asset' : 'node';
                    const selected = Editor?.Selection?.curSelection ? Editor.Selection.curSelection(type) : [];
                    const active = Editor?.Selection?.curActivate ? Editor.Selection.curActivate(type) : null;
                    return { success: true, data: { type, active, selected } };
                }
                case 'selection_set': {
                    const type = args?.type === 'asset' ? 'asset' : 'node';
                    const ids = Array.isArray(args?.uuids) ? args.uuids : (args?.uuid ? [args.uuid] : []);
                    Editor?.Selection?.select(type, ids, args?.unselectOthers !== false, true);
                    return { success: true, data: { type, selected: ids } };
                }
                case 'screenshot': {
                    return await this.captureScreenshot();
                }
                default:
                    return { success: false, error: `Unknown scene_view_control action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private async captureScreenshot(): Promise<ToolResponse> {
        // 1. Prefer Editor.Window.main.nativeWin or visible Electron BrowserWindow in Main process
        try {
            const nativeMain = (typeof Editor !== 'undefined' && (Editor as any).Window?.main?.nativeWin) || null;
            const electron = require('electron');
            const BrowserWindow = electron.BrowserWindow;
            let mainWin: any = nativeMain && !nativeMain.isDestroyed?.() ? nativeMain : null;
            if (!mainWin && BrowserWindow) {
                const wins = BrowserWindow.getAllWindows();
                mainWin = wins.find((w: any) => !w.isDestroyed() && w.isVisible?.())
                    || wins.find((w: any) => !w.isDestroyed())
                    || wins[0];
            }
            if (mainWin && mainWin.webContents) {
                const img = await mainWin.webContents.capturePage();
                const buf = img.toPNG();
                const base64 = buf.toString('base64');
                return {
                    success: true,
                    data: { source: 'electron-capturePage', size: img.getSize() },
                    __image: { data: base64, mimeType: 'image/png' }
                };
            }
        } catch {}

        // 2. Fallback: Cocos 2.4 built-in game-window camera RenderTexture screenshot
        try {
            await new Promise<void>((resolve) => {
                Editor.Ipc.sendToPanel('scene', 'game-window:initPreviewCamera', () => resolve());
            });
            const dataUrl = await new Promise<string>((resolve, reject) => {
                Editor.Ipc.sendToPanel('scene', 'game-window:getBase64Data', (err: any, res: string) => {
                    if (err) reject(err);
                    else resolve(res || '');
                });
            });
            const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, '');
            if (base64) {
                return {
                    success: true,
                    data: { source: 'game-window-camera' },
                    __image: { data: base64, mimeType: 'image/png' }
                };
            }
        } catch {}

        return { success: false, error: 'Failed to capture editor screenshot' };
    }
}
