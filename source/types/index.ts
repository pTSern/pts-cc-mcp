export interface MCPServerSettings {
    port: number;
    projectId?: string;
    autoStart: boolean;
    enableDebugLog: boolean;
    allowedOrigins: string[];
    maxConnections: number;
    transport?: 'streamable_http' | 'sse' | 'stdio';
    /** Set when the user answered "Cancel" to the "create AGENTS.md?" question, so it is asked only once. */
    agentsDocPromptDismissed?: boolean;
}

export interface ConnectedEditorInfo {
    projectId: string;
    requestedProjectId: string;
    projectPath: string;
    projectUuid: string;
    engineFamily: '3x' | '2x';
    engineVersion: string;
    extensionVersion: string;
    pid: number;
    activeScene?: string;
    toolCount: number;
    capabilities: string[];
    connectedAt: number;
}

export interface ServerStatus {
    running: boolean;
    port: number;
    mode?: 'hub' | 'standalone';
    connected?: boolean;
    connecting?: boolean;
    hubRunning?: boolean;
    hubPid?: number;
    hubVersion?: string;
    projectId?: string;
    requestedProjectId?: string;
    projectPath?: string;
    baseUrl?: string;
    scopedUrl?: string;
    clients?: number;
    connectedEditors?: ConnectedEditorInfo[];
    lastError?: string | null;
}

export interface ToolDefinition {
    name: string;
    description: string;
    inputSchema: any;
}

export interface ToolResponse {
    success: boolean;
    data?: any;
    message?: string;
    error?: string;
    instruction?: string;
    warning?: string;
    verificationData?: any;
    updatedProperties?: string[];
}

export interface NodeInfo {
    uuid: string;
    name: string;
    active: boolean;
    position?: { x: number; y: number; z: number };
    rotation?: { x: number; y: number; z: number };
    scale?: { x: number; y: number; z: number };
    parent?: string;
    children?: string[];
    components?: ComponentInfo[];
    layer?: number;
    mobility?: number;
}

export interface ComponentInfo {
    type: string;
    enabled: boolean;
    properties?: Record<string, any>;
}

export interface SceneInfo {
    name: string;
    uuid: string;
    path: string;
}

export interface PrefabInfo {
    name: string;
    uuid: string;
    path: string;
    folder: string;
    createTime?: string;
    modifyTime?: string;
    dependencies?: string[];
}

export interface AssetInfo {
    name: string;
    uuid: string;
    path: string;
    type: string;
    size?: number;
    isDirectory: boolean;
    meta?: {
        ver: string;
        importer: string;
    };
}

export interface ProjectInfo {
    name: string;
    path: string;
    uuid: string;
    version: string;
    cocosVersion: string;
}

export interface ConsoleMessage {
    timestamp?: string;
    type: string;
    message: string;
    stack?: string;
}

export interface PerformanceStats {
    nodeCount: number;
    componentCount: number;
    drawCalls: number;
    triangles: number;
    memory: Record<string, any>;
}

export interface ValidationIssue {
    type: 'error' | 'warning' | 'info';
    category: string;
    message: string;
    details?: any;
    suggestion?: string;
}

export interface ValidationResult {
    valid: boolean;
    issueCount: number;
    issues: ValidationIssue[];
}

export interface ToolExecutor {
    getTools(): ToolDefinition[];
    execute(toolName: string, args: any): Promise<ToolResponse>;
}

// Tool configuration management interfaces
export interface ToolConfig {
    category: string;
    name: string;
    enabled: boolean;
    description: string;
    inputSchema?: any;
}

export interface ToolConfiguration {
    id: string;
    name: string;
    description?: string;
    tools: ToolConfig[];
    createdAt: string;
    updatedAt: string;
}

export interface ToolManagerSettings {
    configurations: ToolConfiguration[];
    currentConfigId: string;
    maxConfigSlots: number;
}

export interface ToolManagerState {
    availableTools: ToolConfig[];
    currentConfiguration: ToolConfiguration | null;
    configurations: ToolConfiguration[];
}