/* global TrelloPowerUp */

var ICON = './icon.svg';

// Synchronisation avec le backend (js/sync.js). Sans sync.js (404, cache périmé), le Power-Up
// fonctionne comme avant.
// En plus des rappels de Trello, un minuteur relance la synchronisation tant que le board est
// ouvert : sur un board sans carte estimée, aucun badge dynamique ne le ferait.
var lastContext = null;
var syncTimer = null;

function sync(t) {
  if (!window.SpSync) return;
  lastContext = t;
  window.SpSync.syncBoard(t);
  if (!syncTimer) {
    var interval = (window.SP_CONFIG && window.SP_CONFIG.SYNC_INTERVAL_MS) || 60000;
    syncTimer = setInterval(function() {
      try {
        if (lastContext) window.SpSync.syncBoard(lastContext);
      } catch (e) {
        // Contexte Trello périmé : le prochain rappel de Trello en fournira un neuf.
      }
    }, interval);
  }
}

TrelloPowerUp.initialize({
  'card-badges': function(t, options) {
    sync(t);
    return t.get('card', 'shared', 'spData')
    .then(function(spData) {
      if (!spData || spData.current === undefined) {
        return [];
      }
      // Badge dynamique : Trello le rappelle toutes les `refresh` secondes tant que le board est
      // ouvert. Chaque rappel relance la synchronisation (au plus une par board et par minute) et
      // relit spData, pour afficher les opérations appliquées entre-temps.
      return [{
        dynamic: function() {
          sync(t);
          return t.get('card', 'shared', 'spData')
          .then(function(fresh) {
            // Carte réinitialisée : un badge dynamique vide ({}) est masqué par Trello.
            if (!fresh || fresh.current === undefined) return {};
            return {
              text: fresh.current.toString() + ' SP',
              color: fresh.current > 0 ? 'blue' : 'green',
              refresh: 60
            };
          });
        }
      }];
    });
  },
  'card-detail-badges': function(t, options) {
    return t.get('card', 'shared', 'spData')
    .then(function(spData) {
      if (!spData || spData.current === undefined) {
        return [];
      }
      return [{
        title: 'Story Points',
        text: spData.current.toString() + ' / ' + spData.initial.toString(),
        color: spData.current > 0 ? 'blue' : 'green',
        callback: function(t) {
          return t.popup({
            title: 'Manage Story Points',
            url: './popup.html',
          });
        }
      }];
    });
  },
  'card-buttons': function(t, options) {
    return [{
      icon: ICON,
      text: 'Story Points',
      callback: function(t) {
        return t.popup({
          title: 'Manage Story Points',
          url: './popup.html',
        });
      }
    }];
  },
  'card-back-section': function(t, options) {
    sync(t);
    return {
      title: 'Story Points History',
      icon: ICON,
      content: {
        type: 'iframe',
        url: t.signUrl('./section.html'),
        height: 230
      }
    };
  }
});
