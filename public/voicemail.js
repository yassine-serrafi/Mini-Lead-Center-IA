/* ============================================================
   Mini Lead Center — VuePro : messagerie vocale (appels venus de hors de France).
   Module autonome : écoute « vuepro:page », outils communs de vuepro.js.
   ============================================================ */
(() => {
    'use strict';
    const { api, esc, toast, socket, fmtDate } = window.VuePro;
    const $ = (id) => document.getElementById(id);
    const BASE = '/api/telephony/voicemail';
    let visible = false, drawn = '';

    // « anonymous » et +266696687 sont les écritures d'un numéro masqué
    const caller = (phone) => (!/^\+/.test(phone) || phone === '+266696687' ? 'Numéro masqué' : phone);
    const duration = (s) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);
    const url = (id, download) => window.appPath(`/api/telephony/calls/${encodeURIComponent(id)}/recording${download ? '?download=1' : ''}`);

    function skeleton(root) {
        root.innerHTML = `
        <div class="card card-pad">
            <div class="toggle-row"><div><div class="t-name">📼 Répondeur pour les appels venus de hors de France</div>
                <div class="t-desc">Les appels français (+33 et outre-mer) restent pour Thomas. Les autres, et les numéros masqués, entendent l'annonce puis laissent un message.</div></div>
                <label class="switch"><input type="checkbox" id="vm-enabled"><span class="slider"></span></label></div>
            <div class="field mt"><label for="vm-greeting">Annonce lue par une voix d'homme anglaise</label>
                <textarea id="vm-greeting" rows="2" maxlength="500"></textarea></div>
            <div class="field wa-number"><label for="vm-max">Durée maximale d'un message (secondes)</label>
                <input id="vm-max" type="number" min="15" max="300"></div>
            <div class="btn-row"><button class="btn primary" id="vm-save">💾 Enregistrer</button></div>
            <div class="hint mt-sm" id="vm-retention"></div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Messages reçus</h2><button class="btn sm ghost" id="vm-refresh">↻</button></div>
            <div id="vm-list"></div>
        </div>`;
        $('vm-save').addEventListener('click', () => save());
        $('vm-enabled').addEventListener('change', () => save(true));
        $('vm-refresh').addEventListener('click', () => load(false, true));
        const list = $('vm-list');
        // Écouter vaut lecture : sans redessiner la liste, qui couperait le son
        list.addEventListener('play', async (e) => {
            const row = e.target.closest('[data-id]');
            if (!row || !row.querySelector('.vm-new')) return;
            row.querySelector('.vm-new').remove();
            try { await api('POST', `${BASE}/${encodeURIComponent(row.dataset.id)}/heard`, {}); } catch { /* réessayé à la prochaine écoute */ }
            loadUnread();
        }, true);
        list.addEventListener('click', async (e) => {
            const button = e.target.closest('[data-action]');
            if (!button) return;
            const id = button.closest('[data-id]').dataset.id;
            button.disabled = true;
            try {
                if (button.dataset.action === 'delete') {
                    if (!window.confirm('Supprimer ce message et son audio ?')) return;
                    await api('DELETE', `/api/telephony/calls/${encodeURIComponent(id)}`);
                } else {
                    await api('POST', `${BASE}/${encodeURIComponent(id)}/${button.dataset.action}`, {});
                }
                await load(false, true);
                loadUnread();
            } catch (err) { toast(err.message, 'err'); }
            finally { button.disabled = false; }
        });
    }

    async function save(onlySwitch) {
        try {
            const body = onlySwitch ? { foreignEnabled: $('vm-enabled').checked }
                : { foreignEnabled: $('vm-enabled').checked, greeting: $('vm-greeting').value, maxSeconds: Number($('vm-max').value) };
            const r = await api('POST', `${BASE}/settings`, body);
            if (!onlySwitch) { $('vm-greeting').value = r.settings.greeting; $('vm-max').value = r.settings.maxSeconds; }
            toast(onlySwitch ? `Répondeur ${r.settings.foreignEnabled ? 'activé' : 'coupé : Thomas décroche pour tout le monde'}.` : 'Enregistré ✅', 'ok');
        } catch (e) { toast(e.message, 'err'); if (onlySwitch) $('vm-enabled').checked = !$('vm-enabled').checked; }
    }

    function draw(items) {
        $('vm-list').innerHTML = items.length ? items.map((m) => `
            <div class="vm-row" data-id="${esc(m.id)}">
                <div class="vm-head">
                    <div><b>${esc(m.name || caller(m.phone))}</b>${m.name ? ` <span class="muted">${esc(caller(m.phone))}</span>` : ''}
                        <div class="muted small">${fmtDate(m.at)} · ${duration(m.durationSec)}</div></div>
                    ${m.heard ? '' : '<span class="badge brand vm-new">nouveau</span>'}
                </div>
                <div class="vm-actions">
                    ${m.audio ? `<audio controls preload="none" src="${url(m.id)}"></audio>
                        <a class="btn sm ghost" href="${url(m.id, true)}">⬇️ Télécharger</a>`
                : m.pending ? '<span class="muted small">Message resté chez Twilio.</span><button type="button" class="btn sm" data-action="fetch">Récupérer</button>'
                    : '<span class="muted small">Audio supprimé (durée de conservation dépassée).</span>'}
                    <button type="button" class="btn sm danger" data-action="delete">🗑️ Supprimer</button>
                </div>
            </div>`).join('') : '<div class="empty small">Aucun message pour le moment.</div>';
    }

    async function load(settings, force) {
        if (!$('vm-list')) return;
        let state;
        try { state = await api('GET', BASE); } catch (e) { $('vm-list').innerHTML = `<div class="note warn">${esc(e.message)}</div>`; return; }
        if (settings) {
            $('vm-enabled').checked = state.settings.foreignEnabled;
            $('vm-greeting').value = state.settings.greeting;
            $('vm-max').value = state.settings.maxSeconds;
            $('vm-retention').textContent = `${state.retentionDays > 0 ? `Audio gardé ${state.retentionDays} jours sur le serveur puis supprimé` : 'Audio gardé sur le serveur sans limite de durée'} (réglage des enregistrements). Il est effacé chez Twilio dès qu'il est rapatrié.`;
        }
        const signature = JSON.stringify(state.items);
        const playing = [...$('vm-list').querySelectorAll('audio')].some((a) => !a.paused);
        if (force || (signature !== drawn && !playing)) { drawn = signature; draw(state.items); }
    }

    async function loadUnread() {
        const pill = $('nav-vm-unread');
        if (!pill) return;
        try {
            const { unread } = await api('GET', `${BASE}/unread`);
            pill.hidden = !unread;
            pill.textContent = unread;
        } catch { /* hors ligne : silencieux */ }
    }

    function open(name) {
        visible = name === 'voicemail';
        const root = $('voicemail-root');
        if (!visible || !root) return;
        if (!$('vm-list')) skeleton(root);
        drawn = '';
        load(true);
    }
    document.addEventListener('vuepro:page', (e) => open(e.detail?.page || e.detail));
    if (location.hash === '#voicemail') open('voicemail'); // lien direct
    socket.on('voicemail_update', () => { loadUnread(); if (visible) load(); });
    setInterval(() => { if (document.hidden) return; loadUnread(); if (visible) load(); }, 20000);
    loadUnread();
})();
