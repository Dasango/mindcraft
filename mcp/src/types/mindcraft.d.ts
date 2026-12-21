declare module '*src/agent/commands/index.js' {
    export interface MindcraftCommandDef {
        name: string;
        description?: string;
        operatorOnly?: boolean;
        params?: Record<string, unknown>;
    }
    export function getCommand(name: string): MindcraftCommandDef | undefined;
}

declare module '*src/agent/commands/target.js' {
    export const TARGET_FIELDS: readonly string[];
}
