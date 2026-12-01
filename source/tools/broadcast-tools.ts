import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';

export interface BroadcastLogEntry {
    channel: string;
    timestamp: string;
    data: any;
}

export class BroadcastTools implements ToolExecutor {
    private static instance: BroadcastTools | null = null;
    private subscriptions: Set<string> = new Set([
        'scene:saved',
        'asset-db:assets-created',
        'asset-db:assets-deleted',
        'asset-db:assets-moved',
        'compiler:state-changed',
        'builder:state-changed',
        'selection:selected'
    ]);
    private history: BroadcastLogEntry[] = [];
    private readonly MAX_HISTORY = 300;

    constructor() {
        BroadcastTools.instance = this;
    }

    public static getInstance(): BroadcastTools | null {
        return BroadcastTools.instance;
    }

    public recordEvent(channel: string, data: any): void {
        if (!this.subscriptions.has(channel) && !this.subscriptions.has('*')) return;
        this.history.push({
            channel,
            timestamp: new Date().toISOString(),
            data
        });
        if (this.history.length > this.MAX_HISTORY) {
            this.history.shift();
        }
    }

    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Live Editor IPC broadcast monitor for Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || 'history').toLowerCase();
        switch (action) {
            case 'subscribe': {
                const ch = String(args?.channel || '').trim();
                if (!ch) return { success: false, error: 'channel is required' };
                this.subscriptions.add(ch);
                return { success: true, data: { subscriptions: Array.from(this.subscriptions) } };
            }
            case 'emit': {
                const ch = String(args?.channel || '').trim();
                if (!ch) return { success: false, error: 'channel is required' };
                this.recordEvent(ch, args?.data);
                if (typeof Editor !== 'undefined' && Editor.Ipc && typeof Editor.Ipc.sendToAll === 'function') {
                    Editor.Ipc.sendToAll(ch, args?.data);
                }
                return { success: true, data: { emitted: ch } };
            }
            case 'history': {
                const ch = args?.channel ? String(args.channel) : '';
                const limit = typeof args?.limit === 'number' ? args.limit : 50;
                const items = ch ? this.history.filter(h => h.channel === ch) : this.history;
                return { success: true, data: { count: items.length, events: items.slice(-limit) } };
            }
            case 'listeners': {
                return { success: true, data: { subscriptions: Array.from(this.subscriptions) } };
            }
            case 'clear': {
                this.history = [];
                return { success: true, message: 'Broadcast history cleared' };
            }
            default:
                return { success: false, error: `Unknown broadcast_manage action: ${action}` };
        }
    }
}
