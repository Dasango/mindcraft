import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryDelta, deltaLine } from '../../dist/brain/index.js';

test('T17 inventoryDelta / deltaLine measure real item changes', () => {
    assert.deepEqual(inventoryDelta({ oak_log: 1, dirt: 4 }, { oak_log: 3, dirt: 4, stick: 2 }), { oak_log: 2, stick: 2 });
    assert.deepEqual(inventoryDelta({ oak_log: 3 }, {}), { oak_log: -3 });
    assert.equal(deltaLine({ oak_log: 2, dirt: -1 }), 'oak_log +2, dirt -1');
    assert.equal(deltaLine({}), 'no change');
});
