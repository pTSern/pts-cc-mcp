import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { FireAstDocument } from '../utils/fire-ast-parser';
import { HeadlessEditTools, HeadlessChainOp } from './headless-edit-tools';

export class PrefabHeadlessTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'diff':
                return this.diffPrefabs(args);
            case 'inspect_headless':
                return await HeadlessEditTools.getInstance().inspectHeadless(args);
            case 'batch_edit_headless':
                return await this.batchEditHeadless(args);
            default:
                return { success: false, error: `Unknown prefab headless tool: ${toolName}` };
        }
    }

    public async diffPrefabs(args: { sourcePrefab?: string; targetPrefab?: string; source?: string; target?: string }): Promise<ToolResponse> {
        try {
            const src = args?.sourcePrefab || args?.source;
            const dst = args?.targetPrefab || args?.target;
            if (!src || !dst) {
                return { success: false, error: 'sourcePrefab and targetPrefab are required for diff' };
            }
            const diff = FireAstDocument.diffPrefabs(src, dst);
            return { success: true, data: diff };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    public async batchEditHeadless(args: { files?: string[]; operations?: HeadlessChainOp[]; dryRun?: boolean }): Promise<ToolResponse> {
        const files = Array.isArray(args?.files) ? args.files : [];
        const operations = Array.isArray(args?.operations) ? args.operations : [];
        if (files.length === 0 || operations.length === 0) {
            return { success: false, error: 'files[] and operations[] are required for batch_edit_headless' };
        }

        const results: any[] = [];
        for (const f of files) {
            const r = await HeadlessEditTools.getInstance().executeChain({
                targetFile: f,
                chain: operations,
                dryRun: Boolean(args?.dryRun)
            });
            results.push({ file: f, ...r });
        }

        return {
            success: results.every(r => r.success),
            data: { count: results.length, dryRun: Boolean(args?.dryRun), results }
        };
    }
}
