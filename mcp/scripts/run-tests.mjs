// Builds the TypeScript sources, then runs every tests/unit/*.test.js with node --test.
// Test files are listed explicitly so this behaves the same in PowerShell, cmd, bash and
// OpenCode (no reliance on shell glob expansion).
// Usage: node scripts/run-tests.mjs [--no-build]
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

if (!process.argv.includes('--no-build')) {
    const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    const b = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], { cwd: root, stdio: 'inherit' });
    if (b.status !== 0) {
        console.error('build failed (tsc exit ' + b.status + ')');
        process.exit(b.status ?? 1);
    }
}

const dir = join(root, 'tests', 'unit');
const files = readdirSync(dir).filter(f => f.endsWith('.test.js')).sort().map(f => join('tests', 'unit', f));
if (!files.length) {
    console.error('no unit test files found in ' + dir);
    process.exit(1);
}
const t = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
process.exit(t.status ?? 1);
