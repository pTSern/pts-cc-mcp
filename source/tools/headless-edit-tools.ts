import * as fs from 'fs';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { FireAstDocument } from '../utils/fire-ast-parser';
import { AssetResolver } from '../utils/asset-resolver';
import { queryAssetDb } from '../utils/ipc-bridge';

export interface HeadlessChainOp {
    action: string;
    [key: string]: any;
}

export class HeadlessEditTools implements ToolExecutor {
    private static instance: HeadlessEditTools | null = null;

    public static getInstance(): HeadlessEditTools {
        if (!HeadlessEditTools.instance) {
            HeadlessEditTools.instance = new HeadlessEditTools();
        }
        return HeadlessEditTools.instance;
    }

    getTools(): ToolDefinition[] {
        return [];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'inspect_headless':
                return this.inspectHeadless(args);
            case 'edit_headless':
                return this.executeChain(args);
            case 'find_nodes_headless':
                return this.findNodesHeadless(args);
            case 'query_headless':
                return this.queryNodeHeadless(args);
            case 'create_headless':
                return this.singleOp(args, 'create_node');
            case 'delete_headless':
                return this.singleOp(args, 'delete_node');
            case 'duplicate_headless':
                return this.singleOp(args, 'duplicate_node');
            case 'transform_headless':
                return this.singleOp(args, 'transform_node');
            case 'reparent_headless':
                return this.singleOp(args, 'reparent_node');
            case 'set_active_headless':
                return this.singleOp(args, 'set_active');
            case 'add_headless':
                return this.singleOp(args, 'add_component');
            case 'remove_headless':
                return this.singleOp(args, 'remove_component');
            case 'update_headless':
                return this.singleOp(args, 'update_component');
            case 'get_headless':
                return this.getComponentsHeadless(args);
            case 'build_tree_headless':
                return this.singleOp(args, 'build_tree');
            default:
                return { success: false, error: `Unknown headless edit method: ${toolName}` };
        }
    }

    private getTargetFile(args: any): string {
        const f = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;
        if (!f) throw new Error('targetFile (or scenePath/prefabPath) is required for headless operations');
        return String(f);
    }

    private async refreshAssetIfPossible(filePath: string): Promise<void> {
        try {
            const dbUrl = AssetResolver.toDbUrl(filePath);
            if (typeof Editor !== 'undefined' && Editor.assetdb && dbUrl) {
                await queryAssetDb('refresh', dbUrl);
            }
        } catch {}
    }

    public async inspectHeadless(args: any): Promise<ToolResponse> {
        try {
            const targetFile = this.getTargetFile(args);
            const doc = new FireAstDocument(targetFile);
            doc.load();
            const maxDepth = typeof args?.maxDepth === 'number' ? args.maxDepth : 20;
            const tree = doc.inspectTree(maxDepth);
            return {
                success: true,
                data: {
                    filePath: doc.filePath,
                    isPrefab: doc.isPrefab,
                    objectCount: doc.objects.length,
                    tree
                }
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    public async findNodesHeadless(args: any): Promise<ToolResponse> {
        try {
            const targetFile = this.getTargetFile(args);
            const doc = new FireAstDocument(targetFile);
            doc.load();
            const matches = doc.findNodes({
                pattern: args?.pattern,
                name: args?.name,
                component: args?.component,
                activeOnly: args?.activeOnly
            });
            return { success: true, data: { count: matches.length, nodes: matches } };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    public async queryNodeHeadless(args: any): Promise<ToolResponse> {
        try {
            const targetFile = this.getTargetFile(args);
            const doc = new FireAstDocument(targetFile);
            doc.load();
            const idx = doc.resolveNodeIndex(args?.nodeUuid || args?.nodePath || args?.target || 'root');
            const summary = doc.getNodeSummary(idx);
            return { success: true, data: summary };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    public async getComponentsHeadless(args: any): Promise<ToolResponse> {
        try {
            const targetFile = this.getTargetFile(args);
            const doc = new FireAstDocument(targetFile);
            doc.load();
            const target = args?.nodeUuid || args?.nodePath || args?.target || 'root';
            const components = doc.getComponents(target);
            return { success: true, data: { target, components } };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private async singleOp(args: any, action: string): Promise<ToolResponse> {
        return this.executeChain({
            targetFile: this.getTargetFile(args),
            chain: [{ ...args, action }],
            dryRun: Boolean(args?.dryRun)
        });
    }

    public async executeChain(args: {
        targetFile?: string;
        scenePath?: string;
        prefabPath?: string;
        file?: string;
        chain: HeadlessChainOp[];
        dryRun?: boolean;
    }): Promise<ToolResponse> {
        try {
            const targetFile = this.getTargetFile(args);
            const chain = Array.isArray(args?.chain) ? args.chain : [];
            if (chain.length === 0) {
                return { success: false, error: 'chain array with at least 1 operation is required' };
            }

            const doc = new FireAstDocument(targetFile);
            doc.load();
            const results: any[] = [];

            for (let i = 0; i < chain.length; i++) {
                const op = chain[i];
                const act = String(op.action || op.type || op.op || '').toLowerCase();
                let res: any;

                switch (act) {
                    case 'create_node':
                    case 'create':
                        res = doc.createNode({
                            name: op.name || 'New Node',
                            parentPath: op.parentPath || op.parent,
                            parentUuid: op.parentUuid,
                            position: op.position,
                            rotation: op.rotation,
                            scale: op.scale,
                            size: op.size,
                            anchor: op.anchor,
                            active: op.active,
                            opacity: op.opacity,
                            color: op.color,
                            groupIndex: op.groupIndex,
                            is3DNode: op.is3DNode
                        });
                        break;
                    case 'delete_node':
                    case 'delete':
                        res = doc.deleteNode(op.nodeUuid || op.nodePath || op.target);
                        break;
                    case 'duplicate_node':
                    case 'duplicate':
                        res = doc.duplicateNode(op.nodeUuid || op.nodePath || op.target, op.newName);
                        break;
                    case 'transform_node':
                    case 'transform':
                        res = doc.transformNode({
                            target: op.nodeUuid || op.nodePath || op.target,
                            position: op.position,
                            rotation: op.rotation,
                            angle: op.angle,
                            scale: op.scale,
                            size: op.size,
                            anchor: op.anchor,
                            color: op.color,
                            opacity: op.opacity,
                            name: op.name,
                            active: op.active,
                            groupIndex: op.groupIndex
                        });
                        break;
                    case 'set_active':
                        res = doc.transformNode({
                            target: op.nodeUuid || op.nodePath || op.target,
                            active: Boolean(op.active)
                        });
                        break;
                    case 'reparent_node':
                    case 'reparent':
                        res = doc.reparentNode(
                            op.nodeUuid || op.nodePath || op.target,
                            op.parentUuid || op.parentPath || op.newParent || 'root'
                        );
                        break;
                    case 'add_component':
                    case 'add':
                        res = doc.addComponent(
                            op.nodeUuid || op.nodePath || op.target,
                            op.componentType,
                            op.properties
                        );
                        break;
                    case 'remove_component':
                    case 'remove':
                        res = doc.removeComponent(
                            op.nodeUuid || op.nodePath || op.target,
                            op.componentType
                        );
                        break;
                    case 'update_component':
                    case 'update':
                    case 'set_property': {
                        const props = op.properties || (op.property ? { [op.property]: op.value } : {});
                        res = doc.updateComponent(
                            op.nodeUuid || op.nodePath || op.target,
                            op.componentType,
                            props
                        );
                        break;
                    }
                    case 'build_tree':
                    case 'build_tree_headless':
                        res = doc.buildUiTree(
                            op.parentUuid || op.parentPath || op.parent || 'Canvas',
                            op.tree || {}
                        );
                        break;
                    default:
                        throw new Error(`Unsupported headless chain action '${act}' at index ${i}`);
                }

                results.push({ index: i, action: act, result: res });
            }

            doc.save(Boolean(args.dryRun));
            if (!args.dryRun) {
                await this.refreshAssetIfPossible(doc.filePath);
            }

            return {
                success: true,
                message: `${args.dryRun ? '[DRY RUN] ' : ''}Executed ${results.length} headless op(s) on ${doc.filePath}`,
                data: { filePath: doc.filePath, dryRun: Boolean(args.dryRun), results }
            };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
