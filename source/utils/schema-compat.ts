import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

/**
 * Converts a Zod Schema to Gemini-compatible JSON Schema 7 without any $ref pointers.
 */
export function zodToJSONSchema7(zodObj: any): Record<string, any> {
    return (zodToJsonSchema as any)(zodObj, {
        target: 'jsonSchema7',
        $refStrategy: 'none',
    }) as Record<string, any>;
}

// Keywords whose value is a map of `name -> schema`. The map itself is NOT a schema: its keys are
// user-chosen names (a tool may have a parameter literally called "properties" or "type").
const SCHEMA_MAP_KEYWORDS = new Set(['properties', 'patternProperties', 'dependentSchemas']);
// Keywords whose value is a list of schemas.
const SCHEMA_LIST_KEYWORDS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
// Keywords whose value is one schema (or, for `items`, possibly a list of schemas).
const SCHEMA_VALUE_KEYWORDS = new Set(['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames']);
// Metadata that strict LLM tool-schema parsers reject.
const DROPPED_KEYWORDS = new Set(['$schema', '$defs', 'definitions']);

function sanitizeSchemaNode(schema: any): any {
    // `true` / `false` are valid schemas; anything else that is not an object is left alone
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        return schema;
    }

    // An unexpanded $ref cannot be resolved here: replace it with a generic object so parsers do not crash
    if (typeof schema.$ref === 'string') {
        return { type: 'object', description: `Referenced schema: ${schema.$ref}` };
    }

    const cleaned: Record<string, any> = {};

    for (const [key, value] of Object.entries(schema)) {
        if (DROPPED_KEYWORDS.has(key)) {
            continue;
        }

        if (SCHEMA_MAP_KEYWORDS.has(key)) {
            if (value && typeof value === 'object' && !Array.isArray(value)) {
                const map: Record<string, any> = {};
                for (const [name, sub] of Object.entries(value as Record<string, any>)) {
                    map[name] = sanitizeSchemaNode(sub);
                }
                cleaned[key] = map;
            }
            continue;
        }

        if (SCHEMA_LIST_KEYWORDS.has(key)) {
            cleaned[key] = Array.isArray(value) ? value.map(sanitizeSchemaNode) : value;
            continue;
        }

        if (SCHEMA_VALUE_KEYWORDS.has(key)) {
            cleaned[key] = Array.isArray(value) ? value.map(sanitizeSchemaNode) : sanitizeSchemaNode(value);
            continue;
        }

        // Plain-value keywords (type, enum, default, description, required, const, examples, ...) are copied as is
        cleaned[key] = value;
    }

    // An object schema must say so
    if (cleaned.properties && !cleaned.type) {
        cleaned.type = 'object';
    }

    // Gemini and OpenAI strict mode reject an array that does not describe its items
    if (cleaned.type === 'array' && cleaned.items === undefined) {
        cleaned.items = {};
    }

    return cleaned;
}

/**
 * Cleans a JSON schema for Gemini / multi-LLM tool calling:
 * 1. Replaces unresolved $ref pointers with a generic object
 * 2. Removes $schema, definitions, $defs that confuse strict LLM parsers
 * 3. Ensures objects with properties have type: 'object'
 * 4. Ensures arrays have an `items` schema
 *
 * The walk follows the schema grammar, so parameter names inside `properties` are never mistaken for keywords.
 */
export function sanitizeJsonSchemaForGemini(schema: any): any {
    return sanitizeSchemaNode(schema);
}
