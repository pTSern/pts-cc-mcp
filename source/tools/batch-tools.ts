import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import { HeadlessEditTools, HeadlessChainOp } from './headless-edit-tools';
import { callSceneScript } from '../utils/ipc-bridge';

export class BatchTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'execute', description: 'Atomic sequential batch execution for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        if (toolName === 'batch_execute' || toolName === 'execute' || toolName === 'editor_batch_execute') {
            return await this.handleBatchExecute(args);
        }
        return { success: false, error: `Unknown batch tool method: ${toolName}` };
    }

    private async handleBatchExecute(args: any): Promise<ToolResponse> {
        const operations = args?.operations;
        const stopOnError = args?.stopOnError !== false;
        const autoSave = args?.autoSave !== false;

        if (!Array.isArray(operations) || operations.length === 0) {
            return { success: false, error: 'operations array is required and must contain at least 1 operation' };
        }

        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;
        if (targetFile) {
            const chainOps: HeadlessChainOp[] = operations.map((op: any) => {
                if (op.action || op.type || op.op) return op;
                if (op.args) return { action: op.args.action || op.tool, ...op.args };
                return op;
            });
            return await HeadlessEditTools.getInstance().executeChain({
                targetFile,
                chain: chainOps,
                dryRun: args?.dryRun
            });
        }

        const { MCPServer } = require('../mcp-server');
        const mcp = MCPServer.getInstance ? MCPServer.getInstance() : null;
        if (!mcp) {
            return { success: false, error: 'MCPServer runtime instance is not available for batch dispatch' };
        }

        const results: any[] = [];
        let failed = false;
        let failError: any = null;
        const startTime = Date.now();

        for (let i = 0; i < operations.length; i++) {
            const op = operations[i];
            const opStart = Date.now();
            try {
                const opResult = await mcp.executeToolCall(op.tool, op.args);
                const isOpSuccess = opResult?.success !== false;
                results.push({ index: i, tool: op.tool, success: isOpSuccess, result: opResult, durationMs: Date.now() - opStart });
                if (!isOpSuccess && stopOnError) {
                    failed = true;
                    failError = opResult?.error || `Operation ${i} (${op.tool}) reported failure`;
                    break;
                }
            } catch (err: any) {
                results.push({ index: i, tool: op.tool, success: false, error: err?.message || String(err), durationMs: Date.now() - opStart });
                if (stopOnError) {
                    failed = true;
                    failError = err?.message || String(err);
                    break;
                }
            }
        }

        let saved = false;
        if (!failed && autoSave) {
            try {
                await callSceneScript('saveCurrentEditMode');
                saved = true;
            } catch {}
        }

        return {
            success: !failed,
            error: failError,
            message: !failed
                ? `Executed ${results.length} operation(s) in ${Date.now() - startTime}ms${saved ? ' and saved' : ''}`
                : `Batch execution stopped at step ${results.length - 1}: ${failError}`,
            data: { totalOperations: operations.length, executedCount: results.length, autoSaved: saved, results }
        };
    }
}
