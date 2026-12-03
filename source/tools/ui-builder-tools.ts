import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import { AssetResolver } from '../utils/asset-resolver';
import { compTypeOf, findCompIndexes } from '../utils/dump-utils';
import { HeadlessEditTools, HeadlessChainOp } from './headless-edit-tools';

declare const Editor: any;

export interface UIElementNode {
    name: string;
    type?: 'panel' | 'button' | 'label' | 'scroll_view' | 'empty' | 'custom';
    size?: { width: number; height: number };
    position?: { x: number; y: number; z?: number };
    anchor?: { x: number; y: number };
    active?: boolean;
    widget?: {
        alignFlags?: number;
        isAlignTop?: boolean;
        isAlignBottom?: boolean;
        isAlignLeft?: boolean;
        isAlignRight?: boolean;
        isAlignHorizontalCenter?: boolean;
        isAlignVerticalCenter?: boolean;
        top?: number;
        bottom?: number;
        left?: number;
        right?: number;
        horizontalCenter?: number;
        verticalCenter?: number;
        alignMode?: number;
    };
    layout?: {
        type?: number | 'HORIZONTAL' | 'VERTICAL' | 'GRID';
        resizeMode?: number | 'NONE' | 'CONTAINER' | 'CHILDREN';
        spacingX?: number;
        spacingY?: number;
        paddingTop?: number;
        paddingBottom?: number;
        paddingLeft?: number;
        paddingRight?: number;
        cellSize?: { width: number; height: number };
    };
    label?: {
        string?: string;
        fontSize?: number;
        lineHeight?: number;
        color?: string | { r: number; g: number; b: number; a?: number };
        horizontalAlign?: number | 'LEFT' | 'CENTER' | 'RIGHT';
        verticalAlign?: number | 'TOP' | 'CENTER' | 'BOTTOM';
        overflow?: number | 'NONE' | 'CLAMP' | 'SHRINK' | 'RESIZE_HEIGHT';
        isBold?: boolean;
        isItalic?: boolean;
    };
    button?: {
        transition?: number | 'NONE' | 'COLOR' | 'SPRITE' | 'SCALE';
        zoomScale?: number;
        duration?: number;
        interactable?: boolean;
    };
    sprite?: {
        spriteFrame?: string;
        type?: number | 'SIMPLE' | 'SLICED' | 'TILED' | 'FILLED';
        color?: string | { r: number; g: number; b: number; a?: number };
        sizeMode?: number | 'CUSTOM' | 'TRIMMED' | 'RAW';
    };
    components?: Array<{
        type: string;
        properties?: Record<string, any>;
    }>;
    children?: UIElementNode[];
}

