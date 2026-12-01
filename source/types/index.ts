export interface MCPServerSettings {
    port: number;
    projectId?: string;
    autoStart: boolean;
    enableDebugLog: boolean;
    allowedOrigins: string[];
    maxConnections: number;
    transport?: 'streamable_http' | 'sse' | 'stdio';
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
    __image?: {
        data: string;
        mimeType?: string;
    };
}

export interface ToolExecutor {
    getTools(): ToolDefinition[];
    execute(toolName: string, args: any): Promise<ToolResponse>;
}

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
