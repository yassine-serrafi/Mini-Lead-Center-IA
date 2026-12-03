/* ============================================================
   Mini Lead Center — VuePro : rubrique « Prospects » et connexion Google Sheets.
   Indépendant de Thomas. Outils communs fournis par vuepro.js.
   ============================================================ */
(() => {
    'use strict';
    const { api, esc, toast, socket, fmtDate, fmtAgo, nf, copyText } = window.VuePro;
    const $ = (id) => document.getElementById(id);
    const PAGE_SIZE = 25;
    const NOTIF_TEXT = { en_attente: 'en attente d\'envoi', envoi: 'envoi en cours', envoye: 'envoyée sur Telegram', simule: 'envoi simulé (mode local)', echec: 'envoi en échec', incertain: 'envoi interrompu, à vérifier', sans: 'aucune' };
    const TRIGGERS = { auto: 'Automatique', vuepro: 'VuePro', telegram: 'Telegram' };
    const STATUS_BADGE = { a_contacter: 'brand', contacte: 'blue', interesse: 'violet', a_relancer: 'amber', converti: 'green', non_interesse: '' };

    const state = {
        overview: null, items: [], page: 0, sort: { key: 'receivedAt', dir: -1 },
        current: '', drawerId: null, form: null // form : feuille en cours de configuration
    };
    let visiblePage = '';

    const statuses = () => state.overview?.labels.statuses || {};
    const profiles = () => state.overview?.labels.profiles || {};
    const options = (entries, selected) => entries.map(([v, l]) => `<option value="${esc(v)}" ${v === selected ? 'selected' : ''}>${esc(l)}</option>`).join('');
    const label = (p) => p.name || p.phone || p.email || p.id;

    // ---------- Chargement ----------
    async function load({ items = visiblePage === 'prospects' } = {}) {
        try {
            state.overview = await api('GET', '/api/prospects/overview');
            if (items) state.items = (await api('GET', '/api/prospects')).items;
        } catch (e) { toast(`Prospects : ${e.message}`, 'err'); return; }
        renderBadge();
        if (visiblePage === 'prospects') renderPage();
        if (visiblePage === 'integrations') renderConfig();
        if (state.drawerId) refreshDrawer();
    }
    let timer;
    const refresh = () => { clearTimeout(timer); timer = setTimeout(() => load(), 300); };

    function renderBadge() {
        const n = state.overview?.stats.byStatus.a_contacter || 0;
        $('nav-prospects').hidden = !n;
        $('nav-prospects').textContent = n;
    }

    // Phrase d'état commune à la rubrique et à la configuration
    function sheetState() {
        const s = state.overview.status;
        if (!s.hasKey || !s.sources) return ['', 'Non configuré', ''];
        if (s.error) return ['bad', 'Erreur', s.error];
        if (s.syncing) return ['info', 'Synchronisation…', ''];
        const when = s.lastOkAt ? `Dernière synchronisation ${fmtAgo(s.lastOkAt)}` : 'En attente de la première synchronisation';
        const auto = s.syncEnabled ? `automatique toutes les ${s.intervalMinutes} min` : 'synchronisation automatique désactivée';
        return [s.syncEnabled && s.activeSources ? 'ok' : 'warn', s.syncEnabled && s.activeSources ? 'Connecté' : 'En pause', `${when} · ${auto}`];
    }
    function notifState() {
        const s = state.overview.status;
        const parts = [s.notificationsEnabled ? 'notifications activées' : 'notifications désactivées'];
        if (s.notificationsEnabled && !s.localMode && !s.telegramReady) parts.push('Telegram non connecté : elles attendent');
        if (s.pendingNotifications) parts.push(`${s.pendingNotifications} en attente`);
        if (s.failedNotifications) parts.push(`${s.failedNotifications} non envoyée(s)`);
        return parts.join(' · ');
    }

    // ---------- Rubrique Prospects ----------
    function renderPage() {
        const o = state.overview;
        const s = o.stats;
        $('pr-setup').hidden = !!o.sources.length;
        const [cls, short, text] = sheetState();
        $('pr-state').className = `pill ${cls}`;
        $('pr-state').innerHTML = `<span class="pdot"></span>${esc(short)}`;
        $('pr-state-text').textContent = [text, o.sources.length ? notifState() : ''].filter(Boolean).join(' · ');
        $('pr-sync').disabled = !o.status.hasKey || !o.status.activeSources || o.status.syncing;

        const status = $('pr-f-status').value;
        const tile = (value, name, filter) => filter === undefined
            ? `<div class="kpi"><div class="k-val">${value}</div><div class="k-lbl">${esc(name)}</div></div>`
            : `<button type="button" class="kpi${status === filter && filter ? ' active' : ''}" data-status="${filter}"><div class="k-val">${value}</div><div class="k-lbl">${esc(name)}</div></button>`;
        $('pr-kpis').innerHTML = [
            tile(nf(s.total), 'Prospects au total', ''), tile(nf(s.today), "Reçus aujourd'hui"), tile(nf(s.week), 'Reçus cette semaine'), tile(nf(s.month), 'Reçus ce mois-ci'),
            tile(nf(s.byStatus.a_contacter), 'À contacter', 'a_contacter'), tile(nf(s.byStatus.contacte), 'Contactés', 'contacte'),
            tile(nf(s.byStatus.interesse), 'Intéressés', 'interesse'), tile(nf(s.byStatus.a_relancer), 'À relancer', 'a_relancer'),
            tile(nf(s.byStatus.converti), 'Convertis', 'converti'), tile(nf(s.byStatus.non_interesse), 'Non intéressés', 'non_interesse'),
            tile(`${String(s.conversionRate).replace('.', ',')} %`, 'Taux de conversion')
        ].join('');

        const max = Math.max(1, ...s.evolution.map(d => d.count));
        const short2 = (k) => `${k.slice(8)}/${k.slice(5, 7)}`;
        $('pr-evo').innerHTML = s.evolution.map(d => `<div class="e-col" data-tip="${short2(d.day)} : ${d.count}"><div class="e-bar${d.count ? '' : ' zero'}" style="height:${d.count ? Math.max(4, Math.round(d.count / max * 100)) : 2}%"></div></div>`).join('');
        $('pr-evo-labels').innerHTML = [0, 7, 14, 22, 29].map(i => `<span>${short2(s.evolution[i].day)}</span>`).join('');
        $('pr-evo-total').textContent = `${nf(s.evolution.reduce((n, d) => n + d.count, 0))} reçu(s) · maximum ${nf(Math.max(...s.evolution.map(d => d.count)))} par jour`;

        const pmax = Math.max(1, ...Object.values(s.byProfile));
        $('pr-profiles').innerHTML = Object.entries(profiles()).map(([k, name]) => `<div class="hbar"><div class="h-lbl">${esc(name)}</div><div class="h-track"><div class="h-fill ${k === 'inconnu' ? 'lost' : ''}" style="width:${Math.round(s.byProfile[k] / pmax * 100)}%"></div></div><div class="h-val">${nf(s.byProfile[k])}</div></div>`).join('');
        $('pr-undated').textContent = s.undated ? `${s.undated} ancien(s) prospect(s) sans date : comptés dans le total, pas dans les périodes.` : '';

        const rank = (rows) => rows.length
            ? rows.slice(0, 6).map(r => `<div class="rank-row"><div>${esc(r.label)}</div><div class="r-val">${nf(r.count)}</div></div>`).join('') + (rows.length > 6 ? `<div class="hint">+ ${rows.length - 6} autre(s)</div>` : '')
            : '<div class="empty-line">Aucune donnée.</div>';
        $('pr-by-city').innerHTML = rank(s.byCity);
        $('pr-by-job').innerHTML = rank(s.byJob);
        $('pr-by-source').innerHTML = rank(s.bySource);
        $('pr-by-campaign').innerHTML = rank(s.byCampaign);

        const keep = (id, entries) => { const el = $(id); const v = el.value; el.innerHTML = options(entries, v); el.value = entries.some(([k]) => k === v) ? v : ''; };
        keep('pr-f-status', [['', 'Tous les statuts'], ...Object.entries(statuses())]);
        keep('pr-f-profile', [['', 'Tous les profils'], ...Object.entries(profiles())]);
        const values = (field) => [...new Set(state.items.map(p => p[field]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'fr'));
        keep('pr-f-city', [['', 'Toutes les villes'], ...values('city').map(v => [v, v])]);
        keep('pr-f-campaign', [['', 'Toutes les campagnes'], ...values('campaign').map(v => [v, v])]);
        renderTable();
    }

    const fold = (v) => String(v || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    function visibleRows() {
        const q = fold($('pr-search').value.trim());
        const digits = q.replace(/\D/g, '');
        const byPhone = digits.length >= 4 && !/[a-z@]/.test(q);
        const f = { status: $('pr-f-status').value, profile: $('pr-f-profile').value, city: $('pr-f-city').value, campaign: $('pr-f-campaign').value };
        const rows = state.items.filter(p => Object.entries(f).every(([k, v]) => !v || p[k] === v) && (!q
            || fold([p.id, p.name, p.email, p.city, p.job, p.campaign, p.phone].join(' ')).includes(q)
            || (byPhone && (() => { const n = String(p.phone || '').replace(/\D/g, ''); return n.includes(digits) || (digits.startsWith('0') && n.includes(`33${digits.slice(1)}`)); })())));
        const { key, dir } = state.sort;
        const value = (p) => key === 'num' || key === 'receivedAt' ? (p[key] || 0)
            : fold(key === 'status' ? statuses()[p.status] : key === 'name' ? label(p) : p[key]);
        return rows.sort((a, b) => {
            const x = value(a), y = value(b);
            return (typeof x === 'number' ? x - y : x.localeCompare(y, 'fr')) * dir || b.num - a.num;
        });
    }

    function renderTable() {
        const rows = visibleRows();
        const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
        state.page = Math.min(state.page, pages - 1);
        const slice = rows.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
        $('pr-count').textContent = `${nf(rows.length)} / ${nf(state.items.length)} prospect(s)`;
        $('pr-empty').hidden = rows.length > 0;
        $('pr-empty-text').textContent = state.items.length ? 'Aucun prospect pour ces filtres.' : 'Aucun prospect pour le moment.';
        $('pr-pager').hidden = rows.length <= PAGE_SIZE;
        $('pr-page').textContent = `Page ${state.page + 1} sur ${pages}`;
        $('pr-prev').disabled = state.page === 0;
        $('pr-next').disabled = state.page >= pages - 1;
        // Une liste de statut ouverte n'est pas reconstruite sous la souris
        if (document.activeElement?.matches?.('#pr-tbody select')) return;
        $('pr-tbody').innerHTML = slice.map(p => `<tr class="clickable" tabindex="0" data-id="${esc(p.id)}">
            <td class="t-date">${esc(p.id)}</td>
            <td><b>${esc(label(p))}</b>${p.notes ? `<div class="t-sub">📝 ${p.notes} note(s)</div>` : ''}</td>
            <td>${esc(p.profile === 'inconnu' ? '—' : profiles()[p.profile])}</td>
            <td>${esc(p.job || '—')}</td>
            <td>${esc(p.city || '—')}</td>
            <td>${esc(p.phone || '—')}${p.email ? `<div class="t-sub">${esc(p.email)}</div>` : ''}</td>
            <td>${esc(p.campaign || '—')}</td>
            <td class="t-date">${p.receivedAt ? esc(fmtDate(p.receivedAt)) : '<span class="muted">date inconnue</span>'}</td>
            <td><select class="input pr-status ${STATUS_BADGE[p.status]}" aria-label="Statut de ${esc(p.id)}" data-id="${esc(p.id)}">${options(Object.entries(statuses()), p.status)}</select></td>
        </tr>`).join('');
        document.querySelectorAll('#pr-table .th-sort').forEach(b => {
            const on = b.dataset.sort === state.sort.key;
            b.classList.toggle('asc', on && state.sort.dir === 1);
            b.classList.toggle('desc', on && state.sort.dir === -1);
            b.closest('th').setAttribute('aria-sort', on ? (state.sort.dir === 1 ? 'ascending' : 'descending') : 'none');
        });
    }

    async function changeStatus(id, value) {
        try {
            await api('POST', `/api/prospects/item/${encodeURIComponent(id)}/status`, { status: value });
            toast(`${id} : ${statuses()[value]}`, 'ok');
        } catch (e) { toast(e.message, 'err'); }
        document.activeElement?.blur?.();
        load();
    }

    // ---------- Fiche ----------
    let returnFocus = null;
    async function openDrawer(id) {
        returnFocus = document.activeElement;
        state.drawerId = id;
        state.current = '';
        $('pr-drawer-body').innerHTML = '<div class="d-sec"><div class="loading-line"><div class="spinner"></div>Chargement…</div></div>';
        $('pr-overlay').hidden = false;
        $('pr-drawer').classList.add('open');
        $('pr-drawer').setAttribute('aria-hidden', 'false');
        await refreshDrawer();
        $('pr-drawer').querySelector('[data-a="close"]')?.focus({ preventScroll: true });
    }
    function closeDrawer() {
        if (!state.drawerId) return;
        state.drawerId = null;
        $('pr-overlay').hidden = true;
        $('pr-drawer').classList.remove('open');
        $('pr-drawer').setAttribute('aria-hidden', 'true');
        if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    }

    async function refreshDrawer() {
        const id = state.drawerId;
        let p;
        try { p = await api('GET', `/api/prospects/item/${encodeURIComponent(id)}`); }
        catch (e) { toast(e.message, 'err'); return closeDrawer(); }
        if (state.drawerId !== id) return;
        const stamp = JSON.stringify([p.updatedAt, p.status, p.notes.length, p.history.length, p.notif?.state]);
        if (stamp === state.current) return;
        state.current = stamp;
        const draft = $('pr-note')?.value || ''; // la note en cours de saisie n'est pas perdue
        const kv = (k, v, copy) => v ? `<dt>${esc(k)}</dt><dd>${esc(v)}${copy ? ` <button class="btn xs" data-a="copy" data-v="${esc(v)}" title="Copier">📋</button>` : ''}</dd>` : '';
        const section = (title, body) => body ? `<div class="d-sec"><h3>${title}</h3>${body}</div>` : '';
        const dl = (rows) => rows.join('') ? `<dl class="kv">${rows.join('')}</dl>` : '';
        const notif = p.notif?.state;
        const canResend = ['echec', 'incertain', 'sans', 'en_attente'].includes(notif);

        $('pr-drawer-body').innerHTML = `
            <div class="d-head">
                <button class="btn sm ghost d-close" data-a="close" title="Fermer" aria-label="Fermer">✕</button>
                <div class="d-title">${esc(label(p))}</div>
                <div class="d-sub">${esc(p.id)} · ${p.receivedAt ? `reçu le ${esc(fmtDate(p.receivedAt))}` : 'date de réception inconnue'}</div>
            </div>
            <div class="d-sec">
                <h3>Statut</h3>
                <select class="input pr-status ${STATUS_BADGE[p.status]}" id="pr-d-status" aria-label="Statut">${options(Object.entries(statuses()), p.status)}</select>
                <div class="hint">Seul vous changez ce statut, ici ou depuis Telegram.</div>
            </div>
            ${section('Coordonnées', dl([kv('Téléphone', p.phone, true), kv('E-mail', p.email, true)]) +
                (p.email ? '<button class="btn sm mt-sm" data-a="mail-thomas">✉️ Envoyer un e-mail avec Thomas</button>' : ''))}
            ${section('Informations', dl([kv('Profil', p.profile === 'inconnu' ? '' : profiles()[p.profile]), kv('Métier', p.job), kv('Ville', p.city)]))}
            ${section('Origine', dl([kv('Source', p.source), kv('Campagne', p.campaign), kv('Formulaire', p.form), kv('Feuille', p.origin?.sourceName), kv('Onglet', p.origin?.tab), kv('Ligne', p.origin?.row)]))}
            ${section('Autres colonnes de la feuille', dl(Object.entries(p.extra || {}).map(([k, v]) => kv(k, v))))}
            <div class="d-sec">
                <h3>Notification Telegram</h3>
                <div>${esc(notif === 'sans' ? `aucune (${p.notif.reason || 'non demandée'})` : NOTIF_TEXT[notif] || notif)}${p.notif?.error ? `<div class="hint">${esc(p.notif.error)}</div>` : ''}</div>
                ${canResend ? '<button class="btn sm mt-sm" data-a="notify">📨 Envoyer maintenant</button>' : ''}
            </div>
            <div class="d-sec">
                <h3>Notes</h3>
                ${[...p.notes].reverse().map(n => `<div class="memo-box mb-sm">${esc(n.text)}<div class="hint">${esc(fmtDate(n.at))} · ${esc(n.by)}</div></div>`).join('') || '<div class="empty-line">Aucune note.</div>'}
                <textarea class="input pr-note" id="pr-note" rows="3" maxlength="2000" placeholder="Ajouter une note personnelle…" aria-label="Nouvelle note">${esc(draft)}</textarea>
                <button class="btn sm primary mt-sm" data-a="note">Ajouter la note</button>
            </div>
            <div class="d-sec">
                <h3>Historique de suivi</h3>
                <ul class="timeline">${[...p.history].reverse().map(h => `<li><span class="t-dot${h.by === 'synchronisation' ? ' team' : ''}"></span><div>${esc(h.text)}<div class="t-when">${esc(fmtDate(h.at))} · ${esc(h.by)}</div></div></li>`).join('')}</ul>
            </div>`;
    }

    // ---------- Configuration Google Sheets ----------
    function renderConfig() {
        const o = state.overview;
        const s = o.status;
        const [cls, short] = sheetState();
        $('gs-state').className = `pill ${cls}`;
        $('gs-state').innerHTML = `<span class="pdot"></span>${esc(short)}`;
        $('gs-error').hidden = !s.error;
        $('gs-error').textContent = s.error;

        $('gs-account').hidden = !o.google;
        $('gs-email').textContent = o.google?.email || '';
        $('gs-key-text').textContent = o.google ? 'Remplacer la clé' : 'Importer la clé JSON';
        $('gs-key-remove').hidden = !o.google;
        $('gs-add').hidden = !!state.form;
        $('gs-add').disabled = !o.google;
        $('gs-add').title = o.google ? '' : 'Importez d\'abord la clé';

        $('gs-sources').innerHTML = o.sources.length ? o.sources.map(src => `<div class="gs-source">
            <div class="gs-source-main">
                <b>${esc(src.name)}</b>
                <div class="muted">Onglet « ${esc(src.tab)} » · <a class="link" href="${esc(src.url)}" target="_blank" rel="noopener">ouvrir la feuille</a></div>
                ${src.lastError ? `<div class="err-line">❌ ${esc(src.lastError)}</div>`
                : `<div class="muted">${src.lastOkAt ? `✅ ${src.lastCounts?.rows ?? 0} ligne(s) lue(s) ${esc(fmtAgo(src.lastOkAt))}${src.lastCounts?.skipped ? ` · ${src.lastCounts.skipped} sans nom ni contact ignorée(s)` : ''}` : 'Pas encore synchronisée'}</div>`}
            </div>
            <label class="switch" title="Synchroniser cette feuille"><input type="checkbox" data-src-toggle="${esc(src.id)}" aria-label="Synchroniser ${esc(src.name)}" ${src.enabled ? 'checked' : ''}><span class="slider"></span></label>
            <button class="btn sm" data-src-edit="${esc(src.id)}">Modifier</button>
            <button class="btn sm danger" data-src-remove="${esc(src.id)}">Retirer</button>
        </div>`).join('') : '<div class="empty-line mb">Aucune feuille connectée.</div>';

        $('gs-auto').checked = s.syncEnabled;
        $('gs-notify').checked = s.notificationsEnabled;
        if (document.activeElement !== $('gs-interval')) $('gs-interval').innerHTML = options(o.labels.intervals.map(m => [String(m), `toutes les ${m} min`]), String(s.intervalMinutes));
        $('gs-notif-desc').textContent = s.localMode ? 'Mode local : les envois sont simulés.' : `Un message Telegram par nouveau prospect (${notifState()}).`;
        $('gs-sync').disabled = !s.hasKey || !s.activeSources || s.syncing;
        $('gs-last').textContent = s.lastSyncAt ? `Dernier passage ${fmtAgo(s.lastSyncAt)}` : '';
        $('gs-log').innerHTML = o.log.length ? o.log.map(e => {
            const errors = e.results.filter(r => r.error);
            return `<div class="gs-log-row${errors.length ? ' bad' : ''}"><span class="gs-when">${esc(fmtDate(e.at))}</span><span>${esc(TRIGGERS[e.trigger] || e.trigger)}</span><span>${e.created} nouveau(x), ${e.updated} mis à jour${errors.map(r => `<br>❌ ${esc(r.name)} : ${esc(r.error)}`).join('')}</span></div>`;
        }).join('') : '<div class="empty-line">Aucune synchronisation enregistrée. Les passages sans nouveauté ne sont pas notés.</div>';
    }

    function closeForm() {
        state.form = null;
        $('gs-form').hidden = true;
        $('gs-detail').hidden = true;
        if (state.overview) renderConfig();
    }
    function openForm(source = null) {
        state.form = { source, info: null };
        $('gs-form').hidden = false;
        $('gs-detail').hidden = true;
        $('gs-close').hidden = false;
        $('gs-url').value = source?.url || '';
        $('gs-url').readOnly = !!source;
        $('gs-name').value = source?.name || '';
        $('gs-header').value = source?.headerRow || 1;
        $('gs-profile').value = source?.defaults?.profile || '';
        $('gs-source').value = source?.defaults?.source || '';
        $('gs-campaign').value = source?.defaults?.campaign || '';
        $('gs-save').textContent = source ? '✅ Enregistrer' : '✅ Connecter';
        $('gs-first-hint').hidden = !!source;
        renderConfig();
        if (source) inspect(source.tab);
        else $('gs-url').focus();
    }

    async function inspect(tab) {
        const form = state.form;
        const button = $('gs-inspect');
        button.disabled = true;
        button.textContent = 'Lecture en cours…';
        try {
            const info = await api('POST', '/api/prospects/google/inspect', { url: $('gs-url').value.trim(), tab, headerRow: $('gs-header').value });
            if (state.form !== form) return;
            form.info = info;
            const current = form.source && form.source.tab === info.tab ? form.source.mapping : info.mapping;
            $('gs-detail').hidden = false;
            $('gs-close').hidden = true;
            if (!$('gs-name').value) $('gs-name').value = `${info.title} · ${info.tab}`.slice(0, 80);
            $('gs-tab').innerHTML = options(info.tabs.map(t => [t, t]), info.tab);
            $('gs-mapping').innerHTML = state.overview.labels.fields.map(([field, name]) => `<div class="field"><label for="map-${field}">${esc(name)}</label><select id="map-${field}" data-map="${field}">${options([['', '— aucune colonne —'], ...info.headers.map(h => [h, h])], current[field] || '')}</select></div>`).join('');
            $('gs-rowcount').textContent = `(${nf(info.rowCount)} ligne(s) sous les titres)`;
            $('gs-preview').innerHTML = info.sample.length
                ? `<table class="gs-sample"><thead><tr>${info.headers.map(h => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${info.sample.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`
                : '<div class="empty-line">Aucune ligne de données pour le moment.</div>';
        } catch (e) { toast(e.message, 'err'); }
        finally { button.disabled = false; button.textContent = '🔍 Lire la feuille'; }
    }

    async function saveForm() {
        const form = state.form;
        if (!form?.info) return;
        const mapping = {};
        document.querySelectorAll('#gs-mapping [data-map]').forEach(sel => { if (sel.value) mapping[sel.dataset.map] = sel.value; });
        const body = {
            url: $('gs-url').value.trim(), name: $('gs-name').value.trim(), tab: form.info.tab, headerRow: Number($('gs-header').value) || 1, mapping,
            defaults: { profile: $('gs-profile').value, source: $('gs-source').value, campaign: $('gs-campaign').value }
        };
        $('gs-save').disabled = true;
        try {
            if (form.source) {
                await api('PUT', `/api/prospects/sources/${encodeURIComponent(form.source.id)}`, body);
                toast('Feuille mise à jour ✅', 'ok');
                await api('POST', '/api/prospects/sync');
            } else {
                const r = await api('POST', '/api/prospects/sources', body);
                if (r.result.ok) toast(`Feuille connectée ✅ ${r.result.created} prospect(s) importé(s) sans notification.`, 'ok');
                else toast(r.result.error, 'err');
            }
            closeForm();
        } catch (e) { toast(e.message, 'err'); }
        finally { $('gs-save').disabled = false; load(); }
    }

    async function syncNow(button) {
        button.disabled = true;
        toast('Synchronisation en cours…');
        try {
            const r = await api('POST', '/api/prospects/sync');
            toast(r.error ? r.error : `Synchronisé : ${r.created} nouveau(x), ${r.updated} mis à jour`, r.error ? 'err' : 'ok');
        } catch (e) { toast(e.message, 'err'); }
        load();
    }
    async function setting(body, message) {
        try { await api('POST', '/api/prospects/settings', body); toast(message, 'ok'); } catch (e) { toast(e.message, 'err'); }
        load();
    }

    // ---------- Événements ----------
    $('pr-sync').addEventListener('click', () => syncNow($('pr-sync')));
    $('gs-sync').addEventListener('click', () => syncNow($('gs-sync')));
    $('pr-kpis').addEventListener('click', (e) => {
        const tile = e.target.closest('[data-status]');
        if (!tile) return;
        $('pr-f-status').value = tile.dataset.status;
        state.page = 0;
        renderPage();
        $('pr-table').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    ['pr-f-status', 'pr-f-profile', 'pr-f-city', 'pr-f-campaign'].forEach(id => $(id).addEventListener('change', () => { state.page = 0; renderPage(); }));
    $('pr-search').addEventListener('input', () => { state.page = 0; renderTable(); });
    $('pr-prev').addEventListener('click', () => { state.page--; renderTable(); });
    $('pr-next').addEventListener('click', () => { state.page++; renderTable(); });
    $('pr-table').querySelector('thead').addEventListener('click', (e) => {
        const b = e.target.closest('.th-sort');
        if (!b) return;
        const key = b.dataset.sort;
        state.sort = { key, dir: state.sort.key === key ? -state.sort.dir : (key === 'receivedAt' || key === 'num' ? -1 : 1) };
        state.page = 0;
        renderTable();
    });
    $('pr-tbody').addEventListener('change', (e) => { if (e.target.matches('select[data-id]')) changeStatus(e.target.dataset.id, e.target.value); });
    $('pr-tbody').addEventListener('click', (e) => { const row = e.target.closest('tr[data-id]'); if (row && !e.target.closest('select')) openDrawer(row.dataset.id); });
    $('pr-tbody').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('tr[data-id]')) openDrawer(e.target.dataset.id); });

    $('pr-overlay').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
    $('pr-drawer').addEventListener('change', (e) => { if (e.target.id === 'pr-d-status') changeStatus(state.drawerId, e.target.value); });
    $('pr-drawer').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-a]');
        if (!b) return;
        const base = `/api/prospects/item/${encodeURIComponent(state.drawerId)}`;
        if (b.dataset.a === 'close') return closeDrawer();
        if (b.dataset.a === 'copy') return copyText(b.dataset.v);
        if (b.dataset.a === 'mail-thomas') {
            // Préremplit le composer e-mailing avec l'adresse du prospect
            const p = (state.items || []).find(x => x.id === state.drawerId);
            if (p?.email) {
                sessionStorage.setItem('em:compose', JSON.stringify({ to: p.email, subject: '' }));
                location.hash = '#em-compose';
            }
            return;
        }
        try {
            if (b.dataset.a === 'note') {
                if (!$('pr-note').value.trim()) return toast('La note est vide.', 'err');
                await api('POST', `${base}/notes`, { text: $('pr-note').value });
                $('pr-note').value = '';
                toast('Note ajoutée', 'ok');
            } else if (b.dataset.a === 'notify') {
                await api('POST', `${base}/notify`);
                toast('Notification remise dans la file d\'envoi', 'ok');
            }
        } catch (err) { toast(err.message, 'err'); }
        load();
    });

    $('gs-key-file').addEventListener('change', async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        if (file.size > 50000) return toast('Ce fichier est trop gros pour être une clé.', 'err');
        try {
            await api('POST', '/api/prospects/google/key', { key: await file.text() });
            toast('Clé importée ✅ Partagez maintenant vos feuilles avec l\'adresse affichée.', 'ok');
        } catch (err) { toast(err.message, 'err'); }
        load();
    });
    $('gs-key-remove').addEventListener('click', async () => {
        if (!confirm('Supprimer la clé Google ? La synchronisation s\'arrêtera. Les prospects déjà reçus sont conservés.')) return;
        try { await api('DELETE', '/api/prospects/google/key'); toast('Clé supprimée', 'ok'); } catch (e) { toast(e.message, 'err'); }
        closeForm();
        load();
    });
    $('gs-copy').addEventListener('click', () => copyText($('gs-email').textContent));
    $('gs-add').addEventListener('click', () => openForm());
    $('gs-close').addEventListener('click', closeForm);
    $('gs-cancel').addEventListener('click', closeForm);
    $('gs-inspect').addEventListener('click', () => inspect(state.form?.source?.tab));
    $('gs-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); inspect(); } });
    $('gs-tab').addEventListener('change', () => inspect($('gs-tab').value));
    $('gs-header').addEventListener('change', () => { if (state.form?.info) inspect($('gs-tab').value); });
    $('gs-save').addEventListener('click', saveForm);
    $('gs-sources').addEventListener('click', async (e) => {
        const edit = e.target.closest('[data-src-edit]');
        const remove = e.target.closest('[data-src-remove]');
        if (edit) return openForm(state.overview.sources.find(s => s.id === edit.dataset.srcEdit));
        if (!remove || !confirm('Retirer cette feuille ? Elle ne sera plus lue. Les prospects déjà reçus sont conservés, et rien n\'est modifié dans Google Sheets.')) return;
        try { await api('DELETE', `/api/prospects/sources/${encodeURIComponent(remove.dataset.srcRemove)}`); toast('Feuille retirée', 'ok'); } catch (err) { toast(err.message, 'err'); }
        load();
    });
    $('gs-sources').addEventListener('change', async (e) => {
        const box = e.target.closest('[data-src-toggle]');
        if (!box) return;
        try { await api('PUT', `/api/prospects/sources/${encodeURIComponent(box.dataset.srcToggle)}`, { enabled: box.checked }); toast(box.checked ? 'Feuille réactivée' : 'Feuille en pause', 'ok'); }
        catch (err) { toast(err.message, 'err'); }
        load();
    });
    $('gs-auto').addEventListener('change', (e) => setting({ syncEnabled: e.target.checked }, `Synchronisation automatique ${e.target.checked ? 'activée' : 'désactivée'}`));
    $('gs-notify').addEventListener('change', (e) => setting({ notificationsEnabled: e.target.checked }, `Notifications des prospects ${e.target.checked ? 'activées' : 'désactivées'}`));
    $('gs-interval').addEventListener('change', (e) => setting({ intervalMinutes: Number(e.target.value) }, 'Fréquence enregistrée'));

    // Mise à jour immédiate, que le changement vienne de VuePro, de Telegram ou de la feuille
    socket.on('prospects_changed', refresh);
    socket.on('connect', refresh);
    document.addEventListener('vuepro:page', (e) => {
        visiblePage = e.detail;
        if (visiblePage !== 'prospects') closeDrawer();
        load();
    });
})();