export class UIBuilderTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'ui_builder',
                description: 'DECLARATIVE 1-SHOT UI & SCENE BUILDER: Build complete multi-level UI hierarchies from a single JSON structure. Automatically computes and attaches cc.UITransform, configures cc.Widget constraints, cc.Layout formatting, buttons, labels, and sliced sprites in an atomic operation.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['build_tree', 'create_dialog', 'create_button', 'create_list', 'apply_widget', 'apply_layout'],
                            description: 'UI Builder action: "build_tree" = build recursive JSON UI hierarchy | "create_dialog" = one-call popup modal preset | "create_button" = one-call button preset | "create_list" = ScrollView list preset | "apply_widget" = configure anchor pins | "apply_layout" = configure Layout component'
                        },
                        parent: {
                            type: 'string',
                            description: 'Parent node UUID, path, or name (e.g. "Canvas", "Canvas/UIRoot", or exact node UUID). Defaults to active scene Canvas.'
                        },
                        tree: {
                            type: 'object',
                            description: 'Declarative UI tree node definition (required for build_tree action).'
                        },
                        // Dialog options
                        title: { type: 'string', description: 'Dialog header title text (for create_dialog action)' },
                        width: { type: 'number', description: 'Dialog/Container width in pixels' },
                        height: { type: 'number', description: 'Dialog/Container height in pixels' },
                        bgSpriteFrame: { type: 'string', description: 'Background sliced spriteFrame path or UUID' },
                        buttons: {
                            type: 'array',
                            description: 'Array of button definitions { text, name, color } for create_dialog',
                            items: {
                                type: 'object',
                                properties: {
                                    text: { type: 'string' },
                                    name: { type: 'string' },
                                    color: { type: 'string' }
                                }
                            }
                        },
                        // Button options
                        name: { type: 'string', description: 'Node name' },
                        text: { type: 'string', description: 'Button text label' },
                        position: {
                            type: 'object',
                            properties: {
                                x: { type: 'number' },
                                y: { type: 'number' },
                                z: { type: 'number' }
                            }
                        },
                        size: {
                            type: 'object',
                            properties: {
                                width: { type: 'number' },
                                height: { type: 'number' }
                            }
                        },
                        nodeUuid: { type: 'string', description: 'Target node UUID (for apply_widget and apply_layout actions)' },
                        // Widget options
                        alignFlags: { type: 'number', description: 'Bitmask or sum of align flags (1: Top, 2: Bottom, 4: Left, 8: Right, 16: HCenter, 32: VCenter, 15: Stretch Full)' },
                        top: { type: 'number' },
                        bottom: { type: 'number' },
                        left: { type: 'number' },
                        right: { type: 'number' },
                        horizontalCenter: { type: 'number' },
                        verticalCenter: { type: 'number' },
                        // Layout options
                        layoutType: { type: 'string', enum: ['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID'] },
                        resizeMode: { type: 'string', enum: ['NONE', 'CONTAINER', 'CHILDREN'] },
                        spacingX: { type: 'number' },
                        spacingY: { type: 'number' },
                        autoSave: { type: 'boolean', default: false, description: 'Also save the scene after a successful build' }
                    },
                    required: ['action']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = args?.action;
        const hasTargetFile = Boolean(args?.targetFile || args?.scenePath || args?.prefabPath || args?.file);
        if (hasTargetFile || String(action).endsWith('_headless')) {
            return await this.handleHeadlessUIBuild(args);
        }

        switch (action) {
            case 'build_tree':
                return await this.handleBuildTree(args);
            case 'create_dialog':
                return await this.handleCreateDialog(args);
            case 'create_button':
                return await this.handleCreateButton(args);
            case 'create_list':
                return await this.handleCreateList(args);
            case 'apply_widget':
                return await this.handleApplyWidget(args);
            case 'apply_layout':
                return await this.handleApplyLayout(args);
            default:
                return {
                    success: false,
                    error: `Unknown ui_builder action: "${action}". Valid actions: ["build_tree", "create_dialog", "create_button", "create_list", "apply_widget", "apply_layout"]`
                };
        }
    }

    private async handleHeadlessUIBuild(args: any): Promise<ToolResponse> {
        const targetFile = args?.targetFile || args?.scenePath || args?.prefabPath || args?.file;
        const parentPath = args?.parent || args?.parentPath || 'Canvas';
        const tree = args?.tree;

        if (!tree) {
            return { success: false, error: 'Headless UI build requires "tree" structure' };
        }

        const ops = UIBuilderTools.flattenUITreeToOps(tree, parentPath);
        return await HeadlessEditTools.getInstance().executeChain({
            targetFile,
            chain: ops,
            dryRun: args?.dryRun
        });
    }

    public static flattenUITreeToOps(node: UIElementNode, parentPath: string): HeadlessChainOp[] {
        const ops: HeadlessChainOp[] = [];
        const currentPath = parentPath ? `${parentPath}/${node.name}` : node.name;

        // 1. Create node
        ops.push({
            action: 'create_node',
            name: node.name,
            parentPath: parentPath,
            position: node.position,
            size: node.size,
            anchor: node.anchor,
            active: node.active !== false,
            is2D: true
        });

        // 2. Add Sprite
        if (node.sprite || node.type === 'panel') {
            ops.push({
                action: 'add_component',
                nodePath: currentPath,
                componentType: 'cc.Sprite',
                properties: {
                    ...(node.sprite?.spriteFrame ? { spriteFrame: node.sprite.spriteFrame } : {}),
                    ...(node.sprite?.color ? { color: node.sprite.color } : {}),
                    ...(node.sprite?.type !== undefined ? { type: node.sprite.type } : {})
                }
            });
        }

        // 3. Add Label
        if (node.label || node.type === 'label') {
            ops.push({
                action: 'add_component',
                nodePath: currentPath,
                componentType: 'cc.Label',
                properties: {
                    ...(node.label?.string !== undefined ? { string: node.label.string } : { string: node.name }),
                    ...(node.label?.fontSize !== undefined ? { fontSize: node.label.fontSize } : {}),
                    ...(node.label?.lineHeight !== undefined ? { lineHeight: node.label.lineHeight } : {}),
                    ...(node.label?.color ? { color: node.label.color } : {})
                }
            });
        }

        // 4. Add Button
        if (node.button || node.type === 'button') {
            ops.push({
                action: 'add_component',
                nodePath: currentPath,
                componentType: 'cc.Button',
                properties: {
                    ...(node.button?.transition !== undefined ? { transition: node.button.transition } : {}),
                    ...(node.button?.zoomScale !== undefined ? { zoomScale: node.button.zoomScale } : {}),
                    ...(node.button?.interactable !== undefined ? { interactable: node.button.interactable } : {})
                }
            });
        }

        // 5. Add Widget
        if (node.widget) {
            ops.push({
                action: 'add_component',
                nodePath: currentPath,
                componentType: 'cc.Widget',
                properties: node.widget
            });
        }

        // 6. Add Layout
        if (node.layout) {
            ops.push({
                action: 'add_component',
                nodePath: currentPath,
                componentType: 'cc.Layout',
                properties: node.layout
            });
        }

        // 7. Custom components
        if (Array.isArray(node.components)) {
            for (const c of node.components) {
                ops.push({
                    action: 'add_component',
                    nodePath: currentPath,
                    componentType: c.type,
                    properties: c.properties || {}
                });
            }
        }

        // 8. Recursively process children
        if (Array.isArray(node.children)) {
            for (const child of node.children) {
                ops.push(...UIBuilderTools.flattenUITreeToOps(child, currentPath));
            }
        }

        return ops;
    }

    // ───────────────────────── live (editor) building ─────────────────────────

    private static readonly ENUMS: Record<string, Record<string, number>> = {
        spriteType: { SIMPLE: 0, SLICED: 1, TILED: 2, FILLED: 3 },
        spriteSizeMode: { CUSTOM: 0, TRIMMED: 1, RAW: 2 },
        horizontalAlign: { LEFT: 0, CENTER: 1, RIGHT: 2 },
        verticalAlign: { TOP: 0, CENTER: 1, BOTTOM: 2 },
        overflow: { NONE: 0, CLAMP: 1, SHRINK: 2, RESIZE_HEIGHT: 3 },
        transition: { NONE: 0, COLOR: 1, SPRITE: 2, SCALE: 3 },
        layoutType: { NONE: 0, HORIZONTAL: 1, VERTICAL: 2, GRID: 3 },
        resizeMode: { NONE: 0, CONTAINER: 1, CHILDREN: 2 }
    };

    /** The editor's plain white sprite: a Sprite without a frame draws nothing, so panels and buttons default to it. */
    private static readonly DEFAULT_SPRITE_URL = 'db://internal/default_ui/default_sprite_splash.png/spriteFrame';

    private enumValue(table: string, value: any, label: string, problems: string[]): number | undefined {
        if (value === undefined || value === null) return undefined;
        if (typeof value === 'number') return value;
        const map = UIBuilderTools.ENUMS[table];
        const found = map[String(value).toUpperCase()];
        if (found === undefined) {
            problems.push(`${label}: "${value}" is not one of ${Object.keys(map).join(', ')}`);
        }
        return found;
    }

    private colorValue(value: any, label: string, problems: string[]): { r: number; g: number; b: number; a: number } | undefined {
        if (value === undefined || value === null) return undefined;
        if (typeof value === 'string') {
            const hex = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(value.trim());
            if (!hex) {
                problems.push(`${label}: "${value}" is not a colour (use "#RRGGBB", "#RRGGBBAA" or { r, g, b, a })`);
                return undefined;
            }
            const n = parseInt(hex[1], 16);
            return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: hex[2] ? parseInt(hex[2], 16) : 255 };
        }
        const clamp = (v: any, fallback: number) => (Number.isFinite(Number(v)) ? Math.min(255, Math.max(0, Number(v))) : fallback);
        return { r: clamp(value.r, 255), g: clamp(value.g, 255), b: clamp(value.b, 255), a: clamp(value.a, 255) };
    }

    /**
     * Resolve the parent: nothing / "Canvas" → the scene's Canvas, otherwise a UUID, a full path or a unique name.
     * A parent that cannot be found is an error (the editor would otherwise put the tree at the scene root).
     */
    private async resolveParentUuid(parentQuery?: string): Promise<{ uuid: string } | { error: string }> {
        const tree: any = await Editor.Message.request('scene', 'query-node-tree');
        if (!tree) return { error: 'No scene is open' };

        const all: Array<{ uuid: string; name: string; path: string }> = [];
        const walk = (node: any, parentPath: string, isRoot: boolean) => {
            const nodePath = isRoot ? '' : (parentPath ? `${parentPath}/${node.name}` : node.name);
            if (!isRoot) all.push({ uuid: node.uuid, name: node.name, path: nodePath });
            for (const child of node.children || []) walk(child, nodePath, false);
        };
        walk(tree, '', true);

        const query = String(parentQuery ?? '').trim().replace(/^[/]+|[/]+$/g, '');
        if (!query || query === 'Canvas') {
            const canvas = all.find(n => n.path === 'Canvas') || all.find(n => n.name === 'Canvas');
            if (canvas) return { uuid: canvas.uuid };
            if (!query) return { uuid: tree.uuid };
            return { error: 'The scene has no node named "Canvas". Pass parent (a UUID or a path).' };
        }
        const byUuid = all.find(n => n.uuid === query);
        if (byUuid) return { uuid: byUuid.uuid };
        if (tree.uuid === query) return { uuid: tree.uuid };
        const byPath = all.filter(n => n.path === query);
        if (byPath.length === 1) return { uuid: byPath[0].uuid };
        const byName = all.filter(n => n.name === query);
        if (byPath.length === 0 && byName.length === 1) return { uuid: byName[0].uuid };
        const many = byPath.length > 1 ? byPath : byName;
        if (many.length > 1) {
            return { error: `Parent "${query}" is ambiguous (${many.length} nodes). Use a UUID: ${many.map(n => n.uuid).join(', ')}` };
        }
        return { error: `Parent node not found: "${query}"` };
    }

    private async handleBuildTree(args: any): Promise<ToolResponse> {
        const tree: UIElementNode = args?.tree;
        if (!tree || typeof tree !== 'object' || Array.isArray(tree)) {
            return { success: false, error: 'tree (an object describing the root UI node) is required for build_tree' };
        }
        if (typeof Editor === 'undefined' || !Editor.Message) {
            return { success: false, error: 'Editor environment unavailable' };
        }

        const createdNodes: Array<{ name: string; uuid: string; path: string; type?: string }> = [];
        const problems: string[] = [];
        let rootUuid = '';
        try {
            const parent = await this.resolveParentUuid(args?.parent);
            if ('error' in parent) return { success: false, error: parent.error };

            rootUuid = await this.instantiateNodeRecursive(tree, parent.uuid, '', createdNodes, problems);
            if (typeof args?.afterBuild === 'function') {
                await args.afterBuild(createdNodes, problems);
            }

            let saved = false;
            if (args?.autoSave === true) {
                try {
                    await Editor.Message.request('scene', 'save-scene');
                    saved = true;
                } catch (saveErr: any) {
                    problems.push(`The scene was not saved: ${saveErr?.message || saveErr}`);
                }
            }

            return {
                success: true,
                message: problems.length === 0
                    ? `Built UI tree with ${createdNodes.length} node(s)`
                    : `Built UI tree with ${createdNodes.length} node(s); ${problems.length} setting(s) were not applied`,
                data: {
                    rootUuid,
                    totalCreated: createdNodes.length,
                    nodes: createdNodes,
                    saved,
                    ...(problems.length > 0 ? { problems } : {})
                },
                ...(problems.length > 0 ? { warning: `${problems.length} setting(s) were not applied; see data.problems` } : {})
            };
        } catch (err: any) {
            // A half-built tree is removed so a retry does not pile up duplicates
            let cleaned = false;
            if (createdNodes.length > 0) {
                try {
                    await Editor.Message.request('scene', 'remove-node', { uuid: createdNodes[0].uuid });
                    cleaned = true;
                } catch {
                    cleaned = false;
                }
            }
            return {
                success: false,
                error: `Failed to build UI tree: ${err?.message || err}${cleaned ? ' (the nodes created so far were removed)' : ''}`,
                data: cleaned ? undefined : { createdBeforeFailure: createdNodes }
            };
        }
    }

    /**
     * Add a component (or reuse the one already there) and set its properties through `__comps__.<index>.<prop>`.
     * `props` maps a property name to its plain value; `types` gives a dump type where the editor needs one.
     */
    private async applyComponent(
        nodeUuid: string,
        componentType: string,
        props: Record<string, any>,
        problems: string[],
        label: string,
        types: Record<string, string> = {}
    ): Promise<boolean> {
        let dump: any = await Editor.Message.request('scene', 'query-node', nodeUuid);
        if (!dump) {
            problems.push(`${label}: node disappeared while it was being built`);
            return false;
        }
        let index = findCompIndexes(dump, componentType)[0];
        if (index === undefined) {
            await Editor.Message.request('scene', 'create-component', { uuid: nodeUuid, component: componentType });
            dump = await Editor.Message.request('scene', 'query-node', nodeUuid);
            index = findCompIndexes(dump, componentType)[0];
            if (index === undefined) {
                const present = (dump?.__comps__ || []).map((c: any) => compTypeOf(c)).join(', ');
                problems.push(`${label}: could not add ${componentType} (unknown class, or it conflicts with: ${present || 'nothing'})`);
                return false;
            }
        }

        const current = dump.__comps__[index].value || {};
        for (const [prop, value] of Object.entries(props)) {
            if (value === undefined) continue;
            const existing = current[prop];
            if (!existing) {
                problems.push(`${label}: ${componentType} has no property "${prop}"`);
                continue;
            }
            const type = types[prop] || existing.type;
            let dumpValue: any = value;
            // Assets, nodes and components are referenced by UUID
            const isReference = Array.isArray(existing.extends) && existing.extends.some((base: string) => base === 'cc.Asset' || base === 'cc.Node' || base === 'cc.Component' || base === 'cc.Object')
                || type === 'cc.Node';
            if (isReference && typeof value === 'string') {
                let uuid = value;
                if (value.startsWith('db://') || value.includes('@spriteFrame') || value.includes('@texture')) {
                    const resolved = await AssetResolver.resolve(value, /spriteFrame/i.test(prop) ? 'spriteFrame' : undefined);
                    if (!resolved) {
                        problems.push(`${label}: asset not found for ${componentType}.${prop}: ${value}`);
                        continue;
                    }
                    uuid = resolved.resolvedUuid || resolved.uuid;
                }
                dumpValue = { uuid };
            }
            try {
                const ok = await Editor.Message.request('scene', 'set-property', {
                    uuid: nodeUuid,
                    path: `__comps__.${index}.${prop}`,
                    dump: { value: dumpValue, type }
                });
                if (ok === false) problems.push(`${label}: the editor rejected ${componentType}.${prop}`);
            } catch (err: any) {
                problems.push(`${label}: ${componentType}.${prop} failed: ${err?.message || err}`);
            }
        }
        return true;
    }

    private async instantiateNodeRecursive(
        def: UIElementNode,
        parentUuid: string,
        parentPath: string,
        createdNodes: Array<{ name: string; uuid: string; path: string; type?: string }>,
        problems: string[]
    ): Promise<string> {
        if (!def || typeof def !== 'object') {
            throw new Error(`Invalid UI node definition under "${parentPath || '(root)'}"`);
        }
        const name = typeof def.name === 'string' && def.name.trim() ? def.name.trim() : 'UINode';
        const label = parentPath ? `${parentPath}/${name}` : name;

        // 1. Create the node
        const created: any = await Editor.Message.request('scene', 'create-node', { parent: parentUuid, name, assetUuid: null });
        const nodeUuid: string = Array.isArray(created) ? created[0] : created;
        if (!nodeUuid) {
            throw new Error(`The editor did not create node "${label}"`);
        }
        createdNodes.push({ name, uuid: nodeUuid, path: label, type: def.type });

        // 2. UITransform: size and anchor
        const width = def.size?.width ?? (def.type === 'button' ? 160 : def.type === 'panel' ? 300 : 100);
        const height = def.size?.height ?? (def.type === 'button' ? 50 : def.type === 'panel' ? 200 : 100);
        await this.applyComponent(nodeUuid, 'cc.UITransform', {
            contentSize: { width: Number(width), height: Number(height) },
            anchorPoint: { x: Number(def.anchor?.x ?? 0.5), y: Number(def.anchor?.y ?? 0.5) }
        }, problems, label, { contentSize: 'cc.Size', anchorPoint: 'cc.Vec2' });

        if (def.position) {
            await Editor.Message.request('scene', 'set-property', {
                uuid: nodeUuid,
                path: 'position',
                dump: {
                    type: 'cc.Vec3',
                    value: { x: Number(def.position.x) || 0, y: Number(def.position.y) || 0, z: Number(def.position.z) || 0 }
                }
            });
        }

        // 3. Renderers. A node holds one renderer, so a label wins only when no sprite is asked for.
        const isButton = def.type === 'button' || Boolean(def.button);
        const wantsSprite = def.type === 'panel' || isButton || Boolean(def.sprite);
        const wantsLabel = def.type === 'label' || Boolean(def.label);
        if (wantsSprite) {
            await this.attachSpriteComponent(nodeUuid, def.sprite, problems, label);
            if (wantsLabel) {
                problems.push(`${label}: a node cannot hold both a Sprite and a Label; put the label in a child node`);
            }
        } else if (wantsLabel) {
            await this.attachLabelComponent(nodeUuid, def.label, problems, label, name);
        }
        if (isButton) {
            await this.attachButtonComponent(nodeUuid, def.button, problems, label);
        }

        // 4. Custom components
        if (Array.isArray(def.components)) {
            for (const comp of def.components) {
                if (!comp || typeof comp.type !== 'string' || !comp.type) {
                    problems.push(`${label}: a components entry has no "type"`);
                    continue;
                }
                await this.applyComponent(nodeUuid, comp.type, comp.properties || {}, problems, label);
            }
        }

        // 5. Children
        if (Array.isArray(def.children)) {
            for (const childDef of def.children) {
                await this.instantiateNodeRecursive(childDef, nodeUuid, label, createdNodes, problems);
            }
        }

        // 6. Layout and Widget last: they arrange what now exists
        if (def.layout) {
            await this.setupLayoutComponent(nodeUuid, def.layout, problems, label);
        }
        if (def.widget) {
            await this.setupWidgetComponent(nodeUuid, def.widget, problems, label);
        }

        if (def.active === false) {
            await Editor.Message.request('scene', 'set-property', { uuid: nodeUuid, path: 'active', dump: { value: false } });
        }

        return nodeUuid;
    }

    private async attachSpriteComponent(nodeUuid: string, spriteDef: any, problems: string[], label: string): Promise<void> {
        const props: Record<string, any> = {
            // CUSTOM keeps the size given to the node instead of snapping to the frame's size
            sizeMode: this.enumValue('spriteSizeMode', spriteDef?.sizeMode ?? 'CUSTOM', `${label} sprite.sizeMode`, problems),
            type: this.enumValue('spriteType', spriteDef?.type, `${label} sprite.type`, problems),
            spriteFrame: spriteDef?.spriteFrame || UIBuilderTools.DEFAULT_SPRITE_URL,
            color: this.colorValue(spriteDef?.color, `${label} sprite.color`, problems)
        };
        await this.applyComponent(nodeUuid, 'cc.Sprite', props, problems, label, { color: 'cc.Color' });
    }

    private async attachLabelComponent(nodeUuid: string, labelDef: any, problems: string[], label: string, fallbackText: string): Promise<void> {
        const props: Record<string, any> = {
            string: labelDef?.string !== undefined ? String(labelDef.string) : fallbackText,
            fontSize: labelDef?.fontSize !== undefined ? Number(labelDef.fontSize) : undefined,
            lineHeight: labelDef?.lineHeight !== undefined ? Number(labelDef.lineHeight) : undefined,
            horizontalAlign: this.enumValue('horizontalAlign', labelDef?.horizontalAlign, `${label} label.horizontalAlign`, problems),
            verticalAlign: this.enumValue('verticalAlign', labelDef?.verticalAlign, `${label} label.verticalAlign`, problems),
            overflow: this.enumValue('overflow', labelDef?.overflow, `${label} label.overflow`, problems),
            isBold: labelDef?.isBold,
            isItalic: labelDef?.isItalic,
            color: this.colorValue(labelDef?.color, `${label} label.color`, problems)
        };
        await this.applyComponent(nodeUuid, 'cc.Label', props, problems, label, { color: 'cc.Color' });
    }

    private async attachButtonComponent(nodeUuid: string, buttonDef: any, problems: string[], label: string): Promise<void> {
        const props: Record<string, any> = {
            // SCALE gives feedback without needing extra sprite frames
            transition: this.enumValue('transition', buttonDef?.transition ?? 'SCALE', `${label} button.transition`, problems),
            zoomScale: buttonDef?.zoomScale !== undefined ? Number(buttonDef.zoomScale) : undefined,
            duration: buttonDef?.duration !== undefined ? Number(buttonDef.duration) : undefined,
            interactable: buttonDef?.interactable
        };
        await this.applyComponent(nodeUuid, 'cc.Button', props, problems, label);
    }

    /**
     * alignFlags is this tool's own bitmask: 1 top, 2 bottom, 4 left, 8 right, 16 horizontal centre, 32 vertical centre.
     * A side that is aligned without an explicit offset sticks to the parent's edge (offset 0).
     */
    private async setupWidgetComponent(nodeUuid: string, widgetDef: any, problems: string[], label: string): Promise<void> {
        const flags = Number(widgetDef?.alignFlags) || 0;
        const top = Boolean(widgetDef.isAlignTop ?? (flags & 1));
        const bottom = Boolean(widgetDef.isAlignBottom ?? (flags & 2));
        const left = Boolean(widgetDef.isAlignLeft ?? (flags & 4));
        const right = Boolean(widgetDef.isAlignRight ?? (flags & 8));
        const hCenter = Boolean(widgetDef.isAlignHorizontalCenter ?? (flags & 16));
        const vCenter = Boolean(widgetDef.isAlignVerticalCenter ?? (flags & 32));

        const props: Record<string, any> = {
            isAlignTop: top || undefined,
            isAlignBottom: bottom || undefined,
            isAlignLeft: left || undefined,
            isAlignRight: right || undefined,
            isAlignHorizontalCenter: hCenter || undefined,
            isAlignVerticalCenter: vCenter || undefined,
            top: top ? Number(widgetDef.top ?? 0) : undefined,
            bottom: bottom ? Number(widgetDef.bottom ?? 0) : undefined,
            left: left ? Number(widgetDef.left ?? 0) : undefined,
            right: right ? Number(widgetDef.right ?? 0) : undefined,
            horizontalCenter: hCenter ? Number(widgetDef.horizontalCenter ?? 0) : undefined,
            verticalCenter: vCenter ? Number(widgetDef.verticalCenter ?? 0) : undefined,
            alignMode: widgetDef.alignMode !== undefined ? Number(widgetDef.alignMode) : undefined
        };
        await this.applyComponent(nodeUuid, 'cc.Widget', props, problems, label);
    }

    private async setupLayoutComponent(nodeUuid: string, layoutDef: any, problems: string[], label: string): Promise<void> {
        const cell = layoutDef?.cellSize;
        const props: Record<string, any> = {
            type: this.enumValue('layoutType', layoutDef?.type ?? layoutDef?.layoutType ?? 'HORIZONTAL', `${label} layout.type`, problems),
            resizeMode: this.enumValue('resizeMode', layoutDef?.resizeMode, `${label} layout.resizeMode`, problems),
            spacingX: layoutDef?.spacingX !== undefined ? Number(layoutDef.spacingX) : undefined,
            spacingY: layoutDef?.spacingY !== undefined ? Number(layoutDef.spacingY) : undefined,
            paddingTop: layoutDef?.paddingTop !== undefined ? Number(layoutDef.paddingTop) : undefined,
            paddingBottom: layoutDef?.paddingBottom !== undefined ? Number(layoutDef.paddingBottom) : undefined,
            paddingLeft: layoutDef?.paddingLeft !== undefined ? Number(layoutDef.paddingLeft) : undefined,
            paddingRight: layoutDef?.paddingRight !== undefined ? Number(layoutDef.paddingRight) : undefined,
            cellSize: cell ? { width: Number(cell.width), height: Number(cell.height) } : undefined
        };
        await this.applyComponent(nodeUuid, 'cc.Layout', props, problems, label, { cellSize: 'cc.Size' });
    }

    private async handleCreateDialog(args: any): Promise<ToolResponse> {
        const dialogWidth = args?.width || 600;
        const dialogHeight = args?.height || 420;
        const title = args?.title || 'Notice';
        const buttons = Array.isArray(args?.buttons) && args.buttons.length > 0
            ? args.buttons
            : [{ text: 'OK', name: 'ConfirmButton' }];

        const dialogTree: UIElementNode = {
            name: args?.name || 'ModalDialog',
            type: 'empty',
            widget: { alignFlags: 15 }, // Full screen
            children: [
                {
                    name: 'Dimmer',
                    type: 'panel',
                    size: { width: 1920, height: 1080 },
                    widget: { alignFlags: 15 },
                    sprite: { color: { r: 0, g: 0, b: 0, a: 160 } }
                },
                {
                    name: 'DialogWindow',
                    type: 'panel',
                    size: { width: dialogWidth, height: dialogHeight },
                    position: { x: 0, y: 0 },
                    sprite: { spriteFrame: args?.bgSpriteFrame, type: 'SLICED' },
                    children: [
                        {
                            name: 'TitleLabel',
                            type: 'label',
                            position: { x: 0, y: dialogHeight / 2 - 40 },
                            label: { string: title, fontSize: 32 }
                        },
                        {
                            name: 'ButtonGroup',
                            type: 'empty',
                            position: { x: 0, y: -dialogHeight / 2 + 50 },
                            layout: { type: 'HORIZONTAL', spacingX: 20 },
                            children: buttons.map((b: any) => ({
                                name: b.name || 'Button',
                                type: 'button',
                                size: { width: 160, height: 50 },
                                button: { transition: 'SCALE', zoomScale: 1.05 },
                                children: [
                                    {
                                        name: 'Label',
                                        type: 'label',
                                        label: { string: b.text || 'Button', fontSize: 22 }
                                    }
                                ]
                            }))
                        }
                    ]
                }
            ]
        };

        return await this.handleBuildTree({ parent: args?.parent, tree: dialogTree, autoSave: args?.autoSave });
    }

    private async handleCreateButton(args: any): Promise<ToolResponse> {
        const buttonTree: UIElementNode = {
            name: args?.name || 'UIButton',
            type: 'button',
            position: args?.position || { x: 0, y: 0 },
            size: args?.size || { width: 180, height: 60 },
            sprite: { spriteFrame: args?.spriteFrame, type: 'SLICED' },
            button: { transition: 'SCALE', zoomScale: 1.05 },
            children: [
                {
                    name: 'Label',
                    type: 'label',
                    label: { string: args?.text || 'Click', fontSize: 24 }
                }
            ]
        };

        return await this.handleBuildTree({ parent: args?.parent, tree: buttonTree, autoSave: args?.autoSave });
    }

    private async handleCreateList(args: any): Promise<ToolResponse> {
        const listTree: UIElementNode = {
            name: args?.name || 'ScrollView',
            type: 'scroll_view',
            size: args?.size || { width: 400, height: 600 },
            position: args?.position || { x: 0, y: 0 },
            components: [
                { type: 'cc.ScrollView', properties: { horizontal: false, vertical: true } }
            ],
            children: [
                {
                    name: 'View',
                    type: 'empty',
                    size: args?.size || { width: 400, height: 600 },
                    components: [{ type: 'cc.Mask' }],
                    children: [
                        {
                            name: 'Content',
                            type: 'empty',
                            anchor: { x: 0.5, y: 1 },
                            size: { width: args?.size?.width || 400, height: 100 },
                            layout: { type: 'VERTICAL', resizeMode: 'CONTAINER', spacingY: 10 }
                        }
                    ]
                }
            ]
        };

        return await this.handleBuildTree({
            parent: args?.parent,
            tree: listTree,
            autoSave: args?.autoSave,
            afterBuild: async (nodes: Array<{ name: string; uuid: string; path: string }>, problems: string[]) => {
                const root = nodes[0];
                const content = nodes.find(n => n.path === `${root.path}/View/Content`);
                if (root && content) {
                    await this.applyComponent(root.uuid, 'cc.ScrollView', { content: content.uuid }, problems, root.path, { content: 'cc.Node' });
                }
            }
        });
    }

    private async handleApplyComponentPreset(args: any, kind: 'widget' | 'layout'): Promise<ToolResponse> {
        const nodeUuid = args?.nodeUuid;
        if (!nodeUuid) return { success: false, error: `nodeUuid required for apply_${kind}` };
        try {
            const dump: any = await Editor.Message.request('scene', 'query-node', nodeUuid);
            if (!dump) return { success: false, error: `Node not found: ${nodeUuid}` };
            const label = dump.name?.value ?? nodeUuid;
            const problems: string[] = [];
            if (kind === 'widget') await this.setupWidgetComponent(nodeUuid, args, problems, label);
            else await this.setupLayoutComponent(nodeUuid, args, problems, label);
            const component = kind === 'widget' ? 'cc.Widget' : 'cc.Layout';
            if (problems.length > 0) {
                return { success: false, error: `${component} on "${label}" was not fully configured: ${problems.join('; ')}` };
            }
            return { success: true, message: `Configured ${component} on node "${label}"`, data: { nodeUuid, component } };
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private async handleApplyWidget(args: any): Promise<ToolResponse> {
        return await this.handleApplyComponentPreset(args, 'widget');
    }

    private async handleApplyLayout(args: any): Promise<ToolResponse> {
        return await this.handleApplyComponentPreset(args, 'layout');
    }
}
