import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.js';

test('first start creates settings, later starts keep them', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'home-guard-'));
  t.after(() => rmSync(dir, { recursive: true }));
  new Store(dir).ensureConfig();
  const first = new Store(dir).loadConfig();
  assert.match(first.homekit.pincode, /^\d{3}-\d{2}-\d{3}$/);
  new Store(dir).ensureConfig();
  assert.deepEqual(new Store(dir).loadConfig(), first);
});
