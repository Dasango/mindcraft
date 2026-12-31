export const FORBIDDEN_VOICE_TOOLS = new Set([
    'wait_for_chat',
]);

export const DEFAULT_CURATED_VOICE_TOOLS = new Set([
    'bot_status',
    'get_state',
    'list_agents',
    'goTo',
    'follow',
    'stay',
    'stop',
    'moveAway',
    'lookAt',
    'collectBlocks',
    'craftRecipe',
    'smeltItem',
    'equip',
    'consume',
    'givePlayer',
    'putInChest',
    'takeFromChest',
    'viewChest',
    'attack',
    'avoid',
    'set_mode',
    'send_chat',
    'run_command',
    'job_status',
    'cancel_job',
]);

function mapJsonType(rawType) {
    if (Array.isArray(rawType)) {
        const nonNull = rawType.find((t) => t !== 'null');
        return mapJsonType(nonNull ?? 'string');
    }
    const t = String(rawType ?? 'string').toLowerCase();
    if (t === 'object') return 'OBJECT';
    if (t === 'array') return 'ARRAY';
    if (t === 'integer') return 'INTEGER';
    if (t === 'number') return 'NUMBER';
    if (t === 'boolean') return 'BOOLEAN';
    return 'STRING';
}

export function sanitizeSchemaForGemini(schema) {
    if (!schema || typeof schema !== 'object') {
        return { type: 'OBJECT', properties: {} };
    }
    if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
        const nonNull = schema.anyOf.find((s) => s && s.type !== 'null') ?? schema.anyOf[0];
        const merged = sanitizeSchemaForGemini(nonNull);
        if (schema.description && !merged.description) merged.description = schema.description;
        return merged;
    }
    if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
        const nonNull = schema.oneOf.find((s) => s && s.type !== 'null') ?? schema.oneOf[0];
        const merged = sanitizeSchemaForGemini(nonNull);
        if (schema.description && !merged.description) merged.description = schema.description;
        return merged;
    }
    const out = { type: mapJsonType(schema.type ?? (schema.properties ? 'object' : 'string')) };
    if (typeof schema.description === 'string' && schema.description.trim()) {
        out.description = schema.description.trim().slice(0, 300);
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        const strEnum = schema.enum.filter((v) => typeof v === 'string');
        if (strEnum.length > 0) {
            out.type = 'STRING';
            out.enum = strEnum;
        }
    }
    if (out.type === 'OBJECT') {
        const props = {};
        if (schema.properties && typeof schema.properties === 'object') {
            for (const [k, v] of Object.entries(schema.properties)) {
                props[k] = sanitizeSchemaForGemini(v);
            }
        }
        out.properties = props;
        if (Array.isArray(schema.required) && schema.required.length > 0) {
            const validReq = schema.required.filter((r) => typeof r === 'string' && r in props);
            if (validReq.length > 0) out.required = validReq;
        }
    } else if (out.type === 'ARRAY') {
        if (schema.items && typeof schema.items === 'object') {
            out.items = sanitizeSchemaForGemini(Array.isArray(schema.items) ? schema.items[0] : schema.items);
        } else {
            out.items = { type: 'STRING' };
        }
    }
    return out;
}

export function buildGeminiDeclarationsFromBridgeTools(tools, curatedSet = DEFAULT_CURATED_VOICE_TOOLS) {
    if (!Array.isArray(tools)) return [];
    const seen = new Set();
    const declarations = [];
    for (const tool of tools) {
        if (!tool || typeof tool.name !== 'string') continue;
        if (FORBIDDEN_VOICE_TOOLS.has(tool.name)) continue;
        if (curatedSet && !curatedSet.has(tool.name)) continue;
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        declarations.push({
            name: tool.name,
            description: String(tool.description ?? tool.name).slice(0, 400),
            parameters: sanitizeSchemaForGemini(tool.inputSchema),
        });
    }
    return declarations;
}
