/*
 * Configuration du Power-Up (pas de build : valeur en dur, ce n'est pas un secret).
 * BACKEND_URL : domaine public du backend trello-sp, qui ne sert que /api/v1/sp/plugin/.
 * Pour tester en local, pointer BACKEND_URL vers le tunnel du backend local, sans le committer.
 */
window.SP_CONFIG = {
  BACKEND_URL: 'https://trello-sp.dev.welyb.fr',
  // Un seul appel au backend par board et par intervalle, quel que soit le nombre de cartes affichées.
  SYNC_INTERVAL_MS: 60000
};
