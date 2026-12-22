'use strict';

// Logique d'application et d'acquittement du plugin (js/sync.js) avec un faux `t` et un faux backend.
const test = require('node:test');
const assert = require('node:assert/strict');

globalThis.SpOps = require('../js/sp-ops.js');
globalThis.SP_CONFIG = { BACKEND_URL: 'https://backend.test', SYNC_INTERVAL_MS: 60000 };

function freshSync() {
  delete require.cache[require.resolve('../js/sync.js')];
  require('../js/sync.js');
  return globalThis.SpSync;
}

function fakeJwt(expSeconds) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ exp: expSeconds })}.sig`;
}

function fakeT(store, { board = 'board1', signedIn = true, setError = null, permission = 'write' } = {}) {
  const calls = { jwt: 0, set: [] };
  const t = {
    calls,
    getContext: () => ({ board, permissions: { board: permission } }),
    cards: () => Promise.resolve(Object.keys(store).map((id) => ({ id }))),
    isMemberSignedIn: () => signedIn,
    jwt: () => { calls.jwt += 1; return Promise.resolve(fakeJwt(Math.floor(Date.now() / 1000) + 900)); },
    get: (cardId) => Promise.resolve(store[cardId]),
    set: (cardId, vis, key, value) => {
      if (setError) return Promise.reject(new Error(setError));
      calls.set.push(cardId);
      store[cardId] = value;
      return Promise.resolve();
    }
  };
  return t;
}

function fakeBackend(leaseResponse, { fail = false } = {}) {
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url, body: init.body ? JSON.parse(init.body) : null, auth: init.headers.Authorization });
    if (fail) throw new TypeError('fetch failed');
    if (url.endsWith('/lease')) {
      return new Response(JSON.stringify(leaseResponse), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(null, { status: 204 });
  };
  return requests;
}

const future = () => new Date(Date.now() + 60000).toISOString();
const op = (id, cardId, type, value) => ({
  id, cardId, type, value, note: '', author: { fullName: 'Alice' }, createdAt: '2026-12-22T09:00:00.000Z'
});

test('applique les opérations dans l\'ordre puis acquitte', async () => {
  const SpSync = freshSync();
  const store = { c1: null };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'set', 5), op('B', 'c1', 'consume', 2)], leaseUntil: future() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(store.c1.initial, 5);
  assert.equal(store.c1.current, 3);
  assert.deepEqual(store.c1.history.map((h) => h.opId), ['A', 'B']);
  assert.equal(store.c1.history[1].author, 'Alice');
  const results = requests.filter((r) => r.url.includes('/result'));
  assert.deepEqual(results.map((r) => [r.url.split('/ops/')[1], r.body.status]), [['A/result', 'applied'], ['B/result', 'applied']]);
  assert.match(requests[0].auth, /^Bearer /);
  assert.equal(requests[0].url, 'https://backend.test/api/v1/sp/plugin/boards/board1/lease');
});

test('opération refusée : pas d\'écriture, rejet remonté avec son code', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'set', 5)], leaseUntil: future() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
  const res = requests.find((r) => r.url.includes('/result'));
  assert.deepEqual(res.body, { status: 'rejected', code: 'already-estimated' });
});

test('opId déjà présent : pas de réécriture, acquittement quand même', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 1, history: [{ opId: 'A', change: -2, remaining: 1, type: 'decrement' }] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'consume', 2)], leaseUntil: future() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
  assert.equal(store.c1.current, 1);
  assert.equal(requests.find((r) => r.url.includes('/result')).body.status, 'applied');
});

test('bail expiré : rien n\'est écrit ni acquitté', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: new Date(Date.now() + 1000).toISOString() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
  assert.equal(requests.filter((r) => r.url.includes('/result')).length, 0);
});

test('bail illisible (sans leaseMs, leaseUntil non ISO) : rien n\'est écrit', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: Date.now() + 60000 });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
});

test('erreur transitoire : les opérations suivantes de la carte attendent', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 8, current: 8, history: [] }, c2: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({
    ops: [op('A', 'c1', 'consume', 2), op('B', 'c1', 'reestimate', 5), op('C', 'c2', 'consume', 1)],
    leaseUntil: future()
  });
  const t = fakeT(store);
  const realSet = t.set;
  t.set = (cardId, ...rest) => (cardId === 'c1' ? Promise.reject(new Error('network')) : realSet(cardId, ...rest));
  await SpSync.syncBoard(t);
  assert.equal(store.c1.current, 8);
  assert.equal(store.c2.current, 2);
  const reported = requests.filter((r) => r.url.includes('/result')).map((r) => r.url.split('/ops/')[1]);
  assert.deepEqual(reported, ['C/result']);
});

test('horloge du poste en avance : leaseMs fait foi', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  // leaseUntil (heure serveur) déjà passé pour le poste, mais 60 s de bail restantes.
  fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: new Date(Date.now() - 120000).toISOString(), leaseMs: 60000 });
  await SpSync.syncBoard(fakeT(store));
  assert.equal(store.c1.current, 2);
});

test('écriture effacée par une écriture concurrente : pas d\'acquittement', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: future() });
  const t = fakeT(store);
  const realSet = t.set;
  // La popup réécrit sa copie juste après le t.set de la synchronisation.
  t.set = (cardId, ...rest) => realSet(cardId, ...rest).then(() => { store.c1 = { initial: 3, current: 2, history: [] }; });
  await SpSync.syncBoard(t);
  assert.equal(requests.filter((r) => r.url.includes('/result')).length, 0);
});

test('synchronisation longue : pas de second bail tant qu\'elle tourne', async () => {
  const SpSync = freshSync();
  let release;
  const gate = new Promise((r) => { release = r; });
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(url);
    await gate;
    return new Response(JSON.stringify({ ops: [], leaseUntil: null }), { status: 200 });
  };
  const t = fakeT({});
  const first = SpSync.syncBoard(t);
  SpSync.syncBoard(t);
  release();
  await first;
  assert.equal(requests.length, 1);
});

test('spData modifié entre lecture et écriture : pas d\'écrasement, pas d\'acquittement', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: future() });
  const t = fakeT(store);
  const realGet = t.get;
  let reads = 0;
  // Un autre membre écrit entre la première lecture et la relecture d'avant écriture.
  t.get = (cardId) => {
    reads += 1;
    if (reads === 2) store.c1 = { initial: 3, current: 1, history: [{ change: -2, remaining: 1, type: 'decrement' }] };
    return realGet(cardId);
  };
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
  assert.equal(store.c1.current, 1);
  assert.equal(requests.filter((r) => r.url.includes('/result')).length, 0);
});

test('opération sans identifiant : ignorée, sans écriture', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const bad = op(null, 'c1', 'consume', 1);
  fakeBackend({ ops: [bad], leaseUntil: future() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
});

test('carte absente du board chargé (archivée) : rien n\'est écrit', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c9', 'set', 5)], leaseUntil: future() });
  const t = fakeT(store);
  await SpSync.syncBoard(t);
  assert.equal(t.calls.set.length, 0);
  assert.equal(requests.filter((r) => r.url.includes('/result')).length, 0);
});

test('membre en lecture seule : aucun bail demandé', async () => {
  const SpSync = freshSync();
  const requests = fakeBackend({ ops: [], leaseUntil: null });
  await SpSync.syncBoard(fakeT({}, { permission: 'read' }));
  assert.equal(requests.length, 0);
});

test('limite Trello des 4096 caractères : rejet plugin-data-full', async () => {
  const SpSync = freshSync();
  const store = { c1: { initial: 3, current: 3, history: [] } };
  const requests = fakeBackend({ ops: [op('A', 'c1', 'consume', 1)], leaseUntil: future() });
  const t = fakeT(store, { setError: 'PluginData length of 4096 characters exceeded' });
  await SpSync.syncBoard(t);
  assert.deepEqual(requests.find((r) => r.url.includes('/result')).body, { status: 'rejected', code: 'plugin-data-full' });
});

test('un seul bail par board et par intervalle, JWT réutilisé', async () => {
  const SpSync = freshSync();
  const requests = fakeBackend({ ops: [], leaseUntil: null });
  const t = fakeT({});
  await Promise.all([SpSync.syncBoard(t), SpSync.syncBoard(t), SpSync.syncBoard(t)]);
  await SpSync.syncBoard(t);
  assert.equal(requests.filter((r) => r.url.endsWith('/lease')).length, 1);
  assert.equal(t.calls.jwt, 1);
});

test('backend injoignable ou membre non connecté : aucune erreur propagée', async () => {
  let SpSync = freshSync();
  fakeBackend(null, { fail: true });
  await assert.doesNotReject(SpSync.syncBoard(fakeT({})));

  SpSync = freshSync();
  const requests = fakeBackend({ ops: [], leaseUntil: null });
  await SpSync.syncBoard(fakeT({}, { signedIn: false }));
  assert.equal(requests.length, 0);
});
