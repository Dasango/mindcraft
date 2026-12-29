import { z } from 'zod';
import { getCommand } from '../../../src/agent/commands/index.js';
import { TARGET_FIELDS } from '../../../src/agent/commands/target.js';

export interface CommandParamSpec {
    name: string;
    type: string;
    description?: string;
    optional?: boolean;
    domain?: [number | null, number | null, string?];
    accepts?: string[];
}

export interface CommandSpecEntry {
    name: string;
    description?: string;
    action?: boolean;
    params?: CommandParamSpec[];
}

export interface CommandToolSchemaResult {
    name: string;
    description: string;
    inputSchema: Record<string, z.ZodTypeAny>;
    annotations: {
        readOnlyHint: boolean;
        destructiveHint: boolean;
        openWorldHint: boolean;
    };
}

function applyDomain(schema: z.ZodNumber, domain?: [number | null, number | null, string?]): z.ZodNumber {
    if (!domain) return schema;
    const [lo, hi, endpoints = '[)'] = domain;
    let out = schema;
    if (typeof lo === 'number' && Number.isFinite(lo))
        out = endpoints[0] === '[' ? out.min(lo) : out.gt(lo);
    if (typeof hi === 'number' && Number.isFinite(hi))
        out = endpoints[1] === ']' ? out.max(hi) : out.lt(hi);
    return out;
}

const TARGET_FIELD_SCHEMAS: Record<string, () => z.ZodTypeAny> = {
    entity_type: () => z.string().min(1),
    entity_id: () => z.number().int().positive(),
    player: () => z.string().min(1),
    block_type: () => z.string().min(1),
    block_loc: () => z.tuple([z.number().int(), z.number().int(), z.number().int()]),
};

const TARGET_FIELD_DOCS: Record<string, string> = {
    entity_type: 'the nearest entity of that type, like {"entity_type": "zombie"}',
    entity_id: 'one entity by the id the entities command lists, like {"entity_id": 4312}',
    player: 'a player or bot by name, like {"player": "bob"}',
    block_type: 'the nearest block of that type, like {"block_type": "oak_log"}',
    block_loc: 'the block at a position, like {"block_loc": [1, 64, -3]}',
};

function targetToZod(param: CommandParamSpec): z.ZodTypeAny {
    const accepts = (param.accepts?.length ? param.accepts : [...TARGET_FIELDS])
        .filter(field => field in TARGET_FIELD_SCHEMAS);
    const variants: z.ZodTypeAny[] = accepts.map(field =>
        z.object({ [field]: TARGET_FIELD_SCHEMAS[field]!() }).strict());
    if (accepts.includes('player')) {
        variants.push(z.string().min(1));
    }
    if (accepts.includes('block_loc')) {
        variants.push(z.tuple([z.number().int(), z.number().int(), z.number().int()]));
    }
    const docs = accepts.map(field => TARGET_FIELD_DOCS[field]).join('; ');
    const shorthand = accepts.includes('player') ? ' Also accepts a player name string directly.' : '';
    const schema: z.ZodTypeAny = variants.length === 1
        ? variants[0]!
        : z.union(variants as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);
    return schema.describe(`Target object with one field: ${docs}.${shorthand} ${param.description ?? ''}`.trim());
}

export function paramToZod(param: CommandParamSpec): z.ZodTypeAny {
    let schema: z.ZodTypeAny;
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
                .refine(v => Object.keys(v).length > 0, 'must carry at least one item')
                .describe('Item counts object, e.g. {"oak_log": 16, "stone_axe": 1}.');
            break;
        case 'Target':
            return targetToZod(param);
        default:
            schema = z.string();
            break;
    }
    return param.description ? schema.describe(param.description) : schema;
}

export function commandToolSchema(command: CommandSpecEntry): CommandToolSchemaResult {
    if (!command?.name)
        throw new Error(`${command} is not a command.`);
    const inputSchema: Record<string, z.ZodTypeAny> = {};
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

export function commandsToToolSchemas(spec?: CommandSpecEntry[] | null): CommandToolSchemaResult[] {
    return (spec ?? [])
        .filter(command => !getCommand(command.name)?.operatorOnly)
        .map(commandToolSchema);
}
