/* ============================================================
   Mini Lead Center — VuePro : SMS de la ligne Twilio (envoi, suivi, réception).
   Aucune IA : les messages sont écrits par l'équipe.
   Module autonome : écoute « vuepro:page », outils communs de vuepro.js.
   ============================================================ */
(() => {
    'use strict';
    const { api, esc, toast, socket, fmtDate, fmtAgo, nf } = window.VuePro;
    const T = window.SmsText;
    const $ = (id) => document.getElementById(id);
    const BASE = '/api/telephony/sms';
    const PRICE_FR = 0.0798; // $ par segment vers la France (tarif Twilio, 11/2026)
    const usd = (n) => `${Number(n).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} $`;
    const BADGE = { delivered: 'green', sent: 'blue', received: 'blue', queued: 'amber', accepted: 'amber', scheduled: 'amber', sending: 'amber', en_cours: 'amber', incertain: 'amber', failed: 'red', undelivered: 'red' };
    const state = { info: null, templates: [], templateId: '', senderChosen: false, phone: '', filter: 'received', threads: [] };
    let page = '';

    // Les réponses 409 portent un indicateur (doublon, remplacement) : on garde tout
    async function post(url, body) {
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
        let data = null;
        try { data = await res.json(); } catch { /* réponse vide */ }
        return { ok: res.ok, data: data || {}, error: res.ok ? '' : (data?.error || `Erreur ${res.status}`) };
    }
    function destination(raw) {
        let s = String(raw || '').replace(/[\s.\-()]/g, '');
        if (/^00\d+$/.test(s)) s = `+${s.slice(2)}`;
        else if (/^0\d{9}$/.test(s)) s = `+33${s.slice(1)}`;
        s = s.replace(/^\+330(\d{9})$/, '+33$1');
        return /^\+[1-9]\d{6,14}$/.test(s) ? s : '';
    }
    const badge = (m) => `<span class="badge ${BADGE[m.status] || ''}">${esc(m.statusLabel)}</span>`;
    function counterText(text, phone) {
        const m = T.measure(text);
        if (!m.length) return '0 caractère';
        const cost = T.countryOfNumber(phone) === 'FR' || !phone ? ` · ≈ ${usd(m.segments * PRICE_FR)}` : '';
        return `${m.length} caractère${m.length > 1 ? 's' : ''} · ${m.segments} SMS${cost}`;
    }

    // ---------- État de la ligne (commun aux deux écrans) ----------
    function lineHtml(info) {
        if (!info.configured) return '<div class="note warn">Twilio n\'est pas configuré. Renseignez le compte et le numéro dans <a class="link" href="#tel-config">Config. téléphonique</a>.</div>';
        const reception = {
            active: ['on', 'Réception activée', 'Les SMS envoyés à votre numéro arrivent dans « SMS reçus ».'],
            inactive: ['wait', 'Réception pas encore activée', 'Cliquez sur « Activer la réception » pour recevoir les SMS en direct.'],
            autre: ['wait', 'Réception dirigée ailleurs', `Les SMS partent vers ${esc(info.other || '')}.`],
            introuvable: ['off', 'Numéro introuvable chez Twilio', 'Vérifiez le numéro dans Config. téléphonique.'],
            inconnue: ['wait', 'Réception inconnue', '']
        }[info.reception] || ['wait', 'Réception inconnue', ''];
        const credit = info.balance === null || info.balance === undefined ? ''
            : ` · solde ${usd(info.balance)}${info.currency === 'USD' ? ` (environ ${nf(Math.floor(info.balance / PRICE_FR))} SMS vers la France)` : ''}`;
        const notes = [
            info.error ? `❌ ${esc(info.error)}` : '',
            info.emergencyStop ? '🛑 Arrêt d\'urgence actif : aucun SMS ne part.' : '',
            info.localMode ? '🧪 Mode local : aucun envoi réel.' : '',
            info.trial ? 'Compte Twilio d\'essai : envois limités aux numéros vérifiés.' : '',
            info.smsCapable === false && !info.error ? 'Ce numéro ne gère pas les SMS.' : '',
            !info.publicUrlOk ? 'URL publique HTTPS absente : ni réception en direct ni suivi de remise.' : ''
        ].filter(Boolean);
        return `<div class="card card-pad">
            <div class="sms-line">
                <div class="conn-line"><span class="dot ${reception[0]}"></span><div><b>${esc(info.number)}</b> · ${reception[1]}
                    <div class="muted">${reception[2]}</div>
                    <div class="muted">${nf(info.sentToday)} / ${nf(info.maxPerDay)} SMS aujourd'hui${credit}</div></div></div>
                <div class="btn-row">
                    ${['inactive', 'autre'].includes(info.reception) ? '<button class="btn primary" data-sms="reception">📥 Activer la réception</button>' : ''}
                    <button class="btn" data-sms="sync">↻ Synchroniser avec Twilio</button>
                </div>
            </div>
            ${notes.map((n) => `<div class="note warn mt-sm">${n}</div>`).join('')}
        </div>`;
    }

    async function loadLine(id) {
        const box = $(id);
        if (!box) return;
        try { state.info = await api('GET', `${BASE}/state`); }
        catch (e) { box.innerHTML = `<div class="note warn">❌ ${esc(e.message)}</div>`; return; }
        box.innerHTML = lineHtml(state.info);
        return state.info;
    }

    async function syncLine(line, name, reload) {
        if (page !== name || !line?.configured || line.localMode) return;
        const result = await post(`${BASE}/sync`).catch(() => null);
        if (result?.ok && !result.data.skipped && page === name) await reload();
    }

    async function lineAction(action) {
        if (action === 'sync') {
            const r = await post(`${BASE}/sync`, { force: true });
            toast(r.ok ? `Synchronisé : ${r.data.added} nouveau(x) SMS.` : r.error, r.ok ? 'ok' : 'err');
        }
        if (action === 'reception') {
            let r = await post(`${BASE}/reception`);
            if (r.data.needsConfirm && window.confirm(`${r.error}\n\nRemplacer ?`)) r = await post(`${BASE}/reception`, { replace: true });
            if (!r.data.needsConfirm) toast(r.ok ? 'Réception activée ✅' : r.error, r.ok ? 'ok' : 'err');
        }
        refresh();
    }

    // ============================================================
    // ENVOYER UN SMS
    // ============================================================
    function composeSkeleton(root) {
        root.innerHTML = `
        <div id="sms-state"></div>
        <div class="grid grid-2 mt">
            <div class="card card-pad">
                <h2 class="h2">✍️ Nouveau SMS</h2>
                <div class="field"><label for="sms-to">Numéro du destinataire (avec indicatif)</label>
                    <input id="sms-to" type="tel" placeholder="+33 6 12 34 56 78" autocomplete="off">
                    <div class="hint" id="sms-to-hint">Un numéro français peut aussi s'écrire 06…</div></div>
                <div class="field"><label for="sms-name">Prénom (facultatif, remplace {prenom})</label>
                    <input id="sms-name" type="text" maxlength="60" autocomplete="off"></div>
                <div class="field"><label>Message prédéfini</label><div class="btn-row" id="sms-templates"></div></div>
                <div class="field"><label for="sms-body">Message (prédéfini ou personnalisé)</label>
                    <textarea id="sms-body" rows="6" maxlength="1600" placeholder="Écrivez votre SMS…"></textarea>
                    <div class="sms-counter"><span id="sms-count">0 caractère</span><button type="button" class="btn xs" id="sms-simplify" hidden>Simplifier les caractères</button></div>
                    <div class="hint" id="sms-costly" hidden></div></div>
                <div class="btn-row mb">
                    <button type="button" class="btn sm ghost" id="sms-tpl-new">💾 Enregistrer comme nouveau modèle</button>
                    <button type="button" class="btn sm ghost" id="sms-tpl-update" hidden>✏️ Mettre à jour le modèle</button>
                    <button type="button" class="btn sm ghost" id="sms-tpl-delete" hidden>🗑️ Supprimer le modèle</button>
                </div>
                <div class="field"><label for="sms-sender">Expéditeur affiché</label><select id="sms-sender"></select></div>
                <div class="field"><label for="sms-sender-name">Nom d'expéditeur (2 à 11 lettres ou chiffres, ex. Mini Lead Center)</label>
                    <div class="wa-copy"><input id="sms-sender-name" type="text" maxlength="11" autocomplete="off"><button type="button" class="btn" id="sms-sender-save">Enregistrer</button></div></div>
                <div class="field"><label for="sms-kind">Type de message</label>
                    <select id="sms-kind"><option value="suivi">Suivi ou service</option><option value="commercial">Commercial (promotion, prospection)</option></select></div>
                <div class="note" id="sms-advice" hidden></div>
                <label class="wa-consent mt-sm"><input type="checkbox" id="sms-consent"> <span>La personne a accepté de recevoir ce SMS.</span></label>
                <div class="btn-row mt"><button class="btn primary" id="sms-send">📨 Envoyer le SMS</button></div>
                <div class="note mt-sm" id="sms-result" hidden></div>
            </div>
            <div class="card card-pad">
                <h2 class="h2">📱 Aperçu</h2>
                <div class="sms-phone"><div class="sms-from" id="sms-preview-from"></div><div class="sms-bubble" id="sms-preview"></div></div>
                <h3 class="gs-step">Bon à savoir</h3>
                <ul class="sms-tips">
                    <li><b>France</b> : avec un nom d'expéditeur, la personne voit « Mini Lead Center » mais ne peut pas répondre. Avec le numéro américain, les opérateurs le remplacent et la réponse risque de ne pas arriver.</li>
                    <li><b>Réception</b> : tout SMS qui arrive sur votre numéro s'affiche dans <a class="link" href="#sms-inbox">SMS reçus</a>. Une réponse « STOP » bloque ensuite les envois et les appels vers cette personne.</li>
                    <li><b>Longueur</b> : 160 caractères par SMS. Certains caractères (ê, ç, ’, émojis) font tomber la limite à 70.</li>
                </ul>
            </div>
        </div>
        <div class="card mt">
            <div class="card-pad card-head"><h2>📬 Suivi des envois</h2><button class="btn sm ghost" id="sms-sent-refresh">↻</button></div>
            <div class="tbl-wrap" id="sms-sent"></div>
        </div>`;

        const body = $('sms-body');
        $('sms-to').addEventListener('input', () => { autoSender(); preview(); });
        $('sms-name').addEventListener('input', preview);
        body.addEventListener('input', preview);
        $('sms-sender').addEventListener('change', () => { state.senderChosen = true; preview(); });
        $('sms-kind').addEventListener('change', preview);
        $('sms-simplify').addEventListener('click', () => { body.value = T.simplify(body.value); preview(); });
        $('sms-sender-save').addEventListener('click', saveSenderName);
        $('sms-send').addEventListener('click', () => send(false));
        $('sms-to').addEventListener('keydown', (e) => { if (e.key === 'Enter') send(false); });
        $('sms-sent-refresh').addEventListener('click', loadSent);
        $('sms-tpl-new').addEventListener('click', () => saveTemplate(false));
        $('sms-tpl-update').addEventListener('click', () => saveTemplate(true));
        $('sms-tpl-delete').addEventListener('click', deleteTemplate);
        $('sms-templates').addEventListener('click', (e) => {
            const button = e.target.closest('[data-tpl]');
            if (!button) return;
            const tpl = state.templates.find((t) => t.id === button.dataset.tpl);
            state.templateId = tpl ? tpl.id : '';
            body.value = tpl ? tpl.body : '';
            $('sms-kind').value = tpl ? tpl.kind : 'suivi';
            drawTemplates();
            preview();
            if (!tpl) body.focus();
        });
        $('sms-sent').addEventListener('click', (e) => {
            const link = e.target.closest('[data-thread]');
            if (!link) return;
            e.preventDefault();
            state.phone = link.dataset.thread;
            state.filter = 'all';
            location.hash = '#sms-inbox';
        });
    }

    function drawTemplates() {
        $('sms-templates').innerHTML = state.templates.map((t) => `<button type="button" class="btn sm ${t.id === state.templateId ? 'primary' : ''}" data-tpl="${esc(t.id)}">${esc(t.name)}</button>`).join('')
            + `<button type="button" class="btn sm ${state.templateId ? 'ghost' : 'primary'}" data-tpl="">✍️ Personnalisé</button>`;
        $('sms-tpl-update').hidden = $('sms-tpl-delete').hidden = !state.templateId;
    }
    async function loadTemplates() {
        try { state.templates = (await api('GET', `${BASE}/templates`)).items; } catch (e) { toast(e.message, 'err'); }
        if (!state.templates.some((t) => t.id === state.templateId)) state.templateId = '';
        drawTemplates();
    }
    async function saveTemplate(update) {
        const current = state.templates.find((t) => t.id === state.templateId);
        const name = window.prompt('Nom du modèle', update && current ? current.name : '');
        if (!name) return;
        const r = await post(`${BASE}/templates`, { id: update ? state.templateId : '', name, body: $('sms-body').value, kind: $('sms-kind').value });
        if (!r.ok) return toast(r.error, 'err');
        state.templateId = r.data.template.id;
        toast('Modèle enregistré ✅', 'ok');
        loadTemplates();
    }
    async function deleteTemplate() {
        const current = state.templates.find((t) => t.id === state.templateId);
        if (!current || !window.confirm(`Supprimer le modèle « ${current.name} » ?`)) return;
        try { await api('DELETE', `${BASE}/templates/${encodeURIComponent(current.id)}`); } catch (e) { return toast(e.message, 'err'); }
        state.templateId = '';
        loadTemplates();
    }

    function drawSender() {
        const info = state.info || {};
        const select = $('sms-sender');
        const previous = select.value;
        select.innerHTML = `${info.senderName ? `<option value="name">Nom « ${esc(info.senderName)} »</option>` : ''}<option value="number">Mon numéro ${esc(info.number || '')}</option>`;
        if (state.senderChosen && previous) select.value = previous;
        const input = $('sms-sender-name');
        if (document.activeElement !== input) input.value = info.senderName || '';
        autoSender();
    }
    // Par défaut : le nom vers la France, le numéro ailleurs
    function autoSender() {
        if (state.senderChosen || !state.info) return;
        const country = T.countryOfNumber(destination($('sms-to').value));
        $('sms-sender').value = state.info.senderName && country !== 'US' ? 'name' : 'number';
    }
    async function saveSenderName() {
        const r = await post(`${BASE}/settings`, { senderName: $('sms-sender-name').value });
        if (!r.ok) return toast(r.error, 'err');
        toast('Nom d\'expéditeur enregistré ✅', 'ok');
        state.info.senderName = r.data.settings.senderName;
        state.senderChosen = false;
        drawSender();
        preview();
    }

    function preview() {
        const raw = $('sms-to').value.trim();
        const phone = destination(raw);
        const country = T.countryOfNumber(phone);
        const text = T.render($('sms-body').value, { prenom: $('sms-name').value });
        const measured = T.measure(text);
        const byName = $('sms-sender').value === 'name';
        const commercial = $('sms-kind').value === 'commercial';

        $('sms-to-hint').textContent = !raw ? 'Un numéro français peut aussi s\'écrire 06…'
            : !phone ? 'Numéro incomplet ou sans indicatif (+33, +1…).'
                : `→ ${phone}${country === 'FR' ? ' (France)' : country === 'US' ? ' (États-Unis / Canada)' : ''}`;
        $('sms-count').textContent = counterText(text, phone);
        $('sms-simplify').hidden = !measured.unicode || T.measure(T.simplify(text)).segments >= measured.segments;
        $('sms-costly').hidden = !measured.unicode;
        $('sms-costly').textContent = measured.unicode ? `Caractères qui limitent le SMS à 70 : ${measured.costly.slice(0, 12).join(' ')}` : '';
        $('sms-preview-from').textContent = byName ? (state.info?.senderName || '') : country === 'FR' ? 'Expéditeur choisi par l\'opérateur' : (state.info?.number || '');
        $('sms-preview').textContent = text || 'Votre message apparaîtra ici.';

        const advice = [];
        if (country === 'FR' && !byName) advice.push('Vers la France, les opérateurs remplacent votre numéro américain : la personne ne pourra probablement pas répondre sur votre ligne.');
        if (country === 'FR' && byName) advice.push(`La personne verra « ${state.info?.senderName || ''} » et ne pourra pas répondre : indiquez comment vous joindre si besoin.`);
        if (country === 'US') advice.push('Vers les États-Unis, Twilio exige l\'enregistrement « A2P 10DLC » du numéro, sinon l\'opérateur refuse (erreur 30034).');
        if (country === 'AUTRE') advice.push('Pays à activer dans Twilio (Messaging → Geo permissions) si l\'envoi est refusé. Le tarif dépend du pays.');
        if (commercial && country !== 'US') {
            const when = T.marketingBlocked();
            advice.push(`SMS commercial en France : lundi à samedi, 8 h à 21 h 30, hors jours fériés, avec un lien de désinscription.${when ? ` Pas d'envoi maintenant : ${when}.` : ''}`);
        }
        $('sms-advice').hidden = !advice.length;
        $('sms-advice').textContent = advice.join(' ');
    }

    async function send(confirmDuplicate) {
        const button = $('sms-send');
        if (button.disabled) return;
        const result = $('sms-result');
        const say = (text, kind) => { result.hidden = false; result.className = `note ${kind} mt-sm`; result.textContent = text; };
        button.disabled = true;
        try {
            const r = await post(`${BASE}/send`, {
                to: $('sms-to').value.trim(), name: $('sms-name').value.trim(),
                body: T.render($('sms-body').value, { prenom: $('sms-name').value }),
                sender: $('sms-sender').value, kind: $('sms-kind').value, consent: $('sms-consent').checked, confirmDuplicate
            });
            if (r.data.duplicate) {
                button.disabled = false;
                if (window.confirm(`${r.error}\n\nL'envoyer une nouvelle fois ?`)) await send(true);
                return;
            }
            if (!r.ok) { say(`❌ ${r.error}`, 'warn'); return; }
            const m = r.data.message;
            say(`✅ SMS parti vers ${m.phone} (${m.statusLabel.toLowerCase()}). Le suivi se met à jour ci-dessous.`, 'ok');
            toast('SMS envoyé ✅', 'ok');
            // Numéro vidé pour éviter un second envoi par mégarde
            $('sms-to').value = '';
            $('sms-name').value = '';
            $('sms-consent').checked = false;
            state.senderChosen = false;
            autoSender();
            preview();
        } catch (e) { say(`❌ ${e.message}`, 'warn'); }
        finally {
            button.disabled = false;
            loadSent();
            loadLine('sms-state');
        }
    }

    async function loadSent() {
        const zone = $('sms-sent');
        if (!zone) return;
        let items;
        try { items = (await api('GET', `${BASE}/sent`)).items; } catch (e) { zone.innerHTML = `<div class="note warn">${esc(e.message)}</div>`; return; }
        if (!items.length) { zone.innerHTML = '<div class="empty small">Aucun SMS envoyé pour le moment.</div>'; return; }
        zone.innerHTML = `<table class="tbl"><thead><tr><th>Date</th><th>Destinataire</th><th>Message</th><th>Expéditeur</th><th>Statut</th><th>Coût</th></tr></thead><tbody>
            ${items.map((m) => `<tr>
                <td data-label="Date"><span>${fmtDate(m.createdAt)}</span></td>
                <td data-label="Pour"><div><a href="#sms-inbox" class="link" data-thread="${esc(m.phone)}">${esc(m.name || m.phone)}</a>${m.name ? `<div class="t-sub">${esc(m.phone)}</div>` : ''}</div></td>
                <td data-label="Message" class="t-wrap"><span>${esc(m.body.length > 110 ? `${m.body.slice(0, 110)}…` : m.body)}</span></td>
                <td data-label="De"><span>${esc(m.sender === 'name' ? m.from : 'Mon numéro')}</span></td>
                <td data-label="Statut"><div>${badge(m)}${m.errorText ? `<div class="t-sub">${esc(m.errorText)}</div>` : ''}</div></td>
                <td data-label="Coût"><span>${m.price !== null && m.price !== undefined ? usd(m.price) : m.status === 'failed' ? '—' : `<span class="muted">${nf(m.segments)} SMS</span>`}</span></td>
            </tr>`).join('')}
        </tbody></table>`;
    }

    async function renderCompose() {
        const root = $('sms-root');
        if (!root) return;
        if (!$('sms-to')) composeSkeleton(root); // le brouillon survit à un changement de page
        const [line] = await Promise.all([loadLine('sms-state'), loadTemplates()]);
        drawSender();
        preview();
        await loadSent();
        await syncLine(line, 'sms', loadSent);
    }

    // ============================================================
    // SMS REÇUS (conversations et réponses)
    // ============================================================
    function inboxSkeleton(root) {
        root.innerHTML = `
        <div id="sms-in-state"></div>
        <div class="btn-row mt">
            <button type="button" class="btn sm" data-filter="received">Reçus</button>
            <button type="button" class="btn sm" data-filter="all">Toutes les conversations</button>
        </div>
        <div class="sms-inbox mt-sm">
            <div class="card sms-list" id="sms-list"></div>
            <div class="card card-pad">
                <div id="sms-head"></div>
                <div class="sms-messages" id="sms-messages"></div>
                <div id="sms-reply" hidden>
                    <div class="field"><textarea id="sms-reply-body" rows="3" maxlength="1600" placeholder="Votre réponse…"></textarea>
                        <div class="sms-counter"><span id="sms-reply-count">0 caractère</span></div></div>
                    <div class="btn-row"><button class="btn primary" id="sms-reply-send">📨 Répondre</button><span class="muted small">Envoyé depuis votre numéro.</span></div>
                </div>
            </div>
        </div>`;
        root.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => { state.filter = b.dataset.filter; drawList(); }));
        $('sms-list').addEventListener('click', (e) => {
            const row = e.target.closest('[data-phone]');
            if (!row) return;
            if (state.phone !== row.dataset.phone) $('sms-reply-body').value = '';
            state.phone = row.dataset.phone;
            drawList();
            loadThread(true);
        });
        $('sms-reply-body').addEventListener('input', () => { $('sms-reply-count').textContent = counterText($('sms-reply-body').value, state.phone); });
        $('sms-reply-send').addEventListener('click', () => reply(false));
        $('sms-head').addEventListener('click', async (e) => {
            const button = e.target.closest('[data-exclude]');
            if (!button) return;
            try {
                if (button.dataset.exclude === 'add') {
                    if (!window.confirm(`Ne plus contacter ${state.phone} (SMS et appels) ?`)) return;
                    await api('POST', '/api/telephony/exclusions', { phone: state.phone, reason: 'Ajouté depuis les SMS' });
                } else {
                    if (!window.confirm(`Autoriser à nouveau les envois vers ${state.phone} ?`)) return;
                    await api('DELETE', `/api/telephony/exclusions/${encodeURIComponent(state.phone)}`);
                }
            } catch (err) { return toast(err.message, 'err'); }
            loadInbox();
        });
    }

    function drawList() {
        const zone = $('sms-list');
        if (!zone) return;
        document.querySelectorAll('#sms-inbox-root [data-filter]').forEach((b) => b.classList.toggle('primary', b.dataset.filter === state.filter));
        const items = state.threads.filter((t) => state.filter === 'all' || t.received);
        zone.innerHTML = items.length ? items.map((t) => `
            <button type="button" class="sms-row ${t.phone === state.phone ? 'sel' : ''}" data-phone="${esc(t.phone)}">
                <span class="sms-row-top"><b>${esc(t.name || t.phone)}</b><span class="muted small">${fmtAgo(t.lastAt)}</span></span>
                <span class="sms-row-last">${t.lastDirection === 'out' ? '↪ ' : ''}${esc(t.last)}</span>
                ${t.unread ? `<span class="badge brand">${nf(t.unread)} nouveau${t.unread > 1 ? 'x' : ''}</span>` : ''}${t.excluded ? '<span class="badge red">ne plus contacter</span>' : ''}
            </button>`).join('')
            : `<div class="empty small">${state.filter === 'all' ? 'Aucun SMS pour le moment.' : 'Aucun SMS reçu pour le moment.'}</div>`;
    }

    async function loadThread(scroll) {
        if (!$('sms-messages')) return;
        if (!state.phone) {
            $('sms-head').innerHTML = '';
            $('sms-messages').innerHTML = '<div class="empty small">Choisissez une conversation.</div>';
            $('sms-reply').hidden = true;
            return;
        }
        let t;
        try { t = await api('GET', `${BASE}/thread?phone=${encodeURIComponent(state.phone)}`); } catch (e) { return toast(e.message, 'err'); }
        if (t.phone !== state.phone) return;
        $('sms-head').innerHTML = `<div class="card-head wrap"><div><h2>${esc(t.name || t.phone)}</h2>${t.name ? `<div class="muted">${esc(t.phone)}</div>` : ''}</div>
            ${t.canReply ? `<button type="button" class="btn sm ${t.excluded ? '' : 'danger'}" data-exclude="${t.excluded ? 'remove' : 'add'}">${t.excluded ? '✅ Autoriser à nouveau' : '🚫 Ne plus contacter'}</button>` : ''}</div>`;
        const box = $('sms-messages');
        const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
        box.innerHTML = t.messages.map((m) => `
            <div class="sms-msg ${m.direction}">
                <div class="sms-text">${esc(m.body)}</div>
                ${m.media ? `<div class="muted small">📎 ${nf(m.media)} pièce(s) jointe(s), visible(s) dans la console Twilio</div>` : ''}
                <div class="sms-meta">${fmtDate(m.createdAt)}${m.direction === 'out' ? ` · ${badge(m)}` : ''}${m.errorText ? ` ${esc(m.errorText)}` : ''}</div>
            </div>`).join('') || '<div class="empty small">Aucun message.</div>';
        if (scroll || atBottom) box.scrollTop = box.scrollHeight;
        $('sms-reply').hidden = !t.canReply || t.excluded;
        // Les messages affichés à l'écran sont lus
        if (page === 'sms-inbox' && !document.hidden && t.messages.some((m) => m.direction === 'in' && !m.readAt)) {
            await post(`${BASE}/read`, { phone: t.phone });
            loadUnread();
        }
    }

    async function reply(confirmDuplicate) {
        const button = $('sms-reply-send');
        const body = $('sms-reply-body');
        const phone = state.phone;
        if (button.disabled || !body.value.trim()) return;
        button.disabled = true;
        try {
            const r = await post(`${BASE}/send`, { to: phone, body: body.value, sender: 'number', kind: 'suivi', consent: false, confirmDuplicate });
            if (r.data.duplicate) {
                button.disabled = false;
                if (window.confirm(`${r.error}\n\nL'envoyer une nouvelle fois ?`)) await reply(true);
                return;
            }
            if (!r.ok) toast(r.error, 'err');
            else if (state.phone === phone) { body.value = ''; $('sms-reply-count').textContent = '0 caractère'; }
        } catch (e) { toast(e.message, 'err'); }
        finally { button.disabled = false; loadInbox(true); }
    }

    async function loadInbox(scroll) {
        try { state.threads = (await api('GET', `${BASE}/threads`)).items; } catch (e) { return toast(e.message, 'err'); }
        drawList();
        await loadThread(scroll);
    }

    async function renderInbox() {
        const root = $('sms-inbox-root');
        if (!root) return;
        if (!$('sms-list')) inboxSkeleton(root);
        const [line] = await Promise.all([loadLine('sms-in-state'), loadInbox(true)]);
        await syncLine(line, 'sms-inbox', loadInbox);
    }

    // ---------- Navigation, mises à jour et pastille ----------
    async function loadUnread() {
        const pill = $('nav-sms-unread');
        if (!pill) return;
        try {
            const { unread } = await api('GET', `${BASE}/unread`);
            pill.hidden = !unread;
            pill.textContent = unread;
        } catch { /* hors ligne : silencieux */ }
    }
    function refresh() {
        loadUnread();
        if (page === 'sms') { loadLine('sms-state').then(() => { drawSender(); preview(); }); loadSent(); }
        if (page === 'sms-inbox') { loadLine('sms-in-state'); loadInbox(); }
    }
    let timer;
    socket.on('sms_update', () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            loadUnread();
            if (page === 'sms') loadSent();
            if (page === 'sms-inbox') loadInbox();
        }, 300);
    });
    document.addEventListener('click', (e) => {
        const button = e.target.closest('[data-sms]');
        if (!button) return;
        button.disabled = true;
        lineAction(button.dataset.sms).catch((err) => toast(err.message, 'err')).finally(() => { button.disabled = false; });
    });
    function open(name) {
        page = name === 'sms' || name === 'sms-inbox' ? name : '';
        if (page === 'sms') renderCompose();
        if (page === 'sms-inbox') renderInbox();
    }
    document.addEventListener('vuepro:page', (e) => open(e.detail?.page || e.detail));
    if (['#sms', '#sms-inbox'].includes(location.hash)) open(location.hash.slice(1)); // lien direct
    // Filet si le temps réel est coupé : la page ouverte se rafraîchit seule
    setInterval(() => {
        if (document.hidden) return;
        loadUnread();
        if (page === 'sms') loadSent();
        if (page === 'sms-inbox') loadInbox();
    }, 15000);
    loadUnread();
})();
