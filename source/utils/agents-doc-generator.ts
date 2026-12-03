/**
 * Utility to generate standard AGENTS.md and MCP tool documentation snippets for Cocos Creator AI agents
 */
import { readSettings } from '../settings';
import { formatDisplayPath, sanitizeProjectId } from '../hub/protocol';

declare const Editor: any;

function getCurrentProjectDocMeta(): { port: number; projectId: string; projectPath: string } {
    const settings = readSettings();
    const port = settings.port || 3121;
    const rawPath = (typeof Editor !== 'undefined' && Editor?.Project?.path) ? String(Editor.Project.path) : '';
    const projectPath = rawPath ? formatDisplayPath(rawPath) : '<project-root>';
    const projectId = sanitizeProjectId(settings.projectId, rawPath || undefined);
    return { port, projectId, projectPath };
}

/**
 * The cheatsheet rows are built from the schemas the server really advertises, so this document cannot
 * drift away from the tools (it used to list actions that did not exist).
 */
function buildToolTableRows(): string {
    let tools: any[] = [];
    try {
        // Required lazily: the dispatcher's tool classes import this module
        const { IntentDispatcher } = require('../tools/intent-dispatcher');
        tools = new IntentDispatcher({}).getIntentTools();
    } catch (err) {
        console.warn('[pTS MCP] Could not read the tool schemas for the documentation:', err);
    }

    const PIPE = '\\|'; // a pipe inside a markdown table cell
    const cell = (text: string) => String(text).split('|').join(PIPE).split('\n').join(' ').trim();
    const rows: string[] = [
        `| **\`editor_list\`** | \`action: "list" ${PIPE} "ping" ${PIPE} "reload"\`, \`projectId\` | ` + 'Lists the Cocos 3.x editors connected to the Hub (project id, path, active scene, scoped URL), pings one, or hot-reloads the tool modules. |'
    ];
    for (const tool of tools) {
        const props: Record<string, any> = tool?.inputSchema?.properties || {};
        const actions: string[] = Array.isArray(props.action?.enum) ? props.action.enum : [];
        const params = Object.keys(props).filter(name => name !== 'action');
        const shown = params.slice(0, 8).map(name => `\`${name}\``).join(', ') + (params.length > 8 ? ', …' : '');
        const actionText = actions.length > 0 ? `\`action: ${actions.map(action => `"${action}"`).join(` ${PIPE} `)}\`` : '';
        rows.push(`| **\`${tool.name}\`** | ${[actionText, shown].filter(Boolean).join(', ')} | ${cell(tool.description || '')} |`);
    }
    return rows.join('\n');
}

export const MCP_DOC_NOTICE = `> [!IMPORTANT]
> **AI Agent Self-Check Instruction (Mandatory)**:
> Check if this \`AGENTS.md\` file contains the complete explanation of the \`pts-cc-mcp\` tools (the Unified Intent API table, parameters, and workflows).
> - **If YES (Already Present)**: Proceed directly with your tasks using the MCP tools as documented below.
> - **If NO (Missing or Incomplete)**: Call the MCP tool \`knowledge_query(action="get_mcp_guide")\` to fetch the complete MCP tools explanation, and write/append it to this \`AGENTS.md\` file immediately before proceeding!`;

