import { ToolDefinition, ToolResponse, ToolExecutor } from '../types';
import * as fs from 'fs';
import * as path from 'path';

declare const Editor: any;

/**
 * cc.AnimationClip.WrapMode values of engine 3.8.8
 * (cocos/animation/types.ts `WrapMode`, built from cocos/core/geometry/curve.ts `WrapModeMask`:
 * Normal = 1, Loop = 2, ShouldWrap = 4, PingPong = 16|2|4, Reverse = 32|4).
 */
const WRAP_MODE_BY_NAME: Record<string, number> = {
    Default: 0,
    Normal: 1,
    Loop: 2,
    PingPong: 22,
    Reverse: 36,
    LoopReverse: 38,
    PingPongReverse: 54
};

const WRAP_MODE_HELP = '"Normal" (1), "Loop" (2), "PingPong" (22), "Reverse" (36), "LoopReverse" (38), "PingPongReverse" (54), "Default" (0)';

/** Accepts an engine wrap mode number or its name (case-insensitive). Unknown values are an error. */
function resolveWrapMode(input: unknown, fallback: number): { value: number; name: string } | { error: string } {
    const names = Object.keys(WRAP_MODE_BY_NAME);
    const nameOf = (value: number): string | undefined => names.find(n => WRAP_MODE_BY_NAME[n] === value);
    if (input === undefined || input === null || input === '') {
        return { value: fallback, name: nameOf(fallback) || String(fallback) };
    }
    if (typeof input === 'string' && input.trim() !== '' && Number.isNaN(Number(input))) {
        const wanted = input.trim().toLowerCase();
        const name = names.find(n => n.toLowerCase() === wanted);
        if (name) return { value: WRAP_MODE_BY_NAME[name], name };
        return { error: `Unknown wrapMode "${input}". Valid wrap modes: ${WRAP_MODE_HELP}.` };
    }
    const num = Number(input);
    const name = nameOf(num);
    if (name) return { value: num, name };
    return { error: `Unknown wrapMode ${JSON.stringify(input)}. Valid wrap modes: ${WRAP_MODE_HELP}.` };
}

/** Node-level properties animated by a 3-component cc.animation.VectorTrack (no component step in the track path). */
const NODE_VECTOR_PROPERTIES = ['position', 'scale', 'eulerAngles'];

const TRACK_PROPERTIES = [...NODE_VECTOR_PROPERTIES, 'opacity', 'color'];

interface TrackTarget {
    /** Last property step of the track path ("position", "opacity", ...). */
    property: string;
    /** Child path relative to the animation root; "" is the root node itself. */
    nodePath: string;
    /** Component class of a cc.animation.ComponentPath step ("cc.UIOpacity"); "" for node-level tracks. */
    component: string;
}

export interface KeyframeDefinition {
    time: number;
    value: number | number[];
    interpolationMode?: number | 'LINEAR' | 'CONSTANT' | 'CUBIC';
    tangentWeightMode?: number;
    rightTangent?: number;
    leftTangent?: number;
}

export interface TrackDefinition {
    property: 'position' | 'scale' | 'eulerAngles' | 'color' | 'opacity' | string;
    nodePath?: string;
    nComponents?: number;
    keyframes?: KeyframeDefinition[];
}

export interface AnimationEventDefinition {
    frame: number;
    func: string;
    params?: any[];
}

export interface FbxSliceDefinition {
    name: string;
    /** Start time in seconds within the source take. */
    from: number;
    /** End time in seconds within the source take. */
    to: number;
    wrapMode?: number | string;
    speed?: number;
    /** Sample rate of the sliced clip (stored as the split's `fps`). */
    sample?: number;
}

export class AnimationTools implements ToolExecutor {
    getTools(): ToolDefinition[] {
        return [
            {
                name: 'animation_editor',
                description: 'TIMELINE ANIMATION & KEYFRAME TRACK EDITOR: Direct authoring of Cocos Creator .anim (cc.AnimationClip) files and FBX multi-take animation slicing. Supports track manipulation (position, rotation, scale), keyframe CRUD with curve easing (Linear, Constant, Cubic Bezier), animation events, preset generation (fade, bounce, shake, button press), and FBX animation take splitting.',
                inputSchema: {
                    type: 'object',
                    properties: {
                        action: {
                            type: 'string',
                            enum: [
                                'clip_inspect',
                                'clip_create',
                                'clip_add_track',
                                'clip_remove_track',
                                'clip_add_keyframe',
                                'clip_remove_keyframe',
                                'clip_add_event',
                                'clip_remove_event',
                                'clip_apply_preset',
                                'slice_fbx'
                            ],
                            description: 'Action opcode for timeline animation manipulation or FBX slicing'
                        },
                        animPath: {
                            type: 'string',
                            description: 'Path to target .anim asset (e.g. "db://assets/anims/hero_walk.anim" or relative to project). clip_create (and clip_apply_preset on a missing clip) requires a db:// URL ending in ".anim" inside the project.'
                        },
                        overwrite: {
                            type: 'boolean',
                            default: false,
                            description: 'clip_create: replace an existing clip with an empty one. Without it clip_create fails when the clip already exists.'
                        },
                        name: {
                            type: 'string',
                            description: 'Animation clip name'
                        },
                        duration: {
                            type: 'number',
                            description: 'Animation duration in seconds (defaults to 1.0)'
                        },
                        sample: {
                            type: 'number',
                            description: 'Sample rate per second (defaults to 60)'
                        },
                        speed: {
                            type: 'number',
                            description: 'Playback speed factor (defaults to 1.0)'
                        },
                        wrapMode: {
                            description: `Wrap mode as engine name or number: ${WRAP_MODE_HELP}. Defaults to "Normal" (1). Unknown values are rejected.`
                        },
                        property: {
                            type: 'string',
                            enum: ['position', 'scale', 'eulerAngles', 'color', 'opacity'],
                            description: 'Target property track name. position/scale/eulerAngles animate the node; "opacity" animates cc.UIOpacity.opacity (0-255); "color" animates the color (RGBA 0-255) of the renderer given in "component".'
                        },
                        component: {
                            type: 'string',
                            description: 'Component class that owns the property. Required for property "color" (e.g. "cc.Sprite", "cc.Label"); defaults to "cc.UIOpacity" for "opacity". The node must have that component or the track animates nothing. Alias: componentType.'
                        },
                        nodePath: {
                            type: 'string',
                            description: 'Path of the target child node relative to the animation root (e.g. "body/arm"). "" or "/" targets the root node. Optional for add actions (defaults to root); clip_remove_keyframe requires it unless allNodes is true.'
                        },
                        allNodes: {
                            type: 'boolean',
                            default: false,
                            description: 'clip_remove_keyframe: remove the keyframe from the matching property track of every node instead of a single nodePath.'
                        },
                        time: {
                            type: 'number',
                            description: 'Keyframe timestamp in seconds'
                        },
                        value: {
                            description: 'Keyframe value: array for vectors (e.g. [0, 10, 0]) or scalar number'
                        },
                        interpolationMode: {
                            type: 'string',
                            enum: ['LINEAR', 'CONSTANT', 'CUBIC'],
                            description: 'Keyframe interpolation curve mode (defaults to LINEAR)'
                        },
                        frame: {
                            type: 'number',
                            description: 'Animation event frame timestamp in seconds. clip_remove_event: when both frame and func are given, only events matching both are removed.'
                        },
                        func: {
                            type: 'string',
                            description: 'Trigger function name for animation event. clip_remove_event: when both frame and func are given, only events matching both are removed.'
                        },
                        params: {
                            type: 'array',
                            description: 'Optional arguments array passed to trigger function'
                        },
                        presetName: {
                            type: 'string',
                            enum: ['fade_in', 'fade_out', 'bounce_pop', 'shake', 'button_press', 'pulse', 'spin'],
                            description: 'Pre-designed motion preset to apply'
                        },
                        // FBX Slicing properties
                        fbxMetaPath: {
                            type: 'string',
                            description: 'slice_fbx: db:// URL or UUID of the imported FBX / glTF model (e.g. "db://assets/fbx/Character.fbx"; a trailing ".meta" is ignored). Alias: fbxPath.'
                        },
                        animations: {
                            type: 'array',
                            description: 'slice_fbx: clips to cut out of one source take: [{ name, from, to, wrapMode, speed, sample }]. Written to the importer setting userData.animationImportSettings[take].splits, then the model is reimported. Alias: takes.',
                            items: {
                                type: 'object',
                                properties: {
                                    name: { type: 'string', description: 'Clip name (e.g. "Idle", "Attack", "Run"); the sub-asset is named "<name>.animation"' },
                                    from: { type: 'number', description: 'Start time in seconds within the source take' },
                                    to: { type: 'number', description: 'End time in seconds within the source take' },
                                    wrapMode: { description: 'Wrap mode name or number: "Normal" (1), "Loop" (2), "PingPong" (22), "Reverse" (36). Defaults to "Loop" (2).' },
                                    speed: { type: 'number', default: 1 },
                                    sample: { type: 'number', description: 'Sample rate of the clip (defaults to the fps of the source take)' }
                                },
                                required: ['name', 'from', 'to']
                            }
                        },
                        sourceTake: {
                            description: 'slice_fbx: name or index of the source take inside the model (an entry of userData.animationImportSettings, e.g. "Take 001"). Optional when the model has exactly one take.'
                        },
                        replace: {
                            type: 'boolean',
                            default: false,
                            description: 'slice_fbx: false (default) adds / updates the given clips and keeps the other clips of the take; true makes the given list the complete list, which deletes the other clip sub-assets of that take.'
                        },
                        timeoutMs: {
                            type: 'number',
                            default: 30000,
                            description: 'slice_fbx: how long to wait for the reimport to produce the clip sub-assets before reporting failure.'
                        }
                    },
                    required: ['action']
                }
            }
        ];
    }

