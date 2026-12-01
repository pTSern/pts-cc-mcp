import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Node 12-compatible RFC 4122 v4 UUID generator (no crypto.randomUUID dependency).
 */
export function randomUuidV4(): string {
    const bytes = crypto.randomBytes(16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Node 12-compatible recursive directory/file removal (no fs.rmSync dependency).
 */
export function removeDirRecursiveSync(targetPath: string): void {
    if (!targetPath || !fs.existsSync(targetPath)) return;
    const stat = fs.lstatSync(targetPath);
    if (!stat.isDirectory()) {
        fs.unlinkSync(targetPath);
        return;
    }
    const entries = fs.readdirSync(targetPath);
    for (let i = 0; i < entries.length; i++) {
        removeDirRecursiveSync(path.join(targetPath, entries[i]));
    }
    fs.rmdirSync(targetPath);
}
