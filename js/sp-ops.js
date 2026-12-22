/*
 * sp-ops : logique pure d'application des opérations Story Points sur spData.
 *
 * Ce fichier existe en deux copies identiques, à garder synchronisées :
 *   - trello-plugin-sp/js/sp-ops.js            (navigateur : window.SpOps)
 *   - trello-burndown-chart/backend/src/sp/sp-ops.cjs (Node : module.exports)
 * Les deux repos testent ce fichier avec les mêmes vecteurs (sp-ops-vectors.json).
 *
 * Types d'opération (intentions) : set, consume, reestimate, update-initial.
 * Types d'entrée d'historique : set, decrement, increment, update-initial.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.SpOps = api;
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var INITIAL_VALUES = [1, 2, 3, 5, 8, 13, 21, 34];
  var MAX_POINTS = 34;
  // Trello refuse au-delà de 4096 caractères par couple carte/shared : on garde une marge.
  var PLUGIN_DATA_LIMIT = 4000;
  var OP_TYPES = ['set', 'consume', 'reestimate', 'update-initial'];

  function round1(n) {
    return Math.round(n * 10) / 10;
  }

  function isHalfStep(n) {
    return typeof n === 'number' && isFinite(n) && Math.round(n * 2) === n * 2;
  }

  // Renvoie null si l'intention est valide, sinon un message d'erreur.
  function validateOp(type, value) {
    if (OP_TYPES.indexOf(type) === -1) {
      return 'type inconnu : ' + type;
    }
    if (typeof value !== 'number' || !isFinite(value)) {
      return 'value doit être un nombre';
    }
    if (type === 'set' || type === 'update-initial') {
      if (INITIAL_VALUES.indexOf(value) === -1) {
        return 'value doit être dans ' + INITIAL_VALUES.join(', ');
      }
      return null;
    }
    if (!isHalfStep(value)) {
      return 'value doit être un multiple de 0.5';
    }
    if (type === 'consume' && (value <= 0 || value > MAX_POINTS)) {
      return 'value doit être dans ]0, ' + MAX_POINTS + ']';
    }
    if (type === 'reestimate' && (value < 0 || value > MAX_POINTS)) {
      return 'value doit être dans [0, ' + MAX_POINTS + ']';
    }
    return null;
  }

  function clone(spData) {
    return spData ? JSON.parse(JSON.stringify(spData)) : null;
  }

  function historyOf(spData) {
    return spData && Array.isArray(spData.history) ? spData.history : [];
  }

  function hasOp(spData, opId) {
    if (!opId) return false;
    var history = historyOf(spData);
    for (var i = 0; i < history.length; i++) {
      if (history[i] && history[i].opId === opId) return true;
    }
    return false;
  }

  function serializedLength(spData) {
    return JSON.stringify({ spData: spData }).length;
  }

  function makeEntry(meta, change, remaining, type, defaultNote) {
    var entry = {
      date: meta.date,
      change: round1(change),
      remaining: remaining,
      type: type,
      note: meta.note || defaultNote,
      author: meta.author || ''
    };
    if (meta.opId) entry.opId = meta.opId;
    if (meta.requestedAt) entry.requestedAt = meta.requestedAt;
    return entry;
  }

  function finish(next, entry) {
    if (serializedLength(next) > PLUGIN_DATA_LIMIT) {
      return { status: 'rejected', code: 'plugin-data-full' };
    }
    return { status: 'applied', spData: next, entry: entry };
  }

  /*
   * Ajustement relatif de current (actions de l'UI et consume).
   * current est borné à 0 ; change enregistre le delta réellement appliqué.
   */
  function adjust(spData, delta, meta) {
    if (!spData) return { status: 'rejected', code: 'not-estimated' };
    var next = clone(spData);
    next.history = historyOf(next);
    var current = Number(next.current) || 0;
    var newCurrent = round1(Math.max(0, current + delta));
    var applied = round1(newCurrent - current);
    // Ajustement de l'UI sans effet (déjà à 0) : pas d'entrée « -0 ». Une opération externe garde
    // son entrée, qui porte l'opId et empêche de la réappliquer.
    if (applied === 0 && !(meta && meta.opId)) return { status: 'unchanged', spData: spData };
    var type = delta > 0 ? 'increment' : 'decrement';
    var defaultNote = type === 'increment' ? 'Points ajoutés' : 'Points consommés';
    var entry = makeEntry(meta, applied, newCurrent, type, defaultNote);
    next.current = newCurrent;
    next.history.push(entry);
    return finish(next, entry);
  }

  function setInitial(spData, value, meta) {
    if (spData) return { status: 'rejected', code: 'already-estimated' };
    var entry = makeEntry(meta, 0, value, 'set', 'Estimation initiale définie');
    var next = { initial: value, current: value, history: [entry] };
    return finish(next, entry);
  }

  function updateInitial(spData, value, meta) {
    if (!spData) return { status: 'rejected', code: 'not-estimated' };
    var next = clone(spData);
    next.history = historyOf(next);
    var oldInitial = Number(next.initial) || 0;
    var entry = makeEntry(
      meta,
      value - oldInitial,
      next.current,
      'update-initial',
      'Estimation initiale modifiée (' + oldInitial + ' -> ' + value + ')'
    );
    next.initial = value;
    next.history.push(entry);
    return finish(next, entry);
  }

  function reestimate(spData, remaining, meta) {
    if (!spData) return { status: 'rejected', code: 'not-estimated' };
    var next = clone(spData);
    next.history = historyOf(next);
    var current = Number(next.current) || 0;
    var change = round1(remaining - current);
    var type = change >= 0 ? 'increment' : 'decrement';
    var entry = makeEntry(meta, change, remaining, type, 'Réestimation');
    next.current = remaining;
    next.history.push(entry);
    return finish(next, entry);
  }

  /*
   * Applique une opération de la file sur spData (null = carte non estimée).
   * op : { id, type, value, note, authorName, createdAt }
   * opts : { now: ISO string }
   * Résultat : { status: 'applied', spData, entry, duplicate? } | { status: 'rejected', code }
   * duplicate = true quand l'opId est déjà dans l'historique : rien n'est réécrit.
   */
  function applyOp(spData, op, opts) {
    if (hasOp(spData, op.id)) {
      return { status: 'applied', spData: spData, entry: null, duplicate: true };
    }
    if (validateOp(op.type, op.value)) {
      return { status: 'rejected', code: 'invalid-value' };
    }
    var meta = {
      date: (opts && opts.now) || new Date().toISOString(),
      author: op.authorName,
      note: op.note,
      opId: op.id,
      requestedAt: op.createdAt
    };
    switch (op.type) {
      case 'set': return setInitial(spData, op.value, meta);
      case 'consume': return adjust(spData, -op.value, meta);
      case 'reestimate': return reestimate(spData, op.value, meta);
      case 'update-initial': return updateInitial(spData, op.value, meta);
      default: return { status: 'rejected', code: 'invalid-value' };
    }
  }

  /*
   * État effectif : spData + opérations pas encore visibles, appliquées dans l'ordre.
   * Les opérations rejetées sont ignorées, comme le fera le plugin.
   */
  function mergePending(spData, ops, opts) {
    var current = spData || null;
    var sorted = (ops || []).slice().sort(function (a, b) {
      return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
    });
    for (var i = 0; i < sorted.length; i++) {
      var res = applyOp(current, sorted[i], opts);
      if (res.status === 'applied') current = res.spData;
    }
    return current;
  }

  return {
    INITIAL_VALUES: INITIAL_VALUES,
    MAX_POINTS: MAX_POINTS,
    PLUGIN_DATA_LIMIT: PLUGIN_DATA_LIMIT,
    OP_TYPES: OP_TYPES,
    round1: round1,
    validateOp: validateOp,
    hasOp: hasOp,
    serializedLength: serializedLength,
    adjust: adjust,
    setInitial: setInitial,
    updateInitial: updateInitial,
    reestimate: reestimate,
    applyOp: applyOp,
    mergePending: mergePending
  };
}));
