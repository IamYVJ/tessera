// Page chrome outside the game: GoatCounter visitor count + "clear cache & reload".
// Every failure path is silent; nothing here can affect gameplay.

function showVisitorCount() {
  const box = document.querySelector('.visitor-counter');
  const out = document.getElementById('visitor-count');
  const tag = document.querySelector('script[data-goatcounter]');
  const endpoint = tag && tag.dataset.goatcounter;
  if (!box || !out || !endpoint) return;
  // Per-path (the GoatCounter site is shared across projects), all-time via a fixed ?start=
  // that also sidesteps a cached 404 on a fresh deploy.
  const path = window.location.pathname.replace(/index\.html$/, '');
  fetch(`${endpoint.replace(/\/count$/, '')}/counter/${encodeURIComponent(path)}.json?start=2026-01-01`)
    .then((r) => (r.ok ? r.json() : Promise.reject()))
    .then((d) => { if (d && d.count != null) { out.textContent = String(d.count); box.hidden = false; } })
    .catch(() => {});
}

function wireCacheReset() {
  const btn = document.getElementById('clear-cache');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = 'Clearing…';
    try {
      // Cache Storage + service worker only. NEVER touch localStorage/sessionStorage. The 'tessera.*' keys
      // hold this device's seat identity (tessera.clientId), the host's in-progress game (tessera.engine),
      // the resume session (tessera.session), the saved name (tessera.name) and the last room code (tessera.lastCode).
      // Clearing any of them would forfeit a seat or a live game.
      if (window.caches) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
      if (navigator.serviceWorker) await Promise.all((await navigator.serviceWorker.getRegistrations()).map((r) => r.unregister()));
    } catch { /* reload anyway */ }
    window.location.reload();
  });
}

showVisitorCount();
wireCacheReset();
