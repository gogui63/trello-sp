'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const SpOps = require('../js/sp-ops.js');

const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'sp-ops-vectors.json'), 'utf8'));

test('applyOp : vecteurs partagés', async (t) => {
  for (const v of vectors.applyOp) {
    await t.test(v.name, () => {
      const res = SpOps.applyOp(v.spData, v.op, { now: vectors.now });
      assert.equal(res.status, v.expect.status);
      if (v.expect.code) assert.equal(res.code, v.expect.code);
      if (v.expect.spData) assert.deepEqual(res.spData, v.expect.spData);
      if (v.expect.duplicate) assert.equal(res.duplicate, true);
    });
  }
});

test('applyOp ne modifie pas le spData reçu', () => {
  const spData = { initial: 3, current: 3, history: [] };
  const before = JSON.stringify(spData);
  SpOps.applyOp(spData, { id: 'X', type: 'consume', value: 1, authorName: 'A', createdAt: vectors.now }, { now: vectors.now });
  assert.equal(JSON.stringify(spData), before);
});

test('validateOp : vecteurs partagés', () => {
  for (const v of vectors.validateOp) {
    assert.equal(SpOps.validateOp(v.type, v.value) === null, v.valid, `${v.type} ${v.value}`);
  }
});

test('applyOp rejette plugin-data-full au-delà de la limite', () => {
  const history = [];
  for (let i = 0; i < 40; i++) {
    history.push({ date: vectors.now, change: -0.5, remaining: 10, type: 'decrement', note: 'Points consommés', author: 'Quelqu\'un de long', opId: 'OP' + i });
  }
  const spData = { initial: 34, current: 10, history };
  assert.ok(SpOps.serializedLength(spData) > SpOps.PLUGIN_DATA_LIMIT - 200);
  const res = SpOps.applyOp(spData, { id: 'NEW', type: 'consume', value: 1, authorName: 'A', createdAt: vectors.now }, { now: vectors.now });
  assert.deepEqual(res, { status: 'rejected', code: 'plugin-data-full' });
});

test('mergePending applique dans l\'ordre de création et ignore les rejets', () => {
  const ops = [
    { id: 'B', type: 'consume', value: 1, authorName: 'A', createdAt: '2026-12-22T09:02:00.000Z' },
    { id: 'A', type: 'set', value: 5, authorName: 'A', createdAt: '2026-12-22T09:01:00.000Z' },
    { id: 'C', type: 'set', value: 8, authorName: 'A', createdAt: '2026-12-22T09:03:00.000Z' }
  ];
  const res = SpOps.mergePending(null, ops, { now: vectors.now });
  assert.equal(res.initial, 5);
  assert.equal(res.current, 4);
  assert.deepEqual(res.history.map((h) => h.opId), ['A', 'B']);
});

test('adjust (UI) : increment et decrement sans opId', () => {
  const spData = { initial: 3, current: 3, history: [] };
  const up = SpOps.adjust(spData, 2, { date: vectors.now, author: 'A' });
  assert.equal(up.spData.current, 5);
  assert.equal(up.entry.type, 'increment');
  assert.equal(up.entry.note, 'Points ajoutés');
  assert.equal('opId' in up.entry, false);
  const down = SpOps.adjust(spData, -5, { date: vectors.now, author: 'A' });
  assert.equal(down.spData.current, 0);
  assert.equal(down.entry.change, -3);
});

test('adjust UI sans effet (déjà à 0) : pas d\'entrée « -0 », une opération garde la sienne', () => {
  const spData = { initial: 3, current: 0, history: [] };
  const meta = { date: '2026-12-22T10:00:00.000Z', author: 'Alice', note: '' };
  assert.equal(SpOps.adjust(spData, -1, meta).status, 'unchanged');
  const res = SpOps.adjust(spData, -1, Object.assign({ opId: 'A' }, meta));
  assert.equal(res.status, 'applied');
  assert.equal(res.entry.opId, 'A');
  assert.equal(res.entry.change, 0);
});
