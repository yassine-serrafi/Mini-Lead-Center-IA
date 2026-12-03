// Session de l'espace équipe : bouton de fermeture, expiration et retour à la page de connexion.
// Chargé avant les autres scripts pour intercepter les réponses « session expirée ».
(() => {
    'use strict';
    // L'application peut être publiée à la racine ou sous un dossier : toutes ses adresses partent de là
    const base = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1);
    const withBase = (url) => (typeof url === 'string' && /^\/(?!\/)/.test(url) ? base + url.slice(1) : url);
    window.appPath = withBase;
    if (location.protocol === 'file:') return; // documentation ouverte directement depuis le disque

    const originalFetch = window.fetch.bind(window);
    let leaving = false;
    let active = false;

    function toLogin() {
        if (leaving) return;
        leaving = true;
        const page = `/${location.pathname.slice(base.length)}`;
        location.replace(`${withBase('/connexion')}?suite=${encodeURIComponent(page)}${location.hash}`);
    }

    window.fetch = async (url, options) => {
        const res = await originalFetch(withBase(url), options);
        if (res.headers.get('X-Session') === 'expired') toLogin();
        return res;
    };

    const check = () => window.fetch('/session/etat', { cache: 'no-store' }).catch(() => { /* serveur arrêté : on attend */ });

    // La session ne reste ouverte que si quelqu'un se sert réellement de la page
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((type) =>
        addEventListener(type, () => { active = true; }, { passive: true, capture: true }));
    setInterval(() => {
        if (!active) return;
        active = false;
        window.fetch('/session/ping', { method: 'POST' }).catch(() => { });
    }, 60000);
    window.checkSession = check; // appelé quand le temps réel est refusé : pas de réessais en rafale
    setInterval(check, 20000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
    addEventListener('pageshow', (e) => { if (e.persisted) check(); });

    document.addEventListener('click', async (e) => {
        if (!e.target.closest('[data-logout]')) return;
        e.preventDefault();
        try { await originalFetch(withBase('/session/fin'), { method: 'POST' }); } catch (err) { /* la page de connexion le dira */ }
        leaving = true;
        location.replace(withBase('/connexion'));
    });
})();
