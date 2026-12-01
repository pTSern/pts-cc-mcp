import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { getProjectRootPath } from '../utils/ipc-bridge';
import { generateAgentsDocContent, generateMcpToolExplanationSnippet } from '../utils/agents-doc-generator';

const COMPONENT_DOCS: Record<string, any> = {
    'cc.Node': {
        notes: 'In Creator 2.4.x there is NO cc.UITransform. width, height, anchorX, anchorY, color, opacity, angle, x, y, scaleX, scaleY, group live directly on cc.Node.'
    },
    'cc.Sprite': {
        props: ['spriteFrame', 'type (SIMPLE|SLICED|TILED|FILLED)', 'sizeMode', 'trim'],
        notes: 'SpriteFrame sub-assets in 2.4.x have independent UUIDs in .meta subMetas (not @f9941).'
    },
    'cc.Label': {
        props: ['string', 'fontSize', 'lineHeight', 'overflow (NONE|CLAMP|SHRINK|RESIZE_HEIGHT)', 'horizontalAlign', 'verticalAlign']
    },
    'cc.Button': {
        props: ['interactable', 'transition (NONE|COLOR|SPRITE|SCALE)', 'clickEvents']
    },
    'cc.RigidBody': {
        props: ['type (Static|Kinematic|Dynamic|Animated)', 'enabledContactListener', 'gravityScale', 'linearDamping', 'fixedRotation'],
        notes: 'Creator 2.4.x uses cc.RigidBody + cc.PhysicsBoxCollider / cc.PhysicsCircleCollider / cc.PhysicsPolygonCollider.'
    },
    'sp.Skeleton': {
        props: ['skeletonData', 'defaultSkin', 'defaultAnimation', 'loop', 'timeScale']
    }
};

export class KnowledgeTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'query', description: 'Creator 2.4.x architecture knowledge & AGENTS.md sync', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'list_topics').toLowerCase();
        switch (action) {
            case 'query_component': {
                const name = String(args?.className || 'cc.Node');
                return { success: true, data: COMPONENT_DOCS[name] || { message: `Use component_manage(action="query_class_info", className="${name}") for live reflection.` } };
            }
            case 'query_rules':
                return {
                    success: true,
                    data: [
                        'Scene files use .fire extension (not .scene).',
                        '2D size, anchor, color, opacity, angle live directly on cc.Node (no cc.UITransform).',
                        'SpriteFrames use subMetas[name].uuid (no @f9941/@6c48a suffixes).',
                        'Script component __type__ CID uses 5-hex prefix (23 chars); _id/fileId uses 2-hex prefix (22 chars).',
                        'Multi-project 2x Hub listens on port 3122; pass projectId or use /mcp/<projectId>.'
                    ]
                };
            case 'query_layout_patterns':
                return {
                    success: true,
                    data: {
                        panel: 'cc.Node (size) + cc.Sprite + cc.Widget',
                        list: 'cc.ScrollView -> view (cc.Mask) -> content (cc.Layout)',
                        button: 'cc.Node (cc.Sprite + cc.Button) -> Label (cc.Label)'
                    }
                };
            case 'query_coordinates':
                return {
                    success: true,
                    data: 'In Creator 2.4.x use node.convertToWorldSpaceAR(cc.v2(0,0)) and parent.convertToNodeSpaceAR(worldPos).'
                };
            case 'list_topics':
                return {
                    success: true,
                    data: { components: Object.keys(COMPONENT_DOCS), topics: ['rules', 'layout_patterns', 'coordinates', 'mcp_guide'] }
                };
            case 'get_mcp_guide':
                return { success: true, data: { markdown: generateMcpToolExplanationSnippet() } };
            case 'check_agents_doc': {
                const p = path.join(getProjectRootPath(), 'AGENTS.md');
                const exists = fs.existsSync(p);
                const content = exists ? fs.readFileSync(p, 'utf8') : '';
                return { success: true, data: { exists, path: p, hasMcpGuide: content.includes('pts-cc-mcp') } };
            }
            case 'sync_agents_doc': {
                const p = path.join(getProjectRootPath(), 'AGENTS.md');
                fs.writeFileSync(p, generateAgentsDocContent(), 'utf8');
                return { success: true, data: { synced: true, path: p } };
            }
            default:
                return { success: false, error: `Unknown knowledge_query action: ${action}` };
        }
    }
}
