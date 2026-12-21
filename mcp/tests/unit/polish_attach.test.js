import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, mkdirSync } from 'fs';
import os from 'os';
import path from 'path';
import { takeLease } from '../../dist/brain/index.js';
import { MindServerBridge } from '../../dist/bridge/index.js';

test('T19 only one brain holds the lease; it passes on when the holder goes quiet', () => {
    const f = path.join(mkdtempSync(path.join(os.tmpdir(), 'lease-')), 'brain-lease.json');
    assert.equal(takeLease(f, 111, 1000).held, true);
    assert.equal(takeLease(f, 222, 3000).held, false, 'second instance observes');
    assert.equal(takeLease(f, 111, 5000).held, true, 'holder renews');
    assert.equal(takeLease(f, 222, 14000).held, false);
    assert.equal(takeLease(f, 222, 16000).held, true, 'stale after 10 s -> taken over');
});

test('T19 a second bridge attaches to the log of bots another instance spawned (new lines only)', () => {
    const data = mkdtempSync(path.join(os.tmpdir(), 'mcpdata-'));
    const store_dir = path.join(data, 'bots'); mkdirSync(store_dir);
    const log = path.join(data, 'main.log');
    writeFileSync(log, 'old line\n');
    writeFileSync(path.join(data, 'running.json'), JSON.stringify({ mindserver_port: 8099, log_path: log, username: 'andy' }));
    const b = new MindServerBridge({ mindserverPort: 8099, storeDir: store_dir, socketFactory: () => ({ on() { return this; }, emit() {} }) });
    b.log = () => {};
    const r = b.attachRunningLog();
    assert.equal(r.attached, true);
    assert.equal(b._log_offset, 'old line\n'.length, 'does not replay old chat');
    clearInterval(b._log_timer);
    const other = new MindServerBridge({ mindserverPort: 8100, storeDir: store_dir, socketFactory: () => ({ on() { return this; }, emit() {} }) });
    assert.equal(other.attachRunningLog().attached, false, 'another MindServer port is not attached');
});
