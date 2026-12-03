import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import { HeadlessEditTools, HeadlessChainOp } from './headless-edit-tools';

declare const Editor: any;

export class BatchTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'execute',
                description: 'ATOMIC BATCH EXECUTION: Run multiple MCP tool operations sequentially in a single in-process IPC transaction. Minimizes round-trip overhead and supports stopping on errors and auto-saving.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        operations: {
                            type: 'array',
                            description: 'Array of tool operations to execute: [{ tool: string, args: object }]. Examples: [{"tool": "node_node_transform", "args": {"nodeUuid": "...", "position": {"x": 10}}}, {"tool": "component_set_component_property", "args": {"nodeUuid": "...", "componentType": "...", "property": "active", "value": true}}]',
                            items: {
                                type: 'object',
                                properties: {
                                    tool: { type: 'string' },
                                    args: { type: 'object' }
                                },
                                required: ['tool', 'args']
                            }
                        },
                        stopOnError: {
                            type: 'boolean',
                            default: true,
                            description: 'If true, halts batch execution immediately upon first error.'
                        },
                        autoSave: {
                            type: 'boolean',
                            default: true,
                            description: 'If true, automatically saves the active scene/prefab upon successful batch completion.'
                        }
                    },
                    required: ['operations']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        if (toolName === 'batch_execute' || toolName === 'execute' || toolName === 'editor_batch_execute') {
            return await this.handleBatchExecute(args);
        }
        return {
            success: false,
            error: `Unknown batch tool method: ${toolName}`
        };
    }

    private async handleBatchExecute(args: any): Promise<ToolResponse> {
        const operations = args?.operations;
        const stopOnError = args?.stopOnError !== false;
        const autoSave = args?.autoSave !== false;

        if (!Array.isArray(operations) || operations.length === 0) {
            return {
                success: false,
                error: 'operations array is required and must contain at least 1 operation'
            };
        }

        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;
        if (targetFile) {
            const chainOps: HeadlessChainOp[] = operations.map((op: any) => {
                if (op.action || op.type || op.op) return op;
                if (op.args) {
                    return {
                        action: op.args.action || op.tool,
                        ...op.args
                    };
                }
                return op;
            });
            return await HeadlessEditTools.getInstance().executeChain({
                targetFile,
                chain: chainOps,
                dryRun: args?.dryRun
            });
        }

        for (let i = 0; i < operations.length; i++) {
            const op = operations[i];
            if (!op || typeof op !== 'object' || typeof op.tool !== 'string' || !op.tool) {
                return { success: false, error: `operations[${i}] must be { tool: string, args: object }; nothing was executed` };
            }
            if (op.tool === 'batch_execute' || op.tool === 'batch_batch_execute' || op.tool === 'editor_batch_execute') {
                return { success: false, error: `operations[${i}]: a batch cannot contain another batch_execute; nothing was executed` };
            }
        }

        const { MCPServer } = require('../mcp-server');
        const mcp = MCPServer.getInstance ? MCPServer.getInstance() : null;
        if (!mcp) {
            return {
                success: false,
                error: 'MCPServer runtime instance is not available for batch dispatch'
            };
        }

        const results: any[] = [];
        const failures: Array<{ index: number; tool: string; error: string }> = [];
        let stopped = false;
        const batchStartTime = Date.now();

        for (let i = 0; i < operations.length; i++) {
            const op = operations[i];
            const opStart = Date.now();
            let opError: string | null = null;
            try {
                const opResult = await mcp.executeToolCall(op.tool, op.args || {});
                const isOpSuccess = opResult?.success !== false;
                results.push({
                    index: i,
                    tool: op.tool,
                    success: isOpSuccess,
                    result: opResult,
                    durationMs: Date.now() - opStart
                });
                if (!isOpSuccess) opError = opResult?.error || `Operation ${i} (${op.tool}) reported failure`;
            } catch (err: any) {
                opError = err.message || String(err);
                results.push({
                    index: i,
                    tool: op.tool,
                    success: false,
                    error: opError,
                    durationMs: Date.now() - opStart
                });
            }

            if (opError !== null) {
                failures.push({ index: i, tool: op.tool, error: opError });
                if (stopOnError) {
                    stopped = true;
                    break;
                }
            }
        }

        // Save only when every step worked, at least one step can change the scene, and the scene really changed.
        // A batch of queries must never write the user's own unsaved edits to disk.
        const allSucceeded = failures.length === 0;
        let saved = false;
        let saveNote: string | undefined;
        if (autoSave && allSucceeded && operations.some((op: any) => !BatchTools.isReadOnly(op)) && typeof Editor !== 'undefined' && Editor.Message) {
            try {
                const dirty = await Editor.Message.request('scene', 'query-dirty');
                if (dirty) {
                    await Editor.Message.request('scene', 'save-scene');
                    saved = !(await Editor.Message.request('scene', 'query-dirty').catch(() => false));
                    if (!saved) saveNote = 'The scene was not saved (the save was cancelled or failed).';
                }
            } catch (saveErr: any) {
                saveNote = `The scene was not saved: ${saveErr?.message || saveErr}`;
            }
        } else if (autoSave && !allSucceeded) {
            saveNote = 'The scene was not saved because a step failed; the steps that succeeded are still applied in the editor.';
        }

        const firstFailure = failures[0];
        return {
            success: allSucceeded,
            error: allSucceeded ? undefined : `Step ${firstFailure.index} (${firstFailure.tool}) failed: ${firstFailure.error}${failures.length > 1 ? ` (+${failures.length - 1} more failed step(s))` : ''}`,
            message: allSucceeded
                ? `Executed ${results.length} operation(s) in ${Date.now() - batchStartTime}ms${saved ? ' and saved scene' : ''}`
                : stopped
                    ? `Batch stopped at step ${firstFailure.index} of ${operations.length}; steps before it are applied, steps after it did not run`
                    : `${failures.length} of ${operations.length} step(s) failed; the others are applied`,
            ...(saveNote ? { warning: saveNote } : {}),
            data: {
                totalOperations: operations.length,
                executedCount: results.length,
                failedCount: failures.length,
                stopped,
                durationTotalMs: Date.now() - batchStartTime,
                autoSaved: saved,
                results
            }
        };
    }

    private static readonly READ_ONLY_TOOLS = new Set(['knowledge_query', 'debug_manage', 'nexus_manage', 'editor_list', 'browser_manage']);
    private static readonly READ_ONLY_ACTION = /^(get|query|list|inspect|find|check|info$|hierarchy$|stats$|node_tree$|tree_graph$|flow$|validate$|diff|dependencies$|trace_references$|resolve$|uuid_to_url$|url_to_uuid$|history$|listeners$|status$|screenshot$|clip_inspect$|graph_inspect$|graph_dump$|graph_list|graph_get|capture_snapshot$|system_info$|compile|preview_state$|camera_|grid_|gizmo_)/;

    /** Can this step change the open scene? Unknown steps count as changing it. */
    private static isReadOnly(op: any): boolean {
        if (BatchTools.READ_ONLY_TOOLS.has(op?.tool)) return true;
        const action = String(op?.args?.action ?? '');
        // Headless actions write asset files, not the open scene
        if (action.endsWith('_headless') || op?.args?.targetFile) return true;
        return BatchTools.READ_ONLY_ACTION.test(action);
    }
}
