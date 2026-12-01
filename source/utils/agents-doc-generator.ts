import { readSettings } from '../settings';
import { formatDisplayPath, sanitizeProjectId } from '../hub/protocol';
import { getProjectRootPath } from './ipc-bridge';

export const MCP_DOC_NOTICE = `> [!IMPORTANT]
> **AI Agent Self-Check Instruction (Mandatory)**:
> Check if this \`AGENTS.md\` file contains the complete explanation of the \`pts-cc-mcp\` Creator 2.4.x tools.
> - **If YES**: Proceed directly using the MCP tools and project routing rules below.
> - **If NO**: Call \`knowledge_query(action="get_mcp_guide")\` and update this \`AGENTS.md\` file.`;

function getCurrentProjectDocMeta(): { port: number; projectId: string; projectPath: string } {
    const settings = readSettings();
    const port = settings.port || 3122;
    const rawPath = getProjectRootPath();
    const projectPath = rawPath ? formatDisplayPath(rawPath) : '<project-root>';
    const projectId = sanitizeProjectId(settings.projectId, rawPath || undefined);
    return { port, projectId, projectPath };
}

export function generateMcpToolExplanationSnippet(): string {
    const meta = getCurrentProjectDocMeta();
    return `## Cocos Creator 2.4.x MCP Integration (pts-cc-mcp · 2x Branch)

### 1. Multi-Project Hub Endpoints & Identity Routing

- **Shared 2x Hub Endpoint (Streamable HTTP)**: \`http://127.0.0.1:${meta.port}/mcp\`
- **Scoped Project Endpoint (Pinned to this Editor)**: \`http://127.0.0.1:${meta.port}/mcp/${encodeURIComponent(meta.projectId)}\`
- **SSE Endpoint**: \`http://127.0.0.1:${meta.port}/sse\` (or scoped \`/sse/${encodeURIComponent(meta.projectId)}\`)
- **Health & Connected Roster**: \`http://127.0.0.1:${meta.port}/health\`
- **This Project Identity**: \`projectId: "${meta.projectId}"\` | \`projectPath: "${meta.projectPath}"\`

> **Multi-Project Safety Rule:** When 2+ Cocos Creator 2.4.x editors are open simultaneously, the 2x Hub operates **fail-closed** on \`/mcp\`. Always pass \`projectId: "${meta.projectId}"\` (or \`projectId: "${meta.projectPath}"\`) on tool calls, or connect directly to the Scoped Project Endpoint above. Call \`editor_list\` anytime to inspect connected editors.

---

### 2. Creator 2.4.x Key Format Differences (vs 3.x)

- **Scenes use \`.fire\`** (not \`.scene\`).
- **No \`cc.UITransform\`:** \`width\`, \`height\`, \`anchorX\`, \`anchorY\`, \`color\`, \`opacity\`, \`angle\`, \`x\`, \`y\`, \`scaleX\`, \`scaleY\`, \`group\` live directly on \`cc.Node\`.
- **SpriteFrames:** Independent UUIDs inside \`.meta\` \`subMetas\` (no \`@f9941\` / \`@6c48a\`).
- **AnimationClips (\`.anim\`):** Flat \`curveData: { props, comps, paths }\` + \`events\` (no Marionette \`.animgraph\`).
- **2D Physics:** Uses \`cc.RigidBody\` + \`cc.Physics*Collider\` (not \`RigidBody2D\`).

---

### 3. Available Cocos 2.4 MCP Tools

| Intent Tool | Key Arguments | Purpose |
| :--- | :--- | :--- |
| **\`editor_list\`** | \`action: "list" \\| "ping" \\| "reload"\`, \`projectId\` | List all connected Cocos 2.4.x editors, active scenes, paths, and scoped URLs. |
| **\`scene_manage\`** | \`action\`, \`scenePath\`, \`targetFile\`, \`code\`, \`chain\` | Open, save, create, inspect \`.fire\` scenes, eval scene scripts, and headless edits. |
| **\`node_manage\`** | \`action\`, \`targetFile\`, \`nodeUuid\`, \`nodePath\`, \`position\`, \`size\` | Create, transform, reparent, find, toggle active, and headless node edits. |
| **\`component_manage\`** | \`action\`, \`targetFile\`, \`nodeUuid\`, \`componentType\`, \`properties\` | Add/remove/update components, bind \`cc.Button.clickEvents\`, inspect class metadata. |
| **\`prefab_manage\`** | \`action\`, \`prefabPath\`, \`targetFile\`, \`operations\` | Enter/exit/save prefab mode, apply/revert/unlink, atomic_edit, diff, batch headless edits. |
| **\`ui_builder\`** | \`action\`, \`targetFile\`, \`parent\`, \`tree\` | Declarative 2.4 UI tree builder (native \`cc.Node\` sizing, Widget, Layout, ScrollView). |
| **\`anim_manage\`** | \`action\`, \`animPath\`, \`property\`, \`time\`, \`value\`, \`preset\` | Edit \`.anim\` \`curveData\` tracks, keyframes, events, and presets. |
| **\`asset_manage\`** | \`action\`, \`folder\`, \`assetPath\`, \`subType\`, \`replacementMap\` | Query AssetDB, resolve SpriteFrame subMetas, trace references, heal broken UUIDs. |
| **\`knowledge_query\`** | \`action\`, \`className\` | Query 2.4.x component rules and sync \`AGENTS.md\`. |
| **\`validation_manage\`** | \`action\`, \`folder\`, \`target\`, \`tag\` | Audit scenes, broken UUIDs, 2.4 physics, and capture/diff snapshots. |
| **\`batch_execute\`** | \`operations\`, \`targetFile\`, \`autoSave\` | Atomic sequential batch tool calls or headless edit chains. |
| **\`project_manage\`** | \`action\`, \`platform\`, \`settings\` | Inspect/update project settings, build, preview server, quick-compile, check TypeScript. |
| **\`scene_view_control\`** | \`action\`, \`nodeUuid\`, \`viewMode\`, \`tool\` | Camera focus, 2D/3D toggle, gizmos, selection, and viewport/camera screenshots. |
| **\`spine_manage\`** | \`action\`, \`nodeUuid\`, \`spineUuid\`, \`skin\`, \`animation\` | Configure \`sp.Skeleton\` rigs, skins, and animations. |
| **\`debug_manage\`** | \`action\`, \`level\`, \`query\`, \`limit\` | Query full \`editor:console-query\` buffer, clear logs, read logfile, compiler errors. |
| **\`preferences_manage\`** | \`action\`, \`category\`, \`path\`, \`value\` | Read/write/export \`global://\`, \`project://\`, \`local://\` profiles. |
| **\`broadcast_manage\`** | \`action\`, \`channel\`, \`data\` | Monitor/emit Creator 2.4 IPC broadcast events. |
| **\`browser_manage\`** | \`action\`, \`url\`, \`nodePath\`, \`scene\`, \`code\` | Automated Playwright Chromium testing (when system Node >= 18 + Playwright installed). |
`;
}

export function generateAgentsDocContent(): string {
    return `# AI Agent Operating Guidelines: Cocos Creator 2.4.x MCP Integration

${MCP_DOC_NOTICE}

---

${generateMcpToolExplanationSnippet()}`;
}
