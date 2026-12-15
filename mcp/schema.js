// Turns a MindCraft command spec (getCommandSpec() in src/agent/commands/index.js) into
// an MCP tool definition: a name, a description, and a Zod input schema per param.
// The host model gets native, schema-validated tool calls; the bot still validates with
// buildCommand on its side, so the human-readable errors there remain the last word.

import { z } from 'zod';
import { getCommand } from '../src/agent/commands/index.js';
import { TARGET_FIELDS } from '../src/agent/commands/target.js';

// bounds a param domain like [lo, hi] or [lo, hi, '[]'] the same way checkInInterval does:
// '[)' (lo included, hi excluded) unless the endpoints say otherwise.
function applyDomain(schema, domain) {
    if (!domain) return schema;
    const [lo, hi, endpoints = '[)'] = domain;
    let out = schema;
    if (typeof lo === 'number' && Number.isFinite(lo))
        out = endpoints[0] === '[' ? out.min(lo) : out.gt(lo);
    if (typeof hi === 'number' && Number.isFinite(hi))
        out = endpoints[1] === ']' ? out.max(hi) : out.lt(hi);
    return out;
}

const TARGET_FIELD_SCHEMAS = {
    entity_type: () => z.string().min(1),
    entity_id: () => z.number().int().positive(),
    player: () => z.string().min(1),
    block_type: () => z.string().min(1),
    block_loc: () => z.tuple([z.number().int(), z.number().int(), z.number().int()]),
};

const TARGET_FIELD_DOCS = {
    entity_type: 'the nearest entity of that type, like {"entity_type": "zombie"}',
    entity_id: 'one entity by the id the entities command lists, like {"entity_id": 4312}',
    player: 'a player or bot by name, like {"player": "bob"}',
    block_type: 'the nearest block of that type, like {"block_type": "oak_log"}',
    block_loc: 'the block at a position, like {"block_loc": [1, 64, -3]}',
};

function targetToZod(param) {
    const accepts = (param.accepts?.length ? param.accepts : TARGET_FIELDS)
        .filter(field => field in TARGET_FIELD_SCHEMAS);
    const variants = accepts.map(field =>
        z.object({ [field]: TARGET_FIELD_SCHEMAS[field]() }).strict());
    const docs = accepts.map(field => TARGET_FIELD_DOCS[field]).join('; ');
    const schema = variants.length === 1 ? variants[0] : z.union(variants);
    return schema.describe(`A target object with exactly one field: ${docs}. ${param.description ?? ''}`.trim());
}

export function paramToZod(param) {
    let schema;
    switch (param.type) {
        case 'int':
            schema = applyDomain(z.number().int(), param.domain);
            break;
        case 'float':
            schema = applyDomain(z.number(), param.domain);
            break;
        case 'boolean':
            schema = z.boolean();
            break;
        case 'string':
            schema = z.string();
            break;
        case 'BlockName':
            schema = z.string().min(1).describe('A Minecraft block name, like "oak_log".');
            break;
        case 'ItemName':
            schema = z.string().min(1).describe('A Minecraft item name, like "oak_log".');
            break;
        case 'BlockOrItemName':
            schema = z.string().min(1).describe('A Minecraft block or item name, like "oak_log".');
            break;
        case 'ItemCounts':
            schema = z.record(z.string(), z.number().int().positive())
                .refine(v => Object.keys(v).length > 0, 'must carry at least one item');
            break;
        case 'Target':
            return targetToZod(param);
        default:
            // An unknown param type must not break tool generation for every other command.
            schema = z.string();
            break;
    }
    return param.description ? schema.describe(param.description) : schema;
}

/** One command spec entry -> {name, description, inputSchema (raw Zod shape), annotations}. */
export function commandToolSchema(command) {
    if (!command?.name)
        throw new Error(`${command} is not a command.`);
    const inputSchema = {};
    for (const param of command.params ?? []) {
        const schema = paramToZod(param);
        inputSchema[param.name] = param.optional ? schema.optional() : schema;
    }
    return {
        name: command.name,
        description: command.description || command.name,
        inputSchema,
        annotations: { readOnlyHint: !command.action, destructiveHint: false, openWorldHint: true },
    };
}

/** All commands from a spec as tool schemas, skipping operator-only ones (players/page only). */
export function commandsToToolSchemas(spec) {
    return (spec ?? [])
        .filter(command => !getCommand(command.name)?.operatorOnly)
        .map(commandToolSchema);
}
