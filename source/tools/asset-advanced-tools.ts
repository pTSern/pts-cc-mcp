import { ToolDefinition, ToolResponse, ToolExecutor, AssetInfo } from '../types';
import * as fs from 'fs';
import * as path from 'path';
import { AssetResolver } from '../utils/asset-resolver';
import { compressUuid, decompressUuid } from '../utils/uuid-utils';

export class AssetAdvancedTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'asset_manage',
                description: 'ASSET MANAGEMENT: Import, delete, save metadata, or generate URLs for assets. Use this for all asset creation/deletion/modification operations. WORKFLOW: First use asset_query to find assets, then perform operations. Import requires sourcePath+targetUrl, delete needs urls array, save_meta needs urlOrUUID+content, generate_url needs url parameter.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['import', 'delete', 'save_meta', 'generate_url'],
                            description: 'Choose operation: "import" = batch import external files into project (requires assets array) | "delete" = batch remove assets from project (requires urls array) | "save_meta" = update asset metadata (requires urlOrUUID+content) | "generate_url" = create unique URL for asset (requires url)'
                        },
                        // For import action
                        assets: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    sourcePath: { type: 'string', description: 'Source file path' },
                                    targetUrl: { type: 'string', description: 'Target asset URL' }
                                },
                                required: ['sourcePath', 'targetUrl']
                            },
                            description: 'Array of import operations (REQUIRED for import action). Each item must have sourcePath (external file) and targetUrl (destination in project). Example: [{"sourcePath":"/path/to/image.png", "targetUrl":"db://assets/images/hero.png"}]'
                        },
                        overwrite: {
                            type: 'boolean',
                            description: 'Whether to overwrite existing assets (import action only)',
                            default: false
                        },
                        // For delete action
                        urls: {
                            type: 'array',
                            items: { type: 'string' },
                            description: 'Array of asset URLs to remove (REQUIRED for delete action). Use Cocos asset URLs like "db://assets/images/hero.png". Get URLs from asset_query tool first. Example: ["db://assets/images/old1.png", "db://assets/scenes/test.scene"]'
                        },
                        // For save_meta action
                        urlOrUUID: {
                            type: 'string',
                            description: 'Asset identifier (REQUIRED for save_meta action). Can be asset URL like "db://assets/image.png" or UUID like "12345678-abcd-1234-5678-123456789abc". Get from asset_query tool.'
                        },
                        content: {
                            type: 'string',
                            description: 'Serialized metadata content (REQUIRED for save_meta action). Must be valid JSON string containing asset metadata. Format depends on asset type. Example: "{\"importer\":\"image\",\"settings\":{\"format\":\"png\"}}"'
                        },
                        // For generate_url action
                        url: {
                            type: 'string',
                            description: 'Asset URL to generate available URL for (generate_url action only)'
                        }
                    },
                    required: ['action']
                }
            },
            {
                name: 'asset_analyze',
                description: 'ASSET ANALYSIS: Get dependencies or export manifests. Use this to understand asset relationships and generate project reports. WORKFLOW: Use dependencies to trace asset usage, use manifest to export inventory. LIMITATIONS: Reference validation and unused asset detection are disabled due to API constraints.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['dependencies', 'manifest'],
                            description: 'Analysis type: "dependencies" = trace which assets this asset depends on (requires url parameter) | "manifest" = generate complete asset inventory report for folder (optional folder parameter, outputs JSON/CSV/XML format)'
                        },
                        // Common parameters
                        folder: {
                            type: 'string',
                            description: 'Target folder path to analyze (both actions). Default: "db://assets" analyzes entire project. Examples: "db://assets/scenes" for scenes only, "db://assets/textures" for textures only.',
                            default: 'db://assets'
                        },
                        // For dependencies action
                        url: {
                            type: 'string',
                            description: 'Asset URL to analyze dependencies for (REQUIRED for dependencies action). Must be valid Cocos asset URL like "db://assets/scenes/Game.scene" or "db://assets/prefabs/Player.prefab". Get URL from asset_query tool first.'
                        },
                        deep: {
                            type: 'boolean',
                            description: 'Include indirect dependencies (dependencies action only). true = show all nested dependencies recursively, false = show only direct dependencies. Recommended: true for complete analysis.',
                            default: true
                        },
                        // For unused action
                        includeSubfolders: {
                            type: 'boolean',
                            description: 'Whether to include subfolders (unused action only)',
                            default: true
                        },
                        // For manifest action
                        format: {
                            type: 'string',
                            description: 'Output format for manifest (manifest action only). "json" = structured data for APIs, "csv" = spreadsheet compatible, "xml" = legacy system integration.',
                            enum: ['json', 'csv', 'xml'],
                            default: 'json'
                        },
                        includeMetadata: {
                            type: 'boolean',
                            description: 'Include detailed metadata in manifest (manifest action only). true = full asset information including import settings, false = basic info only (name, path, type, UUID). Note: Currently limited by API availability.',
                            default: false
                        }
                    },
                    required: ['action']
                }
            },
            // COMMENTED OUT: asset_optimize - Texture compression requires image processing APIs not available in Cocos Creator MCP
            /*
            {
                name: 'asset_optimize',
                description: 'ASSET OPTIMIZATION: Compress textures and optimize assets for better performance. DISABLED - No image processing APIs available.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['compress_textures'],
                            description: 'Action: "compress_textures" = batch compress texture assets'
                        }
                    },
                    required: ['action']
                }
            },
            */
            {
                name: 'asset_system',
                description: 'ASSET SYSTEM: Check asset database status, refresh assets, or open assets with external programs. Use this for system-level asset operations.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['check_ready', 'open_external', 'refresh'],
                            description: 'Action: "check_ready" = check if asset database is ready | "open_external" = open asset with external program | "refresh" = refresh asset database'
                        },
                        url: {
                            type: 'string',
                            description: 'Asset URL to open (open_external action only)'
                        },
                        folder: {
                            type: 'string',
                            description: 'Specific folder to refresh (refresh action only)'
                        }
                    },
                    required: ['action']
                }
            },
            {
                name: 'asset_query',
                description: 'ASSET QUERY: Search, get information, and find assets by various criteria. Use this for asset discovery and detailed information retrieval.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['get_info', 'get_assets', 'find_by_name', 'get_details', 'query_path', 'query_uuid', 'query_url', 'resolve'],
                            description: 'Query action: "resolve" = smart resolve asset/sub-asset UUIDs and metadata from path/pattern | "get_info" = basic asset info | "find_by_name" = search | "get_details" = detailed asset info | "get_assets" = list assets'
                        },
                        // For resolve action
                        pathOrPattern: {
                            type: 'string',
                            description: 'Asset path, pattern, or UUID to resolve (e.g. "db://assets/textures/dog.png@spriteFrame" or "Dog.prefab") (resolve action only)'
                        },
                        subType: {
                            type: 'string',
                            enum: ['raw', 'spriteFrame', 'texture'],
                            description: 'Sub-asset resolution target (resolve action only)'
                        },
                        // For get_info action
                        assetPath: {
                            type: 'string',
                            description: 'Asset path (get_info/get_details actions only)'
                        },
                        // For get_assets action
                        type: {
                            type: 'string',
                            enum: ['all', 'scene', 'prefab', 'script', 'texture', 'material', 'mesh', 'audio', 'animation', 'effect', 'chunk'],
                            description: 'Asset type filter (get_assets action only). Supports Cocos built-in types like effect and chunk.',
                            default: 'all'
                        },
                        folder: {
                            type: 'string',
                            description: 'Search scope (get_assets/find_by_name actions). Options: "db://assets" = user assets only, "db://internal" = built-in assets only, "all" = both user and built-in assets. Default searches both user and built-in.',
                            default: 'db://assets'
                        },
                        // For find_by_name action
                        name: {
                            type: 'string',
                            description: 'Asset name to search for (find_by_name action only)'
                        },
                        exactMatch: {
                            type: 'boolean',
                            description: 'Whether to use exact name matching (find_by_name action only)',
                            default: false
                        },
                        assetType: {
                            type: 'string',
                            enum: ['all', 'scene', 'prefab', 'script', 'texture', 'material', 'mesh', 'audio', 'animation', 'spriteFrame'],
                            description: 'Filter by asset type (find_by_name action only)',
                            default: 'all'
                        },
                        maxResults: {
                            type: 'number',
                            description: 'Maximum number of results (find_by_name action only)',
                            default: 20
                        },
                        // For get_details action
                        includeSubAssets: {
                            type: 'boolean',
                            description: 'Include sub-assets like spriteFrame (get_details action only)',
                            default: true
                        },
                        // For query actions
                        url: {
                            type: 'string',
                            description: 'Asset URL (query_path/query_uuid actions only)'
                        },
                        uuid: {
                            type: 'string',
                            description: 'Asset UUID (query_url action only)'
                        }
                    },
                    required: ['action']
                }
            },
            {
                name: 'asset_operations',
                description: 'ASSET OPERATIONS: Create, copy, move, delete, save, and import assets. Use this for all asset file operations and modifications.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: ['create', 'copy', 'move', 'delete', 'save', 'reimport', 'import'],
                            description: 'Asset operation to perform'
                        },
                        // For create action
                        url: {
                            type: 'string',
                            description: 'Asset URL (create/delete/save/reimport actions)'
                        },
                        content: {
                            type: 'string',
                            description: 'File content - null for folder (create/save actions)'
                        },
                        overwrite: {
                            type: 'boolean',
                            description: 'Overwrite existing file (create/copy/move actions)',
                            default: false
                        },
                        // For copy/move actions
                        source: {
                            type: 'string',
                            description: 'Source asset URL (copy/move actions)'
                        },
                        target: {
                            type: 'string',
                            description: 'Target location URL (copy/move actions)'
                        },
                        // For import action
                        sourcePath: {
                            type: 'string',
                            description: 'Source file path (import action only)'
                        },
                        targetFolder: {
                            type: 'string',
                            description: 'Target folder in assets (import action only)'
                        }
                    },
                    required: ['action']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        switch (toolName) {
            case 'asset_manage':
                return await this.handleAssetManage(args);
            case 'asset_analyze':
                return await this.handleAssetAnalyze(args);
            case 'asset_system':
                return await this.handleAssetSystem(args);
            case 'asset_query':
                return await this.handleAssetQuery(args);
            case 'asset_operations':
                return await this.handleAssetOperations(args);
            case 'assets-material-query-all-effects':
            case 'material_query_all_effects':
                return await this.queryAllEffects();
            case 'assets-material-query-effect':
            case 'material_query_effect':
                return await this.queryEffect(args?.effectNameOrUuid || args?.name || args?.uuid);
            case 'assets-material-query':
            case 'material_query':
                return await this.queryMaterial(args?.uuidOrUrlOrPath || args?.url || args?.uuid);
            case 'assets-material-save':
            case 'material_save':
                return await this.saveMaterial(args?.uuidOrUrlOrPath || args?.url || args?.uuid, args?.patch);
            case 'assets-query-serialized-data':
            case 'query_serialized_data':
                return await this.querySerializedData(args?.uuidOrUrlOrPath || args?.url || args?.uuid);
            case 'assets-save-serialized-data':
            case 'save_serialized_data':
                return await this.saveSerializedData(args?.uuidOrUrlOrPath || args?.url || args?.uuid, args?.patch);
            default:
                throw new Error(`Unknown tool: ${toolName}`);
        }
    }

    // Consolidated handler functions
    private async handleAssetManage(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'import':
                if (!Array.isArray(args?.assets) || args.assets.length === 0) {
                    return {
                        success: false,
                        error: 'Import action requires "assets" array parameter: [{ sourcePath, targetUrl }]'
                    };
                }
                return await this.batchImportAssets(args.assets, args.overwrite);
            case 'delete':
                if (!Array.isArray(args?.urls) || args.urls.length === 0) {
                    return {
                        success: false,
                        error: 'Delete action requires "urls" array parameter: ["db://assets/..."]'
                    };
                }
                return await this.batchDeleteAssets(args.urls);
            case 'save_meta':
                if (!args?.urlOrUUID) {
                    return {
                        success: false,
                        error: 'save_meta action requires "urlOrUUID" parameter'
                    };
                }
                return await this.saveAssetMeta(args.urlOrUUID, args.content);
            case 'generate_url':
                return await this.generateAvailableUrl(args?.url || 'db://assets/new_asset');
            case 'trace_references':
                return await this.traceReferences(args);
            case 'repair_broken_references':
                return await this.repairBrokenReferences(args);
            case 'query_effects':
                return await this.queryAllEffects();
            case 'query_effect':
                return await this.queryEffect(args?.effectNameOrUuid || args?.name || args?.uuid);
            case 'query_material':
                return await this.queryMaterial(args?.target || args?.uuid || args?.url);
            case 'save_material':
                return await this.saveMaterial(args?.target || args?.uuid || args?.url, args?.patch);
            case 'query_serialized_data':
                return await this.querySerializedData(args?.target || args?.uuid || args?.url);
            case 'save_serialized_data':
                return await this.saveSerializedData(args?.target || args?.uuid || args?.url, args?.patch);
            default:
                return { success: false, error: `Unknown asset manage action: ${action}` };
        }
    }

    public async queryAllEffects(): Promise<ToolResponse> {
        try {
            const effects: any = await Editor.Message.request('scene', 'query-all-effects') || {};
            const out: Record<string, any> = {};
            for (const [uuid, e] of Object.entries(effects) as [string, any][]) {
                const assetPath = e.assetPath && !/\.effect$/.test(e.assetPath) ? `${e.assetPath}.effect` : e.assetPath;
                out[uuid] = { uuid: e.uuid || uuid, name: e.name, hideInEditor: Boolean(e.hideInEditor), assetPath };
            }
            return { success: true, data: out };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    public async queryEffect(effectNameOrUuid: string): Promise<ToolResponse> {
        try {
            let key = effectNameOrUuid;
            if (key.startsWith('db://') || /[\\/]/.test(key)) {
                const info: any = await Editor.Message.request('asset-db', 'query-asset-info', key);
                if (info && info.uuid) key = info.uuid;
            }
            const techniques: any = await Editor.Message.request('scene', 'query-effect', key);
            if (!techniques || !techniques.length) {
                return { success: false, error: `Effect asset not found: ${effectNameOrUuid}` };
            }
            return { success: true, data: techniques };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    public async queryMaterial(target: string): Promise<ToolResponse> {
        try {
            let uuid = target;
            if (target.startsWith('db://') || /[\\/]/.test(target)) {
                const info: any = await Editor.Message.request('asset-db', 'query-asset-info', target);
                if (!info || !info.uuid) return { success: false, error: `Material not found: ${target}` };
                uuid = info.uuid;
            }
            const dump: any = await Editor.Message.request('scene', 'query-material', uuid);
            return { success: true, data: dump };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    public async saveMaterial(target: string, patch: any): Promise<ToolResponse> {
        try {
            let uuid = target;
            if (target.startsWith('db://') || /[\\/]/.test(target)) {
                const info: any = await Editor.Message.request('asset-db', 'query-asset-info', target);
                if (!info || !info.uuid) return { success: false, error: `Material not found: ${target}` };
                uuid = info.uuid;
            }
            const result: any = await Editor.Message.request('scene', 'apply-material', uuid, patch);
            return { success: true, data: result, message: 'Material updated successfully' };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    /**
     * Asset types whose serialized data the editor can edit through its scene-side edit cache.
     * Each entry is [query message, change message, apply message].
     */
    private static readonly SERIALIZED_DATA_APIS: Record<string, [string, string, string]> = {
        'cc.PhysicsMaterial': ['query-physics-material', 'change-physics-material', 'apply-physics-material'],
        'cc.RenderPipeline': ['query-render-pipeline', 'change-render-pipeline', 'apply-render-pipeline']
    };

    private async resolveSerializedDataTarget(target: string): Promise<{ uuid: string; type: string; apis: [string, string, string] } | { error: string }> {
        if (!target) return { error: 'target (asset URL or UUID) is required' };
        const info: any = await Editor.Message.request('asset-db', 'query-asset-info', target);
        if (!info) return { error: `Asset not found: ${target}` };
        const apis = AssetAdvancedTools.SERIALIZED_DATA_APIS[info.type];
        if (!apis) {
            return {
                error: `Serialized-data editing supports ${Object.keys(AssetAdvancedTools.SERIALIZED_DATA_APIS).join(' and ')} only; "${target}" is a ${info.type}. Use query_material / save_material for materials.`
            };
        }
        return { uuid: info.uuid, type: info.type, apis };
    }

    public async querySerializedData(target: string): Promise<ToolResponse> {
        try {
            const resolved = await this.resolveSerializedDataTarget(target);
            if ('error' in resolved) return { success: false, error: resolved.error };
            const dump: any = await Editor.Message.request('scene', resolved.apis[0], resolved.uuid);
            if (!dump) return { success: false, error: `The editor returned no data for ${target}` };
            return { success: true, data: { uuid: resolved.uuid, type: resolved.type, dump } };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    /**
     * The editor keeps ONE edit cache per asset kind, filled by the last query. So the asset is queried
     * first (the cache then belongs to this asset), the patch is merged into that dump and sent with the
     * "change" message, and only then is "apply" called. Applying without the first two steps would write
     * whatever asset was queried last into this one.
     */
    public async saveSerializedData(target: string, patch: any): Promise<ToolResponse> {
        try {
            if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
                return { success: false, error: 'save_serialized_data requires a non-empty "patch" object, e.g. { "friction": 0.4 }' };
            }
            const resolved = await this.resolveSerializedDataTarget(target);
            if ('error' in resolved) return { success: false, error: resolved.error };
            const [queryApi, changeApi, applyApi] = resolved.apis;

            const dump: any = await Editor.Message.request('scene', queryApi, resolved.uuid);
            if (!dump) return { success: false, error: `The editor returned no data for ${target}` };

            const fields = dump.value && typeof dump.value === 'object' ? dump.value : dump;
            const applied: string[] = [];
            const unknown: string[] = [];
            for (const [key, raw] of Object.entries(patch)) {
                const slot = fields[key];
                if (!slot || typeof slot !== 'object' || !('value' in slot)) {
                    unknown.push(key);
                    continue;
                }
                const next: any = raw && typeof raw === 'object' && 'value' in (raw as any) ? (raw as any).value : raw;
                if (next && typeof next === 'object' && !Array.isArray(next) && slot.value && typeof slot.value === 'object') {
                    Object.assign(slot.value, next);
                } else {
                    slot.value = next;
                }
                applied.push(key);
            }
            if (unknown.length > 0) {
                return {
                    success: false,
                    error: `Unknown propert${unknown.length > 1 ? 'ies' : 'y'} for ${resolved.type}: ${unknown.join(', ')}. Valid: ${Object.keys(fields).join(', ')}. Nothing was saved.`
                };
            }

            await Editor.Message.request('scene', changeApi, dump);
            await Editor.Message.request('scene', applyApi, resolved.uuid);
            return { success: true, data: { uuid: resolved.uuid, type: resolved.type, applied }, message: `Saved ${applied.join(', ')} on ${resolved.type}` };
        } catch (error: any) {
            return { success: false, error: error.message || String(error) };
        }
    }

    private async handleAssetAnalyze(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'trace_references':
                return await this.traceReferences(args);
            // case 'validate_refs': // COMMENTED OUT - Requires complex project analysis
            //     return await this.validateAssetReferences(args.folder);
            case 'dependencies':
                return await this.getAssetDependencies(args.urlOrUUID || args.url || args.uuid || args.assetPath || args.target, args.deep);
            case 'uuid_to_url':
                return await this.queryAssetUrl(args.uuid || args.urlOrUUID || args.target);
            case 'url_to_uuid':
                return await this.queryAssetUuid(args.url || args.urlOrUUID || args.assetPath || args.target);
            // case 'unused': // COMMENTED OUT - Requires complex project analysis
            //     return await this.getUnusedAssets(args.folder, args.includeSubfolders);
            case 'manifest':
                return await this.exportAssetManifest(args.folder, args.format, args.includeMetadata);
            default:
                return { success: false, error: `Unknown asset analyze action: ${action}` };
        }
    }

    // COMMENTED OUT - No image processing APIs available in Cocos Creator MCP
    /*
    private async handleAssetOptimize(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'compress_textures':
                return await this.compressTextures(args.folder, args.quality, args.format, args.recursive);
            default:
                return { success: false, error: `Unknown asset optimize action: ${action}` };
        }
    }
    */

    private async handleAssetSystem(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'check_ready':
                return await this.queryAssetDbReady();
            case 'open_external':
                return await this.openAssetExternal(args.url);
            case 'refresh':
                return await this.refreshAssets(args.folder);
            default:
                return { success: false, error: `Unknown asset system action: ${action}` };
        }
    }

    private async handleAssetQuery(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'query':
                return await this.queryAssets(args);
            case 'get_info':
                return await this.getAssetInfo(args.assetPath);
            case 'get_assets':
                return await this.getAssets(args.type, args.folder);
            case 'find_by_name':
                return await this.findAssetByName(args);
            case 'get_details':
                return await this.getAssetDetails(args.assetPath, args.includeSubAssets);
            case 'query_path':
                return await this.queryAssetPath(args.url);
            case 'query_uuid':
                return await this.queryAssetUuid(args.url);
            case 'query_url':
                return await this.queryAssetUrl(args.uuid);
            case 'resolve':
                return await this.resolveAsset(args);
            default:
                return { success: false, error: `Unknown asset query action: ${action}` };
        }
    }

    private async handleAssetOperations(args: any): Promise<ToolResponse> {
        const { action } = args;
        
        switch (action) {
            case 'create':
                return await this.createAsset(args.url, args.content, args.overwrite);
            case 'copy':
                return await this.copyAsset(args.source, args.target, args.overwrite);
            case 'move':
                return await this.moveAsset(args.source, args.target, args.overwrite);
            case 'delete':
                return await this.deleteAsset(args.url);
            case 'save':
                return await this.saveAsset(args.url, args.content);
            case 'reimport':
                return await this.reimportAsset(args.url);
            case 'import':
                return await this.importAsset(args.sourcePath, args.targetFolder);
            default:
                return { success: false, error: `Unknown asset operation action: ${action}` };
        }
    }

    // Original implementation methods preserved (copied from original file)
    private async saveAssetMeta(urlOrUUID: string, content: string): Promise<ToolResponse> {
        try {
            const result = await Editor.Message.request('asset-db', 'save-asset-meta', urlOrUUID, content);
            if (!result) {
                return {
                    success: false,
                    error: `Asset meta was not saved: "${urlOrUUID}" is unknown to the asset database, or the content is not valid meta JSON`
                };
            }
            return {
                success: true,
                message: `✅ Asset meta saved successfully`,
                data: { urlOrUUID, result }
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to save asset meta: ${(error as Error).message}`
            };
        }
    }

    private async generateAvailableUrl(url: string): Promise<ToolResponse> {
        try {
            const availableUrl = await Editor.Message.request('asset-db', 'generate-available-url', url);
            return {
                success: true,
                message: `✅ Available URL generated`,
                data: { originalUrl: url, availableUrl }
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to generate available URL: ${(error as Error).message}`
            };
        }
    }

    private async queryAssetDbReady(): Promise<ToolResponse> {
        try {
            const isReady = await Editor.Message.request('asset-db', 'query-ready');
            return {
                success: true,
                message: `✅ Asset database status: ${isReady ? 'Ready' : 'Not Ready'}`,
                data: { ready: isReady }
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to check asset database status: ${(error as Error).message}`
            };
        }
    }

    private async openAssetExternal(url: string): Promise<ToolResponse> {
        try {
            const result = await Editor.Message.request('asset-db', 'open-asset-external', url);
            return {
                success: true,
                message: `✅ Asset opened externally`,
                data: { url, result }
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to open asset externally: ${(error as Error).message}`
            };
        }
    }

    private async batchImportAssets(assets: Array<{ sourcePath: string; targetUrl: string }> = [], overwrite: boolean = false): Promise<ToolResponse> {
        if (!Array.isArray(assets) || assets.length === 0) {
            return {
                success: false,
                error: 'No assets provided for batch import'
            };
        }
        const results: any[] = [];
        let successCount = 0;
        let errorCount = 0;

        for (const asset of assets) {
            try {
                if (!asset?.sourcePath || !fs.existsSync(asset.sourcePath)) {
                    throw new Error(`Source file not found: ${asset?.sourcePath}`);
                }
                const result = await (Editor.Message.request as any)('asset-db', 'import-asset', asset.sourcePath, asset.targetUrl, {
                    overwrite: overwrite === true,
                    rename: overwrite !== true
                });
                if (!result) {
                    throw new Error('The asset database did not import the file');
                }

                results.push({
                    sourcePath: asset.sourcePath,
                    targetUrl: asset.targetUrl,
                    success: true,
                    result: { url: result.url, uuid: result.uuid }
                });
                successCount++;
            } catch (error) {
                results.push({
                    sourcePath: asset.sourcePath,
                    targetUrl: asset.targetUrl,
                    success: false,
                    error: (error as Error).message
                });
                errorCount++;
            }
        }

        return {
            success: errorCount === 0,
            message: `✅ Imported ${successCount}/${assets.length} assets`,
            data: {
                totalRequested: assets.length,
                successCount,
                errorCount,
                results
            }
        };
    }

    private async batchDeleteAssets(urls: string[] = []): Promise<ToolResponse> {
        if (!Array.isArray(urls) || urls.length === 0) {
            return {
                success: false,
                error: 'No URLs provided for batch delete'
            };
        }
        const results: any[] = [];
        let successCount = 0;
        let errorCount = 0;

        for (const url of urls) {
            try {
                const existing = await Editor.Message.request('asset-db', 'query-asset-info', url);
                if (!existing) {
                    throw new Error('Asset not found');
                }
                const result = await Editor.Message.request('asset-db', 'delete-asset', url);
                if (!result) {
                    throw new Error('The asset database did not delete the asset (it may be locked or read-only)');
                }
                results.push({
                    url,
                    success: true
                });
                successCount++;
            } catch (error) {
                results.push({
                    url,
                    success: false,
                    error: (error as Error).message
                });
                errorCount++;
            }
        }

        return {
            success: errorCount === 0,
            message: `✅ Deleted ${successCount}/${urls.length} assets`,
            data: {
                totalRequested: urls.length,
                successCount,
                errorCount,
                results
            }
        };
    }

    // COMMENTED OUT - Requires complex project analysis not available in current Cocos Creator MCP APIs
    /*
    private async validateAssetReferences(folder: string = 'db://assets'): Promise<ToolResponse> {
        return {
            success: false,
            error: 'Asset reference validation requires complex project analysis not available in current Cocos Creator MCP implementation.'
        };
    }
    */

    /**
     * Generic asset listing for `asset_manage(action="query")`: glob `pattern` and/or `ccType` under `folder`.
     * The answer is capped by `limit` (default 200) so a whole-project query cannot return megabytes.
     */
    private async queryAssets(args: any): Promise<ToolResponse> {
        try {
            const folder = String(args?.folder || 'db://assets').replace(/[/]+$/, '');
            const pattern = typeof args?.pattern === 'string' && args.pattern.trim() ? args.pattern.trim() : `${folder}/**/*`;
            const options: any = { pattern };
            if (typeof args?.ccType === 'string' && args.ccType.trim()) options.ccType = args.ccType.trim();

            const found: any[] = (await Editor.Message.request('asset-db', 'query-assets', options)) || [];
            const assets = found
                .filter((a: any) => a && a.uuid && !a.isDirectory)
                .map((a: any) => ({ name: a.name, url: a.url, uuid: a.uuid, type: a.type }));

            const rawLimit = Number(args?.limit);
            const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 200;
            return {
                success: true,
                message: `✅ Found ${assets.length} asset(s)${assets.length > limit ? `, returning the first ${limit}` : ''}`,
                data: {
                    pattern,
                    ccType: options.ccType || null,
                    total: assets.length,
                    returned: Math.min(assets.length, limit),
                    truncated: assets.length > limit,
                    assets: assets.slice(0, limit)
                }
            };
        } catch (error: any) {
            return { success: false, error: `Failed to query assets: ${error?.message || error}` };
        }
    }

    private async getAssetDependencies(url: string, deep: boolean = true): Promise<ToolResponse> {
        try {
            if (!url) {
                return { success: false, error: 'dependencies requires "urlOrUUID" (asset db:// URL or UUID)' };
            }
            const info: any = await Editor.Message.request('asset-db', 'query-asset-info', url);
            if (!info) {
                return { success: false, error: `Asset not found: ${url}` };
            }
            // 2nd argument is the dependency kind: "asset" | "script" | "all" (a boolean silently returns nothing)
            const uuids: string[] = (await (Editor.Message.request as any)('asset-db', 'query-asset-dependencies', info.uuid, 'all')) || [];
            const dependencies = await Promise.all(
                [...new Set(uuids)].map(async (uuid) => {
                    const dep: any = await Editor.Message.request('asset-db', 'query-asset-info', uuid).catch(() => null);
                    return { uuid, url: dep?.url || null, type: dep?.type || null };
                })
            );
            return {
                success: true,
                message: `✅ Asset dependencies retrieved`,
                data: {
                    url: info.url,
                    uuid: info.uuid,
                    deep,
                    dependencies,
                    count: dependencies.length
                }
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to get asset dependencies: ${(error as Error).message}`
            };
        }
    }

    // COMMENTED OUT - Requires comprehensive project analysis not available in current Cocos Creator MCP APIs
    /*
    private async getUnusedAssets(folder: string = 'db://assets', includeSubfolders: boolean = true): Promise<ToolResponse> {
        return {
            success: false,
            error: 'Unused asset detection requires comprehensive project analysis not available in current Cocos Creator MCP implementation.'
        };
    }
    */

    // COMMENTED OUT - Texture compression requires image processing APIs not available in Cocos Creator MCP
    /*
    private async compressTextures(folder: string = 'db://assets', quality: number = 80, format: string = 'jpg', recursive: boolean = true): Promise<ToolResponse> {
        return {
            success: false,
            error: 'Texture compression requires image processing capabilities not available in current Cocos Creator MCP implementation.'
        };
    }
    */

    private async exportAssetManifest(folder: string = 'db://assets', format: string = 'json', _includeMetadata: boolean = false): Promise<ToolResponse> {
        try {
            // Get actual asset data
            const allAssetsResponse = await Editor.Message.request('asset-db', 'query-assets');
            const allAssets = Array.isArray(allAssetsResponse) ? allAssetsResponse : [];
            
            // Filter assets by specified folder
            const filteredAssets = allAssets.filter(asset => 
                asset.path && asset.path.includes(folder)
            );
            
            // Build asset manifest - only basic info included, no simulated metadata
            const assets = filteredAssets.map(asset => {
                return {
                    name: asset.name,
                    path: asset.path,
                    type: asset.type,
                    uuid: asset.uuid
                    // NOTE: includeMetadata parameter ignored - detailed metadata requires APIs not available in current MCP
                };
            });
            
            const manifest = {
                folder,
                format,
                includeMetadata: false, // Always false - metadata APIs not available
                assets,
                exportDate: new Date().toISOString(),
                totalAssets: assets.length,
                summary: {
                    byType: this.groupAssetsByType(assets)
                    // NOTE: totalSize calculation removed - requires file system APIs not available in MCP
                }
            };
            
            return {
                success: true,
                message: `✅ Asset manifest exported with ${assets.length} assets`,
                data: manifest
            };
        } catch (error) {
            return {
                success: false,
                error: `Failed to export asset manifest: ${(error as Error).message}`
            };
        }
    }
    
    private groupAssetsByType(assets: any[]): any {
        const grouped: any = {};
        assets.forEach(asset => {
            const type = asset.type || 'Unknown';
            grouped[type] = (grouped[type] || 0) + 1;
        });
        return grouped;
    }

    // New asset operation methods moved from project-tools.ts
    private async refreshAssets(folder?: string): Promise<ToolResponse> {
        const targetPath = folder || 'db://assets';
        try {
            await Editor.Message.request('asset-db', 'refresh-asset', targetPath);
            return {
                success: true,
                message: `✅ Assets refreshed in: ${targetPath}`,
                data: { folder: targetPath }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async importAsset(sourcePath: string, targetFolder: string): Promise<ToolResponse> {
        if (!fs.existsSync(sourcePath)) {
            return { success: false, error: 'Source file not found' };
        }

        const fileName = path.basename(sourcePath);
        const targetPath = targetFolder.startsWith('db://') ?
            targetFolder : `db://assets/${targetFolder}`;

        try {
            const result: any = await Editor.Message.request('asset-db', 'import-asset', sourcePath, `${targetPath}/${fileName}`);
            return {
                success: true,
                message: `✅ Asset imported: ${fileName}`,
                data: {
                    uuid: result.uuid,
                    path: result.url,
                    fileName
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async getAssetInfo(assetPath: string): Promise<ToolResponse> {
        try {
            const assetInfo: any = await Editor.Message.request('asset-db', 'query-asset-info', assetPath);
            if (!assetInfo) {
                return { success: false, error: 'Asset not found' };
            }

            const info: AssetInfo = {
                name: assetInfo.name,
                uuid: assetInfo.uuid,
                path: assetInfo.url,
                type: assetInfo.type,
                size: assetInfo.size,
                isDirectory: assetInfo.isDirectory
            };

            if (assetInfo.meta) {
                info.meta = {
                    ver: assetInfo.meta.ver,
                    importer: assetInfo.meta.importer
                };
            }

            return {
                success: true,
                message: `✅ Asset info retrieved: ${info.name}`,
                data: info
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async getAssets(type: string = 'all', folder: string = 'db://assets'): Promise<ToolResponse> {
        try {
            let patterns: string[] = [];

            // Determine search scope
            if (folder === 'all') {
                // Search user assets and internal assets
                patterns = ['db://assets/**/*', 'db://internal/**/*'];
            } else if (folder === 'db://internal') {
                // Search internal assets only
                patterns = ['db://internal/**/*'];
            } else if (folder === 'db://assets') {
                // Search user assets only
                patterns = ['db://assets/**/*'];
            } else {
                // Specific folder
                patterns = [`${folder}/**/*`];
            }

            // Add extension filter if type is specified
            if (type !== 'all') {
                const typeExtensions: Record<string, string> = {
                    'scene': '.scene',
                    'prefab': '.prefab',
                    'script': '.{ts,js}',
                    'texture': '.{png,jpg,jpeg,gif,tga,bmp,psd}',
                    'material': '.mtl',
                    'mesh': '.{fbx,obj,dae}',
                    'audio': '.{mp3,ogg,wav,m4a}',
                    'animation': '.{anim,clip}',
                    'effect': '.effect',
                    'chunk': '.chunk'
                };

                const extension = typeExtensions[type];
                if (extension) {
                    patterns = patterns.map(pattern => pattern.replace('/**/*', `/**/*${extension}`));
                }
            }

            console.log(`[DEBUG] Searching assets with patterns:`, patterns);

            // Query all patterns in parallel
            const allResults = await Promise.all(
                patterns.map(pattern =>
                    Editor.Message.request('asset-db', 'query-assets', { pattern: pattern })
                        .catch((err: any) => {
                            console.log(`[DEBUG] Pattern ${pattern} failed:`, err);
                            return [];
                        })
                )
            );

            // Merge results and deduplicate
            const combinedResults = allResults.flat();
            const uniqueAssets = new Map();

            combinedResults.forEach(asset => {
                if (asset && asset.uuid && !uniqueAssets.has(asset.uuid)) {
                    uniqueAssets.set(asset.uuid, {
                        name: asset.name,
                        uuid: asset.uuid,
                        path: asset.url,
                        type: asset.type,
                        size: (asset as any).size || 0,
                        isDirectory: (asset as any).isDirectory || false,
                        isBuiltIn: asset.url.startsWith('db://internal')
                    });
                }
            });

            const assets = Array.from(uniqueAssets.values());

            // Group statistics by type
            const userAssets = assets.filter(a => !a.isBuiltIn);
            const builtInAssets = assets.filter(a => a.isBuiltIn);

            return {
                success: true,
                message: `✅ Found ${assets.length} assets (${userAssets.length} user + ${builtInAssets.length} built-in) of type '${type}'`,
                data: {
                    type: type,
                    folder: folder,
                    count: assets.length,
                    userCount: userAssets.length,
                    builtInCount: builtInAssets.length,
                    assets: assets
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async createAsset(url: string, content: string | null = null, overwrite: boolean = false): Promise<ToolResponse> {
        const options = {
            overwrite: overwrite,
            rename: !overwrite
        };

        try {
            const result: any = await Editor.Message.request('asset-db', 'create-asset', url, content, options);
            const assetType = content === null ? 'Folder' : 'File';
            return {
                success: true,
                message: `✅ ${assetType} created successfully`,
                data: {
                    uuid: result?.uuid,
                    url: result?.url || url,
                    type: assetType.toLowerCase()
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async copyAsset(source: string, target: string, overwrite: boolean = false): Promise<ToolResponse> {
        const options = {
            overwrite: overwrite,
            rename: !overwrite
        };

        try {
            const result: any = await Editor.Message.request('asset-db', 'copy-asset', source, target, options);
            return {
                success: true,
                message: `✅ Asset copied successfully`,
                data: {
                    uuid: result?.uuid,
                    source: source,
                    target: result?.url || target
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async moveAsset(source: string, target: string, overwrite: boolean = false): Promise<ToolResponse> {
        const options = {
            overwrite: overwrite,
            rename: !overwrite
        };

        try {
            const result: any = await Editor.Message.request('asset-db', 'move-asset', source, target, options);
            return {
                success: true,
                message: `✅ Asset moved successfully`,
                data: {
                    uuid: result?.uuid,
                    source: source,
                    target: result?.url || target
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async deleteAsset(url: string): Promise<ToolResponse> {
        try {
            await Editor.Message.request('asset-db', 'delete-asset', url);
            return {
                success: true,
                message: `✅ Asset deleted successfully`,
                data: { url }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async saveAsset(url: string, content: string): Promise<ToolResponse> {
        try {
            const result: any = await Editor.Message.request('asset-db', 'save-asset', url, content);
            return {
                success: true,
                message: `✅ Asset saved successfully`,
                data: {
                    uuid: result?.uuid,
                    url: result?.url || url
                }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async reimportAsset(url: string): Promise<ToolResponse> {
        try {
            await Editor.Message.request('asset-db', 'reimport-asset', url);
            return {
                success: true,
                message: `✅ Asset reimported successfully`,
                data: { url }
            };
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async queryAssetPath(url: string): Promise<ToolResponse> {
        try {
            const assetPath: string | null = await Editor.Message.request('asset-db', 'query-path', url);
            if (assetPath) {
                return {
                    success: true,
                    message: `✅ Asset path retrieved`,
                    data: { url, path: assetPath }
                };
            } else {
                return { success: false, error: 'Asset path not found' };
            }
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async queryAssetUuid(url: string): Promise<ToolResponse> {
        try {
            const uuid: string | null = await Editor.Message.request('asset-db', 'query-uuid', url);
            if (uuid) {
                return {
                    success: true,
                    message: `✅ Asset UUID retrieved`,
                    data: { url, uuid }
                };
            } else {
                return { success: false, error: 'Asset UUID not found' };
            }
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async queryAssetUrl(uuid: string): Promise<ToolResponse> {
        try {
            const url: string | null = await Editor.Message.request('asset-db', 'query-url', uuid);
            if (url) {
                return {
                    success: true,
                    message: `✅ Asset URL retrieved`,
                    data: { uuid, url }
                };
            } else {
                return { success: false, error: 'Asset URL not found' };
            }
        } catch (err: any) {
            return { success: false, error: err.message };
        }
    }

    private async findAssetByName(args: any): Promise<ToolResponse> {
        const { name, exactMatch = false, assetType = 'all', folder = 'db://assets', maxResults = 20 } = args;

        try {
            const allAssetsResponse = await this.getAssets(assetType, folder);
            if (!allAssetsResponse.success || !allAssetsResponse.data) {
                return {
                    success: false,
                    error: `Failed to get assets: ${allAssetsResponse.error}`
                };
            }

            const allAssets = allAssetsResponse.data.assets as any[];
            let matchedAssets: any[] = [];

            for (const asset of allAssets) {
                const assetName = asset.name;
                let matches = false;

                if (exactMatch) {
                    matches = assetName === name;
                } else {
                    matches = assetName.toLowerCase().includes(name.toLowerCase());
                }

                if (matches) {
                    try {
                        const detailResponse = await this.getAssetInfo(asset.path);
                        if (detailResponse.success) {
                            matchedAssets.push({
                                ...asset,
                                details: detailResponse.data
                            });
                        } else {
                            matchedAssets.push(asset);
                        }
                    } catch {
                        matchedAssets.push(asset);
                    }

                    if (matchedAssets.length >= maxResults) {
                        break;
                    }
                }
            }

            return {
                success: true,
                message: `✅ Found ${matchedAssets.length} assets matching '${name}'`,
                data: {
                    searchTerm: name,
                    exactMatch,
                    assetType,
                    folder,
                    totalFound: matchedAssets.length,
                    maxResults,
                    assets: matchedAssets
                }
            };

        } catch (error: any) {
            return {
                success: false,
                error: `Asset search failed: ${error.message}`
            };
        }
    }
    
    private async getAssetDetails(assetPath: string, includeSubAssets: boolean = true): Promise<ToolResponse> {
        try {
            const assetInfoResponse = await this.getAssetInfo(assetPath);
            if (!assetInfoResponse.success) {
                return assetInfoResponse;
            }

            const assetInfo = assetInfoResponse.data;
            const detailedInfo: any = {
                ...assetInfo,
                subAssets: []
            };

            if (includeSubAssets && assetInfo) {
                if (assetInfo.type === 'cc.ImageAsset' || assetPath.match(/\.(png|jpg|jpeg|gif|tga|bmp|psd)$/i)) {
                    const baseUuid = assetInfo.uuid;
                    const possibleSubAssets = [
                        { type: 'spriteFrame', uuid: `${baseUuid}@f9941`, suffix: '@f9941' },
                        { type: 'texture', uuid: `${baseUuid}@6c48a`, suffix: '@6c48a' },
                        { type: 'texture2D', uuid: `${baseUuid}@6c48a`, suffix: '@6c48a' }
                    ];

                    for (const subAsset of possibleSubAssets) {
                        try {
                            const subAssetUrl = await Editor.Message.request('asset-db', 'query-url', subAsset.uuid);
                            if (subAssetUrl) {
                                detailedInfo.subAssets.push({
                                    type: subAsset.type,
                                    uuid: subAsset.uuid,
                                    url: subAssetUrl,
                                    suffix: subAsset.suffix
                                });
                            }
                        } catch {
                            // Sub-asset doesn't exist, skip it
                        }
                    }
                }
            }

            return {
                success: true,
                message: `✅ Asset details retrieved. Found ${detailedInfo.subAssets.length} sub-assets`,
                data: {
                    assetPath,
                    includeSubAssets,
                    ...detailedInfo
                }
            };

        } catch (error: any) {
            return {
                success: false,
                error: `Failed to get asset details: ${error.message}`
            };
        }
    }

    private async resolveAsset(args: any): Promise<ToolResponse> {
        try {
            const target = args.pathOrPattern || args.url || args.uuid || args.assetPath || args.name;
            if (!target) {
                return {
                    success: false,
                    error: 'Target asset path, pattern, url, or uuid is required for resolve action'
                };
            }

            const resolved = await AssetResolver.resolve(target, args.subType);
            if (!resolved) {
                return {
                    success: false,
                    error: `Could not resolve asset: ${target}`
                };
            }

            return {
                success: true,
                message: `✅ Resolved asset: ${target}`,
                data: resolved
            };
        } catch (err: any) {
            return {
                success: false,
                error: `Failed to resolve asset: ${err.message || err}`
            };
        }
    }

    private getProjectRoot(): string {
        if (typeof Editor !== 'undefined' && (Editor as any)?.Project?.path) {
            return (Editor as any).Project.path;
        }
        return path.resolve(__dirname, '../../../..');
    }

    public async traceReferences(args: {
        target?: string;
        deep?: boolean;
        detectBroken?: boolean;
    }): Promise<ToolResponse> {
        try {
            const rawTarget = args?.target;
            if (!rawTarget) {
                return { success: false, error: 'trace_references requires "target" parameter (UUID or asset path)' };
            }

            const projectRoot = this.getProjectRoot();
            let targetUuid = '';
            let targetPath = '';

            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            if (uuidRegex.test(rawTarget)) {
                targetUuid = rawTarget.toLowerCase();
            } else if (/^[0-9A-Za-z+/]{22,23}$/.test(rawTarget)) {
                targetUuid = decompressUuid(rawTarget).toLowerCase();
            } else {
                const cleanRel = rawTarget.replace(/^db:\/\//, '');
                const withMeta = cleanRel.endsWith('.meta') ? cleanRel : cleanRel + '.meta';
                const diskMeta = path.isAbsolute(withMeta) ? withMeta : path.join(projectRoot, withMeta);
                if (fs.existsSync(diskMeta)) {
                    try {
                        const metaJson = JSON.parse(fs.readFileSync(diskMeta, 'utf8'));
                        targetUuid = (metaJson.uuid || '').toLowerCase();
                        targetPath = rawTarget.startsWith('db://') ? rawTarget : `db://${cleanRel.replace(/\\/g, '/')}`;
                    } catch {}
                }
            }

            if (!targetUuid) {
                return { success: false, error: `Could not resolve target asset or UUID: ${rawTarget}` };
            }

            const targetCid = compressUuid(targetUuid);
            const assetsDir = path.join(projectRoot, 'assets');
            const allKnownUuids = new Set<string>();
            const inboundReferences: Array<{ file: string; field: string }> = [];
            const outboundReferences: Array<{ uuid: string }> = [];
            const brokenReferences: Array<{ uuid: string }> = [];

            const scanMetas = (dir: string) => {
                try {
                    const entries = fs.readdirSync(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            if (entry.name !== 'node_modules' && entry.name !== '.git') {
                                scanMetas(full);
                            }
                        } else if (entry.isFile() && entry.name.endsWith('.meta')) {
                            try {
                                const content = fs.readFileSync(full, 'utf8');
                                const meta = JSON.parse(content);
                                if (meta.uuid) {
                                    const u = meta.uuid.toLowerCase();
                                    allKnownUuids.add(u);
                                    if (u === targetUuid && !targetPath) {
                                        targetPath = full.slice(0, -5);
                                    }
                                }
                            } catch {}
                        }
                    }
                } catch {}
            };
            scanMetas(assetsDir);

            const extDir = path.join(projectRoot, 'extensions');
            if (fs.existsSync(extDir)) scanMetas(extDir);

            const scannableExtensions = new Set(['.pts', '.prefab', '.scene', '.json', '.anim', '.ts']);
            const scanContentFiles = (dir: string) => {
                try {
                    const entries = fs.readdirSync(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            if (entry.name !== 'node_modules' && entry.name !== '.git' && entry.name !== 'temp') {
                                scanContentFiles(full);
                            }
                        } else if (entry.isFile()) {
                            const ext = path.extname(entry.name).toLowerCase();
                            if (scannableExtensions.has(ext)) {
                                try {
                                    const text = fs.readFileSync(full, 'utf8');
                                    const hasUuid = text.toLowerCase().includes(targetUuid);
                                    const hasCid = targetCid && text.includes(targetCid);
                                    if (hasUuid || hasCid) {
                                        const rel = path.relative(projectRoot, full).replace(/\\/g, '/');
                                        let field = 'content';
                                        if (text.includes('"conditions"')) field = 'conditions';
                                        else if (text.includes('"_spriteFrame"')) field = '_spriteFrame';
                                        else if (text.includes('"__type__"')) field = 'component_type';
                                        inboundReferences.push({
                                            file: `db://${rel}`,
                                            field
                                        });
                                    }
                                } catch {}
                            }
                        }
                    }
                } catch {}
            };
            scanContentFiles(assetsDir);

            const resolvedTargetFile = targetPath
                ? (path.isAbsolute(targetPath) ? targetPath : path.join(projectRoot, targetPath.replace(/^db:\/\//, '')))
                : '';

            if (resolvedTargetFile && fs.existsSync(resolvedTargetFile)) {
                try {
                    const targetContent = fs.readFileSync(resolvedTargetFile, 'utf8');
                    const uuidMatches = targetContent.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) || [];
                    const uniqueOutbound = new Set<string>();

                    for (const m of uuidMatches) {
                        const u = m.toLowerCase();
                        if (u !== targetUuid && !uniqueOutbound.has(u)) {
                            uniqueOutbound.add(u);
                            outboundReferences.push({ uuid: u });
                            if (args?.detectBroken !== false && !allKnownUuids.has(u)) {
                                brokenReferences.push({ uuid: u });
                            }
                        }
                    }
                } catch {}
            }

            let cleanRel = targetPath || rawTarget;
            if (cleanRel.startsWith('db://')) {
                // already db:// format
            } else if (path.isAbsolute(cleanRel)) {
                cleanRel = `db://${path.relative(projectRoot, cleanRel).replace(/\\/g, '/')}`;
            } else {
                cleanRel = `db://${cleanRel.replace(/\\/g, '/')}`;
            }

            return {
                success: true,
                message: `Traced references for ${targetUuid}: ${inboundReferences.length} inbound, ${outboundReferences.length} outbound, ${brokenReferences.length} broken`,
                data: {
                    uuid: targetUuid,
                    cid: targetCid,
                    assetPath: cleanRel,
                    inboundReferences,
                    outboundReferences,
                    brokenReferences
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Trace references failed: ${error?.message || error}`
            };
        }
    }

    /**
     * Batch replace broken or obsolete UUIDs and compressed CIDs across assets.
     *
     * Safety rules:
     *  - every key and value must look like an asset id (36-char UUID, `UUID@subId` for a sub-asset, or a
     *    22/23-char compressed id); anything else is rejected, so a short or empty key can never match plain text;
     *  - ids are matched as whole tokens, never as substrings;
     *  - all pairs are applied in one pass over the original text, so `{A: B, B: A}` swaps and `{A: B, B: C}`
     *    does not turn A into C;
     *  - only files inside `<project>/assets` or `<project>/extensions/<name>/assets` are touched.
     */
    public async repairBrokenReferences(args: {
        targetPath?: string;
        replacementMap?: Record<string, string>;
        dryRun?: boolean;
    }): Promise<ToolResponse> {
        try {
            const rawMap = args?.replacementMap;
            if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap) || Object.keys(rawMap).length === 0) {
                return {
                    success: false,
                    error: 'repair_broken_references requires a non-empty "replacementMap" object mapping broken UUIDs/CIDs to replacement UUIDs/CIDs.'
                };
            }

            const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            const SUB_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(@[0-9A-Za-z]+)+$/i;
            const CID_RE = /^[0-9A-Za-z+/]{22,23}$/;
            const kindOf = (id: string): 'uuid' | 'sub' | 'cid' | null =>
                UUID_RE.test(id) ? 'uuid' : SUB_RE.test(id) ? 'sub' : CID_RE.test(id) ? 'cid' : null;
            // The UUID part is case-insensitive; sub-asset ids and compressed ids are case-sensitive
            const normalize = (id: string): string => {
                const kind = kindOf(id);
                if (kind === 'uuid') return id.toLowerCase();
                if (kind === 'sub') return id.slice(0, 36).toLowerCase() + id.slice(36);
                return id;
            };

            // normalized token -> replacement
            const replacements = new Map<string, string>();
            const invalid: string[] = [];
            const conflicts: string[] = [];
            const addPair = (search: string, replace: string) => {
                const key = normalize(search);
                const existing = replacements.get(key);
                if (existing !== undefined && existing !== replace) {
                    conflicts.push(search);
                    return;
                }
                replacements.set(key, replace);
            };

            for (const [rawSrc, rawTgt] of Object.entries(rawMap)) {
                const src = typeof rawSrc === 'string' ? rawSrc.trim() : '';
                const tgt = typeof rawTgt === 'string' ? rawTgt.trim() : '';
                const srcKind = kindOf(src);
                const tgtKind = kindOf(tgt);
                // A compressed id can only be replaced by a compressed id, and a UUID form by a UUID form
                if (!srcKind || !tgtKind || (srcKind === 'cid') !== (tgtKind === 'cid')) {
                    invalid.push(`${JSON.stringify(rawSrc)} -> ${JSON.stringify(rawTgt)}`);
                    continue;
                }
                if (normalize(src) === normalize(tgt)) continue;

                addPair(src, srcKind === 'cid' ? tgt : normalize(tgt));

                // Also cover the other spelling of the same id (UUID <-> compressed id)
                if (srcKind === 'uuid' && tgtKind === 'uuid') {
                    const srcCid = compressUuid(src);
                    const tgtCid = compressUuid(tgt);
                    if (srcCid && tgtCid && kindOf(srcCid) === 'cid') addPair(srcCid, tgtCid);
                } else if (srcKind === 'cid' && tgtKind === 'cid') {
                    const srcUuid = decompressUuid(src);
                    const tgtUuid = decompressUuid(tgt);
                    if (srcUuid && tgtUuid && kindOf(srcUuid) === 'uuid' && kindOf(tgtUuid) === 'uuid') {
                        addPair(srcUuid, tgtUuid.toLowerCase());
                    }
                }
            }

            if (invalid.length > 0) {
                return {
                    success: false,
                    error:
                        'replacementMap keys and values must be asset ids of the same form (36-character UUID, UUID@subId, or 22/23-character compressed id). ' +
                        `Rejected: ${invalid.slice(0, 5).join('; ')}${invalid.length > 5 ? ` (+${invalid.length - 5} more)` : ''}. Nothing was changed.`
                };
            }
            if (conflicts.length > 0) {
                return {
                    success: false,
                    error: `replacementMap maps the same id to two different targets: ${[...new Set(conflicts)].join(', ')}. Nothing was changed.`
                };
            }
            if (replacements.size === 0) {
                return { success: false, error: 'replacementMap contains no effective replacement (every id maps to itself).' };
            }

            // ── Scope: only real asset folders of this project
            const projectRoot = path.resolve(this.getProjectRoot());
            const target = (args?.targetPath || 'db://assets').trim();
            const resolvedPath = path.resolve(
                target.startsWith('db://')
                    ? path.join(projectRoot, target.replace(/^db:\/\//, ''))
                    : (path.isAbsolute(target) ? target : path.join(projectRoot, target))
            );
            const relToProject = path.relative(projectRoot, resolvedPath).split(path.sep).join('/');
            const insideAssets =
                relToProject === 'assets' ||
                relToProject.startsWith('assets/') ||
                /^extensions\/[^/]+\/assets(\/|$)/.test(relToProject);
            if (!insideAssets || relToProject.split('/').includes('..')) {
                return {
                    success: false,
                    error: `targetPath must be inside db://assets or an extension's assets folder (got "${target}"). Nothing was changed.`
                };
            }
            if (!fs.existsSync(resolvedPath)) {
                return { success: false, error: `Target path not found: ${target}` };
            }

            const scannableExtensions = new Set(['.prefab', '.scene', '.pts', '.json', '.anim', '.mtl', '.pmtl', '.animgraph', '.animask']);
            const skippedDirs = new Set(['node_modules', 'library', 'temp', 'build', 'dist', '.git']);
            const filesToScan: string[] = [];

            const stat = fs.statSync(resolvedPath);
            if (stat.isFile()) {
                if (scannableExtensions.has(path.extname(resolvedPath).toLowerCase())) {
                    filesToScan.push(resolvedPath);
                }
            } else if (stat.isDirectory()) {
                const scanDir = (dir: string) => {
                    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                        if (entry.name.startsWith('.') || skippedDirs.has(entry.name)) continue;
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            scanDir(full);
                        } else if (entry.isFile() && scannableExtensions.has(path.extname(entry.name).toLowerCase())) {
                            filesToScan.push(full);
                        }
                    }
                };
                scanDir(resolvedPath);
            }

            // One pass: find every id-shaped token and look it up. Ids are whole tokens (not part of a longer word).
            // A UUID may carry sub-asset suffixes ("uuid@f9941"): an exact "uuid@sub" entry wins, otherwise the
            // UUID part is replaced and the suffix is kept.
            const TOKEN_RE = /(?<![0-9A-Za-z+/@-])(?:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})((?:@[0-9A-Za-z]+)*)|[0-9A-Za-z+/]{22,23})(?![0-9A-Za-z+/@-])/g;

            const dryRunArg: any = args?.dryRun;
            const dryRun = dryRunArg === true || dryRunArg === 'true' || dryRunArg === 1;
            const modifiedFiles: Array<{
                file: string;
                relPath: string;
                replacementsCount: number;
                details: Array<{ search: string; replace: string; count: number }>;
            }> = [];
            const failedFiles: Array<{ relPath: string; error: string }> = [];

            for (const filePath of filesToScan) {
                const relPath = 'db://' + path.relative(projectRoot, filePath).split(path.sep).join('/');
                try {
                    const original = fs.readFileSync(filePath, 'utf8');
                    const counts = new Map<string, number>();
                    const hit = (key: string) => counts.set(key, (counts.get(key) || 0) + 1);
                    const content = original.replace(TOKEN_RE, (token: string, uuidPart?: string, suffix?: string) => {
                        if (uuidPart) {
                            const base = uuidPart.toLowerCase();
                            const full = base + (suffix || '');
                            if (suffix && replacements.has(full)) {
                                hit(full);
                                return replacements.get(full)!;
                            }
                            if (replacements.has(base)) {
                                hit(base);
                                return replacements.get(base)! + (suffix || '');
                            }
                            return token;
                        }
                        const replacement = replacements.get(token);
                        if (replacement === undefined) return token;
                        hit(token);
                        return replacement;
                    });
                    if (counts.size === 0) continue;

                    if (!dryRun) {
                        // Write beside the file first so a failed write cannot leave a half-written asset
                        const tmpPath = `${filePath}.pts-mcp-tmp`;
                        fs.writeFileSync(tmpPath, content, 'utf8');
                        fs.renameSync(tmpPath, filePath);
                        if (typeof Editor !== 'undefined' && Editor?.Message?.request) {
                            const url = await Editor.Message.request('asset-db', 'query-url', filePath).catch(() => null);
                            if (url && Editor.Message.send) Editor.Message.send('asset-db', 'refresh-asset', url);
                        }
                    }
                    const details = [...counts.entries()].map(([search, count]) => ({ search, replace: replacements.get(search)!, count }));
                    modifiedFiles.push({
                        file: path.basename(filePath),
                        relPath,
                        replacementsCount: details.reduce((sum, d) => sum + d.count, 0),
                        details
                    });
                } catch (e: any) {
                    failedFiles.push({ relPath, error: e?.message || String(e) });
                }
            }

            const ok = failedFiles.length === 0;
            return {
                success: ok,
                ...(ok ? {} : { error: `${failedFiles.length} file(s) could not be read or written; see data.failedFiles.` }),
                message: `${dryRun ? '[DryRun] Would repair' : 'Repaired'} references in ${modifiedFiles.length} file(s) (${filesToScan.length} scanned)`,
                data: {
                    dryRun,
                    totalFilesScanned: filesToScan.length,
                    filesModifiedCount: modifiedFiles.length,
                    modifiedFiles,
                    failedFiles
                }
            };
        } catch (error: any) {
            return {
                success: false,
                error: `Repair broken references failed: ${error?.message || error}`
            };
        }
    }
}