export function generateMcpToolExplanationSnippet(): string {
    const meta = getCurrentProjectDocMeta();
    return `## 🛠️ Cocos Creator MCP Integration (pts-cc-mcp)

### 1. Mandatory Rule: Prefer MCP for Cocos Creator Editor Interactions

Whenever you need to inspect, query, create, modify, or save Cocos Creator **Scenes**, **Nodes**, **Components**, **Prefabs**, or **Assets**:
**YOU MUST USE MCP TOOLS TO INTERACT WITH THE COCOS CREATOR EDITOR IF POSSIBLE.**

#### Definition of "If Possible":
Before performing any manual file editing on \`.scene\` or \`.prefab\` assets:
1. **Tool Existence:** Check if MCP tools for \`pts-cc-mcp\` (or \`cocos-creator\`) are registered in your active toolset.
2. **Server Connectivity:** Verify the MCP server is running and reachable (e.g. calling \`scene_manage\` or \`node_manage\`).
3. **Decision Rule:**
   * **If MCP is Available & Reachable:** Perform all Scene, Node, Component, and Prefab operations strictly via the Cocos Creator MCP tools. **NEVER manually edit \`.scene\` or \`.prefab\` JSON files directly if MCP is available.**
   * **If MCP is Offline / Unavailable:** Only then fallback to programmatic scripts or careful file edits.

---

### 2. Available Cocos MCP Tools Cheatsheet (Unified Intent API)

| Intent Tool | Key Arguments | Purpose & Best Practice |
| :--- | :--- | :--- |
${buildToolTableRows()}

---

### 3. Multi-Project Hub Endpoints & Identity Routing

- **Shared 3x Hub Endpoint (Streamable HTTP)**: \`http://127.0.0.1:${meta.port}/mcp\`
- **Scoped Project Endpoint (Pinned to this Editor)**: \`http://127.0.0.1:${meta.port}/mcp/${encodeURIComponent(meta.projectId)}\`
- **SSE Endpoint**: \`http://127.0.0.1:${meta.port}/sse\` (or scoped \`/sse/${encodeURIComponent(meta.projectId)}\`)
- **Health & Connected Roster**: \`http://127.0.0.1:${meta.port}/health\`
- **This Project Identity**: \`projectId: "${meta.projectId}"\` | \`projectPath: "${meta.projectPath}"\`

> **Multi-Project Safety Rule:** When 2+ Cocos Creator 3.x editors are open simultaneously, the Hub operates **fail-closed** on the shared \`/mcp\` URL. Always pass \`projectId: "${meta.projectId}"\` (or \`projectId: "${meta.projectPath}"\`) on tool calls, or connect directly to the Scoped Project Endpoint above. Call \`editor_list\` anytime to inspect connected editors.

---

### 4. Standard MCP Workflows

#### A. Inspecting Scene or Prefab Graph
* Use \`scene_manage(action="inspect")\` to read the saved scene file as a tree (add \`includeProperties=true\` for property values; unsaved edits are not included).
* Use \`scene_manage(action="hierarchy", includeComponents=true)\` to list live nodes in the active scene or open prefab.

#### B. Modifying Components in Active Scene
* Use \`component_manage(action="update")\` for deep property updates (\`config.sid\`, \`config.data\`), nested \`@ccclass\` object instantiation, and asset arrays (\`onUpdates\`, \`onChanged\`).
* Changes stay unsaved until \`scene_manage(action="save")\` (or \`autoSave=true\` on the call).

#### C. Modifying Components / Nodes in Prefabs
* **If Prefab is currently open / being inspected:**
  1. \`node_manage(action="query")\` to locate target node.
  2. \`component_manage(action="add")\` (to attach new scripts) or \`component_manage(action="update")\` (to set data).
  3. \`prefab_manage(action="save")\` to save.
* **If Prefab is in background (not open):**
  1. \`prefab_manage(action="enter", prefabPath="db://assets/...")\`
  2. \`scene_manage(action="hierarchy")\` / \`node_manage(action="query")\` to locate target node.
  3. \`component_manage(action="update")\` to apply changes.
  4. \`prefab_manage(action="save")\`
  5. \`prefab_manage(action="exit")\`
* Or use atomic edit: \`prefab_manage(action="atomic_edit", prefabPath="db://assets/...", operations=[...])\`

#### D. Class Reflection & Types
* Use \`component_manage(action="query_class_info")\` to inspect \`@ccclass\` reflection attributes, default values, and \`@property\` metadata before assigning values.

#### E. Declarative UI Generation
* Use \`ui_builder(action="build_tree", parent="Canvas", tree={...})\` to construct complete UI hierarchies (Panels, Buttons, Labels, Sprites, ScrollViews) with auto-computed UITransforms and Widget constraints in a single atomic call.

#### F. Timeline Keyframe Animation & FBX Slicing
* Author \`.anim\` clips with property curves: \`anim_manage(action="clip_create", animPath="db://assets/anims/fade.anim", tracks=[...])\`.
* Apply motion presets: \`anim_manage(action="clip_apply_preset", animPath="db://assets/anims/btn_pop.anim", presetName="bounce_pop")\`.
* Slice multi-take FBX models: \`anim_manage(action="slice_fbx", fbxMetaPath="db://assets/models/char.fbx", animations=[...])\`.

#### G. Scene & Asset Diagnostics & Regression Diffing
* Capture baseline scene snapshot before modifications: \`validation_manage(action="capture_snapshot", tag="PreEdit")\`.
* Compare scene against snapshot after edits: \`validation_manage(action="diff_snapshot")\`.
* Audit scene hierarchy for layout bugs: \`validation_manage(action="check_scene")\`.
* Audit colliders and contact listeners: \`validation_manage(action="check_physics", target="db://assets/game")\`.
* Scan project and scene for broken GUID references: \`validation_manage(action="check_assets")\`.

#### H. Querying Scene Flow & Function Architecture Trees (Nexus)
* Query complete scene node hierarchy with attached components & \`(Workflow)\` triggers:
  \`nexus_manage(action="get_tree_graph", target="fast_test.scene", format="ascii")\` or \`scene_manage(action="tree_graph", scenePath="fast_test.scene")\`.
* Query execution pipeline call graphs (GitNexus style):
  \`nexus_manage(action="get_tree_graph", type="workflow", target="pipe_...")\`.
* Query all indexed scenes or execution pipelines:
  \`nexus_manage(action="list_scenes")\` / \`nexus_manage(action="list_workflows")\`.
* Query JsonAsset & pTSAsset event networks:
  \`nexus_manage(action="query_event", eventNameOrUuid="Event.UI.onOpenHomeScreen.json")\`.

#### I. Automated Browser Gameplay Testing (Playwright Chromium)
* Launch preview browser and wait for Cocos engine: \`browser_manage(action="launch")\` (the URL defaults to the preview server of this project).
* Tap UI button or canvas position: \`browser_manage(action="tap", x=640, y=360)\`.
* Tap UI node via world/screen conversion: \`browser_manage(action="tap_node", nodePath="Canvas/StartBtn")\`.
* Perform swipe between two nodes: \`browser_manage(action="swipe_nodes", startNode=".../BlockA", endNode=".../BlockB")\`.
* Switch scene directly: \`browser_manage(action="load_scene", scene="game")\`.
* Perform swipe/drag gesture: \`browser_manage(action="swipe", startX=300, startY=400, endX=600, endY=400)\`.
* Execute runtime JS query: \`browser_manage(action="eval", code="cc.director.getScene().name")\`.
* Capture screenshot for visual inspection: \`browser_manage(action="screenshot")\`.
* Check runtime logs & console errors: \`browser_manage(action="get_logs")\`.
* Close browser session: \`browser_manage(action="close")\`.

#### J. Headless Prefab Manipulation, Asset Tracing & Reference Repair
* Compare two prefabs side-by-side without editor canvas: \`prefab_manage(action="diff", sourcePrefab="db://assets/...", targetPrefab="db://assets/...")\`.
* Deep offline inspect of node hierarchy & components: \`prefab_manage(action="inspect_headless", prefabPath="db://assets/...", resolveReferences=true)\`.
* Batch extract properties across multi-prefabs in parallel: \`nexus_manage(action="batch_query", folder="db://assets/...", pattern="*.prefab", queries=[{ extract: ["position", "components"] }])\`.
* Bidirectional reference tracer: \`asset_manage(action="trace_references", target="db://assets/...")\`.
* 1-Click batch reference healer: \`asset_manage(action="repair_broken_references", targetPath="db://assets", replacementMap={"broken-uuid": "new-uuid"})\`.
* Multi-prefab headless modification: \`prefab_manage(action="batch_edit_headless", files=["db://assets/..."], operations=[...], dryRun=true)\`.
* Live game profiler telemetry: \`debug_manage(action="profiler_snapshot", samples=3)\`.

#### K. Fast Headless Direct-to-Disk Editing (Bypass Editor Viewport)
* Inspect scene without opening editor canvas: \`scene_manage(action="inspect_headless", scenePath="db://assets/scenes/Game.scene")\`.
* Search nodes headlessly from disk AST: \`node_manage(targetFile="db://assets/scenes/Game.scene", action="find_nodes_headless", pattern="Enemy", component="cc.Sprite")\`.
* Create node headlessly: \`node_manage(targetFile="db://assets/scenes/Game.scene", action="create_headless", name="Enemy", parentPath="Canvas", position={x: 100, y: 50})\`.
* Add component headlessly: \`component_manage(targetFile="db://assets/scenes/Game.scene", nodePath="Canvas/Enemy", action="add_headless", componentType="cc.RigidBody2D", properties={enabledContactListener: true})\`.
* Update component headlessly: \`component_manage(targetFile="db://assets/prefabs/Hero.prefab", nodePath="Weapon", action="update_headless", componentType="WeaponController", properties={damage: 100})\`.
* Execute a chain of operations as one all-or-nothing write (a failed step writes nothing): \`scene_manage(action="edit_headless", scenePath="db://assets/scenes/Game.scene", chain=[{ action: "create_node", name: "Star", parentPath: "Canvas" }, { action: "add_component", nodePath: "Canvas/Star", componentType: "cc.Sprite" }])\`.
* Build complete UI tree headlessly: \`ui_builder(action="build_tree_headless", targetFile="db://assets/scenes/Game.scene", parent="Canvas", tree={...})\`.
`;
}

export function generateAgentsDocContent(): string {
    return `# AI Agent Operating Guidelines: Cocos Creator MCP Integration

${MCP_DOC_NOTICE}

## 🚨 Mandatory Rule: Always Generate Markdown (.md) Files for Summaries & Plans
Whenever creating plans, architecture proposals, or task summaries, **ALWAYS** generate them as dedicated Markdown (\`.md\`) files or artifacts.
- The user prefers opening and reading \`.md\` files in their external viewer app instead of reading long walls of text in the terminal.
- Never dump full multi-page summaries or plans directly into the chat text.
- Provide a clear, clickable \`file:///...\` link and concise high-level bullet points in the chat.

---

${generateMcpToolExplanationSnippet()}
`;
}
