import * as fs from 'fs';
import * as path from 'path';
import { ToolDefinition, ToolExecutor, ToolResponse } from '../types';
import { AssetResolver } from '../utils/asset-resolver';
import { queryAssetDb } from '../utils/ipc-bridge';

/**
 * Creator 2.4.x AnimationClip (.anim) Editor.
 * Native 2.4 `.anim` JSON uses flat `curveData: { props, comps, paths }` + `events`.
 * Note: Marionette `.animgraph` and FBX take-slicing do not exist in Cocos Creator 2.4.x.
 */
export class AnimationTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            { name: 'manage', description: 'Timeline .anim clip editor for Cocos Creator 2.4.x', inputSchema: { type: 'object', properties: {} } }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = String(args?.action || toolName || '').toLowerCase();

        if (action.startsWith('graph_') || action === 'slice_fbx') {
            return {
                success: false,
                error: `Action '${action}' is Cocos Creator 3.x only (Marionette AnimGraph and FBX take slicing do not exist in Creator 2.4.x). Use clip_* actions with cc.Animation instead.`
            };
        }

        try {
            switch (action) {
                case 'clip_inspect':
                    return this.inspectClip(args);
                case 'clip_create':
                    return await this.createClip(args);
                case 'clip_add_track':
                    return await this.addTrack(args);
                case 'clip_remove_track':
                    return await this.removeTrack(args);
                case 'clip_add_keyframe':
                    return await this.addKeyframe(args);
                case 'clip_remove_keyframe':
                    return await this.removeKeyframe(args);
                case 'clip_add_event':
                    return await this.addEvent(args);
                case 'clip_remove_event':
                    return await this.removeEvent(args);
                case 'clip_apply_preset':
                    return await this.applyPreset(args);
                default:
                    return { success: false, error: `Unknown anim_manage action: ${action}` };
            }
        } catch (err: any) {
            return { success: false, error: err?.message || String(err) };
        }
    }

    private loadClip(animPath: string): { fsPath: string; dbUrl: string; clip: any } {
        if (!animPath) throw new Error('animPath is required');
        const normalized = animPath.endsWith('.anim') ? animPath : `${animPath}.anim`;
        const dbUrl = AssetResolver.toDbUrl(normalized);
        const fsPath = AssetResolver.toFsPath(normalized);
        if (!fs.existsSync(fsPath)) {
            throw new Error(`AnimationClip file not found: ${fsPath}`);
        }
        const clip = JSON.parse(fs.readFileSync(fsPath, 'utf8'));
        if (!clip.curveData) clip.curveData = { props: {} };
        if (!Array.isArray(clip.events)) clip.events = [];
        return { fsPath, dbUrl, clip };
    }

    private async saveClip(fsPath: string, dbUrl: string, clip: any): Promise<void> {
        fs.mkdirSync(path.dirname(fsPath), { recursive: true });
        fs.writeFileSync(fsPath, JSON.stringify(clip, null, 2), 'utf8');
        try {
            if (typeof Editor !== 'undefined' && Editor.assetdb) {
                await queryAssetDb('refresh', dbUrl);
            }
        } catch {}
    }

    private getTrackContainer(clip: any, targetPath?: string, component?: string): Record<string, any> {
        let root = clip.curveData;
        if (targetPath) {
            if (!root.paths) root.paths = {};
            if (!root.paths[targetPath]) root.paths[targetPath] = {};
            root = root.paths[targetPath];
        }
        if (component) {
            if (!root.comps) root.comps = {};
            if (!root.comps[component]) root.comps[component] = {};
            return root.comps[component];
        }
        if (!root.props) root.props = {};
        return root.props;
    }

    private inspectClip(args: any): ToolResponse {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        return {
            success: true,
            data: {
                url: dbUrl,
                fsPath,
                name: clip._name,
                duration: clip._duration,
                sample: clip.sample,
                speed: clip.speed,
                wrapMode: clip.wrapMode,
                curveData: clip.curveData,
                events: clip.events
            }
        };
    }

    private async createClip(args: any): Promise<ToolResponse> {
        const rawPath = args?.animPath || args?.path;
        if (!rawPath) return { success: false, error: 'animPath is required' };
        const normalized = rawPath.endsWith('.anim') ? rawPath : `${rawPath}.anim`;
        const dbUrl = AssetResolver.toDbUrl(normalized);
        const fsPath = AssetResolver.toFsPath(normalized);
        const name = args?.name || path.basename(dbUrl, '.anim');

        const clip: any = {
            __type__: 'cc.AnimationClip',
            _name: name,
            _objFlags: 0,
            _native: '',
            _duration: typeof args?.duration === 'number' ? args.duration : 1.0,
            sample: typeof args?.sample === 'number' ? args.sample : 60,
            speed: typeof args?.speed === 'number' ? args.speed : 1,
            wrapMode: typeof args?.wrapMode === 'number' ? args.wrapMode : 1,
            curveData: {
                props: {}
            },
            events: Array.isArray(args?.events) ? args.events : []
        };

        if (Array.isArray(args?.tracks)) {
            for (const tr of args.tracks) {
                const container = this.getTrackContainer(clip, tr.path, tr.component);
                if (tr.property) {
                    container[tr.property] = Array.isArray(tr.keyframes) ? tr.keyframes : [];
                }
            }
        }

        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { url: dbUrl, fsPath, clip } };
    }

    private async addTrack(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        if (!args?.property) throw new Error('property is required');
        const container = this.getTrackContainer(clip, args?.targetPath || args?.path, args?.component);
        if (!Array.isArray(container[args.property])) {
            container[args.property] = Array.isArray(args?.keyframes) ? args.keyframes : [];
        }
        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { url: dbUrl, property: args.property, keyframes: container[args.property] } };
    }

    private async removeTrack(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        if (!args?.property) throw new Error('property is required');
        const container = this.getTrackContainer(clip, args?.targetPath || args?.path, args?.component);
        const existed = args.property in container;
        delete container[args.property];
        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { removed: existed, property: args.property } };
    }

    private async addKeyframe(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        if (!args?.property) throw new Error('property is required');
        const time = Number(args?.time ?? args?.frame ?? 0);
        const value = args?.value;
        if (value === undefined) throw new Error('value is required');

        const container = this.getTrackContainer(clip, args?.targetPath || args?.path, args?.component);
        if (!Array.isArray(container[args.property])) container[args.property] = [];
        const track: any[] = container[args.property];

        const kf: any = { frame: time, value };
        if (args?.curve !== undefined) kf.curve = args.curve;

        const existingIdx = track.findIndex(k => Math.abs(Number(k.frame) - time) < 1e-6);
        if (existingIdx >= 0) track[existingIdx] = kf;
        else track.push(kf);

        track.sort((a, b) => Number(a.frame) - Number(b.frame));
        if (time > Number(clip._duration || 0)) clip._duration = time;

        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { url: dbUrl, property: args.property, keyframeCount: track.length } };
    }

    private async removeKeyframe(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        if (!args?.property) throw new Error('property is required');
        const time = Number(args?.time ?? args?.frame ?? 0);
        const container = this.getTrackContainer(clip, args?.targetPath || args?.path, args?.component);
        const track: any[] = Array.isArray(container[args.property]) ? container[args.property] : [];
        const before = track.length;
        container[args.property] = track.filter(k => Math.abs(Number(k.frame) - time) >= 1e-6);
        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { removedCount: before - container[args.property].length } };
    }

    private async addEvent(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        const time = Number(args?.time ?? args?.frame ?? 0);
        const func = String(args?.func || args?.functionName || '');
        if (!func) throw new Error('func (event function name) is required');
        clip.events.push({ frame: time, func, params: Array.isArray(args?.params) ? args.params : [] });
        clip.events.sort((a: any, b: any) => Number(a.frame) - Number(b.frame));
        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { eventCount: clip.events.length } };
    }

    private async removeEvent(args: any): Promise<ToolResponse> {
        const { fsPath, dbUrl, clip } = this.loadClip(args?.animPath);
        const time = args?.time ?? args?.frame;
        const func = args?.func || args?.functionName;
        const before = clip.events.length;
        clip.events = clip.events.filter((e: any) => {
            const matchFunc = !func || e.func === func;
            const matchTime = time === undefined || Math.abs(Number(e.frame) - Number(time)) < 1e-6;
            return !(matchFunc && matchTime);
        });
        await this.saveClip(fsPath, dbUrl, clip);
        return { success: true, data: { removedCount: before - clip.events.length } };
    }

    private async applyPreset(args: any): Promise<ToolResponse> {
        const preset = String(args?.preset || 'fade_in').toLowerCase();
        const dur = typeof args?.duration === 'number' ? args.duration : 0.35;
        let tracks: any[] = [];

        if (preset === 'fade_in') {
            tracks = [{ property: 'opacity', keyframes: [{ frame: 0, value: 0 }, { frame: dur, value: 255, curve: 'quadOut' }] }];
        } else if (preset === 'fade_out') {
            tracks = [{ property: 'opacity', keyframes: [{ frame: 0, value: 255 }, { frame: dur, value: 0, curve: 'quadIn' }] }];
        } else if (preset === 'bounce_pop') {
            tracks = [{
                property: 'scale',
                keyframes: [
                    { frame: 0, value: { x: 0.6, y: 0.6 } },
                    { frame: dur * 0.6, value: { x: 1.1, y: 1.1 }, curve: 'quadOut' },
                    { frame: dur, value: { x: 1, y: 1 }, curve: 'quadInOut' }
                ]
            }];
        } else if (preset === 'pulse') {
            tracks = [{
                property: 'scale',
                keyframes: [
                    { frame: 0, value: { x: 1, y: 1 } },
                    { frame: dur * 0.5, value: { x: 1.08, y: 1.08 }, curve: 'sineInOut' },
                    { frame: dur, value: { x: 1, y: 1 }, curve: 'sineInOut' }
                ]
            }];
        } else {
            throw new Error(`Unknown preset '${preset}'. Supported: fade_in, fade_out, bounce_pop, pulse`);
        }

        return await this.createClip({ ...args, duration: dur, tracks });
    }
}
