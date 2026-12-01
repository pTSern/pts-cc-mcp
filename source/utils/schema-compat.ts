/**
 * Recursively cleans a JSON schema object to ensure multi-LLM compatibility:
 * 1. Removes $schema, $defs, definitions that may confuse strict LLM parsers
 * 2. Replaces unexpanded $ref pointers with generic object placeholders
 * 3. Ensures objects with properties have type: 'object'
 */
export function sanitizeJsonSchemaForGemini(schema: any): any {
    if (!schema || typeof schema !== 'object') {
        return schema;
    }

    if (Array.isArray(schema)) {
        return schema.map(item => sanitizeJsonSchemaForGemini(item));
    }

    const cleaned: Record<string, any> = {};

    for (const [key, value] of Object.entries(schema)) {
        if (key === '$schema' || key === '$defs' || key === 'definitions') {
            continue;
        }
        if (key === '$ref' && typeof value === 'string') {
            return { type: 'object', description: `Referenced schema: ${value}` };
        }
        cleaned[key] = sanitizeJsonSchemaForGemini(value);
    }

    if (cleaned.properties && !cleaned.type) {
        cleaned.type = 'object';
    }

    return cleaned;
}
