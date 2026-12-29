import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface PersonalityExample {
    player: string;
    bot: string;
}

export interface BotProfilePersonality {
    name: string;
    source_file: string;
    style: string | null;
    language: string | null;
    rules: string[];
    examples: PersonalityExample[];
}

function findProfileFile(profilesDir: string, targetName: string): string | null {
    if (!targetName || !existsSync(profilesDir)) return null;
    const direct = path.join(profilesDir, targetName.endsWith('.json') ? targetName : targetName + '.json');
    if (existsSync(direct)) return direct;
    const lower = (targetName.endsWith('.json') ? targetName : targetName + '.json').toLowerCase();
    try {
        const entries = readdirSync(profilesDir);
        const match = entries.find((f) => f.toLowerCase() === lower);
        return match ? path.join(profilesDir, match) : null;
    } catch {
        return null;
    }
}

function parseExamples(raw: unknown): PersonalityExample[] {
    if (!Array.isArray(raw)) return [];
    const out: PersonalityExample[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const player = typeof (item as any).player === 'string' ? (item as any).player.trim() : '';
        const bot = typeof (item as any).bot === 'string' ? (item as any).bot.trim() : '';
        if (player && bot) out.push({ player, bot });
    }
    return out.slice(0, 8);
}

function readPersonalityFile(repoRoot: string, file: string, candidate: string): BotProfilePersonality | null {
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        const block = parsed?.mcp_personality ?? parsed?.personality ?? null;
        if (!block) return null;
        if (typeof block === 'string') {
            const style = block.trim();
            if (!style) return null;
            return {
                name: typeof parsed?.name === 'string' ? parsed.name : candidate,
                source_file: path.relative(repoRoot, file).replace(/\\/g, '/'),
                style,
                language: null,
                rules: [],
                examples: [],
            };
        }
        if (typeof block === 'object') {
            const style = typeof block.style === 'string' ? block.style.trim() : null;
            const language = typeof block.language === 'string' && block.language.trim() ? block.language.trim().toLowerCase() : null;
            const rules = Array.isArray(block.rules)
                ? block.rules.filter((r: unknown): r is string => typeof r === 'string' && r.trim().length > 0).map((r: string) => r.trim()).slice(0, 10)
                : [];
            const examples = parseExamples(block.examples);
            if (!style && !language && !rules.length && !examples.length) return null;
            return {
                name: typeof parsed?.name === 'string' ? parsed.name : candidate,
                source_file: path.relative(repoRoot, file).replace(/\\/g, '/'),
                style,
                language,
                rules,
                examples,
            };
        }
        return null;
    } catch {
        return null;
    }
}

function findSolePersonalityProfile(repoRoot: string, profilesDir: string): BotProfilePersonality | null {
    let entries: string[] = [];
    try {
        entries = readdirSync(profilesDir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
    } catch {
        return null;
    }
    let found: BotProfilePersonality | null = null;
    for (const entry of entries) {
        const loaded = readPersonalityFile(repoRoot, path.join(profilesDir, entry), entry.replace(/\.json$/i, ''));
        if (!loaded) continue;
        if (found) return null;
        found = loaded;
    }
    return found;
}

export function loadProfilePersonality(repoRoot: string, profileName?: string | null): BotProfilePersonality | null {
    const profilesDir = path.join(repoRoot, 'profiles');
    if (!existsSync(profilesDir)) return null;
    const candidates = [
        profileName,
        process.env.MINDCRAFT_PROFILE,
        process.env.MINDCRAFT_USERNAME,
    ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);

    for (const candidate of candidates) {
        const file = findProfileFile(profilesDir, candidate.trim());
        if (!file) continue;
        const loaded = readPersonalityFile(repoRoot, file, candidate);
        if (loaded) return loaded;
    }
    if (candidates.length === 0) return findSolePersonalityProfile(repoRoot, profilesDir);
    return null;
}

export function formatPersonalityInstructions(personality: BotProfilePersonality | null): string {
    const lines: string[] = [
        'Use the lightweight core tools by default and call load_skill(skill) whenever you need combat, building, gathering, inventory, or exploration tools.',
        'Use batch_actions to send_chat and start a movement/gameplay action in one turn (send_chat never interrupts actions).',
        'When an action will take more than a few seconds, send a short casual heads-up in the player\'s language via send_chat in the same turn (and pass background:true for long tasks) so the player is never left waiting in silence.',
    ];
    if (!personality) return lines.join('\n');
    lines.push('Bot personality loaded from ' + personality.source_file + ' (' + personality.name + '):');
    if (personality.style) lines.push('Style: ' + personality.style);
    if (personality.language) lines.push('Default language: ' + personality.language + '. Speak it unless the player clearly writes in another language.');
    for (const rule of personality.rules) lines.push('- ' + rule);
    if (personality.examples.length) {
        lines.push('Examples:');
        for (const ex of personality.examples) {
            lines.push('  Player: ' + ex.player + ' -> Bot: ' + ex.bot);
        }
    }
    return lines.join('\n');
}
