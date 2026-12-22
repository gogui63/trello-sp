/*
 * Synchronisation avec le backend trello-sp : applique avec t.set les opérations Story Points
 * mises en file par les clients externes (skill, MCP, scripts), puis acquitte.
 *
 *  1. POST /api/v1/sp/plugin/boards/{idBoard}/lease (JWT t.jwt()) : opérations du board, sous bail de 60 s.
 *  2. Pour chaque opération, dans l'ordre : t.get de la carte, SpOps.applyOp, t.set, puis /result.
 *
 * Appelé seulement depuis l'iframe connecteur (index.html), qui vit tant que le board est ouvert :
 * une popup peut être fermée entre t.set et /result. Le backend ne loue jamais deux fois les
 * opérations d'une même carte en même temps.
 *
 * Un seul bail par board et par SYNC_INTERVAL_MS. Backend injoignable, membre non connecté, en
 * lecture seule, ou erreur : on ne fait rien, le Power-Up fonctionne comme avant.
 */
(function (root) {
  'use strict';

  var runs = {};
  var jwtCache = {}; // par board : un JWT t.jwt() porte l'idBoard de son contexte
  var warned = false;

  function config() {
    return root.SP_CONFIG || {};
  }

  function warnOnce(msg, err) {
    if (warned) return;
    warned = true;
    console.warn('[trello-sp] ' + msg, err && err.message ? err.message : err);
  }

  function jwtExpiry(token) {
    try {
      var payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(atob(payload)).exp * 1000;
    } catch (e) {
      return 0;
    }
  }

  function getJwt(t, idBoard) {
    var cached = jwtCache[idBoard];
    if (cached && cached.expires - 60000 > Date.now()) return Promise.resolve(cached.token);
    return t.jwt({}).then(function (token) {
      jwtCache[idBoard] = { token: token, expires: jwtExpiry(token) };
      return token;
    });
  }

  var REQUEST_TIMEOUT_MS = 15000;

  function post(path, jwt, body) {
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS) : null;
    return fetch(config().BACKEND_URL.replace(/\/$/, '') + path, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.status === 204 ? null : res.json();
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  function report(t, idBoard, opId, body) {
    return getJwt(t, idBoard).then(function (jwt) {
      return post('/api/v1/sp/plugin/ops/' + encodeURIComponent(opId) + '/result', jwt, body);
    });
  }

  function isSizeError(err) {
    return /4096|PluginData length/i.test(String(err && err.message ? err.message : err));
  }

  // Bail encore valable avec 5 s de marge. deadline est en heure locale (voir doSync).
  function leaseValid(deadline) {
    return isFinite(deadline) && Date.now() < deadline - 5000;
  }

  // Résout true si l'opération est terminée (appliquée ou rejetée), false sinon.
  function applyOne(t, idBoard, op, deadline) {
    // Opération sans identifiant : impossible à dédoublonner ni à acquitter, on l'ignore.
    if (!op || typeof op.id !== 'string' || !op.id || typeof op.cardId !== 'string') return Promise.resolve(true);
    // Bail illisible, expiré ou presque : ne rien écrire, l'opération sera reproposée.
    if (!leaseValid(deadline)) return Promise.resolve(false);
    var base;
    return t.get(op.cardId, 'shared', 'spData').then(function (spData) {
      base = JSON.stringify(spData || null);
      var res = root.SpOps.applyOp(spData || null, {
        id: op.id,
        type: op.type,
        value: op.value,
        note: op.note,
        authorName: op.author && op.author.fullName,
        createdAt: op.createdAt
      }, { now: new Date().toISOString() });

      if (res.status === 'rejected') {
        return report(t, idBoard, op.id, { status: 'rejected', code: res.code }).then(function () { return true; });
      }
      if (res.status !== 'applied') return false;
      if (res.duplicate) return reportApplied(t, idBoard, op, res);
      // Bail expiré pendant la lecture : un autre membre a pu reprendre l'opération.
      if (!leaseValid(deadline)) return false;
      // Relecture juste avant d'écrire : si spData a changé (popup, autre membre), on n'écrase pas,
      // l'opération sera reproposée au prochain bail. t.set reste non atomique (voir la doc).
      return t.get(op.cardId, 'shared', 'spData').then(function (latest) {
        if (JSON.stringify(latest || null) !== base) return 'changed';
        return t.set(op.cardId, 'shared', 'spData', res.spData);
      }).then(function (outcome) {
        if (outcome === 'changed') return null;
        // t.set n'est pas atomique : une écriture concurrente (popup) a pu effacer l'entrée.
        // Sans opId relu, pas d'acquittement : l'opération sera reproposée et réappliquée.
        return t.get(op.cardId, 'shared', 'spData');
      }).then(function (written) {
        if (written === null || !root.SpOps.hasOp(written, op.id)) return false;
        return reportApplied(t, idBoard, op, res);
      });
    }).catch(function (err) {
      if (isSizeError(err)) {
        return report(t, idBoard, op.id, { status: 'rejected', code: 'plugin-data-full' }).then(function () { return true; });
      }
      warnOnce('application impossible, nouvel essai au prochain bail', err);
      return false;
    });
  }

  function reportApplied(t, idBoard, op, res) {
    return report(t, idBoard, op.id, {
          status: 'applied',
          appliedAt: res.entry ? res.entry.date : new Date().toISOString(),
      remaining: res.spData.current
    }).then(function () { return true; });
  }

  function doSync(t, idBoard) {
    var requestedAt = Date.now();
    return getJwt(t, idBoard)
      .then(function (jwt) {
        return post('/api/v1/sp/plugin/boards/' + encodeURIComponent(idBoard) + '/lease', jwt);
      })
      .then(function (lease) {
        var ops = (lease && lease.ops) || [];
        if (ops.length === 0) return;
        // Cartes ouvertes du board chargé : pour une carte absente (archivée, déplacée entre-temps),
        // t.get renverrait undefined et un set écraserait son historique. On ne la touche pas.
        var cardsLoaded = typeof t.cards === 'function'
          ? t.cards('id').then(function (cards) {
            var ids = {};
            (cards || []).forEach(function (c) { ids[c.id] = true; });
            return ids;
          })
          : Promise.resolve(null);
        // Échéance en heure locale à partir de la durée du bail (leaseMs) : insensible au décalage
        // d'horloge du poste. Compte depuis l'envoi de la requête, par prudence.
        var deadline = lease && typeof lease.leaseMs === 'number'
          ? requestedAt + lease.leaseMs
          : Date.parse(lease && lease.leaseUntil);
        // Une opération non terminée bloque les suivantes de sa carte : l'ordre de création est garanti.
        var blocked = {};
        return cardsLoaded.then(function (loaded) {
          return ops.reduce(function (chain, op) {
            return chain.then(function () {
              if (blocked[op.cardId]) return;
              if (loaded && !loaded[op.cardId]) {
                blocked[op.cardId] = true;
                return;
              }
              return applyOne(t, idBoard, op, deadline).then(function (done) {
                if (!done) blocked[op.cardId] = true;
              });
            });
          }, Promise.resolve());
        });
      });
  }

  function syncBoard(t) {
    try {
      if (!config().BACKEND_URL || typeof t.jwt !== 'function') return Promise.resolve();
      if (typeof t.isMemberSignedIn === 'function' && !t.isMemberSignedIn()) return Promise.resolve();
      var context = t.getContext() || {};
      var idBoard = context.board;
      if (!idBoard) return Promise.resolve();
      // Observateur ou membre en lecture seule : t.set échouerait, le bail bloquerait les autres membres.
      if (context.permissions && context.permissions.board && context.permissions.board !== 'write') {
        return Promise.resolve();
      }
      var run = runs[idBoard];
      var interval = config().SYNC_INTERVAL_MS || 60000;
      // Une seule synchronisation à la fois par board ; l'intervalle court à partir de sa fin.
      // Une synchronisation bloquée (appel Trello sans réponse) est abandonnée après 3 intervalles.
      if (run && !run.finishedAt && Date.now() - run.startedAt < 3 * interval) return run.promise;
      if (run && run.finishedAt && Date.now() - run.finishedAt < interval) return run.promise;
      var current = { startedAt: Date.now(), finishedAt: 0, promise: null };
      current.promise = doSync(t, idBoard).catch(function (err) {
        warnOnce('backend injoignable, opérations externes non appliquées', err);
      }).then(function () {
        current.finishedAt = Date.now();
      });
      runs[idBoard] = current;
      return current.promise;
    } catch (err) {
      warnOnce('synchronisation désactivée', err);
      return Promise.resolve();
    }
  }

  root.SpSync = { syncBoard: syncBoard };
}(typeof self !== 'undefined' ? self : globalThis));