    async execute(toolName: string, args: any): Promise<ToolResponse> {
        const action = args?.action;
        switch (action) {
            case 'clip_inspect':
                return await this.inspectClip(args?.animPath);
            case 'clip_create':
                return await this.createClip(args?.animPath, args);
            case 'clip_add_track':
                return await this.addTrack(args?.animPath, args);
            case 'clip_remove_track':
                return await this.removeTrack(args?.animPath, args);
            case 'clip_add_keyframe':
                return await this.addKeyframe(args?.animPath, args);
            case 'clip_remove_keyframe':
                return await this.removeKeyframe(args?.animPath, args);
            case 'clip_add_event':
                return await this.addEvent(args?.animPath, args);
            case 'clip_remove_event':
                return await this.removeEvent(args?.animPath, args);
            case 'clip_apply_preset':
                return await this.applyPreset(args?.animPath, args?.presetName || args?.preset, args);
            case 'slice_fbx':
                return await this.sliceFbx(args?.fbxMetaPath || args?.fbxPath || args?.animPath, args?.animations || args?.takes, args);
            default:
                return {
                    success: false,
                    error: `Unknown action: "${action}". Valid actions: ["clip_inspect", "clip_create", "clip_add_track", "clip_remove_track", "clip_add_keyframe", "clip_remove_keyframe", "clip_add_event", "clip_remove_event", "clip_apply_preset", "slice_fbx"]`
                };
        }
    }

