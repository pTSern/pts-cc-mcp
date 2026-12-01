import { EXTENSION_NAME } from '../constants';

const DEFAULT_IPC_TIMEOUT_MS = 30_000;

export function getProjectRootPath(): string {
    if (typeof Editor !== 'undefined') {
        if (Editor.Project && Editor.Project.path) return String(Editor.Project.path);
        if (Editor.projectInfo && Editor.projectInfo.path) return String(Editor.projectInfo.path);
    }
    return process.cwd();
}

export function getProjectName(): string {
    if (typeof Editor !== 'undefined') {
        if (Editor.Project && Editor.Project.name) return String(Editor.Project.name);
        if (Editor.projectInfo && Editor.projectInfo.name) return String(Editor.projectInfo.name);
    }
    return '';
}

export function getProjectUuid(): string {
    if (typeof Editor !== 'undefined') {
        if (Editor.Project && Editor.Project.uuid) return String(Editor.Project.uuid);
        if (Editor.projectInfo && Editor.projectInfo.uuid) return String(Editor.projectInfo.uuid);
    }
    return '';
}

/**
 * Call a function exported from `scene-script` in Creator 2.4.x.
 * Under the hood Editor.Scene.callSceneScript invokes Editor.Ipc.sendToPanel('scene', `${pkg}:${method}`, ...).
 */
export function callSceneScript<T = any>(
    method: string,
    payload?: any,
    timeoutMs: number = DEFAULT_IPC_TIMEOUT_MS
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (typeof Editor === 'undefined' || !Editor.Scene || typeof Editor.Scene.callSceneScript !== 'function') {
            reject(new Error('Editor.Scene.callSceneScript is unavailable'));
            return;
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`Scene script '${EXTENSION_NAME}:${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        try {
            const cb = (err: any, result: T) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) {
                    reject(err instanceof Error ? err : new Error(String(err.message || err)));
                    return;
                }
                resolve(result);
            };
            if (payload !== undefined) {
                Editor.Scene.callSceneScript(EXTENSION_NAME, method, payload, cb, timeoutMs);
            } else {
                Editor.Scene.callSceneScript(EXTENSION_NAME, method, cb, timeoutMs);
            }
        } catch (err: any) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        }
    });
}

export function sendToMain<T = any>(
    channel: string,
    ...args: any[]
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (typeof Editor === 'undefined' || !Editor.Ipc || typeof Editor.Ipc.sendToMain !== 'function') {
            reject(new Error(`Editor.Ipc.sendToMain unavailable for '${channel}'`));
            return;
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`IPC sendToMain('${channel}') timed out after ${DEFAULT_IPC_TIMEOUT_MS}ms`));
        }, DEFAULT_IPC_TIMEOUT_MS);

        try {
            Editor.Ipc.sendToMain(channel, ...args, (err: any, ...results: any[]) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) {
                    reject(err instanceof Error ? err : new Error(String(err.message || err)));
                    return;
                }
                resolve((results.length <= 1 ? results[0] : results) as T);
            });
        } catch (err: any) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        }
    });
}

export function sendToPanel<T = any>(
    panelId: string,
    channel: string,
    ...args: any[]
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (typeof Editor === 'undefined' || !Editor.Ipc || typeof Editor.Ipc.sendToPanel !== 'function') {
            reject(new Error(`Editor.Ipc.sendToPanel unavailable for '${panelId}:${channel}'`));
            return;
        }
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            reject(new Error(`IPC sendToPanel('${panelId}', '${channel}') timed out after ${DEFAULT_IPC_TIMEOUT_MS}ms`));
        }, DEFAULT_IPC_TIMEOUT_MS);

        try {
            Editor.Ipc.sendToPanel(panelId, channel, ...args, (err: any, ...results: any[]) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (err) {
                    reject(err instanceof Error ? err : new Error(String(err.message || err)));
                    return;
                }
                resolve((results.length <= 1 ? results[0] : results) as T);
            });
        } catch (err: any) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(err instanceof Error ? err : new Error(String(err)));
            }
        }
    });
}

/**
 * Wrap callback-style Main-process `Editor.assetdb.<fnName>(...args, cb)` into a Promise.
 */
export function queryAssetDb<T = any>(fnName: string, ...args: any[]): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const db = typeof Editor !== 'undefined' ? Editor.assetdb : null;
        if (!db || typeof db[fnName] !== 'function') {
            reject(new Error(`Editor.assetdb.${fnName} is unavailable`));
            return;
        }
        try {
            db[fnName](...args, (err: any, ...results: any[]) => {
                if (err) {
                    reject(err instanceof Error ? err : new Error(String(err.message || err)));
                    return;
                }
                resolve((results.length <= 1 ? results[0] : results) as T);
            });
        } catch (err: any) {
            reject(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
