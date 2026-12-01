import * as path from 'path';

let enDict: Record<string, string> = {};
let zhDict: Record<string, string> = {};
let viDict: Record<string, string> = {};

try {
    enDict = require('../../i18n/en');
    zhDict = require('../../i18n/zh');
    viDict = require('../../i18n/vi');
} catch {
    try {
        const rootPath = path.resolve(__dirname, '../../i18n');
        enDict = require(path.join(rootPath, 'en'));
        zhDict = require(path.join(rootPath, 'zh'));
        viDict = require(path.join(rootPath, 'vi'));
    } catch (e2) {
        console.warn('[pTS-MCP:2x] Failed to load local i18n dictionaries:', e2);
    }
}

export function t(key: string, args?: any[] | Record<string, any>): string {
    let text = '';
    if (typeof Editor !== 'undefined') {
        const tFn = Editor.T || (Editor.I18n && Editor.I18n.t);
        if (typeof tFn === 'function') {
            const fullKey = `pts-cc-mcp.${key}`;
            const res = tFn.call(Editor.I18n || Editor, fullKey);
            if (res && res !== fullKey) {
                text = res;
            }
        }
    }
    if (!text) {
        text = enDict[key] || key;
    }
    if (args) {
        if (Array.isArray(args)) {
            args.forEach((val, i) => {
                text = text.replace(new RegExp(`\\{${i}\\}`, 'g'), String(val));
            });
        } else {
            for (const [k, v] of Object.entries(args)) {
                text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
            }
        }
    }
    return text;
}

export { enDict, zhDict, viDict };