    public async resolveFsPath(assetPath: string): Promise<string | null> {
        if (!assetPath) return null;

        // Try Editor asset-db query
        if (typeof Editor !== 'undefined' && Editor.Message) {
            try {
                const info = await Editor.Message.request('asset-db', 'query-asset-info', assetPath);
                if (info && info.file && fs.existsSync(info.file)) {
                    return info.file;
                }
            } catch (err: any) {
                // Not fatal: the path is resolved on disk below, and callers report "file not found" when that fails too.
                console.warn(`[AnimationTools] asset-db lookup of "${assetPath}" failed, resolving on disk instead:`, err?.message || err);
            }
        }

        // Direct filesystem path
        if (path.isAbsolute(assetPath) && fs.existsSync(assetPath)) {
            return assetPath;
        }

        // Relative to project root
        const projectRoot = (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path)
            ? Editor.Project.path
            : process.cwd();

        let cleanPath = assetPath.replace(/^db:\/\/assets\//, 'assets/');
        const candidate = path.resolve(projectRoot, cleanPath);
        if (fs.existsSync(candidate)) {
            return candidate;
        }

        // Also check if directory exists for creating new file
        const candidateDir = path.dirname(candidate);
        if (fs.existsSync(candidateDir)) {
            return candidate;
        }

        return candidate;
    }

    private hasEditor(): boolean {
        return typeof Editor !== 'undefined' && !!Editor.Message && typeof Editor.Message.request === 'function';
    }

    private getProjectRoot(): string {
        return (typeof Editor !== 'undefined' && Editor.Project && Editor.Project.path)
            ? Editor.Project.path
            : process.cwd();
    }

    /**
     * Target of clip_create: only a db:// URL ending in ".anim" whose file lies inside the mounted
     * database and inside the project. Relative paths, absolute paths and ".." are rejected.
     */
    private async resolveNewClipTarget(animPath: unknown): Promise<{ url: string; filePath: string } | { error: string }> {
        if (typeof animPath !== 'string' || !animPath.trim()) {
            return { error: 'animPath is required, e.g. "db://assets/anims/fade.anim"' };
        }
        const url = animPath.trim();
        const match = /^db:\/\/([^/\\]+)\/(.+)$/.exec(url);
        if (!match) {
            return { error: `A new clip needs a db:// URL such as "db://assets/anims/fade.anim"; got "${animPath}"` };
        }
        const dbName = match[1];
        const segments = match[2].split('/');
        if (segments.some(seg => seg === '' || seg === '.' || seg === '..')) {
            return { error: `animPath must not contain empty, "." or ".." segments: "${animPath}"` };
        }
        if (segments.some(seg => /[\\<>:"|?*]/.test(seg))) {
            return { error: `animPath contains characters that are not valid in a file name (\\ < > : " | ? *): "${animPath}"` };
        }
        const fileName = segments[segments.length - 1];
        if (!fileName.endsWith('.anim') || fileName === '.anim') {
            return { error: `animPath must name a file ending in ".anim": "${animPath}"` };
        }

        const projectRoot = this.getProjectRoot();
        let dbRoot = '';
        let filePath = '';
        if (this.hasEditor()) {
            try {
                // asset-db `query-path` maps db://<name> to the database folder and any db:// URL
                // (existing or not) to its file path; it returns '' when the database is not mounted.
                dbRoot = await Editor.Message.request('asset-db', 'query-path', `db://${dbName}`);
                filePath = await Editor.Message.request('asset-db', 'query-path', url);
            } catch (err: any) {
                return { error: `asset-db could not resolve "${url}": ${err?.message || err}` };
            }
            if (!dbRoot || !filePath) {
                return { error: `Asset database "db://${dbName}" is not mounted, cannot create "${url}"` };
            }
        } else {
            if (dbName !== 'assets') {
                return { error: `Without the editor only db://assets/... can be resolved; got "${url}"` };
            }
            dbRoot = path.join(projectRoot, 'assets');
            filePath = path.join(dbRoot, ...segments);
        }

        const isInside = (root: string, target: string): boolean => {
            const rel = path.relative(path.resolve(root), path.resolve(target));
            return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
        };
        if (!isInside(dbRoot, filePath)) {
            return { error: `"${url}" resolves outside of its asset database folder` };
        }
        if (!isInside(projectRoot, filePath)) {
            return { error: `"${url}" resolves outside of the project (${projectRoot}); clips can only be created inside the project` };
        }
        return { url, filePath: path.resolve(filePath) };
    }

    /** Parses a .anim file in the array format written by Creator 3.8 ([0] is the cc.AnimationClip). */
    private readClipFile(filePath: string): any[] {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (!Array.isArray(data) || data.length === 0 || !data[0] || data[0].__type__ !== 'cc.AnimationClip') {
            throw new Error(`${path.basename(filePath)} is not a cc.AnimationClip in the Creator 3.8 array format (legacy "curveDatas" clips are not supported)`);
        }
        return data;
    }

    /** Writes the clip and reads it back, so results describe what is really on disk. */
    private writeClipFile(filePath: string, data: any[]): any[] {
        fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
        // Tell the asset database, or the editor keeps playing the copy it imported before this edit.
        // Not awaited: the file is the result; the reimport follows on its own.
        try {
            if (typeof Editor !== 'undefined' && Editor?.Message?.request) {
                Promise.resolve(Editor.Message.request('asset-db', 'query-url', filePath))
                    .then((url: any) => (typeof url === 'string' && url ? Editor.Message.request('asset-db', 'refresh-asset', url) : undefined))
                    .catch(() => undefined);
            }
        } catch {
            // no editor: nothing to refresh
        }
        return this.readClipFile(filePath);
    }

    /**
     * "" is the animation root node. Real clips name the root by having no cc.animation.HierarchyPath
     * step at all; child nodes use a relative path without a leading slash ("body/arm").
     */
    private normalizeNodePath(raw: unknown): string {
        if (typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        if (trimmed === '(root)') return '';
        return trimmed.split('/').filter(seg => seg.length > 0).join('/');
    }

    private describeTarget(target: TrackTarget): string {
        const node = target.nodePath || '(root)';
        return target.component ? `${node} > ${target.component}.${target.property}` : `${node} > ${target.property}`;
    }

    /** VectorTrack / ColorTrack keep four channels in `_channels`; single-channel tracks (RealTrack, ...) use `_channel`. */
    private trackChannelRefs(trackObj: any): any[] {
        if (Array.isArray(trackObj?._channels)) return trackObj._channels;
        if (trackObj?._channel && typeof trackObj._channel.__id__ === 'number') return [trackObj._channel];
        return [];
    }

    /** Reads the cc.animation.TrackPath of a track: hierarchy step(s), optional component step, property step. */
    private describeTrack(data: any[], trackObj: any): TrackTarget | null {
        const pathId = trackObj?._binding?.path?.__id__;
        if (typeof pathId !== 'number') return null;
        const pathObj = data[pathId];
        if (!pathObj || !Array.isArray(pathObj._paths)) return null;

        const nodeSegments: string[] = [];
        let component = '';
        let property = '';
        for (const step of pathObj._paths) {
            if (typeof step === 'string') {
                property = step;
                continue;
            }
            if (!step || typeof step !== 'object') continue;
            const stepObj = typeof step.__id__ === 'number' ? data[step.__id__] : step;
            if (stepObj?.__type__ === 'cc.animation.HierarchyPath') {
                if (typeof stepObj.path === 'string' && stepObj.path) nodeSegments.push(stepObj.path);
            } else if (stepObj?.__type__ === 'cc.animation.ComponentPath') {
                component = typeof stepObj.component === 'string' ? stepObj.component : '';
            }
        }
        if (!property) return null;
        return { property, nodePath: this.normalizeNodePath(nodeSegments.join('/')), component };
    }

    /**
     * Tracks of the clip matching a target. `nodePath` / `component` set to null match any node / any component.
     */
    private findTracks(
        data: any[],
        wanted: { property: string; nodePath: string | null; component: string | null }
    ): Array<{ ref: any; track: any; target: TrackTarget }> {
        const out: Array<{ ref: any; track: any; target: TrackTarget }> = [];
        const refs: any[] = Array.isArray(data[0]?._tracks) ? data[0]._tracks : [];
        for (const ref of refs) {
            const track = ref && typeof ref.__id__ === 'number' ? data[ref.__id__] : null;
            if (!track) continue;
            const target = this.describeTrack(data, track);
            if (!target || target.property !== wanted.property) continue;
            if (wanted.nodePath !== null && target.nodePath !== wanted.nodePath) continue;
            if (wanted.component !== null && target.component !== wanted.component) continue;
            out.push({ ref, track, target });
        }
        return out;
    }

    /**
     * How a property is animated in a real 3.8.8 clip:
     *  - position / scale / eulerAngles: cc.animation.VectorTrack, path [HierarchyPath?, "<prop>"]
     *  - opacity: cc.animation.RealTrack, path [HierarchyPath?, ComponentPath("cc.UIOpacity"), "opacity"]
     *  - color:   cc.animation.ColorTrack, path [HierarchyPath?, ComponentPath("<renderer>"), "color"]
     */
    private resolveTrackSpec(property: string, rawComponent: unknown): { kind: 'vector' | 'real' | 'color'; component: string } | { error: string } {
        const component = typeof rawComponent === 'string' ? rawComponent.trim() : '';
        if (NODE_VECTOR_PROPERTIES.includes(property)) {
            if (component) {
                return { error: `"${property}" is a property of the node itself; do not pass component "${component}" for it` };
            }
            return { kind: 'vector', component: '' };
        }
        if (property === 'opacity') {
            return { kind: 'real', component: component || 'cc.UIOpacity' };
        }
        if (property === 'color') {
            if (!component) {
                return { error: 'property "color" needs "component": the renderer class on the target node that owns the color (e.g. "cc.Sprite", "cc.Label"). A color track without a component step animates nothing, so none was written.' };
            }
            return { kind: 'color', component };
        }
        return { error: `Unsupported property "${property}". Supported: ${TRACK_PROPERTIES.join(', ')}` };
    }

    /** Component filter for remove actions: explicit class, "" for node properties, otherwise any component. */
    private componentFilter(property: string, rawComponent: unknown): string | null {
        const component = typeof rawComponent === 'string' ? rawComponent.trim() : '';
        if (component) return component;
        return NODE_VECTOR_PROPERTIES.includes(property) ? '' : null;
    }

    /**
     * Inspect an existing .anim asset and parse its tracks, curves, and events
     */
    public async inspectClip(animPath: string): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        try {
            const rawContent = fs.readFileSync(filePath, 'utf-8');
            const data: any[] = JSON.parse(rawContent);
            if (!Array.isArray(data) || data.length === 0) {
                return { success: false, error: 'Invalid AnimationClip format: expected array' };
            }

            const clipHeader = data[0];
            const tracksSummary: any[] = [];

            if (Array.isArray(clipHeader._tracks)) {
                for (const trackRef of clipHeader._tracks) {
                    const trackObj = data[trackRef.__id__];
                    if (!trackObj) continue;

                    // Resolve TrackPath (hierarchy step, component step, property step)
                    const target = this.describeTrack(data, trackObj);

                    // Extract channels and keyframes
                    const channelSummaries: any[] = [];
                    const channelRefs = this.trackChannelRefs(trackObj);
                    for (let chIdx = 0; chIdx < channelRefs.length; chIdx++) {
                        const chRef = channelRefs[chIdx];
                        const chObj = data[chRef.__id__];
                        if (chObj?._curve?.__id__ !== undefined) {
                            const curveObj = data[chObj._curve.__id__];
                            if (curveObj) {
                                const times = curveObj._times || [];
                                const values = (curveObj._values || []).map((v: any) => (v && typeof v === 'object' && 'value' in v) ? v.value : v);
                                channelSummaries.push({
                                    channelIndex: chIdx,
                                    keyframeCount: times.length,
                                    times,
                                    values
                                });
                            }
                        }
                    }

                    tracksSummary.push({
                        type: trackObj.__type__,
                        property: target?.property || '',
                        nodePath: target?.nodePath || '(root)',
                        component: target?.component || null,
                        nComponents: trackObj._nComponents,
                        channels: channelSummaries
                    });
                }
            }

            const wrapModeName = Object.keys(WRAP_MODE_BY_NAME).find(n => WRAP_MODE_BY_NAME[n] === clipHeader.wrapMode);

            return {
                success: true,
                message: `Inspected AnimationClip: ${clipHeader._name || path.basename(filePath)}`,
                data: {
                    name: clipHeader._name,
                    duration: clipHeader._duration,
                    sample: clipHeader.sample,
                    speed: clipHeader.speed,
                    wrapMode: clipHeader.wrapMode,
                    wrapModeName: wrapModeName || null,
                    trackCount: tracksSummary.length,
                    tracks: tracksSummary,
                    events: clipHeader._events || []
                }
            };
        } catch (err: any) {
            return { success: false, error: `Failed to inspect clip: ${err.message}` };
        }
    }

    /**
     * Create a new empty .anim AnimationClip asset
     */
    public async createClip(animPath: string, options: any): Promise<ToolResponse> {
        const target = await this.resolveNewClipTarget(animPath);
        if ('error' in target) {
            return { success: false, error: target.error };
        }
        const { url, filePath } = target;

        const wrap = resolveWrapMode(options?.wrapMode, WRAP_MODE_BY_NAME.Normal);
        if ('error' in wrap) {
            return { success: false, error: wrap.error };
        }
        const wrapMode = wrap.value;

        const clipName = options?.name || path.basename(filePath, '.anim');
        const duration = options?.duration !== undefined ? Number(options.duration) : 1.0;
        const sample = options?.sample !== undefined ? Number(options.sample) : 60;
        const speed = options?.speed !== undefined ? Number(options.speed) : 1.0;
        if (!Number.isFinite(duration) || duration < 0) {
            return { success: false, error: `duration must be a number >= 0, got ${JSON.stringify(options?.duration)}` };
        }
        if (!Number.isFinite(sample) || sample <= 0) {
            return { success: false, error: `sample must be a number > 0, got ${JSON.stringify(options?.sample)}` };
        }
        if (!Number.isFinite(speed)) {
            return { success: false, error: `speed must be a number, got ${JSON.stringify(options?.speed)}` };
        }

        const existed = fs.existsSync(filePath);
        if (existed && !fs.statSync(filePath).isFile()) {
            return { success: false, error: `${url} exists and is not a file` };
        }
        if (existed && options?.overwrite !== true) {
            return {
                success: false,
                error: `AnimationClip already exists: ${url}. Nothing was changed. Pass overwrite: true to replace it with an empty clip (its tracks, keyframes and events are lost), or edit it with clip_add_track / clip_add_keyframe.`
            };
        }

        const clipData: any[] = [
            {
                __type__: 'cc.AnimationClip',
                _name: clipName,
                _objFlags: 0,
                __editorExtras__: {
                    embeddedPlayerGroups: []
                },
                _native: '',
                sample: sample,
                speed: speed,
                wrapMode: wrapMode,
                enableTrsBlending: false,
                _duration: duration,
                _hash: 500763545,
                _tracks: [],
                _exoticAnimation: null,
                _events: [],
                _embeddedPlayers: [],
                _additiveSettings: {
                    __id__: 1
                },
                _auxiliaryCurveEntries: []
            },
            {
                __type__: 'cc.AnimationClipAdditiveSettings',
                enabled: false,
                refClip: null
            }
        ];

        try {
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const written = this.writeClipFile(filePath, clipData);

            // The .meta is left to asset-db. A hand-written meta with an importer version below 2.0.0 makes the
            // animation-clip importer run its legacy migration, which rebuilds `_tracks` from the (absent)
            // legacy curve data and so empties a clip that already has tracks.
            let assetUuid = '';
            let warning: string | undefined;
            if (this.hasEditor()) {
                try {
                    await Editor.Message.request('asset-db', 'refresh-asset', url);
                    const info = await Editor.Message.request('asset-db', 'query-asset-info', url);
                    if (info && info.uuid) {
                        assetUuid = info.uuid;
                    } else {
                        warning = `The file was written, but asset-db does not list ${url} yet; it is imported on the next asset refresh.`;
                    }
                } catch (err: any) {
                    warning = `The file was written, but refreshing it in asset-db failed: ${err?.message || err}`;
                }
            } else {
                warning = 'Editor unavailable: the file was written and is imported when the editor next refreshes assets.';
            }

            const response: ToolResponse = {
                success: true,
                message: `${existed ? 'Replaced' : 'Created'} AnimationClip ${url}`,
                data: {
                    url,
                    path: filePath,
                    uuid: assetUuid || null,
                    overwritten: existed,
                    name: written[0]._name,
                    duration: written[0]._duration,
                    sample: written[0].sample,
                    speed: written[0].speed,
                    wrapMode: written[0].wrapMode,
                    wrapModeName: wrap.name
                }
            };
            if (warning) response.warning = warning;
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to create clip: ${err.message}` };
        }
    }

    /**
     * Add a property track (VectorTrack) to an AnimationClip
     */
    public async addTrack(animPath: string, options: any): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const prop: string = typeof options?.property === 'string' && options.property ? options.property : 'position';
        const nodePath = this.normalizeNodePath(options?.nodePath);
        const spec = this.resolveTrackSpec(prop, options?.component ?? options?.componentType);
        if ('error' in spec) {
            return { success: false, error: spec.error };
        }
        const nComponents = options?.nComponents !== undefined ? Number(options.nComponents) : 3;
        if (spec.kind === 'vector' && ![2, 3, 4].includes(nComponents)) {
            return { success: false, error: `nComponents must be 2, 3 or 4, got ${JSON.stringify(options?.nComponents)}` };
        }
        const target: TrackTarget = { property: prop, nodePath, component: spec.component };

        try {
            const data = this.readClipFile(filePath);
            const clip = data[0];

            if (this.findTracks(data, target).length > 0) {
                return {
                    success: false,
                    error: `Track ${this.describeTarget(target)} already exists in ${path.basename(filePath)}; no second track was added.`
                };
            }

            // Track path: [HierarchyPath (child node)] -> [ComponentPath (component)] -> property
            const trackPaths: any[] = [];
            if (nodePath) {
                trackPaths.push({ __id__: data.length });
                data.push({
                    __type__: 'cc.animation.HierarchyPath',
                    path: nodePath
                });
            }
            if (spec.component) {
                trackPaths.push({ __id__: data.length });
                data.push({
                    __type__: 'cc.animation.ComponentPath',
                    component: spec.component
                });
            }
            trackPaths.push(prop);

            const trackPathId = data.length;
            data.push({
                __type__: 'cc.animation.TrackPath',
                _paths: trackPaths
            });

            const newChannel = (): { __id__: number } => {
                const curveId = data.length;
                data.push({
                    __type__: 'cc.RealCurve',
                    _times: [],
                    _values: [],
                    preExtrapolation: 1,
                    postExtrapolation: 1
                });

                const channelId = data.length;
                data.push({
                    __type__: 'cc.animation.Channel',
                    _curve: { __id__: curveId }
                });
                return { __id__: channelId };
            };

            const binding = {
                __type__: 'cc.animation.TrackBinding',
                path: { __id__: trackPathId },
                proxy: null
            };

            let trackObj: any;
            if (spec.kind === 'real') {
                // Scalar property: one channel
                trackObj = {
                    __type__: 'cc.animation.RealTrack',
                    _binding: binding,
                    _channel: newChannel()
                };
            } else if (spec.kind === 'color') {
                // Channels are R, G, B, A in 0-255
                trackObj = {
                    __type__: 'cc.animation.ColorTrack',
                    _binding: binding,
                    _channels: [newChannel(), newChannel(), newChannel(), newChannel()]
                };
            } else {
                trackObj = {
                    __type__: 'cc.animation.VectorTrack',
                    _binding: binding,
                    _channels: [newChannel(), newChannel(), newChannel(), newChannel()],
                    _nComponents: nComponents
                };
            }

            const trackId = data.length;
            data.push(trackObj);

            // Register track in clip._tracks
            if (!Array.isArray(clip._tracks)) clip._tracks = [];
            clip._tracks.push({ __id__: trackId });

            const written = this.writeClipFile(filePath, data);
            if (this.findTracks(written, target).length !== 1) {
                return { success: false, error: `Track ${this.describeTarget(target)} was written but cannot be found when ${path.basename(filePath)} is read back` };
            }

            const response: ToolResponse = {
                success: true,
                message: `Added ${trackObj.__type__} for ${this.describeTarget(target)} in ${path.basename(filePath)}`,
                data: {
                    property: prop,
                    nodePath: nodePath || '(root)',
                    component: spec.component || null,
                    trackType: trackObj.__type__,
                    trackId
                }
            };
            if (spec.component) {
                response.warning = `The track only animates nodes that have a ${spec.component} component at ${nodePath || 'the animation root'}; the clip file cannot check that.`;
            }
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to add track: ${err.message}` };
        }
    }

    /**
     * Remove a property track from an AnimationClip
     */
    public async removeTrack(animPath: string, options: any): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const prop = options?.property;
        if (typeof prop !== 'string' || !prop) {
            return { success: false, error: 'property is required for clip_remove_track' };
        }
        const nodePath = this.normalizeNodePath(options?.nodePath);
        const component = this.componentFilter(prop, options?.component ?? options?.componentType);

        try {
            const data = this.readClipFile(filePath);
            const clip = data[0];
            if (!Array.isArray(clip._tracks) || clip._tracks.length === 0) {
                return { success: false, error: 'No tracks found in AnimationClip' };
            }

            const matches = this.findTracks(data, { property: prop, nodePath, component });
            if (matches.length === 0) {
                return {
                    success: false,
                    error: `No "${prop}" track on node ${nodePath || '(root)'}${component ? ` (component ${component})` : ''} in ${path.basename(filePath)}; nothing was removed.`
                };
            }

            const removedRefs = new Set<any>(matches.map(m => m.ref));
            const countBefore = clip._tracks.length;
            clip._tracks = clip._tracks.filter((ref: any) => !removedRefs.has(ref));

            const written = this.writeClipFile(filePath, data);
            const removedCount = countBefore - (Array.isArray(written[0]._tracks) ? written[0]._tracks.length : 0);

            return {
                success: true,
                message: `Removed ${removedCount} track(s) matching property "${prop}" in ${path.basename(filePath)}`,
                data: { removedCount, removed: matches.map(m => m.target) }
            };
        } catch (err: any) {
            return { success: false, error: `Failed to remove track: ${err.message}` };
        }
    }

    /**
     * Add a keyframe to a property track at time t
     */
    public async addKeyframe(animPath: string, options: any, trackJustCreated: boolean = false): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const prop: string = typeof options?.property === 'string' && options.property ? options.property : 'position';
        const nodePath = this.normalizeNodePath(options?.nodePath);
        const spec = this.resolveTrackSpec(prop, options?.component ?? options?.componentType);
        if ('error' in spec) {
            return { success: false, error: spec.error };
        }
        const target: TrackTarget = { property: prop, nodePath, component: spec.component };

        const time = Number(options?.time ?? 0);
        if (!Number.isFinite(time) || time < 0) {
            return { success: false, error: `time must be a number of seconds >= 0, got ${JSON.stringify(options?.time)}` };
        }
        const rawValue = options?.value;
        const interpMode = options?.interpolationMode === 'CUBIC' ? 2 : options?.interpolationMode === 'CONSTANT' ? 1 : 0;

        let valuesArr: number[] = [];
        if (Array.isArray(rawValue)) {
            valuesArr = rawValue.map(Number);
        } else if (typeof rawValue === 'number') {
            valuesArr = [rawValue];
        } else if (typeof rawValue === 'object' && rawValue !== null) {
            if (spec.kind === 'color') {
                valuesArr = [Number(rawValue.r ?? 255), Number(rawValue.g ?? 255), Number(rawValue.b ?? 255)];
                if (rawValue.a !== undefined) valuesArr.push(Number(rawValue.a));
            } else {
                valuesArr = [Number(rawValue.x || 0), Number(rawValue.y || 0), Number(rawValue.z || 0)];
            }
        } else {
            return { success: false, error: 'value is required: a number (opacity), an array such as [x, y, z] / [r, g, b, a], or an object { x, y, z } / { r, g, b, a }' };
        }
        if (valuesArr.length === 0 || valuesArr.some(v => !Number.isFinite(v))) {
            return { success: false, error: `value must contain only finite numbers, got ${JSON.stringify(rawValue)}` };
        }

        try {
            const data = this.readClipFile(filePath);
            const clip = data[0];

            // 1. Locate matching track
            const matches = this.findTracks(data, target);

            // 2. If track doesn't exist, create it once, then retry exactly once
            if (matches.length === 0) {
                if (trackJustCreated) {
                    return {
                        success: false,
                        error: `The ${this.describeTarget(target)} track was created in ${path.basename(filePath)} but cannot be found again; no keyframe was written.`
                    };
                }
                const created = await this.addTrack(animPath, {
                    property: prop,
                    nodePath,
                    component: spec.component || undefined,
                    nComponents: options?.nComponents
                });
                if (!created.success) {
                    return {
                        success: false,
                        error: `Cannot add keyframe: creating the missing ${this.describeTarget(target)} track failed: ${created.error}`
                    };
                }
                return await this.addKeyframe(animPath, options, true);
            }

            const targetTrack = matches[0].track;

            // 3. Insert keyframe values into each component channel curve
            const channels = this.trackChannelRefs(targetTrack);
            const usableChannels = targetTrack.__type__ === 'cc.animation.VectorTrack'
                ? Math.min(channels.length, Number(targetTrack._nComponents) || channels.length)
                : channels.length;
            if (valuesArr.length > usableChannels) {
                return {
                    success: false,
                    error: `${this.describeTarget(target)} takes at most ${usableChannels} value(s), got ${valuesArr.length}: ${JSON.stringify(valuesArr)}`
                };
            }

            let writtenChannels = 0;
            for (let i = 0; i < channels.length; i++) {
                if (i >= valuesArr.length) break;
                const chObj = data[channels[i].__id__];
                if (!chObj || chObj._curve?.__id__ === undefined) continue;

                const curve = data[chObj._curve.__id__];
                if (!curve) continue;

                if (!Array.isArray(curve._times)) curve._times = [];
                if (!Array.isArray(curve._values)) curve._values = [];
                writtenChannels++;

                const val = valuesArr[i];
                const keyframeVal = {
                    __type__: 'cc.RealKeyframeValue',
                    interpolationMode: interpMode,
                    tangentWeightMode: 0,
                    value: val,
                    rightTangent: 0,
                    rightTangentWeight: 1,
                    leftTangent: 0,
                    leftTangentWeight: 1,
                    easingMethod: 0,
                    __editorExtras__: {
                        tangentMode: 0
                    }
                };

                // Find insertion index or replace if exact time exists
                const existingIdx = curve._times.findIndex((t: number) => Math.abs(t - time) < 0.0001);
                if (existingIdx !== -1) {
                    curve._values[existingIdx] = keyframeVal;
                } else {
                    let insertIdx = curve._times.findIndex((t: number) => t > time);
                    if (insertIdx === -1) insertIdx = curve._times.length;
                    curve._times.splice(insertIdx, 0, time);
                    curve._values.splice(insertIdx, 0, keyframeVal);
                }
            }

            if (writtenChannels === 0) {
                return {
                    success: false,
                    error: `The ${this.describeTarget(target)} track (${targetTrack.__type__}) has no curve channel to write to; no keyframe was written.`
                };
            }

            // Update clip duration if keyframe extends beyond current duration
            if (time > clip._duration) {
                clip._duration = Math.ceil(time * 100) / 100;
            }

            // Write, then confirm the keyframe from the file as it is on disk
            const written = this.writeClipFile(filePath, data);
            const writtenTrack = this.findTracks(written, target)[0]?.track;
            const firstChannel = writtenTrack ? written[this.trackChannelRefs(writtenTrack)[0]?.__id__] : null;
            const firstCurve = firstChannel ? written[firstChannel._curve?.__id__] : null;
            const keyIndex = Array.isArray(firstCurve?._times)
                ? firstCurve._times.findIndex((t: number) => Math.abs(t - time) < 0.0001)
                : -1;
            if (keyIndex === -1 || firstCurve._values?.[keyIndex]?.value !== valuesArr[0]) {
                return {
                    success: false,
                    error: `Keyframe at ${time}s for ${this.describeTarget(target)} is not present when ${path.basename(filePath)} is read back`
                };
            }

            const response: ToolResponse = {
                success: true,
                message: `Added keyframe at ${time}s for ${this.describeTarget(target)} in ${path.basename(filePath)}`,
                data: {
                    property: prop,
                    nodePath: nodePath || '(root)',
                    component: spec.component || null,
                    trackType: targetTrack.__type__,
                    createdTrack: trackJustCreated,
                    time,
                    values: valuesArr,
                    clipDuration: written[0]._duration
                }
            };
            if (matches.length > 1) {
                response.warning = `${matches.length} tracks target ${this.describeTarget(target)}; the keyframe was written to the first one.`;
            }
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to add keyframe: ${err.message}` };
        }
    }

    /**
     * Remove keyframe at timestamp t from a property track
     */
    public async removeKeyframe(animPath: string, options: any): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const prop = options?.property;
        if (typeof prop !== 'string' || !prop) {
            return { success: false, error: 'property is required for clip_remove_keyframe' };
        }
        if (options?.time === undefined || options?.time === null || !Number.isFinite(Number(options.time))) {
            return { success: false, error: `time (seconds) is required for clip_remove_keyframe, got ${JSON.stringify(options?.time)}` };
        }
        const time = Number(options.time);

        // A missing nodePath used to mean "every node". The caller now has to say which node, or ask for all of them.
        const allNodes = options?.allNodes === true;
        const hasNodePath = typeof options?.nodePath === 'string';
        if (allNodes && hasNodePath) {
            return { success: false, error: 'Pass either nodePath or allNodes: true, not both.' };
        }
        if (!allNodes && !hasNodePath) {
            return {
                success: false,
                error: 'nodePath is required for clip_remove_keyframe: "" (or "/") for the animation root node, or a child path such as "body/arm". Pass allNodes: true to remove the keyframe from this property on every node.'
            };
        }
        const nodePath: string | null = allNodes ? null : this.normalizeNodePath(options.nodePath);
        const component = this.componentFilter(prop, options?.component ?? options?.componentType);
        const scope = allNodes ? 'all nodes' : `node ${nodePath || '(root)'}`;

        try {
            const data = this.readClipFile(filePath);

            const matches = this.findTracks(data, { property: prop, nodePath, component });
            if (matches.length === 0) {
                return {
                    success: false,
                    error: `No "${prop}" track on ${scope}${component ? ` (component ${component})` : ''} in ${path.basename(filePath)}; nothing was removed.`
                };
            }

            let removedTotal = 0;
            const affected: any[] = [];
            for (const match of matches) {
                let removedInTrack = 0;
                for (const chRef of this.trackChannelRefs(match.track)) {
                    const chObj = data[chRef.__id__];
                    if (!chObj || typeof chObj._curve?.__id__ !== 'number') continue;
                    const curve = data[chObj._curve.__id__];
                    if (!curve || !Array.isArray(curve._times)) continue;

                    const idx = curve._times.findIndex((t: number) => Math.abs(t - time) < 0.0001);
                    if (idx !== -1) {
                        curve._times.splice(idx, 1);
                        if (Array.isArray(curve._values)) curve._values.splice(idx, 1);
                        removedInTrack++;
                    }
                }
                if (removedInTrack > 0) {
                    removedTotal += removedInTrack;
                    affected.push({
                        nodePath: match.target.nodePath || '(root)',
                        component: match.target.component || null,
                        property: match.target.property,
                        removedChannelKeys: removedInTrack
                    });
                }
            }

            if (removedTotal === 0) {
                return {
                    success: false,
                    error: `No keyframe at ${time}s in the "${prop}" track(s) of ${scope} in ${path.basename(filePath)}; nothing was removed.`
                };
            }

            this.writeClipFile(filePath, data);

            return {
                success: true,
                message: `Removed keyframe at ${time}s for ${prop} on ${scope} in ${path.basename(filePath)}`,
                data: { removedKeyframes: removedTotal, tracks: affected }
            };
        } catch (err: any) {
            return { success: false, error: `Failed to remove keyframe: ${err.message}` };
        }
    }

    /**
     * Add an animation event at frame time
     */
    public async addEvent(animPath: string, options: any): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const frame = Number(options?.frame || 0);
        const func = options?.func;
        if (!func) {
            return { success: false, error: 'Event function name (func) is required' };
        }
        const params = Array.isArray(options?.params) ? options.params : [];

        try {
            const data: any[] = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            const clip = data[0];
            if (!Array.isArray(clip._events)) clip._events = [];

            clip._events.push({
                frame,
                func,
                params
            });

            // Sort events by frame time
            clip._events.sort((a: any, b: any) => a.frame - b.frame);

            fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');

            return {
                success: true,
                message: `Added animation event "${func}" at ${frame}s in ${path.basename(filePath)}`,
                data: { event: { frame, func, params } }
            };
        } catch (err: any) {
            return { success: false, error: `Failed to add event: ${err.message}` };
        }
    }

    /**
     * Remove animation event
     */
    public async removeEvent(animPath: string, options: any): Promise<ToolResponse> {
        const filePath = await this.resolveFsPath(animPath);
        if (!filePath || !fs.existsSync(filePath)) {
            return { success: false, error: `AnimationClip file not found: ${animPath}` };
        }

        const func: string | undefined = typeof options?.func === 'string' && options.func ? options.func : undefined;
        const frame: number | undefined = options?.frame !== undefined && options?.frame !== null ? Number(options.frame) : undefined;
        if (func === undefined && frame === undefined) {
            return { success: false, error: 'clip_remove_event needs func and/or frame to select the event(s) to remove' };
        }
        if (frame !== undefined && !Number.isFinite(frame)) {
            return { success: false, error: `frame must be a number of seconds, got ${JSON.stringify(options?.frame)}` };
        }

        try {
            const data = this.readClipFile(filePath);
            const clip = data[0];
            if (!Array.isArray(clip._events) || clip._events.length === 0) {
                return { success: false, error: 'No events found in AnimationClip' };
            }

            // Every given criterion has to match: func + frame removes only that function at that time.
            const isSelected = (ev: any): boolean => {
                if (func !== undefined && ev?.func !== func) return false;
                if (frame !== undefined && !(Math.abs(Number(ev?.frame) - frame) < 0.0001)) return false;
                return true;
            };

            const removedEvents = clip._events.filter(isSelected);
            if (removedEvents.length === 0) {
                const criteria = [func !== undefined ? `func "${func}"` : '', frame !== undefined ? `frame ${frame}s` : ''].filter(Boolean).join(' and ');
                return {
                    success: false,
                    error: `No event matches ${criteria} in ${path.basename(filePath)}; nothing was removed.`,
                    data: { events: clip._events }
                };
            }

            const initialCount = clip._events.length;
            clip._events = clip._events.filter((ev: any) => !isSelected(ev));

            const written = this.writeClipFile(filePath, data);
            const removed = initialCount - (Array.isArray(written[0]._events) ? written[0]._events.length : 0);

            return {
                success: true,
                message: `Removed ${removed} event(s) in ${path.basename(filePath)}`,
                data: { removedCount: removed, removed: removedEvents }
            };
        } catch (err: any) {
            return { success: false, error: `Failed to remove event: ${err.message}` };
        }
    }

    /**
     * Apply a pre-designed motion preset to an AnimationClip
     */
    public async applyPreset(animPath: string, presetName: string, options: any): Promise<ToolResponse> {
        // Keyframes of each preset. A fade animates opacity (cc.UIOpacity on the animated node), not scale.
        const presets: Record<string, Array<{ property: string; time: number; value: number | number[]; interpolationMode?: string }>> = {
            fade_in: [
                { property: 'opacity', time: 0, value: 0 },
                { property: 'opacity', time: 0.3, value: 255, interpolationMode: 'LINEAR' }
            ],
            fade_out: [
                { property: 'opacity', time: 0, value: 255 },
                { property: 'opacity', time: 0.3, value: 0, interpolationMode: 'LINEAR' }
            ],
            bounce_pop: [
                { property: 'scale', time: 0, value: [0, 0, 1] },
                { property: 'scale', time: 0.2, value: [1.18, 1.18, 1], interpolationMode: 'CUBIC' },
                { property: 'scale', time: 0.3, value: [0.94, 0.94, 1], interpolationMode: 'CUBIC' },
                { property: 'scale', time: 0.4, value: [1.0, 1.0, 1], interpolationMode: 'CUBIC' }
            ],
            shake: [
                { property: 'position', time: 0, value: [0, 0, 0] },
                { property: 'position', time: 0.08, value: [-12, 0, 0] },
                { property: 'position', time: 0.16, value: [10, 0, 0] },
                { property: 'position', time: 0.24, value: [-6, 0, 0] },
                { property: 'position', time: 0.32, value: [4, 0, 0] },
                { property: 'position', time: 0.4, value: [0, 0, 0] }
            ],
            button_press: [
                { property: 'scale', time: 0, value: [1, 1, 1] },
                { property: 'scale', time: 0.08, value: [0.92, 0.92, 1] },
                { property: 'scale', time: 0.16, value: [1, 1, 1] }
            ],
            pulse: [
                { property: 'scale', time: 0, value: [1, 1, 1] },
                { property: 'scale', time: 0.4, value: [1.08, 1.08, 1], interpolationMode: 'CUBIC' },
                { property: 'scale', time: 0.8, value: [1, 1, 1], interpolationMode: 'CUBIC' }
            ],
            spin: [
                { property: 'eulerAngles', time: 0, value: [0, 0, 0] },
                { property: 'eulerAngles', time: 1.0, value: [0, 0, 360], interpolationMode: 'LINEAR' }
            ]
        };

        const keyframes = Object.prototype.hasOwnProperty.call(presets, presetName) ? presets[presetName] : undefined;
        if (!keyframes) {
            return {
                success: false,
                error: `Unknown preset: "${presetName}". Supported presets: ["fade_in", "fade_out", "bounce_pop", "shake", "button_press", "pulse", "spin"]`
            };
        }

        // Ensure clip exists or create it
        let filePath = await this.resolveFsPath(animPath);
        let createdClip = false;
        if (!filePath || !fs.existsSync(filePath)) {
            const createRes = await this.createClip(animPath, { name: presetName, wrapMode: 'Normal' });
            if (!createRes.success) return createRes;
            createdClip = true;
            filePath = createRes.data.path as string;
        }

        const nodePath = this.normalizeNodePath(options?.nodePath);

        // Each keyframe result is checked: the preset is only reported as applied when every keyframe was written.
        let applied = 0;
        for (const keyframe of keyframes) {
            const res = await this.addKeyframe(animPath, { ...keyframe, nodePath });
            if (!res.success) {
                return {
                    success: false,
                    error: `Preset "${presetName}" stopped after ${applied} of ${keyframes.length} keyframe(s) in ${path.basename(filePath)}: ${res.error}`,
                    data: { appliedKeyframes: applied, totalKeyframes: keyframes.length, createdClip }
                };
            }
            applied++;
        }

        return {
            success: true,
            message: `Applied "${presetName}" motion preset to ${path.basename(filePath)} (${applied} keyframes)`,
            data: { preset: presetName, nodePath: nodePath || '(root)', appliedKeyframes: applied, createdClip },
            ...(presetName.startsWith('fade_')
                ? { warning: 'A fade animates cc.UIOpacity.opacity: the animated node needs a cc.UIOpacity component, otherwise the track has nothing to drive.' }
                : {})
        };
    }

    /** Animation clip sub-assets (importer "gltf-animation") listed in a model meta. */
    private listAnimationSubAssets(meta: any): any[] {
        const subMetas = meta && typeof meta.subMetas === 'object' && meta.subMetas ? meta.subMetas : {};
        const out: any[] = [];
        for (const [id, sub] of Object.entries<any>(subMetas)) {
            if (!sub || sub.importer !== 'gltf-animation') continue;
            out.push({
                id,
                name: typeof sub.name === 'string' ? sub.name : '',
                uuid: sub.uuid || '',
                imported: sub.imported === true,
                gltfIndex: sub.userData?.gltfIndex,
                span: sub.userData?.span || null,
                wrapMode: sub.userData?.wrapMode,
                speed: sub.userData?.speed,
                sample: sub.userData?.sample
            });
        }
        return out;
    }

    /**
     * Slice the animation of an FBX / glTF model into clips.
     *
     * The 3.8.8 model importer reads `meta.userData.animationImportSettings`: one entry per source
     * take `{ name, duration, fps, splits: [{ name, from, to, wrapMode, speed?, fps?, previousId? }] }`
     * (from / to in seconds). For every split it creates the sub-asset "<name>.animation"
     * (importer "gltf-animation") and writes the sub-asset id back as `previousId`.
     * The meta is saved with asset-db `save-asset-meta` (what the model Inspector does), which also
     * starts the reimport; the sub-assets reported are read back from asset-db afterwards.
     */
    public async sliceFbx(fbxPath: string, animations: FbxSliceDefinition[], options?: any): Promise<ToolResponse> {
        if (typeof fbxPath !== 'string' || !fbxPath.trim()) {
            return { success: false, error: 'fbxMetaPath is required for slice_fbx (db:// URL or UUID of the model)' };
        }
        if (!Array.isArray(animations) || animations.length === 0) {
            return { success: false, error: 'animations list is required for slice_fbx' };
        }
        if (!this.hasEditor()) {
            return {
                success: false,
                error: 'slice_fbx needs the running editor: the clips are produced by the model importer when asset-db reimports the model. Nothing was changed.'
            };
        }

        // 1. Validate the requested clips
        const slices: Array<{ name: string; from: number; to: number; wrapMode: number; speed: number; fps?: number }> = [];
        const seenNames = new Set<string>();
        for (let i = 0; i < animations.length; i++) {
            const anim: any = animations[i];
            const name = typeof anim?.name === 'string' ? anim.name.trim() : '';
            if (!name || /[\\/]/.test(name)) {
                return { success: false, error: `animations[${i}].name must be a non-empty name without "/" or "\\", got ${JSON.stringify(anim?.name)}` };
            }
            if (seenNames.has(name)) {
                return { success: false, error: `animations[${i}].name "${name}" is used twice; clip names must be unique` };
            }
            seenNames.add(name);
            const from = Number(anim.from);
            const to = Number(anim.to);
            if (anim.from === undefined || anim.to === undefined || !Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from) {
                return { success: false, error: `animations[${i}] ("${name}") needs from >= 0 and to > from in seconds, got from=${JSON.stringify(anim.from)} to=${JSON.stringify(anim.to)}` };
            }
            const wrap = resolveWrapMode(anim.wrapMode, WRAP_MODE_BY_NAME.Loop);
            if ('error' in wrap) {
                return { success: false, error: `animations[${i}] ("${name}"): ${wrap.error}` };
            }
            const speed = anim.speed !== undefined ? Number(anim.speed) : 1;
            if (!Number.isFinite(speed)) {
                return { success: false, error: `animations[${i}] ("${name}"): speed must be a number, got ${JSON.stringify(anim.speed)}` };
            }
            const slice: { name: string; from: number; to: number; wrapMode: number; speed: number; fps?: number } = { name, from, to, wrapMode: wrap.value, speed };
            if (anim.sample !== undefined) {
                const fps = Number(anim.sample);
                if (!Number.isFinite(fps) || fps <= 0) {
                    return { success: false, error: `animations[${i}] ("${name}"): sample must be a number > 0, got ${JSON.stringify(anim.sample)}` };
                }
                slice.fps = fps;
            }
            slices.push(slice);
        }

        try {
            // 2. Resolve the model and its current import settings from asset-db
            const assetRef = fbxPath.trim().replace(/\.meta$/i, '');
            const info: any = await Editor.Message.request('asset-db', 'query-asset-info', assetRef);
            if (!info || !info.uuid) {
                return { success: false, error: `Model not found in asset-db: "${assetRef}" (use its db:// URL or UUID)` };
            }
            if (info.importer !== 'fbx' && info.importer !== 'gltf') {
                return { success: false, error: `${info.url || assetRef} is imported by "${info.importer}", not by the fbx / gltf model importer; it cannot be sliced` };
            }
            const uuid: string = info.uuid;
            const modelUrl: string = info.url || assetRef;

            const meta: any = await Editor.Message.request('asset-db', 'query-asset-meta', uuid);
            if (!meta || typeof meta !== 'object') {
                return { success: false, error: `asset-db returned no meta for ${modelUrl}` };
            }
            const settings: any[] = meta.userData?.animationImportSettings;
            if (!Array.isArray(settings) || settings.length === 0) {
                return {
                    success: false,
                    error: `${modelUrl} has no animation take to slice (userData.animationImportSettings is empty). The importer fills it when the model contains animation; if the model was just added, wait for its import to finish.`
                };
            }

            // 3. Pick the source take
            const takeNames = settings.map((s: any) => s?.name);
            const selector = options?.sourceTake;
            let takeIndex = -1;
            if (selector === undefined || selector === null || selector === '') {
                if (settings.length !== 1) {
                    return {
                        success: false,
                        error: `${modelUrl} has ${settings.length} takes; pass sourceTake (name or index). Takes: ${JSON.stringify(takeNames)}`
                    };
                }
                takeIndex = 0;
            } else {
                takeIndex = settings.findIndex((s: any) => s?.name === String(selector));
                if (takeIndex === -1 && /^\d+$/.test(String(selector)) && Number(selector) < settings.length) {
                    takeIndex = Number(selector);
                }
                if (takeIndex === -1) {
                    return { success: false, error: `sourceTake ${JSON.stringify(selector)} not found in ${modelUrl}. Takes: ${JSON.stringify(takeNames)}` };
                }
            }
            const take = settings[takeIndex];
            const duration = Number(take?.duration);
            const notes: string[] = [];
            if (Number.isFinite(duration)) {
                for (const slice of slices) {
                    if (slice.from >= duration) {
                        return { success: false, error: `Clip "${slice.name}" starts at ${slice.from}s, but take "${take.name}" is only ${duration}s long` };
                    }
                    if (slice.to > duration) {
                        notes.push(`Clip "${slice.name}": to=${slice.to}s is beyond the take, clamped to ${duration}s (the importer does the same).`);
                        slice.to = duration;
                    }
                }
            }

            // 4. Build the new split list (existing splits keep their previousId, so their sub-asset uuid stays)
            const replaceAll = options?.replace === true;
            const existingSplits: any[] = Array.isArray(take?.splits) ? take.splits : [];
            const newSplits: any[] = replaceAll ? [] : existingSplits.map((split: any) => ({ ...split }));
            for (const slice of slices) {
                const previous = existingSplits.find((split: any) => split?.name === slice.name);
                const split: any = { ...(previous || {}), name: slice.name, from: slice.from, to: slice.to, wrapMode: slice.wrapMode, speed: slice.speed };
                if (slice.fps !== undefined) split.fps = slice.fps;
                const at = newSplits.findIndex((s: any) => s?.name === slice.name);
                if (at >= 0) newSplits[at] = split;
                else newSplits.push(split);
            }
            const droppedSplits = replaceAll
                ? existingSplits.map((split: any) => split?.name).filter((n: any) => typeof n === 'string' && !seenNames.has(n))
                : [];

            const nextMeta = JSON.parse(JSON.stringify(meta));
            nextMeta.userData.animationImportSettings[takeIndex].splits = newSplits;

            // 5. Save through asset-db. `save-asset-meta` answers true once the meta is saved and has then
            //    started the reimport without waiting for it.
            const saved = await Editor.Message.request('asset-db', 'save-asset-meta', uuid, JSON.stringify(nextMeta));
            if (saved !== true) {
                return {
                    success: false,
                    error: `asset-db did not save the meta of ${modelUrl} (save-asset-meta returned ${JSON.stringify(saved)}); no clip was sliced.`
                };
            }

            // 6. Wait until the reimport has produced every requested clip, reading the result back from asset-db
            const requestedTimeout = Number(options?.timeoutMs);
            const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0 ? Math.min(Math.max(requestedTimeout, 1000), 120000) : 30000;
            const deadline = Date.now() + timeoutMs;
            const sameTime = (a: any, b: number): boolean => typeof a === 'number' && Math.abs(a - b) < 0.0001;

            let animationSubAssets: any[] = [];
            let produced: any[] = [];
            let missing: string[] = slices.map(s => s.name);
            let stableReads = 0;
            let lastQueryError = '';
            while (stableReads < 2 && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 500));
                let currentMeta: any = null;
                try {
                    currentMeta = await Editor.Message.request('asset-db', 'query-asset-meta', uuid);
                    lastQueryError = '';
                } catch (err: any) {
                    lastQueryError = err?.message || String(err);
                }
                if (!currentMeta) {
                    stableReads = 0;
                    continue;
                }
                animationSubAssets = this.listAnimationSubAssets(currentMeta);
                produced = [];
                missing = [];
                for (const slice of slices) {
                    const sub = animationSubAssets.find(a =>
                        a.name === `${slice.name}.animation` &&
                        a.gltfIndex === takeIndex &&
                        a.imported &&
                        sameTime(a.span?.from, slice.from) &&
                        sameTime(a.span?.to, slice.to)
                    );
                    if (sub) produced.push(sub);
                    else missing.push(slice.name);
                }
                // Two consecutive complete reads, so a state caught in the middle of the reimport is not reported
                stableReads = (missing.length === 0 && currentMeta.imported === true) ? stableReads + 1 : 0;
            }

            if (stableReads < 2) {
                return {
                    success: false,
                    error: `animationImportSettings of ${modelUrl} was saved, but after ${timeoutMs} ms the reimport had not produced: ${JSON.stringify(missing)}.` +
                        (lastQueryError ? ` Last asset-db error: ${lastQueryError}.` : '') +
                        ' Check the editor console for importer errors, or call again with a larger timeoutMs.',
                    data: {
                        url: modelUrl,
                        uuid,
                        metaSaved: true,
                        missing,
                        produced,
                        animationSubAssets
                    }
                };
            }

            const response: ToolResponse = {
                success: true,
                message: `Sliced ${produced.length} clip(s) from take "${take.name}" of ${modelUrl}; all of them exist as imported sub-assets`,
                data: {
                    url: modelUrl,
                    uuid,
                    sourceTake: { index: takeIndex, name: take.name, duration: take.duration, fps: take.fps },
                    replacedAllSplits: replaceAll,
                    droppedSplits,
                    clips: produced,
                    animationSubAssets
                }
            };
            if (notes.length > 0) response.warning = notes.join(' ');
            return response;
        } catch (err: any) {
            return { success: false, error: `Failed to slice FBX animations: ${err?.message || err}` };
        }
    }
}
