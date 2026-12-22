/* global TrelloPowerUp, SpOps */

var t = TrelloPowerUp.iframe();

var ERRORS = {
  'plugin-data-full': 'Historique plein : Trello limite les données d\'une carte à 4096 caractères.',
  'already-estimated': 'La carte a déjà une estimation.',
  'not-estimated': 'Pose d\'abord l\'estimation initiale.'
};

function showError(code) {
  var el = document.getElementById('sp-error');
  el.textContent = ERRORS[code] || 'Enregistrement impossible.';
  el.hidden = false;
  t.sizeTo('#content');
}

// Enregistre le résultat de SpOps, ou affiche l'erreur sans fermer la popup.
function save(res) {
  if (res.status === 'unchanged') {
    t.closePopup();
    return Promise.resolve();
  }
  if (res.status !== 'applied') {
    showError(res.code);
    return Promise.resolve();
  }
  return t.set('card', 'shared', 'spData', res.spData)
    .then(function() {
      t.closePopup();
    })
    .catch(function(err) {
      showError(/4096|PluginData length/i.test(String(err && err.message)) ? 'plugin-data-full' : null);
    });
}

t.render(function() {
  return t.get('card', 'shared', 'spData')
  .then(function(spData) {
    if (!spData) {
      document.getElementById('setup-title').textContent = 'Estimation initiale (Fibonacci) :';
      document.getElementById('initial-setup').style.display = 'block';
      document.getElementById('decrement-points').style.display = 'none';
      document.getElementById('cancel-setup').style.display = 'none';
    } else {
      document.getElementById('initial-setup').style.display = 'none';
      document.getElementById('decrement-points').style.display = 'block';

      var current = spData.current || 0;
      var initial = spData.initial || 1;
      var percentage = Math.min(100, (current / initial) * 100);

      document.getElementById('current-display').textContent = current;
      document.getElementById('initial-display').textContent = initial;
      document.getElementById('progress-bar').style.width = percentage + '%';
    }
  })
  .then(function() {
    t.sizeTo('#content');
  });
});

function meta(member, note) {
  return { date: new Date().toISOString(), author: member.fullName, note: note || '' };
}

// Calcule le nouvel état puis l'enregistre. spData est relu juste avant l'écriture : si une
// opération externe (ou un autre membre) l'a modifié entre-temps, le calcul est refait sur la
// version à jour, pour ne pas effacer son entrée d'historique.
function commit(compute) {
  return t.member('fullName')
  .then(function(member) {
    return t.get('card', 'shared', 'spData')
    .then(function(base) {
      var res = compute(base || null, member);
      return t.get('card', 'shared', 'spData')
      .then(function(latest) {
        if (JSON.stringify(latest || null) !== JSON.stringify(base || null)) {
          res = compute(latest || null, member);
        }
        return save(res);
      });
    });
  });
}

// Helper to adjust points (delta can be positive or negative)
function performAdjustment(delta, note) {
  if (isNaN(delta) || delta === 0) return Promise.resolve();
  // Carte sans estimation : SpOps.adjust renvoie not-estimated, affiché par save.
  return commit(function(spData, member) {
    return SpOps.adjust(spData, delta, meta(member, note));
  });
}

// Event delegation for Fibonacci buttons (Set OR Update Initial)
document.querySelector('.fibonacci-grid').addEventListener('click', function(event) {
  if (event.target.classList.contains('fib-button')) {
    var newInitial = parseInt(event.target.getAttribute('data-value'), 10);

    return commit(function(spData, member) {
      return spData
        ? SpOps.updateInitial(spData, newInitial, meta(member))
        : SpOps.setInitial(null, newInitial, meta(member));
    });
  }
});

// Quick Action buttons
document.querySelectorAll('.btn-quick').forEach(function(btn) {
  btn.addEventListener('click', function() {
    var delta = parseFloat(this.getAttribute('data-val'));
    return performAdjustment(delta, null);
  });
});

document.getElementById('submit-decrement').addEventListener('click', function() {
  var delta = parseFloat(document.getElementById('consume-points').value);
  var note = document.getElementById('consume-note').value;
  return performAdjustment(delta, note);
});

// Toggle to Edit Initial
document.getElementById('edit-initial').addEventListener('click', function() {
  document.getElementById('setup-title').textContent = 'Modifier l\'estimation initiale :';
  document.getElementById('initial-setup').style.display = 'block';
  document.getElementById('decrement-points').style.display = 'none';
  document.getElementById('cancel-setup').style.display = 'block';
  t.sizeTo('#content');
});

document.getElementById('cancel-setup').addEventListener('click', function() {
  document.getElementById('initial-setup').style.display = 'none';
  document.getElementById('decrement-points').style.display = 'block';
  t.sizeTo('#content');
});

document.getElementById('reset-points').addEventListener('click', function() {
  return t.remove('card', 'shared', 'spData')
  .then(function() {
    t.closePopup();
  });
});
