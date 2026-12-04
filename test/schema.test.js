'use strict';
// Every tool schema the server advertises must be valid JSON Schema as strict LLM tool parsers read it.
// (A parameter literally named "properties" or "type" once made two tools unusable for every Anthropic client.)
const assert = require('assert');
const path = require('path');
const { DIST, installFakeEditor, loadDispatcher, createRunner } = require('./helpers/harness');

const editor = installFakeEditor();
const { sanitizeJsonSchemaForGemini } = require(path.join(DIST, 'utils', 'schema-compat.js'));
const { dispatcher } = loadDispatcher();
const runner = createRunner('schema');

const MAP_KEYWORDS = ['properties', 'patternProperties', 'dependentSchemas', '$defs', 'definitions'];
const LIST_KEYWORDS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
const VALUE_KEYWORDS = ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames'];
const TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];

/** Collects every violation of the rules strict parsers enforce. */
function validateSchema(schema, where, problems) {
    if (typeof schema === 'boolean') return;
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        problems.push(`${where}: a schema must be an object or a boolean, got ${Array.isArray(schema) ? 'array' : typeof schema}`);
        return;
    }
    if ('$ref' in schema) problems.push(`${where}: unresolved $ref`);
    if ('type' in schema) {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        for (const type of types) {
            if (!TYPES.includes(type)) problems.push(`${where}: "type" must be a JSON type name, got ${JSON.stringify(type)}`);
        }
    }
    if (schema.type === 'array' && schema.items === undefined) problems.push(`${where}: array without "items"`);
    if ('enum' in schema && (!Array.isArray(schema.enum) || schema.enum.length === 0)) problems.push(`${where}: "enum" must be a non-empty array`);
    if ('required' in schema) {
        if (!Array.isArray(schema.required)) problems.push(`${where}: "required" must be an array`);
        else for (const name of schema.required) {
            if (!schema.properties || !(name in schema.properties)) problems.push(`${where}: required "${name}" is not a declared property`);
        }
    }
    for (const keyword of MAP_KEYWORDS) {
        if (!(keyword in schema)) continue;
        const map = schema[keyword];
        if (!map || typeof map !== 'object' || Array.isArray(map)) {
            problems.push(`${where}.${keyword}: must be an object of schemas`);
            continue;
        }
        for (const [name, sub] of Object.entries(map)) validateSchema(sub, `${where}.${keyword}.${name}`, problems);
    }
    for (const keyword of LIST_KEYWORDS) {
        if (!(keyword in schema)) continue;
        if (!Array.isArray(schema[keyword])) problems.push(`${where}.${keyword}: must be an array of schemas`);
        else schema[keyword].forEach((sub, index) => validateSchema(sub, `${where}.${keyword}[${index}]`, problems));
    }
    for (const keyword of VALUE_KEYWORDS) {
        if (!(keyword in schema)) continue;
        const value = schema[keyword];
        if (Array.isArray(value)) value.forEach((sub, index) => validateSchema(sub, `${where}.${keyword}[${index}]`, problems));
        else validateSchema(value, `${where}.${keyword}`, problems);
    }
}

const tools = dispatcher.getIntentTools();

runner.test('the dispatcher advertises tools', () => {
    assert.ok(tools.length >= 19, `expected at least 19 intent tools, got ${tools.length}`);
    const names = tools.map(tool => tool.name);
    assert.strictEqual(new Set(names).size, names.length, 'tool names must be unique');
});

runner.test('every tool schema is valid after sanitizing (what clients receive)', () => {
    const problems = [];
    for (const tool of tools) {
        const schema = sanitizeJsonSchemaForGemini(tool.inputSchema);
        assert.strictEqual(schema.type, 'object', `${tool.name}: the input schema must be an object`);
        validateSchema(schema, tool.name, problems);
    }
    assert.deepStrictEqual(problems, []);
});

runner.test('sanitizing keeps parameters that are named like schema keywords', () => {
    for (const toolName of ['component_manage', 'anim_manage']) {
        const tool = tools.find(t => t.name === toolName);
        assert.ok(tool, `${toolName} is advertised`);
        const before = Object.keys(tool.inputSchema.properties).sort();
        const after = Object.keys(sanitizeJsonSchemaForGemini(tool.inputSchema).properties).sort();
        assert.deepStrictEqual(after, before, `${toolName} must keep all of its parameters`);
        assert.ok(after.includes('properties'), `${toolName} has a parameter called "properties"`);
    }
});

runner.test('sanitizer: keyword-named parameters, $ref, missing items, missing type', () => {
    const cleaned = sanitizeJsonSchemaForGemini({
        $schema: 'http://json-schema.org/draft-07/schema#',
        properties: {
            type: { type: 'string', description: 'a parameter called type' },
            properties: { type: 'object', description: 'a parameter called properties' },
            items: { type: 'array' },
            ref: { $ref: '#/definitions/Thing' },
            nested: { properties: { enum: { type: 'string', enum: ['a', 'b'] } } }
        },
        definitions: { Thing: { type: 'string' } }
    });
    const problems = [];
    validateSchema(cleaned, 'sample', problems);
    assert.deepStrictEqual(problems, []);
    assert.strictEqual(cleaned.type, 'object');
    assert.strictEqual(cleaned.$schema, undefined);
    assert.strictEqual(cleaned.definitions, undefined);
    assert.deepStrictEqual(cleaned.properties.type, { type: 'string', description: 'a parameter called type' });
    assert.deepStrictEqual(cleaned.properties.items.items, {});
    assert.strictEqual(cleaned.properties.ref.type, 'object');
    assert.strictEqual(cleaned.properties.nested.type, 'object');
    assert.deepStrictEqual(cleaned.properties.nested.properties.enum.enum, ['a', 'b']);
});

runner.test('every tool has a non-empty action list without duplicates', () => {
    for (const tool of tools) {
        if (tool.name === 'batch_execute') continue; // takes operations, not an action
        const action = tool.inputSchema.properties.action;
        assert.ok(action && Array.isArray(action.enum) && action.enum.length > 0, `${tool.name} must list its actions`);
        assert.strictEqual(new Set(action.enum).size, action.enum.length, `${tool.name} lists an action twice`);
    }
});

runner.run().then(failed => {
    editor.restore();
    process.exit(failed ? 1 : 0);
});
