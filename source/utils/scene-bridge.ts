import * as path from 'path';
import { SCENE_SCRIPT_TARGET } from '../constants';

declare const Editor: any;

/**
 * Operations implemented in `scene-ops.ts` (they run in the editor's scene process).
 */
export type SceneOp = 'updateComponent' | 'getClassInfo' | 'spineInfo';

/**
 * Call a scene-process operation.
 *
 * The editor loads the scene script once, when it starts, and answers `undefined` for a method that copy
 * does not have. So an operation added after the editor started is not reachable by name until a restart.
 * In that case the operation is run from its module file instead, through the scene script's eval method,
 * which every version of the scene script has.
 */
export async function callSceneOp(op: SceneOp, args: any[]): Promise<any> {
    const direct = await Editor.Message.request('scene', 'execute-scene-script', {
        name: SCENE_SCRIPT_TARGET,
        method: op,
        args
    });
    if (direct !== undefined && direct !== null) {
        return direct;
    }

    const modulePath = path.join(__dirname, '..', 'scene-ops.js');
    // The answer travels as a JSON string so the eval method's own depth and size limits do not cut it
    const code = [
        `const file = ${JSON.stringify(modulePath)};`,
        'delete require.cache[require.resolve(file)];',
        `const result = await require(file)[${JSON.stringify(op)}](...${JSON.stringify(args ?? [])});`,
        'return JSON.stringify(result === undefined ? null : result);'
    ].join(' ');
    const viaFile: any = await Editor.Message.request('scene', 'execute-scene-script', {
        name: SCENE_SCRIPT_TARGET,
        method: 'evalSceneScript',
        args: [code]
    });
    if (!viaFile || viaFile.success !== true) {
        return {
            success: false,
            error: viaFile?.error
                ? `Scene operation "${op}" failed: ${viaFile.error}`
                : `Scene operation "${op}" is not available: the scene process did not answer. Is a scene open?`
        };
    }
    try {
        return JSON.parse(viaFile.data);
    } catch {
        return { success: false, error: `Scene operation "${op}" returned an unreadable answer` };
    }
}
