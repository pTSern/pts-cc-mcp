import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';

export class PreferencesTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Creator 2.4.x Editor.Profile global/project/local preferences manager', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    private resolveProfileUrl(category?: string): string {
        const c = String(category || 'global').toLowerCase();
        if (c.includes('://')) return c;
        if (c === 'project') return 'project://project.json';
        if (c === 'local') return 'local://local.json';
        return 'global://settings.json';
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'get').toLowerCase();
        try {
            if (action === 'open_panel') {
                const tab = args?.category === 'project' ? 'project-settings:open' : 'preferences:open';
                Editor?.Ipc?.sendToMain(tab);
                return { success: true, message: `Opened ${tab}` };
            }

            const profileUrl = this.resolveProfileUrl(args?.category);
            const profile = Editor?.Profile?.load(profileUrl);
            if (!profile) {
                return { success: false, error: `Failed to load profile: ${profileUrl}` };
            }

            switch (action) {
                case 'get':
                case 'get_config': {
                    const key = args?.path || args?.key;
                    const value = key ? profile.get(key) : profile.getSelfData();
                    return { success: true, data: { profileUrl, key: key || '*', value } };
                }
                case 'set':
                case 'set_config': {
                    const key = args?.path || args?.key;
                    if (!key) return { success: false, error: 'path/key is required' };
                    profile.set(key, args?.value);
                    profile.save();
                    return { success: true, data: { profileUrl, key, value: args?.value } };
                }
                case 'reset_config': {
                    const key = args?.path || args?.key;
                    if (key) profile.remove(key);
                    else profile.clear();
                    profile.save();
                    return { success: true, data: { profileUrl, reset: key || 'all' } };
                }
                case 'get_all':
                case 'backup':
                case 'export': {
                    return { success: true, data: { profileUrl, data: profile.getSelfData() } };
                }
                default:
                    return { success: false, error: `Unknown preferences_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }
}
