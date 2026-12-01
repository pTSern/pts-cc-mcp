/**
 * Fix common JSON string issues before parsing without corrupting valid formatting or apostrophes inside strings.
 */
export function fixCommonJsonIssues(jsonStr: string): string {
    if (typeof jsonStr !== 'string') return jsonStr;
    try {
        JSON.parse(jsonStr);
        return jsonStr;
    } catch {}

    let out = '';
    let quote: '"' | "'" | null = null;
    let escaped = false;

    for (let i = 0; i < jsonStr.length; i++) {
        const ch = jsonStr[i];

        if (quote !== null) {
            if (escaped) {
                out += ch;
                escaped = false;
                continue;
            }
            if (ch === '\\') {
                const next = jsonStr[i + 1] || '';
                if ('"\\/bfnrtu'.includes(next)) {
                    out += '\\';
                    escaped = true;
                } else {
                    out += '\\\\';
                }
                continue;
            }
            if (ch === quote) {
                out += '"';
                quote = null;
                continue;
            }
            if (quote === "'" && ch === '"') {
                out += '\\"';
                continue;
            }
            if (ch === '\n') {
                out += '\\n';
                continue;
            }
            if (ch === '\r') {
                out += '\\r';
                continue;
            }
            if (ch === '\t') {
                out += '\\t';
                continue;
            }
            out += ch;
        } else {
            if (ch === '"' || ch === "'") {
                quote = ch;
                out += '"';
                continue;
            }
            if (ch === ',') {
                // Skip trailing comma before closing ']' or '}' outside strings
                let j = i + 1;
                while (j < jsonStr.length && /\s/.test(jsonStr[j])) j++;
                if (jsonStr[j] === '}' || jsonStr[j] === ']') {
                    continue;
                }
            }
            out += ch;
        }
    }

    return out;
}
