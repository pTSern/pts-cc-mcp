import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import * as fs from 'fs';
import * as path from 'path';

declare const Editor: any;

export class AnimgraphTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'manage',
                description: 'ANIMATION GRAPH TOOLS: Inspect and modify Cocos Creator .animgraph assets. Supports inspecting state machines, states, transitions, variables, and components; adding, updating, or removing StateMachineComponents (e.g. Character_Graph_Transition); and batch replacing component class types.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['inspect', 'dump', 'list_instances', 'get_live_state', 'set_variable', 'set_layer_weight', 'add_component', 'update_component', 'remove_component', 'batch_replace_types'],
                            description: 'Action: "dump" = full headless parse of state machines, layers, states & condition trees | "list_instances" = find runtime controllers playing graph | "get_live_state" = get active node, variables, layers telemetry | "set_variable" = mutate runtime variable | "set_layer_weight" = set runtime layer weight | "inspect" = examine states, transitions, variables | "add_component" = attach StateMachineComponent | "update_component" = modify component properties | "remove_component" = detach component | "batch_replace_types" = bulk replace component classes'
                        },
                        animgraphPath: {
                            type: 'string',
                            description: 'Path to .animgraph asset (e.g. "db://assets/game/game_play/characters/boss/graph/Boss_Graph.animgraph" or relative to project).'
                        },
                        stateName: {
                            type: 'string',
                            description: 'Target state name (e.g. "Idle", "Hit", "Attack", "Run", "Stun").'
                        },
                        componentType: {
                            type: 'string',
                            description: 'Component class name (e.g. "Character_Graph_Transition", "Character_Graph_PushBack").'
                        },
                        componentIndex: {
                            type: 'number',
                            description: 'Index of component in state _components list (optional).'
                        },
                        properties: {
                            type: 'object',
                            description: 'Properties to assign to the component (e.g. { fast: { __uuid__: "...", __expectedType__: "FastSpineAsset" } }).'
                        },
                        fromType: {
                            type: 'string',
                            description: 'Original component type name for batch_replace_types (e.g. "Dog_Graph_Transition").'
                        },
                        toType: {
                            type: 'string',
                            description: 'New component type name for batch_replace_types (e.g. "Character_Graph_Transition").'
                        },
                        instanceId: {
                            type: 'string',
                            description: 'AnimationController component UUID for live targeting'
                        },
                        variableName: {
                            type: 'string',
                            description: 'Name of the variable to read or mutate'
                        },
                        value: {
                            description: 'New value for set_variable (number, boolean)'
                        },
                        layerIndex: {
                            type: 'number',
                            description: 'Target animation layer index for set_layer_weight'
                        },
                        weight: {
                            type: 'number',
                            description: 'Layer weight value (0.0 to 1.0)'
                        }
                    },
                    required: ['action', 'animgraphPath']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = args?.action;
        switch (action) {
            case 'dump':
                return await this.dumpGraph(args.animgraphPath);
            case 'list_instances':
                return await this.listInstances(args.animgraphPath);
            case 'get_live_state':
                return await this.getLiveState(args.animgraphPath, args.instanceId);
            case 'set_variable':
                return await this.setVariable(args.animgraphPath, args.variableName, args.value, args.instanceId);
            case 'set_layer_weight':
                return await this.setLayerWeight(args.animgraphPath, args.layerIndex, args.weight, args.instanceId);
            case 'inspect':
                return await this.inspectGraph(args.animgraphPath);
            case 'add_component':
                return await this.addComponent(args.animgraphPath, args.stateName, args.componentType, args.properties);
            case 'update_component':
                return await this.updateComponent(args.animgraphPath, args.stateName, args.componentType, args.properties, args.componentIndex);
            case 'remove_component':
                return await this.removeComponent(args.animgraphPath, args.stateName, args.componentType, args.componentIndex);
            case 'batch_replace_types':
                return await this.batchReplaceTypes(args.animgraphPath, args.fromType, args.toType);
            default:
                return {
                    success: false,
                    error: `Unknown action: "${action}". Valid actions: ["inspect", "add_component", "update_component", "remove_component", "batch_replace_types"]`
                };
        }
    }

    private async resolveFsPath(assetPath: string): Promise<string | null> {
        if (!assetPath) return null;

        // 1. Try Editor.Message request to asset-db
        if (typeof Editor !== 'undefined' && Editor.Message) {
            try {
                const info = await Editor.Message.request('asset-db', 'query-asset-info', assetPath);
                if (info && info.file && fs.existsSync(info.file)) {
                    return info.file;
                }
            } catch (err: unknown) {
                // Not fatal: the path is resolved on disk below, and callers report "file not found" when that fails too.
                console.warn(`[AnimgraphTools] asset-db lookup of "${assetPath}" failed, resolving on disk instead:`, err instanceof Error ? err.message : err);
            }
        }

        // 2. Relative or direct filesystem path
        if (path.isAbsolute(assetPath) && fs.existsSync(assetPath)) {
            return assetPath;
        }

        // 3. Fallback relative to project root
        const projectRoot = (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path) 
            ? Editor.Project.path 
            : process.cwd();

        let cleanPath = assetPath.replace(/^db:\/\/assets\//, 'assets/');
        cleanPath = cleanPath.replace(/^db:\/\//, '');
        const fullPath = path.resolve(projectRoot, cleanPath);
        if (fs.existsSync(fullPath)) {
            return fullPath;
        }

        return null;
    }

    private async readGraphJson(assetPath: string): Promise<{ filePath: string; data: any[] }> {
        const filePath = await this.resolveFsPath(assetPath);
        if (!filePath) {
            throw new Error(`Animation graph file not found: "${assetPath}"`);
        }

        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw);
        if (!Array.isArray(data)) {
            throw new Error(`Invalid .animgraph structure: expected JSON array in "${filePath}"`);
        }

        return { filePath, data };
    }

    /**
     * Writes the graph, reads it back, then asks asset-db to reimport this one asset.
     * The message is `refresh-asset` with the asset URL; `refresh` (no argument) restarts the whole asset-db worker.
     * A failed reimport does not undo the write, so it is returned as a warning for the caller to report.
     */
    private async saveGraphJson(filePath: string, assetPath: string, data: any[]): Promise<{ refreshed: boolean; url: string | null; warning?: string }> {
        const content = JSON.stringify(data, null, 2);
        fs.writeFileSync(filePath, content, 'utf8');
        if (fs.readFileSync(filePath, 'utf8') !== content) {
            throw new Error(`"${filePath}" does not hold the saved graph when read back`);
        }

        if (typeof Editor === 'undefined' || !Editor.Message) {
            return {
                refreshed: false,
                url: null,
                warning: 'Editor unavailable: the file was written and is reimported when the editor next refreshes assets.'
            };
        }

        let url: string | null = typeof assetPath === 'string' && assetPath.startsWith('db://') ? assetPath : null;
        try {
            if (!url) {
                url = (await Editor.Message.request('asset-db', 'query-url', filePath)) || null;
            }
            if (!url) {
                return {
                    refreshed: false,
                    url: null,
                    warning: `The file was written, but "${filePath}" is not inside an asset database, so it was not reimported.`
                };
            }
            await Editor.Message.request('asset-db', 'refresh-asset', url);
            return { refreshed: true, url };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
                refreshed: false,
                url,
                warning: `The file was written, but asset-db refresh-asset failed for ${url || filePath}: ${msg}`
            };
        }
    }

    /**
     * Finds the state that owns StateMachineComponents.
     * In engine 3.8.8 `_components` is serialized by cc.animation.InteractiveState; its concrete classes are
     * "cc.animation.Motion" (class MotionState) and "cc.animation.SubStateMachine". Entry / Exit / Any are plain
     * "cc.animation.State" objects and have no `_components`, so components written to them are never loaded.
     */
    private findComponentState(data: any[], stateName: string): { state: any; warning?: string } | { error: string } {
        const componentStateTypes = ['cc.animation.Motion', 'cc.animation.SubStateMachine'];
        const isComponentState = (el: any): boolean => !!el && componentStateTypes.includes(el.__type__);

        const matches: number[] = [];
        data.forEach((el, index) => {
            if (isComponentState(el) && el.name === stateName) matches.push(index);
        });

        if (matches.length === 0) {
            const other = data.find(el => el && el.name === stateName && typeof el.__type__ === 'string' && /^cc\.animation\.\w*State$/.test(el.__type__));
            if (other) {
                return {
                    error: `State "${stateName}" is a ${other.__type__}, which cannot own components. Only motion states (cc.animation.Motion) and sub state machines (cc.animation.SubStateMachine) can.`
                };
            }
            const available = data.filter(isComponentState).map(el => el.name);
            return { error: `State "${stateName}" not found in animation graph. States that can own components: ${JSON.stringify(available)}` };
        }

        const result: { state: any; warning?: string } = { state: data[matches[0]] };
        if (matches.length > 1) {
            result.warning = `${matches.length} states are named "${stateName}" (object indexes ${matches.join(', ')}); the first one was used.`;
        }
        return result;
    }

    /** Joins the warnings of one operation into the single `warning` field of a response. */
    private joinWarnings(...warnings: Array<string | undefined>): string | undefined {
        const list = warnings.filter((w): w is string => typeof w === 'string' && w.length > 0);
        return list.length > 0 ? list.join(' ') : undefined;
    }

    private async inspectGraph(animgraphPath: string): Promise<ToolResponse> {
        try {
            const { filePath, data } = await this.readGraphJson(animgraphPath);

            const root = data.find(el => el.__type__ === 'cc.animation.AnimationGraph') || data[0];
            const name = root?._name || path.basename(filePath, '.animgraph');

            // Variables
            const variables: Record<string, any> = {};
            if (root?._variables && typeof root._variables === 'object') {
                for (const [varName, ref] of Object.entries(root._variables)) {
                    const varId = (ref as any)?.__id__;
                    if (typeof varId === 'number' && data[varId]) {
                        variables[varName] = data[varId];
                    } else {
                        variables[varName] = ref;
                    }
                }
            }

            // State Machines
            const stateMachines = data.filter(el => el.__type__ === 'cc.animation.StateMachine');
            const parsedStateMachines: any[] = [];

            for (const sm of stateMachines) {
                const states: any[] = [];
                const stateIdToName = new Map<number, string>();

                if (Array.isArray(sm._states)) {
                    for (const stateRef of sm._states) {
                        const sId = stateRef.__id__;
                        const stateObj = data[sId];
                        if (!stateObj) continue;

                        const sName = stateObj.name || `State_${sId}`;
                        stateIdToName.set(sId, sName);

                        // Attached components
                        const components: any[] = [];
                        if (Array.isArray(stateObj._components)) {
                            for (const compRef of stateObj._components) {
                                const cId = compRef.__id__;
                                const compObj = data[cId];
                                if (compObj) {
                                    components.push({
                                        id: cId,
                                        type: compObj.__type__ || 'UnknownComponent',
                                        properties: { ...compObj }
                                    });
                                }
                            }
                        }

                        states.push({
                            id: sId,
                            name: sName,
                            type: stateObj.__type__,
                            speed: stateObj.speed,
                            editorExtras: stateObj.__editorExtras__,
                            components
                        });
                    }
                }

                // Transitions
                const transitions: any[] = [];
                if (Array.isArray(sm._transitions)) {
                    for (const transRef of sm._transitions) {
                        const tId = transRef.__id__;
                        const transObj = data[tId];
                        if (!transObj) continue;

                        const fromId = transObj.from?.__id__;
                        const toId = transObj.to?.__id__;

                        transitions.push({
                            id: tId,
                            type: transObj.__type__,
                            fromId,
                            fromState: stateIdToName.get(fromId) || `ID_${fromId}`,
                            toId,
                            toState: stateIdToName.get(toId) || `ID_${toId}`,
                            duration: transObj.duration,
                            exitConditionEnabled: transObj.exitConditionEnabled,
                            conditions: transObj.conditions
                        });
                    }
                }

                parsedStateMachines.push({
                    id: sm.__editorExtras__?.id,
                    statesCount: states.length,
                    transitionsCount: transitions.length,
                    states,
                    transitions
                });
            }

            return {
                success: true,
                data: {
                    name,
                    filePath,
                    variablesCount: Object.keys(variables).length,
                    variables,
                    stateMachinesCount: parsedStateMachines.length,
                    stateMachines: parsedStateMachines
                }
            };
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to inspect animation graph: ${err.message}`
            };
        }
    }

    private async addComponent(animgraphPath: string, stateName: string, componentType: string, properties: any = {}): Promise<ToolResponse> {
        try {
            if (!stateName) return { success: false, error: 'stateName is required to add component' };
            if (!componentType) return { success: false, error: 'componentType is required to add component' };

            const { filePath, data } = await this.readGraphJson(animgraphPath);

            // Locate target state
            const found = this.findComponentState(data, stateName);
            if ('error' in found) {
                return { success: false, error: found.error };
            }
            const stateObj = found.state;

            // Create new component entry
            const newComponent = {
                __type__: componentType,
                ...properties
            };

            const newIndex = data.length;
            data.push(newComponent);

            if (!Array.isArray(stateObj._components)) {
                stateObj._components = [];
            }
            stateObj._components.push({ __id__: newIndex });

            const saved = await this.saveGraphJson(filePath, animgraphPath, data);

            const response: ToolResponse = {
                success: true,
                message: `Added component "${componentType}" to state "${stateName}" (${stateObj.__type__}) at index ${newIndex}`,
                data: {
                    stateName,
                    stateType: stateObj.__type__,
                    componentType,
                    componentId: newIndex,
                    properties: newComponent,
                    reimported: saved.refreshed,
                    url: saved.url
                }
            };
            const warning = this.joinWarnings(found.warning, saved.warning);
            if (warning) response.warning = warning;
            return response;
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to add component to state "${stateName}": ${err.message}`
            };
        }
    }

    private async updateComponent(animgraphPath: string, stateName: string, componentType?: string, properties: any = {}, componentIndex?: number): Promise<ToolResponse> {
        try {
            if (!stateName) return { success: false, error: 'stateName is required to update component' };

            const { filePath, data } = await this.readGraphJson(animgraphPath);

            const found = this.findComponentState(data, stateName);
            if ('error' in found) {
                return { success: false, error: found.error };
            }
            const stateObj = found.state;

            if (!Array.isArray(stateObj._components) || stateObj._components.length === 0) {
                return { success: false, error: `State "${stateName}" has no components attached` };
            }

            let targetCompId: number | null = null;
            if (typeof componentIndex === 'number' && stateObj._components[componentIndex]) {
                targetCompId = stateObj._components[componentIndex].__id__;
            } else if (componentType) {
                for (const ref of stateObj._components) {
                    const c = data[ref.__id__];
                    if (c && c.__type__ === componentType) {
                        targetCompId = ref.__id__;
                        break;
                    }
                }
            } else {
                targetCompId = stateObj._components[0].__id__;
            }

            if (targetCompId === null || !data[targetCompId]) {
                return {
                    success: false,
                    error: `Component matching ${componentType || componentIndex} not found on state "${stateName}"`
                };
            }

            // Apply updates
            Object.assign(data[targetCompId], properties);

            const saved = await this.saveGraphJson(filePath, animgraphPath, data);

            const response: ToolResponse = {
                success: true,
                message: `Updated component on state "${stateName}"`,
                data: {
                    stateName,
                    stateType: stateObj.__type__,
                    componentId: targetCompId,
                    component: data[targetCompId],
                    reimported: saved.refreshed,
                    url: saved.url
                }
            };
            const warning = this.joinWarnings(found.warning, saved.warning);
            if (warning) response.warning = warning;
            return response;
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to update component on state "${stateName}": ${err.message}`
            };
        }
    }

    private async removeComponent(animgraphPath: string, stateName: string, componentType?: string, componentIndex?: number): Promise<ToolResponse> {
        try {
            if (!stateName) return { success: false, error: 'stateName is required to remove component' };

            const { filePath, data } = await this.readGraphJson(animgraphPath);

            const found = this.findComponentState(data, stateName);
            if ('error' in found) {
                return { success: false, error: found.error };
            }
            const stateObj = found.state;

            if (!Array.isArray(stateObj._components) || stateObj._components.length === 0) {
                return { success: false, error: `State "${stateName}" has no components to remove` };
            }

            let removeIdx = -1;
            if (typeof componentIndex === 'number' && componentIndex >= 0 && componentIndex < stateObj._components.length) {
                removeIdx = componentIndex;
            } else if (componentType) {
                removeIdx = stateObj._components.findIndex((ref: any) => {
                    const c = data[ref.__id__];
                    return c && c.__type__ === componentType;
                });
            }

            if (removeIdx === -1) {
                return {
                    success: false,
                    error: `Component matching ${componentType || componentIndex} not found in state "${stateName}"`
                };
            }

            const removedRef = stateObj._components.splice(removeIdx, 1)[0];
            const saved = await this.saveGraphJson(filePath, animgraphPath, data);

            const response: ToolResponse = {
                success: true,
                message: `Removed component from state "${stateName}" at index ${removeIdx}`,
                data: {
                    stateName,
                    stateType: stateObj.__type__,
                    removedComponentId: removedRef.__id__,
                    reimported: saved.refreshed,
                    url: saved.url
                }
            };
            const warning = this.joinWarnings(found.warning, saved.warning);
            if (warning) response.warning = warning;
            return response;
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to remove component from state "${stateName}": ${err.message}`
            };
        }
    }

    private async batchReplaceTypes(animgraphPath: string, fromType: string, toType: string): Promise<ToolResponse> {
        try {
            if (!fromType || !toType) {
                return { success: false, error: 'Both fromType and toType are required for batch_replace_types' };
            }

            const { filePath, data } = await this.readGraphJson(animgraphPath);
            let replacedCount = 0;

            for (const item of data) {
                if (item && item.__type__ === fromType) {
                    item.__type__ = toType;
                    replacedCount++;
                }
            }

            let saved: { refreshed: boolean; url: string | null; warning?: string } | null = null;
            if (replacedCount > 0) {
                saved = await this.saveGraphJson(filePath, animgraphPath, data);
            }

            const response: ToolResponse = {
                success: true,
                message: `Replaced ${replacedCount} occurrence(s) of "${fromType}" with "${toType}"`,
                data: {
                    animgraphPath,
                    fromType,
                    toType,
                    replacedCount,
                    reimported: saved ? saved.refreshed : false,
                    url: saved ? saved.url : null
                }
            };
            if (saved?.warning) response.warning = saved.warning;
            return response;
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to batch replace types: ${err.message}`
            };
        }
    }

    private async dumpGraph(animgraphPath: string): Promise<ToolResponse> {
        try {
            const filePath = await this.resolveFsPath(animgraphPath);
            if (!filePath) {
                return { success: false, error: `Animation graph file not found: "${animgraphPath}"` };
            }

            // Try loading fast native dump from pts-animgraph parser if present
            let parser: ((file: string) => unknown) | null = null;
            try {
                const projectRoot = (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path) 
                    ? Editor.Project.path 
                    : process.cwd();
                const animGraphExtPath = path.join(projectRoot, 'extensions', 'pts-animgraph', 'dist', 'main.js');
                if (fs.existsSync(animGraphExtPath)) {
                    const mod = require(animGraphExtPath) as { pTS_parseAnimGraphFile?: (file: string) => unknown };
                    parser = mod.pTS_parseAnimGraphFile || null;
                }
            } catch {}

            if (typeof parser === 'function') {
                const dump = parser(filePath);
                if (dump) {
                    return {
                        success: true,
                        message: `Headless dump generated for "${path.basename(filePath)}"`,
                        data: dump
                    };
                }
            }

            // Fallback: use internal inspectGraph
            return await this.inspectGraph(animgraphPath);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to dump animgraph: ${msg}` };
        }
    }

    private async listInstances(animgraphPath: string): Promise<ToolResponse> {
        try {
            const uuid = await this.resolveUuid(animgraphPath);
            if (!uuid) return { success: false, error: `Could not resolve UUID for "${animgraphPath}"` };

            if (typeof Editor !== 'undefined' && Editor.Message) {
                const res = await Editor.Message.request('scene', 'execute-scene-script', {
                    name: 'pts-core',
                    method: 'pTS_get_animgraph_runtime_state',
                    args: [{ uuid }]
                }).catch(() => null) as { isPreview?: boolean; instances?: unknown[] } | null;

                if (res && Array.isArray(res.instances)) {
                    return {
                        success: true,
                        message: `Found ${res.instances.length} active instances for graph ${uuid}`,
                        data: {
                            uuid,
                            isPreview: res.isPreview,
                            instances: res.instances
                        }
                    };
                }
            }

            return {
                success: false,
                error: 'Preview mode not running or no active instances found for this graph.'
            };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to list instances: ${msg}` };
        }
    }

    private async getLiveState(animgraphPath: string, instanceId?: string): Promise<ToolResponse> {
        try {
            const uuid = await this.resolveUuid(animgraphPath);
            if (!uuid) return { success: false, error: `Could not resolve UUID for "${animgraphPath}"` };

            if (typeof Editor !== 'undefined' && Editor.Message) {
                const res = await Editor.Message.request('scene', 'execute-scene-script', {
                    name: 'pts-core',
                    method: 'pTS_get_animgraph_runtime_state',
                    args: [{ uuid, instanceId }]
                }).catch(() => null) as { instanceId?: string } | null;

                if (res) {
                    return {
                        success: true,
                        message: `Live telemetry retrieved for instance ${res.instanceId || instanceId || 'default'}`,
                        data: res
                    };
                }
            }

            return { success: false, error: 'Preview mode not running or live state not available' };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to get live state: ${msg}` };
        }
    }

    private async setVariable(animgraphPath: string, name: string, value: unknown, instanceId?: string): Promise<ToolResponse> {
        try {
            if (!name) return { success: false, error: 'variableName is required' };
            const uuid = await this.resolveUuid(animgraphPath);
            if (!uuid) return { success: false, error: `Could not resolve UUID for "${animgraphPath}"` };

            if (typeof Editor !== 'undefined' && Editor.Message) {
                const res = await Editor.Message.request('scene', 'execute-scene-script', {
                    name: 'pts-core',
                    method: 'pTS_set_animgraph_variable',
                    args: [{ uuid, instanceId, name, value }]
                }).catch((e: Error) => ({ success: false, error: e.message })) as { success?: boolean; error?: string };

                return res?.success ? { success: true, message: `Variable "${name}" set to ${JSON.stringify(value)}` }
                    : { success: false, error: res?.error || 'Failed to set variable' };
            }

            return { success: false, error: 'Editor message bus unavailable' };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to set variable: ${msg}` };
        }
    }

    private async setLayerWeight(animgraphPath: string, layerIndex: number, weight: number, instanceId?: string): Promise<ToolResponse> {
        try {
            if (typeof layerIndex !== 'number') return { success: false, error: 'layerIndex is required' };
            if (typeof weight !== 'number') return { success: false, error: 'weight is required' };
            const uuid = await this.resolveUuid(animgraphPath);
            if (!uuid) return { success: false, error: `Could not resolve UUID for "${animgraphPath}"` };

            if (typeof Editor !== 'undefined' && Editor.Message) {
                const res = await Editor.Message.request('scene', 'execute-scene-script', {
                    name: 'pts-core',
                    method: 'pTS_set_animgraph_layer_weight',
                    args: [{ uuid, instanceId, layerIndex, weight }]
                }).catch((e: Error) => ({ success: false, error: e.message })) as { success?: boolean; error?: string };

                return res?.success ? { success: true, message: `Layer ${layerIndex} weight set to ${weight}` }
                    : { success: false, error: res?.error || 'Failed to set layer weight' };
            }

            return { success: false, error: 'Editor message bus unavailable' };
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            return { success: false, error: `Failed to set layer weight: ${msg}` };
        }
    }

    private async resolveUuid(assetPath: string): Promise<string | null> {
        if (!assetPath) return null;
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assetPath)) {
            return assetPath;
        }
        if (typeof Editor !== 'undefined' && Editor.Message) {
            try {
                const info = await Editor.Message.request('asset-db', 'query-asset-info', assetPath) as { uuid?: string } | null;
                if (info && info.uuid) return info.uuid;
            } catch {}
        }
        return null;
    }
}
