/* ============================================================
   Mini Lead Center — VuePro : logique du tableau de bord de Thomas
   (HTML/CSS/JS vanilla, temps réel via Socket.io)
   ============================================================ */
(() => {
    'use strict';

    // ---------- Utilitaires ----------
    const $ = (id) => document.getElementById(id);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const nf = (n) => Number(n || 0).toLocaleString('fr-FR');
    const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

    function fmtDate(ts) {
        if (!ts) return '—';
        return new Date(ts).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    }
    function fmtAgo(ts) {
        if (!ts) return '—';
        const s = Math.round((Date.now() - ts) / 1000);
        if (s < 60) return "à l'instant";
        if (s < 3600) return `il y a ${Math.floor(s / 60)} min`;
        if (s < 86400) return `il y a ${Math.floor(s / 3600)} h`;
        const day = (v) => new Date(v).setHours(0, 0, 0, 0);
        const d = Math.round((day(Date.now()) - day(ts)) / 86400000); // jours calendaires
        return d <= 1 ? 'hier' : `il y a ${d} j`;
    }
    function phoneOf(jid, phone) {
        if (phone) return phone;
        const u = String(jid || '').split('@')[0];
        if (/@(lid|bsuid)$/.test(String(jid))) return `Numéro masqué …${u.slice(-4)}`;
        return /^\d{6,15}$/.test(u) ? `+${u}` : u;
    }

    let toastTimer;
    function toast(msg, kind = '') {
        const t = $('toast');
        t.textContent = msg;
        t.className = `toast show ${kind}`;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { t.className = 'toast'; }, 3500);
    }

    async function api(method, path, body) {
        const res = await fetch(path, {
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            body: body ? JSON.stringify(body) : undefined
        });
        let data = null;
        try { data = await res.json(); } catch (e) { /* réponse vide */ }
        if (!res.ok) throw new Error((data && data.error) || `Erreur ${res.status}`);
        return data;
    }

    async function copyText(text) {
        try { await navigator.clipboard.writeText(text); toast('Copié ✅', 'ok'); }
        catch (e) { toast('Copie impossible : sélectionnez et copiez à la main.', 'err'); }
    }

    // ---------- Libellés ----------
    const ROLE_LABELS = { client: 'Client', prestataire: 'Lead', futur_client: 'Prospect intéressé', futur_prestataire: 'Nouveau lead', autre: 'Autre', inconnu: 'Inconnu' };
    const SOURCE_LABELS = { PRO: 'Publicité', ref_pro: 'Publicité', pub: 'Publicité', EXPRESS: 'Page de commande', 'APP-CLIENT': 'Site · client', 'APP-PRO': 'Site · suivi commande', MODELE: 'Premier message' };
    const ZONE_LABELS = { ouverte: 'Zone livrée', proche_a_verifier: 'Commune proche (à vérifier)', hors_zone: 'Hors zone' };
    const URGENCE_LABELS = { immediate: 'Immédiate', planifiee: 'Planifiée', renseignement: 'Renseignement' };
    const CANAL_LABELS = { express: 'Lien de commande', app: 'Espace client' };
    const CASE_LABELS = {
        inscription: 'Commande', disponibilite: 'Disponibilité', reclamation: 'Réclamation', installation_app: 'Commande en ligne', compte_connexion: 'Compte / connexion', dossier_validation: 'Commande / confirmation',
        reception_demandes: 'Réception des demandes', mission_en_cours: 'Commande en cours', paiement_litige: 'Paiement / litige',
        annulation: 'Annulation', suppression_compte: 'Suppression de compte', bug_app: 'Bug du site', securite: '🆘 Sécurité', autre: 'Autre'
    };
    const GRAV_BADGE = { haute: 'red', normale: 'amber', faible: '' };
    const VALUE_LABELS = { android: 'Android', iphone: 'iPhone', professionnel: 'Professionnel', particulier: 'Particulier', client: 'Client', prestataire: 'Professionnel', inconnu: 'Inconnu' };
    const pretty = (v) => VALUE_LABELS[v] || v || '';
    const SETTING_LABELS = { aiStopped: 'Kill switch', isSleeping: 'Mode sommeil', escaladeEnabled: 'Remontées au support', relancesEnabled: 'Relances automatiques' };
    const TICKET_STATUS = { notifie: 'envoyé sur Telegram', simule: 'envoi simulé', echec: 'envoi en échec' };
    const STATUS_INFO = {
        CONNECTED: ['WhatsApp connecté', 'on'],
        SCAN_REQUIRED: ['QR code à scanner', 'wait'],
        DISCONNECTED: ['WhatsApp déconnecté', 'off'],
        INITIALIZING: ['Initialisation…', 'wait'],
        API_SETUP: ['API WhatsApp à configurer', 'wait'],
        LOCAL: ['Mode local', 'local']
    };
    const PAGES = {
        overview: ['Vue d’ensemble', 'Suivez vos contacts, votre pipeline et les demandes en cours.'],
        envoi: ['Envoi WhatsApp', 'Premier message à un prospect, avec le modèle approuvé par Meta'],
        leads: ['Pipeline', 'Suivez les leads de vos publicités, de la découverte à la commande.'],
        requests: ['Demandes', "Prospects orientés vers le lien de commande ou l'espace client"],
        cases: ['Cas support', 'Problèmes signalés à Thomas'],
        prospects: ['Prospects', 'Prospects de vos campagnes (Google Sheets), indépendants de Thomas'],
        waitlist: ["Liste d'attente", 'Personnes venant de zones pas encore livrées'],
        knowledge: ['Base de connaissances', 'La seule source de vérité de Thomas'],
        persona: ['Personnalité & ton', 'La personnalité de Thomas et ses conversations de référence'],
        config: ['Configuration', 'Marque, zones de livraison, liens et numéro WhatsApp'],
        controls: ['Centre de contrôle', 'Connexion, interrupteurs, incident et relances'],
        advanced: ['Réglages avancés', "Modèle d'IA, cadence, accès aux comptes"],
        integrations: ['Telegram & Coûts', 'Google Sheets, clés API, alertes et coûts'],
        'tel-dashboard': ['Téléphonie — Tableau de bord', 'État du moteur vocal et activité du jour'],
        'tel-inbound': ['Appels entrants', 'Appels reçus par Thomas sur votre numéro'],
        'tel-outbound': ['Appels sortants', 'Appels passés par Thomas'],
        'tel-dial': ['Passer un appel', 'Thomas appelle pour vous, avec un objectif précis'],
        sms: ['Envoyer un SMS', 'SMS depuis votre numéro Twilio, avec suivi'],
        'sms-inbox': ['SMS reçus', 'Tout ce qui arrive sur votre ligne, et vos réponses'],
        voicemail: ['Messagerie vocale', 'Messages laissés par les appels venus de hors de France'],
        'tel-lists': ['Listes de contacts', 'Listes d\'appels, importations et exclusions'],
        'tel-campaigns': ['Campagnes téléphoniques', 'Campagnes d\'appels pilotées par Thomas'],
        'tel-history': ['Historique des appels', 'Tous les appels : statuts, transcriptions, résumés'],
        'tel-config': ['Configuration téléphonique', 'Twilio, Telnyx, numéro, limites et budgets'],
        'tel-voice': ['Configuration vocale et IA', 'Voix Inworld, écoute Deepgram et cerveau de Thomas'],
        'tel-test': ['Tests vocaux', 'Parlez à Thomas depuis le navigateur, sans ligne téléphonique'],
        'tel-diag': ['Diagnostic et tests', 'Vérification réelle de tous les composants téléphonie'],
        'tel-costs': ['Coûts et consommation', 'Dépenses téléphonie, reconnaissance, voix et IA'],
        'tel-reports': ['Rapports et statistiques', 'Analyse de l\'activité téléphonique'],
        'em-dashboard': ['E-mailing — Tableau de bord', 'État du moteur e-mail et activité du jour'],
        'em-inbox': ['Boîte de réception', 'E-mails reçus, analysés par Thomas'],
        'em-sent': ['E-mails envoyés', 'Réponses automatiques validées et envois manuels'],
        'em-conversations': ['Conversations e-mail', 'Fils de discussion et réponses à valider'],
        'em-compose': ['Composer un e-mail', 'Thomas rédige, vous relisez, vous envoyez'],
        'em-lists': ['Listes de contacts e-mail', 'Les mêmes listes que la téléphonie — aucune duplication'],
        'em-campaigns': ['Campagnes e-mail', 'Campagnes d\'e-mails pilotées par Thomas'],
        'em-followups': ['Relances e-mail', 'Relances programmées, annulées dès réponse'],
        'em-templates': ['Modèles d\'e-mails', 'Modèles de référence que Thomas personnalise'],
        'em-accounts': ['Comptes e-mail', 'Connexion IMAP/SMTP de vos adresses'],
        'em-config': ['Configuration e-mailing', 'Mode, limites, budgets, notifications, exclusions'],
        'em-history': ['Historique e-mailing', 'Journal de toute l\'activité e-mail'],
        'em-costs': ['Coûts e-mailing', 'Consommation IA pour l\'analyse et la rédaction'],
        'em-reports': ['Rapports e-mailing', 'Analyse de l\'activité e-mail'],
        'em-diag': ['Diagnostic e-mailing', 'Vérification réelle de tous les composants e-mail']
    };

    // ---------- État ----------
    const state = {
        meta: { services: [], leadStages: [], leadStageLabels: {}, teamStages: [], caseCategories: [], zones: [] },
        status: 'INITIALIZING',
        system: {},
        config: {},
        appConfig: {},
        crm: {},
        leads: [],
        requests: [],
        cases: [],
        waitlist: { list: [], byCity: [] },
        relances: { prevues: [], recentes: [] },
        stats: null,
        feed: [],
        qr: null,
        leadsView: 'board',
        drawerJid: null
    };
    const stageLabel = (s) => state.meta.leadStageLabels[s] || s || '—';
    const isTeamStage = (s) => state.meta.teamStages.includes(s);
    const contactName = (jid, fallback) => {
        const c = state.crm[jid] || {};
        return (c.profile && c.profile.prenom) || c.name || fallback || phoneOf(jid);
    };
    const isReasoningModel = (m) => { const s = String(m || '').toLowerCase(); return !s.includes('chat') && /^(o\d|gpt-5)/.test(s); };

    // Cellule « contact » : le numéro n'est pas répété quand il sert déjà de nom
    function who(jid, phone, fallback = '') {
        const name = contactName(jid, fallback);
        const num = phoneOf(jid, phone);
        return `<b>${esc(name)}</b>${name !== num ? `<div class="t-sub">${esc(num)}</div>` : ''}`;
    }

    // =========================================================
    // NAVIGATION
    // =========================================================
    function showPage(name) {
        const target = name === 'simulateur' ? 'controls' : (Object.hasOwn(PAGES, name) ? name : 'overview');
        $$('.page').forEach(p => p.classList.toggle('active', p.id === `page-${target}`));
        if (target !== 'leads' && state.drawerJid) closeDrawer();
        const route = name === 'simulateur' ? name : target;
        const current = $('workspace-nav').querySelector(`[data-page="${route}"]`);
        $$('.nav-item[data-page]').forEach(a => {
            a.classList.toggle('active', a === current);
            if (a === current) a.setAttribute('aria-current', 'page');
            else a.removeAttribute('aria-current');
        });
        const group = current?.closest('.nav-group');
        $$('.nav-group').forEach(item => item.classList.toggle('has-current', item === group));
        if (group) group.open = true;
        $('topbar-section').textContent = group?.dataset.group || 'Pilotage';
        const [title, sub] = name === 'simulateur' ? ['Simulateur', 'Testez Thomas sans rien enregistrer ni envoyer'] : PAGES[target];
        $('page-title').textContent = title;
        $('page-sub').textContent = sub;
        $('page-controls').classList.toggle('sim-only', name === 'simulateur'); // le simulateur a sa propre vue
        window.scrollTo({ top: 0 });
        renderBanners();
        if (name === 'simulateur') setTimeout(() => {
            // Grand écran : prêt à écrire. Petit écran : on amène le simulateur sous les yeux sans ouvrir le clavier.
            if (window.matchMedia('(min-width: 1001px)').matches) $('sim-input').focus({ preventScroll: true });
            else $('sim-card').scrollIntoView({ block: 'start' });
        }, 60);
        if (target === 'integrations') loadIntegrations();
        document.dispatchEvent(new CustomEvent('vuepro:page', { detail: target }));
        if (target === 'knowledge' && !kb.loaded) kb.load();
        if (target === 'persona' && !persona.loaded) persona.load();
        if (target === 'persona' && !examplesEd.loaded) examplesEd.load();
    }
    window.addEventListener('hashchange', () => showPage(location.hash.slice(1)));

    // =========================================================
    // BANDEAUX & ÉTAT DE CONNEXION
    // =========================================================
    function renderBanners() {
        const s = state.system;
        const out = [];
        if (state.serverDown) out.push('<div class="banner danger">🔌 <span class="grow"><b>Serveur injoignable.</b> Les chiffres ne se mettent plus à jour : vérifiez que Thomas est démarré.</span></div>');
        if (s.localMode) out.push(`<div class="banner info">🧪 <span class="grow"><b>Mode local</b> — WhatsApp et Telegram désactivés.</span>${location.hash === '#simulateur' ? '' : '<a class="btn sm" href="#simulateur">Ouvrir le simulateur</a>'}</div>`);
        if (s.aiStopped) out.push(`<div class="banner danger">💀 <span class="grow"><b>Thomas est coupé</b> (kill switch) : il ne répond plus à personne.</span><button class="btn sm" data-action="restart-ai">Réactiver Thomas</button></div>`);
        if (s.incidentNote) out.push(`<div class="banner warn">📢 <span class="grow"><b>Incident en cours :</b> ${esc(s.incidentNote)}</span><a class="btn sm" href="#controls">Gérer</a></div>`);
        if (s.isSleeping) out.push(`<div class="banner warn">💤 <span class="grow">Mode sommeil programmé actif (${esc(s.sleepStart)} h → ${esc(s.sleepEnd)} h) : Thomas ne répond pas pendant cette plage.</span></div>`);
        if (!s.localMode && ['DISCONNECTED', 'SCAN_REQUIRED', 'API_SETUP'].includes(state.status)) {
            const what = state.status === 'SCAN_REQUIRED' ? 'WhatsApp attend le scan du QR code' : state.status === 'API_SETUP' ? "L'API WhatsApp n'est pas encore configurée" : 'WhatsApp est déconnecté';
            out.push(`<div class="banner ${state.status === 'API_SETUP' ? 'warn' : 'danger'}">📵 <span class="grow">${what} : Thomas ne reçoit pas les messages.</span><a class="btn sm" href="#controls">Connexion</a></div>`);
        }
        $('banners').innerHTML = out.join('');
    }
    $('banners').addEventListener('click', (e) => {
        if (e.target.closest('[data-action="restart-ai"]')) socket.emit('toggle_setting', { setting: 'aiStopped', value: false });
    });

    function renderStatus() {
        const local = state.system.localMode || state.status === 'LOCAL';
        const [label, cls] = STATUS_INFO[local ? 'LOCAL' : state.status] || [state.status, 'wait'];
        $('wa-dot').className = `dot ${cls}`;
        $('wa-status').textContent = label;
        $('conn-dot').className = `big-dot ${cls}`;
        $('conn-label').textContent = label;
        $('conn-desc').textContent = local
            ? 'WhatsApp est désactivé en mode local : utilisez le simulateur ou la console.'
            : ({ CONNECTED: 'Thomas reçoit et envoie les messages.', SCAN_REQUIRED: 'Scannez le QR avec le téléphone de Thomas.', DISCONNECTED: waUsesApi() ? 'Meta refuse la connexion : le détail est indiqué ci-dessous.' : 'Nouvel essai automatique en cours. Si rien ne change, utilisez « Déconnecter / nouveau QR ».', INITIALIZING: waUsesApi() ? 'Contrôle auprès de Meta…' : 'Démarrage de la liaison…', API_SETUP: 'Renseignez les quatre valeurs ci-dessous.' }[state.status] || '');
        $('wa-relink').disabled = local;
        $('wa-showqr').disabled = local;
        $('conn-hint').textContent = local
            ? '🧪 Mode local : la connexion WhatsApp est désactivée.'
            : '⚠️ La déconnexion supprime la session : il faudra re-scanner le QR avec le téléphone de Thomas.';
        renderBanners();
    }

    function applySystemState(s) {
        state.system = s || {};
        $$('input[data-setting]').forEach(cb => { cb.checked = !!state.system[cb.dataset.setting]; });
        if (state.system.sleepStart != null && document.activeElement !== $('sl-start')) $('sl-start').value = state.system.sleepStart;
        if (state.system.sleepEnd != null && document.activeElement !== $('sl-end')) $('sl-end').value = state.system.sleepEnd;
        renderRelances();
        renderCasesNote();
        $('escalade-hint').textContent = state.system.localMode ? 'Mode local : envoi simulé, visible dans le flux d\'activité.'
            : (state.system.telegramReady ? 'Telegram connecté.' : 'Telegram non configuré : les tickets attendent (page « Telegram & Coûts »).');
        renderIncident();
        renderStatus();
        renderSimPills();
        $('tg-local-hint').hidden = !state.system.localMode;
        $('accounts-effective').textContent = state.system.accountsMode === 'mock' ? '🧪 Comptes fictifs (mock)' : 'Désactivé (off)';
    }

    // =========================================================
    // VUE GÉNÉRALE
    // =========================================================
    async function loadStats() {
        try {
            state.stats = await api('GET', '/api/stats');
            renderOverview();
        } catch (e) {
            if (!state.stats) $('chart-7d').textContent = 'Activité temporairement indisponible.';
            console.warn('stats', e);
        }
    }
    const refreshStats = debounce(loadStats, 800);

    function hbar(label, value, max, { fill = '', tag = '', sep = false } = {}) {
        const pct = max > 0 ? Math.round((value / max) * 100) : 0;
        return `<div class="hbar${sep ? ' sep' : ''}"><div class="h-lbl" title="${esc(label)}">${esc(label)}${tag ? `<span class="tag">${esc(tag)}</span>` : ''}</div>`
            + `<div class="h-track"><div class="h-fill ${fill}" style="width:${pct}%"></div></div><div class="h-val">${nf(value)}</div></div>`;
    }
    function rankRows(rows, emptyText) {
        if (!rows.length) return `<div class="empty-line">${esc(emptyText)}</div>`;
        return rows.map(r => `<div class="rank-row${r.danger ? ' danger' : ''}"><div>${esc(r.label)}${r.sub ? `<div class="r-sub">${esc(r.sub)}</div>` : ''}</div><div class="r-val">${nf(r.value)}</div></div>`).join('');
    }

    function renderOverview() {
        const s = state.stats;
        if (!s) return;
        const u = s.leadcenter;
        $('s-new').textContent = nf(s.newContactsToday);
        $('s-new-sub').textContent = `${nf(s.totalContacts)} contact(s) au total`;
        $('s-active').textContent = nf(s.activeToday);
        $('s-active-sub').textContent = s.aiDisabledCount ? `${nf(s.aiDisabledCount)} conversation(s) en mode manuel` : 'Thomas gère toutes les conversations';
        $('s-msgs').textContent = nf(s.todayMessages);
        $('s-msgs-sub').textContent = s.lastMessageTime ? `Dernier message ${fmtAgo(s.lastMessageTime)}` : 'Aucun message pour le moment';
        $('s-cases').textContent = nf(u.cases.open);
        $('s-cases-sub').textContent = u.cases.safetyToday ? `🆘 ${u.cases.safetyToday} signalement(s) de danger aujourd'hui` : `${nf(u.cases.today)} nouveau(x) aujourd'hui`;
        $('stat-cases').classList.toggle('alert', !!u.cases.safetyToday);

        const safety = $('safety-alert');
        safety.hidden = !u.cases.safetyToday;
        if (u.cases.safetyToday) safety.innerHTML = `🆘 <span class="grow">${u.cases.safetyToday} situation(s) de danger signalée(s) aujourd'hui (gaz, feu, électricité…). Thomas a donné les numéros d'urgence. Vérifiez dans les cas si un ticket est parti.</span><a class="btn sm" href="#cases">Voir les cas</a>`;

        // Bandeau d'état
        const sys = s.systemState || state.system;
        const [wl, wcls] = STATUS_INFO[sys.localMode ? 'LOCAL' : state.status] || ['—', ''];
        const pills = [
            `<span class="pill ${wcls === 'on' ? 'ok' : wcls === 'off' ? 'bad' : wcls === 'local' ? 'info' : 'warn'}"><span class="pdot"></span>${esc(wl)}</span>`,
            `<span class="pill ${sys.aiStopped ? 'bad' : 'ok'}"><span class="pdot"></span>Thomas ${sys.aiStopped ? 'coupé' : 'actif'}</span>`,
            `<span class="pill ${sys.isSleeping ? 'warn' : ''}"><span class="pdot"></span>${sys.isSleeping ? `Sommeil ${sys.sleepStart} h → ${sys.sleepEnd} h` : 'Répond 24 h/24'}</span>`,
            `<span class="pill ${sys.incidentNote ? 'warn' : ''}"><span class="pdot"></span>${sys.incidentNote ? 'Incident en cours' : 'Aucun incident'}</span>`,
            `<span class="pill">🤖 ${esc(state.appConfig.aiModel || '—')}</span>`,
            `<span class="pill ${sys.accountsMode === 'mock' ? 'info' : ''}">🔐 Comptes : ${sys.accountsMode === 'mock' ? 'fictifs (mock)' : 'aucun accès'}</span>`,
            `<span class="pill">⏱️ En ligne depuis ${fmtUptime(s.uptimeSeconds)}</span>`
        ];
        $('status-strip').innerHTML = pills.join('');

        // Rôles
        const roleOrder = ['futur_prestataire', 'prestataire', 'futur_client', 'client', 'autre', 'inconnu'];
        const roleMax = Math.max(1, ...roleOrder.map(r => s.roles[r] || 0));
        $('roles-bars').innerHTML = roleOrder.map(r => hbar(ROLE_LABELS[r], s.roles[r] || 0, roleMax, { fill: r === 'inconnu' ? 'lost' : '' })).join('');
        $('roles-total').textContent = `${nf(s.totalContacts)} contact(s)`;

        // Entonnoir
        const stages = state.meta.leadStages.length ? state.meta.leadStages : Object.keys(u.leads.byStage);
        const fMax = Math.max(1, ...stages.map(st => u.leads.byStage[st] || 0));
        $('funnel-bars').innerHTML = stages.map(st => hbar(stageLabel(st), u.leads.byStage[st] || 0, fMax, {
            fill: st === 'pas_interesse' ? 'lost' : isTeamStage(st) ? 'team' : '',
            tag: isTeamStage(st) ? 'équipe' : '',
            sep: st === 'pas_interesse'
        })).join('');
        $('objections').innerHTML = u.leads.topObjections.length
            ? u.leads.topObjections.map(o => `<span class="chip">${esc(o.label)} <b>${nf(o.count)}</b></span>`).join('')
            : '<div class="empty-line">Aucune objection enregistrée.</div>';

        // Demandes clients
        $('zone-tiles').innerHTML = state.meta.zones.map(z => `<div class="zone-tile ${esc(z)}"><div class="z-val">${nf(u.requests.byZone[z] || 0)}</div><div class="z-lbl">${esc(ZONE_LABELS[z] || z)}</div></div>`).join('');
        $('top-services').innerHTML = rankRows(u.requests.topServices.map(x => ({ label: x.label, value: x.count })), 'Aucune demande pour le moment.');

        // Cas et villes
        const cats = Object.entries(u.cases.byCategory).sort((a, b) => (b[0] === 'securite') - (a[0] === 'securite') || b[1] - a[1]);
        $('cases-cats').innerHTML = rankRows(cats.map(([c, n]) => ({ label: CASE_LABELS[c] || c, value: n, danger: c === 'securite' })), 'Aucun cas ouvert.');
        $('top-cities').innerHTML = rankRows(u.waitlist.topCities.map(c => ({ label: c.ville, value: c.total, sub: `${c.clients} client(s) · ${c.prestataires} lead(s)` })), 'Personne en liste d\'attente.');

        renderChart(s.last7days || []);
    }

    function fmtUptime(sec) {
        const s = Number(sec || 0);
        if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} min`;
        if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
        return `${Math.floor(s / 86400)} j ${Math.floor((s % 86400) / 3600)} h`;
    }

    const chartControls = $('chart-controls');
    chartControls.addEventListener('click', (event) => {
        const button = event.target.closest('[data-metric]');
        if (!button || button.getAttribute('aria-pressed') === 'true') return;
        $$('[data-metric]', chartControls).forEach(item => item.setAttribute('aria-pressed', String(item === button)));
        if (state.stats) renderChart(state.stats.last7days || []);
    });

    function renderChart(days) {
        const chart = $('chart-7d');
        if (!days.length) {
            chart.innerHTML = '<p class="empty-line">Aucune activité enregistrée sur la période.</p>';
            return;
        }
        const metric = chartControls.querySelector('[aria-pressed="true"]').dataset.metric;
        const values = days.map(day => Number(day[metric]) || 0);
        const max = Math.max(1, ...values);
        const total = values.reduce((sum, value) => sum + value, 0);
        const columns = days.map((day, i) => {
            const value = values[i];
            const height = value ? Math.max(4, Math.round(value / max * 80)) : 2;
            const label = `${esc(day.date)} : ${nf(value)}`;
            return `<div class="activity-column" role="listitem" aria-label="${label}" data-tip="${label}"><span class="activity-number" aria-hidden="true">${value ? nf(value) : ''}</span><span aria-hidden="true" class="activity-bar${i === days.length - 1 ? ' today' : ''}${value ? '' : ' zero'}" style="--bar-height:${height}%"></span></div>`;
        }).join('');
        const labels = days.map(day => `<span>${String(day.date).split(' ').map(esc).join('<br>')}</span>`).join('');
        chart.innerHTML = `<div class="activity-total">${nf(total)}<small>sur 7 jours</small></div><div class="activity-plot" role="list" aria-label="Valeurs quotidiennes">${columns}</div><div class="activity-labels" aria-hidden="true">${labels}</div>`;
    }
    // Infobulle des graphiques
    const tip = $('viz-tip');
    document.addEventListener('mouseover', (e) => {
        const col = e.target.closest('[data-tip]');
        if (!col) { tip.classList.remove('show'); return; }
        const r = col.getBoundingClientRect();
        tip.textContent = col.dataset.tip;
        tip.style.left = `${r.left + r.width / 2}px`;
        tip.style.top = `${r.top - 6}px`;
        tip.classList.add('show');
    });

    // --- Flux d'activité ---
    function renderFeed() {
        const items = [...state.feed].reverse();
        $('feed').innerHTML = items.map(f => `<div class="feed-item${/🆘/.test(f.text) ? ' danger' : ''}"><div class="feed-time">${esc(f.time)}</div><div class="feed-txt">${esc(f.text)}</div></div>`).join('');
        $('feed-empty').hidden = items.length > 0;
    }
    $('feed-clear').addEventListener('click', async () => {
        if (!confirm("Effacer tout le journal d'activité ?")) return;
        try { await api('POST', '/api/feed/clear'); toast('Journal vidé', 'ok'); } catch (e) { toast(e.message, 'err'); }
    });

    // --- Analyse des conversations ---
    async function loadAnalysis() {
        $('analysis-list').innerHTML = '<div class="loading-line"><div class="spinner"></div>Analyse…</div>';
        try {
            const a = await api('GET', '/api/analysis');
            $('analysis-list').innerHTML = a.suggestions.length
                ? a.suggestions.map(sg => `<div class="a-card ${esc(sg.severity)}"><div class="a-title">${esc(sg.icon)} ${esc(sg.title)}</div><div class="a-detail">${esc(sg.detail)}</div><div class="a-sugg">💡 ${esc(sg.suggestion)}</div></div>`).join('')
                : '<div class="empty small">Rien à signaler pour le moment ✅</div>';
            $('analysis-meta').textContent = `${a.conversationsAnalyzed} conversation(s) analysée(s) · ${fmtDate(new Date(a.analyzedAt).getTime())}`;
        } catch (e) {
            $('analysis-list').innerHTML = `<div class="empty small">${esc(e.message)}</div>`;
        }
    }
    $('analysis-refresh').addEventListener('click', loadAnalysis);

    // --- Rapport IA ---
    // Le serveur renvoie un HTML simple (div.ai-tip) généré par le modèle : on le reconstruit en texte échappé.
    function sanitizeReport(html) {
        const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
        const tips = $$('.ai-tip', doc);
        const blocks = tips.length ? tips.map(t => (t.querySelector('.tip-text') || t).textContent.trim()) : [doc.body.textContent.trim()];
        return blocks.filter(Boolean).map(txt => {
            const m = txt.match(/^([^:]{2,80}):\s*([\s\S]*)$/);
            const body = m ? `<b>${esc(m[1])} :</b> ${esc(m[2])}` : esc(txt);
            return `<div class="ai-tip"><span class="tip-icon">💡</span><div class="tip-text">${body}</div></div>`;
        }).join('');
    }
    $('ai-report-btn').addEventListener('click', async () => {
        const btn = $('ai-report-btn');
        if (!confirm('Générer le rapport ? Cela consomme des jetons OpenAI.')) return;
        btn.disabled = true;
        $('ai-report').innerHTML = '<div class="loading-line"><div class="spinner"></div>Thomas relit les conversations récentes…</div>';
        try {
            const r = await api('GET', '/api/ai/recommendations');
            $('ai-report').innerHTML = sanitizeReport(r.recommendations) || '<div class="err">Rapport vide.</div>';
        } catch (e) {
            $('ai-report').innerHTML = `<div class="err">${esc(e.message)}</div>`;
        } finally { btn.disabled = false; }
    });

    // =========================================================
    // LEADS (entonnoir)
    // =========================================================
    function leadMatches(l, q) {
        if (!q) return true;
        const hay = [l.prenom, contactName(l.jid, ''), l.phone, l.ville, (l.services || []).join(' '), l.statut, stageLabel(l.stage)].join(' ').toLowerCase();
        return hay.includes(q);
    }
    function leadBadges(l) {
        const b = [];
        if (l.statut && l.statut !== 'inconnu') b.push(`<span class="badge ${l.statut === 'professionnel' ? 'blue' : ''}">${esc(pretty(l.statut))}</span>`);
        if (l.telephone_type === 'iphone') b.push('<span class="badge amber" title="Pas encore d\'application iPhone">📱 iPhone</span>');
        if (l.source) b.push(`<span class="badge brand">${esc(SOURCE_LABELS[l.source] || l.source)}</span>`);
        if ((l.objections || []).length) b.push(`<span class="badge violet" title="${esc(l.objections.map(o => o.text).join(' · '))}">🗣️ ${l.objections.length}</span>`);
        return b.join('');
    }
    function renderLeads() {
        const q = $('leads-search').value.trim().toLowerCase();
        const leads = state.leads.filter(l => leadMatches(l, q));
        $('leads-count').textContent = `${leads.length} / ${state.leads.length} prospect(s)`;
        $('leads-empty').hidden = state.leads.length > 0;
        const board = state.leadsView === 'board';
        $('leads-board').hidden = !board || !state.leads.length;
        $('leads-table-card').hidden = board || !state.leads.length;

        const toValidate = state.leads.filter(l => l.stage === 'dossier_envoye').length;
        $('nav-leads').hidden = !toValidate;
        $('nav-leads').textContent = toValidate;

        if (board) {
            $('leads-board').innerHTML = state.meta.leadStages.map(st => {
                const list = leads.filter(l => l.stage === st);
                const cards = list.map(l => `<button class="k-card" data-jid="${esc(l.jid)}">
                        <div class="k-title">${esc(contactName(l.jid, l.prenom))}</div>
                        <div class="k-meta">${esc([(l.services || []).join(', ') || 'Produit ?', l.ville || 'Ville ?'].join(' · '))}</div>
                        <div class="k-meta">${esc(fmtAgo(l.updatedAt))}</div>
                        <div class="k-foot">${leadBadges(l)}</div>
                    </button>`).join('');
                return `<div class="k-col${isTeamStage(st) ? ' team' : ''}${st === 'pas_interesse' ? ' lost' : ''}">
                    <div class="k-head"><div><div class="k-name">${esc(stageLabel(st))}</div>${isTeamStage(st) ? '<div class="k-tag">Équipe</div>' : ''}</div><span class="k-count">${list.length}</span></div>
                    <div class="k-list">${cards || '<div class="k-empty">—</div>'}</div>
                </div>`;
            }).join('');
        } else {
            $('leads-tbody').innerHTML = leads.map(l => `<tr class="clickable" tabindex="0" data-jid="${esc(l.jid)}">
                <td>${who(l.jid, l.phone, l.prenom)}</td>
                <td><span class="badge ${isTeamStage(l.stage) ? 'violet' : l.stage === 'pas_interesse' ? '' : 'brand'}">${esc(stageLabel(l.stage))}</span></td>
                <td>${esc(l.ville || '—')}</td>
                <td>${esc((l.services || []).join(', ') || '—')}</td>
                <td>${esc(pretty(l.statut) || '—')}</td>
                <td>${esc(pretty(l.telephone_type) || '—')}</td>
                <td>${esc(SOURCE_LABELS[l.source] || l.source || '—')}</td>
                <td class="t-wrap">${esc((l.objections || []).map(o => o.text).join(' · ') || '—')}</td>
                <td>${esc(fmtAgo(l.updatedAt))}</td>
            </tr>`).join('');
        }
        // Pas de reconstruction pendant qu'une étape est en cours de choix
        if (state.drawerJid && document.activeElement?.id !== 'd-stage-select') renderDrawer();
    }
    $('leads-search').addEventListener('input', renderLeads);
    $('leads-view').addEventListener('click', (e) => {
        const b = e.target.closest('button[data-view]');
        if (!b) return;
        state.leadsView = b.dataset.view;
        $$('#leads-view button').forEach(x => x.classList.toggle('active', x === b));
        renderLeads();
    });
    $('leads-board').addEventListener('click', (e) => { const c = e.target.closest('[data-jid]'); if (c) openDrawer(c.dataset.jid); });
    $('leads-tbody').addEventListener('click', (e) => { const c = e.target.closest('[data-jid]'); if (c) openDrawer(c.dataset.jid); });
    $('leads-tbody').addEventListener('keydown', (e) => { const c = e.target.closest('[data-jid]'); if (c && e.key === 'Enter') openDrawer(c.dataset.jid); });

    // --- Fiche lead (panneau latéral) ---
    let drawerReturn = null;
    function openDrawer(jid) {
        drawerReturn = document.activeElement;
        state.drawerJid = jid;
        renderDrawer();
        $('lead-overlay').hidden = false;
        $('lead-drawer').classList.add('open');
        $('lead-drawer').setAttribute('aria-hidden', 'false');
        $('lead-drawer').querySelector('[data-d="close"]')?.focus({ preventScroll: true });
    }
    function closeDrawer() {
        if (state.drawerJid && drawerReturn?.isConnected) drawerReturn.focus({ preventScroll: true });
        state.drawerJid = null;
        $('lead-overlay').hidden = true;
        $('lead-drawer').classList.remove('open');
        $('lead-drawer').setAttribute('aria-hidden', 'true');
    }
    $('lead-overlay').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeDrawer(); closeQr(); } });

    function renderDrawer() {
        const l = state.leads.find(x => x.jid === state.drawerJid);
        if (!l) { closeDrawer(); return; }
        const c = state.crm[l.jid] || {};
        const p = c.profile || {};
        const kv = (k, v) => `<dt>${esc(k)}</dt><dd>${v ? esc(v) : '<span class="muted">—</span>'}</dd>`;
        const allStages = state.meta.leadStages;
        $('lead-drawer-body').innerHTML = `
            <div class="d-head">
                <button class="btn sm ghost d-close" data-d="close" title="Fermer">✕</button>
                <div class="d-title">${esc(contactName(l.jid, l.prenom))}</div>
                <div class="d-sub">${contactName(l.jid, l.prenom) !== phoneOf(l.jid, l.phone) ? `${esc(phoneOf(l.jid, l.phone))} · ` : ''}arrivé ${esc(fmtAgo(l.createdAt))}</div>
            </div>
            <div class="d-sec">
                <h3>Étape</h3>
                <div class="btn-row"><span class="badge ${isTeamStage(l.stage) ? 'violet' : 'brand'}">${esc(stageLabel(l.stage))}</span></div>
                <div class="btn-row mt-sm">
                    <button class="btn sm success" data-d="stage" data-stage="dossier_valide" ${l.stage === 'dossier_valide' ? 'disabled' : ''}>✅ Commande confirmée</button>
                    <button class="btn sm success" data-d="stage" data-stage="en_ligne" ${l.stage === 'en_ligne' ? 'disabled' : ''}>🟢 Client gagné</button>
                </div>
                <div class="stage-fix">
                    <select class="input" id="d-stage-select">${allStages.map(s => `<option value="${esc(s)}" ${s === l.stage ? 'selected' : ''}>${esc(stageLabel(s))}</option>`).join('')}</select>
                    <button class="btn sm" data-d="fix">Corriger l'étape</button>
                </div>
                <div class="hint">« Commande confirmée » et « Client gagné » ne sont jamais posés par Thomas : il ne voit pas le système de commande.</div>
            </div>
            <div class="d-sec">
                <h3>Profil</h3>
                <dl class="kv">
                    ${kv('Prénom', l.prenom || p.prenom)}
                    ${kv('Téléphone', phoneOf(l.jid, l.phone))}
                    ${kv('Ville', l.ville || p.ville)}
                    ${kv('Services', (l.services || p.services || []).join(', '))}
                    ${kv('Statut', pretty(l.statut || p.statut))}
                    ${kv('Téléphone mobile', pretty(l.telephone_type || p.telephone_type))}
                    ${kv('Compte Mini Lead Center', p.a_un_compte)}
                    ${kv('Arrivée', SOURCE_LABELS[l.source] || l.source)}
                </dl>
            </div>
            <div class="d-sec">
                <h3>Objections</h3>
                ${(l.objections || []).length ? `<div class="chip-list">${l.objections.map(o => `<span class="chip" title="${esc(fmtDate(o.at))}">${esc(o.text)}</span>`).join('')}</div>` : '<div class="empty-line">Aucune objection exprimée.</div>'}
            </div>
            <div class="d-sec">
                <h3>Mémo de Thomas</h3>
                <div class="memo-box">${c.memo ? esc(c.memo) : '<span class="muted">Pas encore de mémo.</span>'}</div>
            </div>
            <div class="d-sec">
                <h3>Historique des étapes</h3>
                <ul class="timeline">${[...(l.stageHistory || [])].reverse().map(h => `<li><span class="t-dot${/equipe/.test(h.by || '') ? ' team' : ''}"></span><div><b>${esc(stageLabel(h.stage))}</b> <span class="t-when">· ${esc(fmtDate(h.at))} · ${esc(h.by === 'thomas' ? 'Thomas' : h.by || '')}</span></div></li>`).join('') || '<li><span></span><div class="muted">—</div></li>'}</ul>
            </div>
            <div class="d-sec">
                <div class="btn-row">
                    <a class="btn sm" href="./?jid=${encodeURIComponent(l.jid)}" target="leadcenter-console">💬 Voir la conversation</a>
                    <button class="btn sm danger" data-d="delete">🗑️ Retirer de l'entonnoir</button>
                </div>
            </div>`;
    }
    $('lead-drawer').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-d]');
        if (!b) return;
        const jid = state.drawerJid;
        const action = b.dataset.d;
        if (action === 'close') return closeDrawer();
        try {
            if (action === 'stage' || action === 'fix') {
                const stage = action === 'stage' ? b.dataset.stage : $('d-stage-select').value;
                await api('POST', `/api/leads/${encodeURIComponent(jid)}/stage`, { stage });
                toast(`Étape : ${stageLabel(stage)}`, 'ok');
            } else if (action === 'delete') {
                if (!confirm("Retirer ce prospect de l'entonnoir ? (La conversation et la fiche contact sont conservées.)")) return;
                await api('DELETE', `/api/leads/${encodeURIComponent(jid)}`);
                closeDrawer();
                toast('Prospect retiré', 'ok');
            }
        } catch (err) { toast(err.message, 'err'); }
    });

    // =========================================================
    // DEMANDES CLIENTS
    // =========================================================
    function renderRequests() {
        const zone = $('req-zone').value, service = $('req-service').value, q = $('req-search').value.trim().toLowerCase();
        const rows = state.requests.filter(r => (!zone || r.zone === zone) && (!service || r.service === service)
            && (!q || [r.ville, r.phone, contactName(r.jid, '')].join(' ').toLowerCase().includes(q)));
        $('req-count').textContent = `${rows.length} demande(s)`;
        $('req-empty').hidden = rows.length > 0;
        const zoneBadge = { ouverte: 'green', proche_a_verifier: 'amber', hors_zone: '' };
        $('req-tbody').innerHTML = rows.map(r => `<tr>
            <td class="t-date">${esc(fmtDate(r.createdAt))}</td>
            <td>${who(r.jid, r.phone)}</td>
            <td>${esc(r.service || '—')}</td>
            <td>${esc(r.ville || '—')}</td>
            <td><span class="badge ${zoneBadge[r.zone] || ''}">${esc(ZONE_LABELS[r.zone] || r.zone || '—')}</span></td>
            <td>${esc(URGENCE_LABELS[r.urgence] || '—')}</td>
            <td>${esc(CANAL_LABELS[r.canal] || r.canal || '—')}</td>
            <td class="t-actions"><button class="btn xs danger" data-del-req="${esc(r.id)}" title="Supprimer">🗑️</button></td>
        </tr>`).join('');
        const today = new Date().toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
        const todayCount = state.requests.filter(r => new Date(r.createdAt).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) === today).length;
        $('nav-requests').hidden = !todayCount;
        $('nav-requests').textContent = todayCount;
    }
    ['req-zone', 'req-service'].forEach(id => $(id).addEventListener('change', renderRequests));
    $('req-search').addEventListener('input', renderRequests);
    $('req-tbody').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-del-req]');
        if (!b || !confirm('Supprimer cette demande ?')) return;
        try { await api('DELETE', `/api/requests/${encodeURIComponent(b.dataset.delReq)}`); toast('Demande supprimée', 'ok'); } catch (err) { toast(err.message, 'err'); }
    });

    // =========================================================
    // CAS SUPPORT
    // =========================================================
    // Ce que devient un cas dépend des réglages réels : le texte les suit
    function renderCasesNote() {
        const s = state.system;
        let intro, warn = false;
        if (!s.escaladeEnabled) { intro = "<b>Remontées au support désactivées : rien n'est transmis à l'équipe.</b> Consultez cette page et recontactez la personne si nécessaire."; warn = true; }
        else if (s.localMode) intro = "<b>Mode local : les tickets sont simulés, rien n'est envoyé.</b> Un numéro de ticket apparaît sous la catégorie quand Thomas juge qu'un humain doit agir.";
        else if (!s.telegramReady) { intro = '<b>Telegram n\'est pas connecté : les tickets ne partent pas, personne n\'est prévenu.</b> <a class="link" href="#integrations">Configurer Telegram</a>.'; warn = true; }
        else intro = "<b>Quand un humain doit agir, Thomas envoie un ticket sur Telegram.</b> Son numéro et son état d'envoi apparaissent sous la catégorie. Les autres cas restent ici : consultez-les.";
        $('cases-note').innerHTML = `${intro} Les signalements de danger (<b>🆘 Sécurité</b>) apparaissent en rouge, en tête de liste.`;
        $('cases-note').classList.toggle('warn', warn);
    }

    function renderCases() {
        const st = $('case-status').value, cat = $('case-cat').value, grav = $('case-grav').value;
        const rows = state.cases.filter(c => (!st || c.status === st) && (!cat || c.categorie === cat) && (!grav || c.gravite === grav))
            .sort((a, b) => ((b.categorie === 'securite' && b.status === 'ouvert') - (a.categorie === 'securite' && a.status === 'ouvert')) || (b.createdAt - a.createdAt));
        $('case-count').textContent = `${rows.length} cas`;
        $('case-empty').hidden = rows.length > 0;
        $('case-tbody').innerHTML = rows.map(c => `<tr class="${c.categorie === 'securite' && c.status === 'ouvert' ? 'row-danger' : ''}">
            <td class="t-date">${esc(fmtDate(c.createdAt))}${c.updatedAt && c.updatedAt !== c.createdAt ? `<div class="t-sub">maj ${esc(fmtAgo(c.updatedAt))}</div>` : ''}</td>
            <td>${who(c.jid, c.phone)}</td>
            <td>${c.categorie === 'securite' ? '<span class="badge solid-red">🆘 Sécurité</span>' : esc(CASE_LABELS[c.categorie] || c.categorie)}${c.escalade ? `<div class="t-sub"><b>${esc(c.escalade.numero)}</b> · priorité ${esc(c.escalade.priorite)} · ${esc(TICKET_STATUS[c.escalade.statut] || 'en attente d’envoi')}</div>` : ''}</td>
            <td class="t-wrap">${esc(c.resume)}${c.contradiction ? `<div class="t-warn">⚠️ Contradiction : ${esc(c.contradiction)}</div>` : ''}</td>
            <td><span class="badge ${GRAV_BADGE[c.gravite] || ''}">${esc(c.gravite || '—')}</span></td>
            <td><select class="input" aria-label="Statut du cas" data-case-status="${esc(c.id)}"><option value="ouvert" ${c.status === 'ouvert' ? 'selected' : ''}>Ouvert</option><option value="clos" ${c.status === 'clos' ? 'selected' : ''}>Clos</option></select></td>
            <td class="t-actions"><a class="btn xs" href="./?jid=${encodeURIComponent(c.jid)}" target="leadcenter-console" title="Voir la conversation">💬</a> <button class="btn xs danger" data-del-case="${esc(c.id)}" title="Supprimer">🗑️</button></td>
        </tr>`).join('');
        const open = state.cases.filter(c => c.status === 'ouvert');
        const nav = $('nav-cases');
        nav.hidden = !open.length;
        nav.textContent = open.length;
        nav.classList.toggle('alert', open.some(c => c.categorie === 'securite'));
    }
    ['case-status', 'case-cat', 'case-grav'].forEach(id => $(id).addEventListener('change', renderCases));
    $('case-tbody').addEventListener('change', async (e) => {
        const sel = e.target.closest('[data-case-status]');
        if (!sel) return;
        try { await api('POST', `/api/cases/${encodeURIComponent(sel.dataset.caseStatus)}/status`, { status: sel.value }); toast(sel.value === 'clos' ? 'Cas clos ✅' : 'Cas rouvert', 'ok'); }
        catch (err) { toast(err.message, 'err'); }
    });
    $('case-tbody').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-del-case]');
        if (!b || !confirm('Supprimer définitivement ce cas ?')) return;
        try { await api('DELETE', `/api/cases/${encodeURIComponent(b.dataset.delCase)}`); toast('Cas supprimé', 'ok'); } catch (err) { toast(err.message, 'err'); }
    });

    // =========================================================
    // LISTE D'ATTENTE
    // =========================================================
    function renderWaitlist() {
        const { list, byCity } = state.waitlist;
        $('wl-cities').innerHTML = byCity.length ? byCity.map(c => {
            const services = Object.entries(c.services || {}).sort((a, b) => b[1] - a[1]).map(([s, n]) => `<span class="chip">${esc(s)} <b>${n}</b></span>`).join('');
            return `<div class="city-card"><h3>${esc(c.ville)}</h3><div class="c-total">${nf(c.total)}</div><div class="c-split">${c.clients} client(s) · ${c.prestataires} lead(s)</div><div class="chip-list">${services}</div></div>`;
        }).join('') : '';

        const cities = byCity.map(c => c.ville);
        const sel = $('wl-city');
        const current = sel.value;
        sel.innerHTML = '<option value="">Toutes les villes</option>' + cities.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
        sel.value = cities.includes(current) ? current : '';

        const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
        const city = sel.value, role = $('wl-role').value;
        const rows = list.filter(w => (!city || norm(w.ville) === norm(city)) && (!role || w.role === role));
        $('wl-count').textContent = `${rows.length} personne(s)`;
        $('wl-empty').hidden = rows.length > 0;
        $('wl-tbody').innerHTML = rows.map(w => `<tr>
            <td class="t-date">${esc(fmtDate(w.createdAt))}</td>
            <td><b>${esc(w.ville)}</b></td>
            <td><span class="badge ${w.role === 'prestataire' ? 'brand' : 'green'}">${esc(pretty(w.role))}</span></td>
            <td>${esc(w.service || '—')}</td>
            <td>${who(w.jid, w.phone)}</td>
            <td class="t-actions"><button class="btn xs danger" data-del-wl="${esc(w.id)}" title="Supprimer">🗑️</button></td>
        </tr>`).join('');
        $('nav-waitlist').hidden = !list.length;
        $('nav-waitlist').textContent = list.length;
    }
    ['wl-city', 'wl-role'].forEach(id => $(id).addEventListener('change', renderWaitlist));
    $('wl-tbody').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-del-wl]');
        if (!b || !confirm('Retirer cette personne de la liste d\'attente ?')) return;
        try { await api('DELETE', `/api/waitlist/${encodeURIComponent(b.dataset.delWl)}`); toast('Entrée supprimée', 'ok'); } catch (err) { toast(err.message, 'err'); }
    });

    // =========================================================
    // ÉDITEURS : BASE DE CONNAISSANCES & PERSONNALITÉ
    // =========================================================
    function makeEditor({ editor, count, meter, max, dirtyPill, navDot, loadUrl, field, saveUrl, saveField, updated, label, reloadBtn, saveBtn }) {
        const ed = {
            loaded: false, saved: '',
            isDirty: () => ed.loaded && $(editor).value !== ed.saved,
            refresh() {
                const len = $(editor).value.length;
                $(count).textContent = max ? `${nf(len)} / ${nf(max)} caractères` : `${nf(len)} caractère${len > 1 ? 's' : ''}`;
                $(count).classList.toggle('over', !!max && len > max);
                if (meter) {
                    const pct = Math.min(100, (len / max) * 100);
                    $(meter).style.width = `${pct}%`;
                    $(meter).className = `meter-fill${len > max ? ' over' : pct > 85 ? ' warn' : ''}`;
                }
                const dirty = ed.isDirty();
                $(dirtyPill).hidden = !dirty;
                $(navDot).hidden = !dirty;
            },
            async load() {
                try {
                    const d = await api('GET', loadUrl);
                    ed.saved = d[field] || '';
                    $(editor).value = ed.saved;
                    ed.loaded = true;
                    if (updated) $(updated).textContent = d.updatedAt ? `Modifiée ${fmtAgo(d.updatedAt)}` : '';
                    ed.refresh();
                } catch (e) { toast(`${label} : ${e.message}`, 'err'); }
            },
            async save() {
                const value = $(editor).value;
                if (max && value.length > max) return toast(`Trop long : ${nf(max)} caractères maximum.`, 'err');
                try {
                    await api('POST', saveUrl, { [saveField]: value });
                    ed.saved = value;
                    if (updated) $(updated).textContent = 'Modifiée à l\'instant';
                    ed.refresh();
                    toast(`${label} enregistrée ✅ — Thomas l'utilise dès maintenant.`, 'ok');
                } catch (e) { toast(e.message, 'err'); }
            }
        };
        $(editor).addEventListener('input', ed.refresh);
        $(editor).addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); ed.save(); }
            if (e.key === 'Tab' && !e.shiftKey) { // tabulation dans l'éditeur (Maj+Tab : champ précédent)
                e.preventDefault();
                const t = e.target, s = t.selectionStart;
                t.value = t.value.slice(0, s) + '    ' + t.value.slice(t.selectionEnd);
                t.selectionStart = t.selectionEnd = s + 4;
                ed.refresh();
            }
        });
        $(saveBtn).addEventListener('click', ed.save);
        $(reloadBtn).addEventListener('click', () => {
            if (ed.isDirty() && !confirm('Abandonner les modifications non enregistrées ?')) return;
            ed.load();
        });
        return ed;
    }
    const kb = makeEditor({
        editor: 'kb-editor', count: 'kb-count', meter: 'kb-meter', max: 60000, dirtyPill: 'kb-dirty', navDot: 'nav-kb-dirty',
        loadUrl: '/api/knowledge', field: 'content', saveUrl: '/api/knowledge', saveField: 'content', updated: 'kb-updated',
        label: 'Base de connaissances', reloadBtn: 'kb-reload', saveBtn: 'kb-save'
    });
    const persona = makeEditor({
        editor: 'persona-editor', count: 'persona-count', meter: null, max: 0, dirtyPill: 'persona-dirty', navDot: 'nav-persona-dirty',
        loadUrl: '/api/prompt', field: 'prompt', saveUrl: '/api/prompt', saveField: 'prompt', updated: null,
        label: 'Personnalité', reloadBtn: 'persona-reload', saveBtn: 'persona-save'
    });
    const examplesEd = makeEditor({
        editor: 'examples-editor', count: 'examples-count', meter: 'examples-meter', max: 20000, dirtyPill: 'examples-dirty', navDot: 'nav-examples-dirty',
        loadUrl: '/api/examples', field: 'content', saveUrl: '/api/examples', saveField: 'content', updated: null,
        label: 'Exemples de ton', reloadBtn: 'examples-reload', saveBtn: 'examples-save'
    });
    window.addEventListener('beforeunload', (e) => {
        if (kb.isDirty() || persona.isDirty() || examplesEd.isDirty() || configDirty) { e.preventDefault(); e.returnValue = ''; }
    });

    // =========================================================
    // CONFIGURATION
    // =========================================================
    let configDirty = false;
    function setConfigDirty(v) { configDirty = v; $('config-dirty').hidden = !v; $('nav-config-dirty').hidden = !v; }
    function fillConfig(cfg) {
        state.config = cfg || {};
        $('brand-name').textContent = state.config.brandName || 'Mini Lead Center';
        $('brand-agent').textContent = state.config.agentName || 'Thomas';
        $('agent-name-pill').textContent = state.config.agentName || 'Thomas';
        document.title = `${state.config.brandName || 'Mini Lead Center'} — VuePro`;
        if (!configDirty) {
            $('c-brandName').value = state.config.brandName || '';
            $('c-agentName').value = state.config.agentName || '';
            $('c-openCities').value = (state.config.openCities || []).join(', ');
            $('c-betaPro').value = (state.config.links || {}).betaPro || '';
            $('c-express').value = (state.config.links || {}).express || '';
            $('c-whatsappNumber').value = state.config.whatsappNumber || '';
            $('c-servicesProOnly').value = (state.config.servicesProOnly || []).join(', ');
            $('c-servicesOpen').value = (state.config.servicesOpen || []).join(', ');
            renderCitiesPreview();
        }
        renderEntryLinks(state.config.entryLinks);
    }
    function renderCitiesPreview() {
        const cities = $('c-openCities').value.split(',').map(s => s.trim()).filter(Boolean);
        $('cities-preview').innerHTML = cities.map(c => `<span class="chip">📍 ${esc(c)}</span>`).join('') || '<span class="muted">Aucune ville ouverte.</span>';
    }
    function renderEntryLinks(links) {
        if (!links) {
            $('entry-links').innerHTML = '<div class="note warn">Renseignez et enregistrez le numéro WhatsApp de Thomas pour générer les liens.</div>';
            return;
        }
        $('entry-links').innerHTML = Object.entries(links).map(([key, l]) => `<div class="link-row">
            <div class="l-head"><span class="badge brand">réf ${esc(key)}</span><span class="l-label">${esc(l.label)}</span></div>
            <div class="l-text">« ${esc(l.text)} »</div>
            <div class="l-url"><input class="input" type="text" readonly value="${esc(l.url)}"><button class="btn sm" data-copy="${esc(l.url)}">📋 Copier</button><a class="btn sm ghost" href="${esc(l.url)}" target="_blank" rel="noopener">Ouvrir</a></div>
        </div>`).join('');
    }
    $('entry-links').addEventListener('click', (e) => { const b = e.target.closest('[data-copy]'); if (b) copyText(b.dataset.copy); });
    $$('[data-cfg]').forEach(inp => inp.addEventListener('input', () => { setConfigDirty(true); if (inp.id === 'c-openCities') renderCitiesPreview(); }));
    async function loadConfig() {
        try { fillConfig(await api('GET', '/api/config')); } catch (e) { toast(e.message, 'err'); }
    }
    $('config-save').addEventListener('click', async () => {
        try {
            const r = await api('POST', '/api/config', {
                brandName: $('c-brandName').value.trim(),
                agentName: $('c-agentName').value.trim(),
                openCities: $('c-openCities').value,
                links: { betaPro: $('c-betaPro').value.trim(), express: $('c-express').value.trim() },
                whatsappNumber: $('c-whatsappNumber').value.trim(),
                servicesProOnly: $('c-servicesProOnly').value,
                servicesOpen: $('c-servicesOpen').value
            });
            setConfigDirty(false);
            fillConfig(r.config);
            await refreshMeta(); // la nouvelle liste de services alimente les filtres
            toast('Configuration enregistrée ✅', 'ok');
        } catch (e) { toast(e.message, 'err'); }
    });

    // =========================================================
    // CENTRE DE CONTRÔLE
    // =========================================================
    $$('input[data-setting]').forEach(cb => cb.addEventListener('change', () => {
        if (cb.dataset.setting === 'aiStopped' && cb.checked && !confirm('Couper Thomas ? Il ne répondra plus à personne.')) { cb.checked = false; return; }
        if (cb.dataset.setting === 'relancesEnabled' && cb.checked && !(state.system || {}).localMode
            && !confirm(waUsesApi()
                ? "Activer les relances ? Avec l'API officielle, une relance ne part que dans les 24 h qui suivent le dernier message de la personne."
                : "Activer les relances ? Thomas enverra des messages WhatsApp de sa propre initiative. Avec une connexion non officielle, cela augmente le risque de blocage du numéro.")) { cb.checked = false; return; }
        if (!socket.connected) { cb.checked = !cb.checked; return toast('Serveur injoignable : réglage non appliqué.', 'err'); }
        socket.emit('toggle_setting', { setting: cb.dataset.setting, value: cb.checked });
        toast(`${SETTING_LABELS[cb.dataset.setting] || 'Réglage'} : ${cb.checked ? 'activé' : 'désactivé'}`, 'ok');
    }));
    $('sleep-save').addEventListener('click', async () => {
        const start = parseInt($('sl-start').value, 10), end = parseInt($('sl-end').value, 10);
        if ([start, end].some(v => isNaN(v) || v < 0 || v > 23)) return toast('Heures entre 0 et 23.', 'err');
        try { await api('POST', '/api/sleep', { enabled: !!state.system.isSleeping, start, end }); toast('Plage de sommeil enregistrée', 'ok'); }
        catch (e) { toast(e.message, 'err'); }
    });

    // --- WhatsApp : API officielle (par défaut) ---
    let waView = null;
    let waDirty = false;
    const waUsesApi = () => (state.system.whatsappMode || (waView && waView.mode) || 'api') === 'api';
    const waFields = { phoneNumberId: 'wa-phone-id', businessAccountId: 'wa-waba-id', accessToken: 'wa-token', appSecret: 'wa-secret', templateName: 'wa-tpl-name', templateLanguage: 'wa-tpl-lang' };

    function renderWhatsApp() {
        const v = waView;
        if (!v) return;
        const api_ = v.mode === 'api';
        $('wa-mode').value = v.mode;
        $('wa-api-box').hidden = !api_;
        $('wa-qr-box').hidden = api_;
        if (!waDirty) {
            $('wa-phone-id').value = v.phoneNumberId || '';
            $('wa-waba-id').value = v.businessAccountId || '';
            $('wa-tpl-name').value = v.templateName || '';
            $('wa-tpl-lang').value = v.templateLanguage || '';
        }
        renderSendCard(v);
        $('wa-token').placeholder = v.hasAccessToken ? `Enregistré (${v.accessTokenMask})` : 'Collez le token';
        $('wa-token-hint').textContent = v.hasAccessToken ? 'Laisser vide pour le garder.' : '';
        $('wa-secret').placeholder = v.hasAppSecret ? 'Enregistrée (••••)' : 'Collez la clé secrète';
        $('wa-secret-hint').textContent = v.hasAppSecret ? 'Laisser vide pour la garder.' : 'Elle prouve que les messages viennent bien de Meta.';
        $('wa-verify').value = v.verifyToken || '';
        $('wa-callback').value = new URL(window.appPath(v.webhookPath), location.origin).href;

        const warnings = [v.problem, ...(v.warnings || [])].filter(Boolean);
        $('wa-warnings').innerHTML = warnings.map(w => `<div class="note warn mt-sm">${esc(w)}</div>`).join('');

        const info = v.info || {};
        const rows = [
            info.number && ['Numéro', `${info.number}${info.name ? ` · ${info.name}` : ''}`],
            info.quality && ['Qualité', info.quality],
            ['Dernier signal reçu de Meta', v.lastWebhookAt ? fmtAgo(v.lastWebhookAt) : 'aucun'],
            ['Réponses envoyées ce mois', `${v.sentThisMonth || 0} (1 000 gratuites par mois chez Meta)`],
            v.templatesThisMonth && ['Premiers messages ce mois', String(v.templatesThisMonth)]
        ].filter(Boolean);
        $('wa-info').innerHTML = rows.map(([k, val]) => `<div><span class="muted">${esc(k)}</span> <b>${esc(val)}</b></div>`).join('');
        ['wa-test', 'wa-subscribe', 'wa-register'].forEach(id => { $(id).disabled = !!v.localMode || !!(v.missing || []).length; });
    }

    async function loadWhatsApp() {
        try { waView = await api('GET', '/api/whatsapp'); renderWhatsApp(); } catch (e) { /* session ou serveur : déjà signalé */ }
    }

    async function waAction(button, path, body, done) {
        const el = $(button);
        el.disabled = true;
        try {
            waView = await api('POST', path, body);
            waDirty = false;
            waTplKey = '';
            if (done) toast(done(waView), waView.status === 'DISCONNECTED' ? 'err' : 'ok');
        } catch (e) { toast(e.message, 'err'); }
        finally { el.disabled = false; renderWhatsApp(); }
    }

    const waOutcome = (ok) => (v) => (v.localMode ? 'Enregistré (mode local : rien ne sort).'
        : v.status === 'CONNECTED' ? ok
        : v.problem || (v.missing.length ? `Il manque : ${v.missing.join(', ')}` : 'Contrôle en cours…'));

    Object.values(waFields).forEach(id => $(id).addEventListener('input', () => { waDirty = true; }));
    $('wa-save').addEventListener('click', () => {
        const body = Object.fromEntries(Object.entries(waFields).map(([key, id]) => [key, $(id).value.trim()]));
        waAction('wa-save', '/api/whatsapp/config', body, waOutcome('Enregistré et connecté ✅')).then(() => {
            if (!waDirty) { $('wa-token').value = ''; $('wa-secret').value = ''; }
        });
    });
    $('wa-test').addEventListener('click', () => waAction('wa-test', '/api/whatsapp/test', {}, waOutcome('Connexion à Meta : tout va bien ✅')));
    $('wa-subscribe').addEventListener('click', () => waAction('wa-subscribe', '/api/whatsapp/subscribe', {}, () => 'Réception activée ✅'));
    $('wa-register').addEventListener('click', () => {
        const pin = prompt('Code PIN à 6 chiffres de la double authentification du numéro.\nS\'il n\'en a pas encore, ce code sera créé : notez-le.');
        if (pin === null) return;
        waAction('wa-register', '/api/whatsapp/register', { pin: pin.trim() }, () => 'Numéro enregistré ✅');
    });
    $('wa-mode').addEventListener('change', (e) => {
        const mode = e.target.value;
        const question = mode === 'qr'
            ? 'Passer à la méthode QR code (non officielle) ? WhatsApp peut restreindre le numéro. L\'API sera arrêtée.'
            : 'Revenir à l\'API officielle ? La liaison par QR sera arrêtée.';
        if (!confirm(question)) { e.target.value = waView ? waView.mode : 'api'; return; }
        waAction('wa-mode', '/api/whatsapp/config', { mode }, () => (mode === 'qr' ? 'Méthode QR code activée' : 'API officielle activée'));
    });
    document.querySelectorAll('[data-wa-copy]').forEach(b => b.addEventListener('click', () => copyText($(b.dataset.waCopy).value)));
    // Statut et compteurs à jour tant que la page est affichée
    setInterval(() => { if (['#controls', '#envoi'].includes(location.hash)) loadWhatsApp(); }, 20000);
    window.addEventListener('hashchange', () => {
        if (location.hash === '#controls') loadWhatsApp();
        if (location.hash === '#envoi') {
            if (!waTpl || waTpl.problem) waTplKey = ''; // l'approbation a pu arriver depuis
            loadWhatsApp();
            loadSends();
        }
    });
    loadWhatsApp();
    setTimeout(() => loadSends(), 0);

    // --- Premier message (modèle) ---
    let waTpl = null;      // modèle lu chez Meta
    let waTplKey = '';     // pour ne le relire que s'il change

    function renderPreview() {
        if (!waTpl) return;
        const values = Object.fromEntries($$('[data-tpl-var]').map(i => [i.dataset.tplVar, i.value.trim()]));
        const fill = (text, where) => esc(text || '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (all, name) => (values[`${where}_${name}`] ? esc(values[`${where}_${name}`]) : `<mark>${all}</mark>`));
        $('wa-tpl-preview').innerHTML = [
            waTpl.header && `<b>${fill(waTpl.header, 'header')}</b>`,
            fill(waTpl.body, 'body'),
            waTpl.footer && `<span class="muted">${esc(waTpl.footer)}</span>`,
            (waTpl.buttons || []).map(b => `<span class="badge">${esc(b)}</span>`).join(' ')
        ].filter(Boolean).join('<br>');
    }

    // Le numéro et le bouton restent à l'écran ; « Envoyer » ne s'active qu'avec un modèle approuvé
    function showTemplate() {
        const ready = !!waTpl && !waTpl.problem;
        $('wa-tpl-body').hidden = !waTpl;
        $('wa-send').disabled = !ready;
        $('wa-send-why').hidden = ready;
    }

    async function loadTemplate(v) {
        const key = [v.templateName, v.templateLanguage, v.businessAccountId, v.status].join('|');
        if (key === waTplKey) return;
        waTplKey = key;
        waTpl = null;
        showTemplate();
        $('wa-tpl-state').textContent = 'Lecture du modèle chez Meta…';
        try {
            waTpl = await api('GET', '/api/whatsapp/template');
        } catch (e) {
            $('wa-tpl-state').textContent = `⚠️ ${e.message}`;
            return;
        }
        $('wa-tpl-state').textContent = waTpl.problem
            ? `⚠️ ${waTpl.problem}`
            : `✅ Modèle « ${waTpl.name} » (${waTpl.language}) approuvé · catégorie ${waTpl.category.toLowerCase()}`;
        showTemplate();
        $('wa-tpl-vars').innerHTML = waTpl.variables.map(x => `<div class="field"><label for="wa-var-${esc(x.key)}">${esc(x.label)}</label><input id="wa-var-${esc(x.key)}" type="text" autocomplete="off" data-tpl-var="${esc(x.key)}"></div>`).join('');
        $$('[data-tpl-var]').forEach(i => i.addEventListener('input', renderPreview));
        renderPreview();
    }

    function renderSendCard(v) {
        const waiting = v.mode !== 'api' ? 'La méthode QR code est active : le premier message demande l\'API officielle.'
            : v.localMode ? 'Mode local : aucun envoi possible.'
            : (v.missing || []).length ? 'Renseignez d\'abord la connexion dans « Centre de contrôle ».'
            : !v.templateName || !v.templateLanguage ? 'Renseignez le nom et la langue de votre modèle dans « Centre de contrôle », puis « Enregistrer ».'
            : '';
        if (waiting) {
            waTplKey = '';
            waTpl = null;
            $('wa-tpl-state').textContent = waiting;
            showTemplate();
            return;
        }
        loadTemplate(v);
    }

    async function sendTemplate(force = false) {
        const button = $('wa-send');
        button.disabled = true;
        $('wa-sent').innerHTML = '';
        try {
            const res = await fetch('/api/whatsapp/template/send', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: $('wa-to').value, consent: $('wa-consent').checked, force, values: Object.fromEntries($$('[data-tpl-var]').map(i => [i.dataset.tplVar, i.value])) })
            });
            const data = await res.json().catch(() => ({}));
            if (data.duplicate && confirm(`${data.error} Renvoyer quand même ?`)) return await sendTemplate(true);
            if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
            const note = data.pacing && data.pacing !== 'accepted' ? ` Meta le retient pour vérification (${data.pacing}).` : '';
            $('wa-sent').innerHTML = `<div class="note mt-sm">📨 Envoyé à <b>${esc(data.phone)}</b>.${esc(note)} La conversation est dans la console. <a href="./#c=${encodeURIComponent(data.jid)}" target="_blank" rel="noopener">Ouvrir la conversation</a></div>`;
            $('wa-to').value = '';
            $('wa-consent').checked = false;
            toast('Message envoyé ✅', 'ok');
            loadWhatsApp();
        } catch (e) {
            toast(e.message, 'err');
            $('wa-sent').innerHTML = `<div class="note warn mt-sm">Non envoyé : ${esc(e.message)}</div>`;
        }
        finally { showTemplate(); loadSends(); }
    }
    $('wa-send').addEventListener('click', () => sendTemplate(false));
    $('wa-to').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !$('wa-send').disabled) sendTemplate(false); });
    $('wa-tpl-refresh').addEventListener('click', () => { waTplKey = ''; loadWhatsApp(); });

    // Journal : envoyé ou non, puis remis et lu
    const SEND_STATUS = { envoye: ['blue', 'Envoyé'], remis: ['green', 'Remis'], lu: ['green', 'Lu'], echec: ['red', 'Non envoyé'] };
    function renderSends({ items = [], counts = {} } = {}) {
        $('wa-sends-counts').innerHTML = [['Envoyés', counts.sent], ['Remis', counts.delivered], ['Lus', counts.read], ['Non envoyés', counts.failed]]
            .map(([label, n]) => `<div><span class="muted">${label}</span> <b>${n || 0}</b></div>`).join('');
        $('wa-sends').innerHTML = items.length ? items.map(x => {
            const [color, label] = SEND_STATUS[x.status] || ['', x.status];
            const link = x.jid ? `<a href="./#c=${encodeURIComponent(x.jid)}" target="_blank" rel="noopener">Ouvrir</a>` : '—';
            return `<tr><td class="small">${esc(new Date(x.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }))}</td>
                <td class="mono">${esc(x.phone)}</td><td class="small">${esc(x.template)}${x.language ? ` (${esc(x.language)})` : ''}</td>
                <td><span class="badge ${color}">${esc(label)}</span>${x.error ? `<div class="small muted">${esc(x.error)}</div>` : ''}</td><td>${link}</td></tr>`;
        }).join('') : '<tr><td colspan="5" class="muted">Aucun envoi pour le moment.</td></tr>';
    }
    async function loadSends() {
        try { renderSends(await api('GET', '/api/whatsapp/sends')); } catch (e) { /* session ou serveur : déjà signalé */ }
    }

    // --- WhatsApp / QR ---
    function renderQr() {
        $('qr-frame').innerHTML = state.qr
            ? `<img src="${esc(state.qr)}" alt="QR WhatsApp">`
            : state.status === 'CONNECTED'
                ? '<div class="qr-wait">✅ WhatsApp est connecté.</div>'
                : '<div class="qr-wait"><div class="spinner"></div>Génération du QR…</div>';
    }
    function openQr() { renderQr(); $('qr-modal').classList.add('show'); }
    function closeQr() { $('qr-modal').classList.remove('show'); }
    $('wa-showqr').addEventListener('click', openQr);
    $('qr-close').addEventListener('click', closeQr);
    $('qr-modal').addEventListener('click', (e) => { if (e.target.id === 'qr-modal') closeQr(); });
    $('wa-relink').addEventListener('click', async () => {
        if (!confirm('Déconnecter WhatsApp et afficher un nouveau QR ? La session actuelle sera supprimée.')) return;
        try { await api('POST', '/api/logout'); state.qr = null; openQr(); } catch (e) { toast(e.message, 'err'); }
    });

    // --- Incident ---
    // ---------- Relances ----------
    const RELANCE_STATUS = { envoyee: 'envoyée', annulee: 'annulée', echec: 'échec', envoi: 'en cours' };
    const when = (ts, tz) => new Date(ts).toLocaleString('fr-FR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: tz || 'Europe/Paris' });
    function renderRelances() {
        const on = !!(state.system || {}).relancesEnabled;
        $('relances-state').innerHTML = `<span class="pdot"></span>${on ? 'Activées' : 'Éteintes'}`;
        $('relances-state').className = `pill ${on ? 'ok' : ''}`;
        $('relance-next').hidden = !((state.system || {}).localMode && on && state.relances.prevues.length);
        const planned = state.relances.prevues.map(r => `<div class="rec"><div class="rec-title">${esc(contactName(r.jid, ''))} · ${esc(when(r.dueAt, r.tz))}${r.step > 1 ? ' · 2e relance' : ''}</div>
            <div>${esc(r.texte)}</div><div class="btn-row mt-sm"><button class="btn sm" data-relance="${esc(r.id)}">Annuler</button></div></div>`).join('');
        const done = state.relances.recentes.slice(0, 6).map(r => `<div class="muted">${esc(contactName(r.jid, ''))} · ${esc(RELANCE_STATUS[r.status] || r.status)}${r.reason ? ` (${esc(r.reason)})` : ''}</div>`).join('');
        const offNote = !on && planned ? '<div class="note warn">Les relances sont éteintes : celles-ci ne partiront pas tant que l\'interrupteur reste coupé.</div>' : '';
        $('relances-list').innerHTML = offNote + (planned || '<div class="empty-line">Aucune relance prévue.</div>') + (done ? `<div class="mini-head">Dernières</div>${done}` : '');
    }
    $('relances-list').addEventListener('click', async (e) => {
        const id = e.target.dataset.relance;
        if (!id) return;
        try { await api('DELETE', `/api/relances/${encodeURIComponent(id)}`); toast('Relance annulée', 'ok'); }
        catch (err) { toast(err.message, 'err'); }
    });
    $('relance-next').addEventListener('click', async () => {
        try {
            const r = await api('POST', '/api/local/relances/suivante');
            toast(r.sent ? 'Relance jouée : voir la conversation dans la console.' : `Non envoyée : ${r.reason}`, r.sent ? 'ok' : 'err');
        } catch (err) { toast(err.message, 'err'); }
    });

    function renderIncident() {
        const note = state.system.incidentNote || '';
        const pill = $('incident-state');
        pill.className = `pill ${note ? 'warn' : 'ok'}`;
        pill.innerHTML = `<span class="pdot"></span>${note ? 'Incident en cours' : 'Aucun incident'}`;
        if (document.activeElement !== $('incident-input')) $('incident-input').value = note;
        $('incident-count').textContent = $('incident-input').value.length;
        $('incident-end').disabled = !note;
    }
    $('incident-input').addEventListener('input', () => { $('incident-count').textContent = $('incident-input').value.length; });
    $('incident-save').addEventListener('click', async () => {
        const note = $('incident-input').value.trim();
        if (!note) return toast('Décrivez l\'incident, ou utilisez « Terminer l\'incident ».', 'err');
        try { await api('POST', '/api/incident', { note }); toast('Incident annoncé 📢', 'ok'); } catch (e) { toast(e.message, 'err'); }
    });
    $('incident-end').addEventListener('click', async () => {
        try { await api('POST', '/api/incident', { note: '' }); $('incident-input').value = ''; toast('Incident terminé ✅', 'ok'); } catch (e) { toast(e.message, 'err'); }
    });

    // =========================================================
    // SIMULATEUR (conversation à blanc, multi-tours)
    // =========================================================
    const sim = { history: [], contact: {}, turns: [], selected: -1, busy: false };
    const SIM_EXAMPLES = [
        "Bonjour, j'ai vu votre pub pour le bureau réglable, il existe en 140 cm ? (réf PRO)",
        "C'est combien la livraison ? Vous livrez à Toulouse ?",
        "Le colis est arrivé abîmé, je fais quoi ?",
        "Vous faites des devis pour 10 bureaux ?",
        "Vous livrez à Marseille ?",
        "C'est quoi la différence entre le 140 et le 160 cm ?"
    ];

    function renderSimPills() {
        const mode = state.system.accountsMode;
        $('sim-accounts').textContent = `Comptes : ${mode === 'mock' ? 'fictifs (mock)' : 'aucun accès'}`;
        $('sim-accounts').className = `pill ${mode === 'mock' ? 'info' : ''}`;
        $('sim-model').textContent = `Modèle : ${state.appConfig.aiModel || '—'}`;
    }

    function simBadges(result, contact) {
        const b = [];
        const role = contact.profile && contact.profile.role;
        if (role) b.push(`<span class="badge violet">${esc(ROLE_LABELS[role] || role)}</span>`);
        if (result.lead) b.push(`<span class="badge brand">🧰 ${esc(stageLabel(result.lead.etape))}</span>`);
        if (result.demande_client) b.push(`<span class="badge green">🏠 ${esc(ZONE_LABELS[result.demande_client.zone] || 'demande')}</span>`);
        if (result.cas_support) b.push(`<span class="badge ${result.cas_support.categorie === 'securite' ? 'solid-red' : 'amber'}">${result.cas_support.categorie === 'securite' ? '🆘 Sécurité' : '🛠️ ' + esc(CASE_LABELS[result.cas_support.categorie] || '')}</span>`);
        if (result.liste_attente) b.push(`<span class="badge blue">🗺️ ${esc(result.liste_attente.ville)}</span>`);
        return b.join('');
    }

    function styleBadge(style) {
        if (!style) return '';
        return style.length
            ? `<span class="badge amber" title="${esc(style.map(s => s.label).join(' · '))}">⚠️ style : ${style.length}</span>`
            : '<span class="badge green" title="Aucun tic de chatbot détecté">✅ naturel</span>';
    }

    function renderSimThread(pending = null, error = null) {
        const thread = $('sim-thread');
        if (!sim.turns.length && !pending && !error) {
            thread.innerHTML = `<div class="sim-welcome"><div class="big">💬</div>Écrivez comme une personne qui contacte ${esc(state.config.agentName || 'Thomas')} sur WhatsApp, ou partez d'un exemple :
                <div class="chip-list">${SIM_EXAMPLES.map(x => `<button class="chip" data-example="${esc(x)}">${esc(x)}</button>`).join('')}</div></div>`;
            return;
        }
        const out = [];
        sim.turns.forEach((t, i) => {
            const name = esc(state.config.agentName || 'Thomas');
            const sel = i === sim.selected ? ' selected' : '';
            out.push(`<div class="sb person"><div class="sb-who">Personne</div>${esc(t.message)}</div>`);
            if (t.result.silent) {
                out.push(`<div class="sb thomas silent${sel}" data-turn="${i}"><div class="sb-who">${name}</div>(ne répond pas : rien à ajouter)<div class="sb-tags">${simBadges(t.result, t.contactAfter)}</div></div>`);
                return;
            }
            // Une bulle WhatsApp par message de Thomas ; badges sur la dernière
            const bubbles = t.result.messages && t.result.messages.length ? t.result.messages : [t.result.message];
            bubbles.forEach((b, k) => {
                const last = k === bubbles.length - 1;
                out.push(`<div class="sb thomas${sel}" data-turn="${i}" title="Cliquer pour voir son raisonnement">${k === 0 ? `<div class="sb-who">${name}</div>` : ''}${esc(b)}${last ? `<div class="sb-tags">${simBadges(t.result, t.contactAfter)}${styleBadge(t.style)}</div>` : ''}</div>`);
            });
        });
        if (pending) {
            out.push(`<div class="sb person pending"><div class="sb-who">Personne</div>${esc(pending)}</div>`);
            out.push(`<div class="sb thomas pending"><div class="sb-who">${esc(state.config.agentName || 'Thomas')}</div><span class="typing"><i></i><i></i><i></i></span>réfléchit…</div>`);
        }
        if (error) out.push(`<div class="sim-sys err">${error}</div>`);
        thread.innerHTML = out.join('');
        thread.scrollTop = thread.scrollHeight;
    }

    function pf(label, value, before) {
        const v = Array.isArray(value) ? value.join(', ') : value;
        const b = Array.isArray(before) ? before.join(', ') : before;
        const unknown = !v || v === 'inconnu';
        const changed = !unknown && v !== b;
        return `<div class="pf${changed ? ' changed' : ''}"><div class="pf-k">${esc(label)}</div><div class="pf-v${unknown ? ' unknown' : ''}">${esc(unknown ? (v || '—') : v)}</div></div>`;
    }
    function recCard(cls, title, rows) {
        return `<div class="rec ${cls}"><div class="rec-title">${title}</div><dl class="kv">${rows.filter(r => r[1]).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div>`;
    }

    function renderInspector() {
        const box = $('sim-inspector');
        const t = sim.turns[sim.selected];
        if (!t) {
            box.innerHTML = `<div class="insp-head"><div class="i-title">🔍 Inspecteur</div></div>
                <div class="insp-guide">Pour chaque réponse, vous verrez ici :
                    <ul>
                        <li>son <b>raisonnement</b> (qui est la personne, ce qu'elle veut vraiment, ce qui manque) ;</li>
                        <li>le <b>profil</b> qu'il a détecté (rôle, compte, ville, services…) ;</li>
                        <li>son <b>mémo</b> de la conversation ;</li>
                        <li>ce qu'il <b>enregistrerait</b> (lead, demande, cas, liste d'attente).</li>
                    </ul>
                    <p class="mt-sm">Cliquez sur une réponse de Thomas pour l'inspecter. Rien n'est enregistré ni envoyé.</p>
                </div>`;
            return;
        }
        const r = t.result, before = (t.contactBefore.profile || {}), p = (t.contactAfter.profile || {});
        const memoChanged = (t.contactAfter.memo || '') !== (t.contactBefore.memo || '');
        const recs = [];
        if (r.lead) recs.push(recCard('lead', '🧰 Lead', [['Étape', stageLabel(r.lead.etape)], ['Objection', r.lead.objection]]));
        if (r.demande_client) recs.push(recCard('demande', '🏠 Demande', [['Produit', r.demande_client.service], ['Ville', r.demande_client.ville], ['Zone', ZONE_LABELS[r.demande_client.zone]], ['Urgence', URGENCE_LABELS[r.demande_client.urgence]], ['Orienté vers', CANAL_LABELS[r.demande_client.canal]]]));
        if (r.cas_support) recs.push(recCard(`cas${r.cas_support.categorie === 'securite' ? ' securite' : ''}`, r.cas_support.categorie === 'securite' ? '🆘 Cas sécurité' : '🛠️ Cas support', [['Catégorie', CASE_LABELS[r.cas_support.categorie]], ['Résumé', r.cas_support.resume], ['Gravité', r.cas_support.gravite]]));
        if (r.cas_support && r.cas_support.remontee) recs.push(recCard('cas', '📨 Remontée au support (rien envoyé ici)', [['Priorité', r.cas_support.priorite], ['Problème', r.cas_support.titre], ['Action', r.cas_support.action], ['Dit à la personne si envoyé', r.cas_support.annonce]]));
        if (r.liste_attente) recs.push(recCard('attente', "🗺️ Liste d'attente", [['Ville', r.liste_attente.ville], ['Rôle', r.liste_attente.role], ['Service', r.liste_attente.service]]));
        if (r.relance) {
            const items = r.relance.items || [];
            recs.push(recCard('lead', '⏰ Relance', items.length
                ? items.map((i, n) => [`${n ? '2e, après' : 'Après'} ${i.delaiHeures} h`, i.texte])
                : [['Décision', r.relance.ne_plus_contacter ? 'ne plus contacter' : 'aucune relance']]));
        }

        box.innerHTML = `<div class="insp-head"><div class="i-title">🔍 Réponse n°${sim.selected + 1}</div><div class="btn-row"><span class="pill">🤖 ${esc(r.model || '—')}</span>${t.accountFound ? '<span class="pill info">🔐 Compte de test trouvé</span>' : ''}</div></div>
            <div class="insp-sec"><h4>${r.silent ? 'Message envoyé' : `Bulles envoyées (${(r.messages || [r.message]).length})`}</h4>${r.silent ? '<div class="insp-msg"><span class="muted">(silence : rien à ajouter)</span></div>' : (r.messages || [r.message]).map(b => `<div class="insp-msg mt-sm">${esc(b)}</div>`).join('')}</div>
            <div class="insp-sec"><h4>Style ${t.style && !t.style.length ? '<span class="memo-changed" style="color:var(--green)">naturel ✅</span>' : ''}</h4>
                ${(t.style || []).length ? `<div class="chip-list">${t.style.map(s => `<span class="chip">⚠️ ${esc(s.label)}</span>`).join('')}</div>` : '<div class="empty-line">Aucun tic de chatbot détecté (formules toutes faites, longueur, questions multiples, exclamations, répétitions).</div>'}
                ${(r.styleFixes || []).length ? `<div class="hint">Formule(s) creuse(s) retirée(s) automatiquement : ${r.styleFixes.map(f => `« ${esc(f)} »`).join(', ')}</div>` : ''}
            </div>
            <div class="insp-sec"><h4>Raisonnement de Thomas <span class="muted">jamais montré à la personne</span></h4><div class="insp-analyse">${esc(r.analyse || '—')}</div></div>
            <div class="insp-sec"><h4>Profil détecté</h4><div class="profile-grid">
                ${pf('Rôle', ROLE_LABELS[p.role] || p.role, ROLE_LABELS[before.role] || before.role)}
                ${pf('Compte Mini Lead Center', p.a_un_compte, before.a_un_compte)}
                ${pf('Prénom', p.prenom, before.prenom)}
                ${pf('Ville', p.ville, before.ville)}
                ${pf('Services', p.services, before.services)}
                ${pf('Statut', p.statut, before.statut)}
                ${pf('Téléphone', p.telephone_type, before.telephone_type)}
                ${pf('Langue', p.langue, before.langue)}
                ${pf('Arrivée', SOURCE_LABELS[t.contactAfter.source] || t.contactAfter.source, SOURCE_LABELS[t.contactBefore.source] || t.contactBefore.source)}
                ${pf('Étape du lead', t.contactAfter.leadStage ? stageLabel(t.contactAfter.leadStage) : '', t.contactBefore.leadStage ? stageLabel(t.contactBefore.leadStage) : '')}
            </div></div>
            <div class="insp-sec"><h4>Mémo ${memoChanged ? '<span class="memo-changed">mis à jour</span>' : ''}</h4><div class="memo-box">${t.contactAfter.memo ? esc(t.contactAfter.memo) : '<span class="muted">—</span>'}</div></div>
            <div class="insp-sec"><h4>Ce que Thomas enregistrerait</h4>${recs.join('') || '<div class="empty-line">Rien à enregistrer pour ce message.</div>'}</div>
            <div class="insp-foot">Simulation à blanc : rien n'a été enregistré ni envoyé.</div>`;
    }

    async function simSend(text) {
        const message = String(text || '').trim();
        if (!message || sim.busy) return;
        sim.busy = true;
        $('sim-send').disabled = true;
        $('sim-input').value = '';
        autosize();
        renderSimThread(message);
        const contactBefore = JSON.parse(JSON.stringify(sim.contact));
        try {
            const r = await api('POST', '/api/simulate', { message, history: sim.history, contact: sim.contact, phone: $('sim-phone').value.trim() });
            sim.turns.push({ message, result: r.result, contactBefore, contactAfter: r.contact, accountFound: r.accountFound, style: r.style });
            sim.history.push({ from: 'client', text: message });
            if (!r.result.silent) (r.result.messages && r.result.messages.length ? r.result.messages : [r.result.message]).forEach(b => sim.history.push({ from: 'me', text: b }));
            sim.contact = r.contact;
            sim.selected = sim.turns.length - 1;
            renderSimThread();
            renderInspector();
        } catch (e) {
            const noKey = /OpenAI/i.test(e.message);
            renderSimThread(null, `${esc(e.message)}${noKey ? ' — <a href="#integrations">Configurer la clé OpenAI</a>' : ''}`);
            $('sim-input').value = message;
        } finally {
            sim.busy = false;
            $('sim-send').disabled = false;
            $('sim-input').focus();
        }
    }
    function autosize() { const t = $('sim-input'); t.style.height = 'auto'; t.style.height = `${Math.min(140, t.scrollHeight)}px`; }
    $('sim-input').addEventListener('input', autosize);
    $('sim-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); simSend($('sim-input').value); } });
    $('sim-send').addEventListener('click', () => simSend($('sim-input').value));
    $('sim-thread').addEventListener('click', (e) => {
        const ex = e.target.closest('[data-example]');
        if (ex) return simSend(ex.dataset.example);
        const b = e.target.closest('[data-turn]');
        if (b) { sim.selected = Number(b.dataset.turn); renderSimThread(); renderInspector(); }
    });
    $('sim-reset').addEventListener('click', () => {
        sim.history = []; sim.contact = {}; sim.turns = []; sim.selected = -1;
        renderSimThread(); renderInspector();
        $('sim-input').focus();
    });
    $('sim-copy').addEventListener('click', () => {
        if (!sim.turns.length) return toast('Rien à copier.', 'err');
        const name = state.config.agentName || 'Thomas';
        copyText(sim.turns.map((t, i) => [
            `Personne : ${t.message}`,
            `${name} : ${t.result.silent ? '(silence)' : (t.result.messages || [t.result.message]).join('\n' + name + ' : ')}`,
            `  [Raisonnement ${i + 1}] ${String(t.result.analyse || '').replace(/\n/g, ' ')}`,
            `  [Profil] ${JSON.stringify(t.contactAfter.profile || {})}${t.contactAfter.leadStage ? ` · étape ${t.contactAfter.leadStage}` : ''}`
        ].join('\n')).join('\n\n'));
    });

    // =========================================================
    // RÉGLAGES AVANCÉS
    // =========================================================
    function fillAdvanced(cfg) {
        state.appConfig = cfg || {};
        const set = (id, v) => { if (document.activeElement !== $(id) && v !== undefined) $(id).value = v; };
        set('a-aiModel', cfg.aiModel);
        set('a-reasoningEffort', cfg.reasoningEffort || 'medium');
        set('a-aiTemperature', cfg.aiTemperature);
        set('a-aiMaxTokens', cfg.aiMaxTokens);
        set('a-historyLimit', cfg.historyLimit);
        set('a-collectorDelaySec', cfg.collectorDelaySec);
        set('a-maxWaitSec', cfg.maxWaitSec);
        set('a-notifCooldownMin', cfg.notifCooldownMin);
        set('a-maxRepliesPerContactPerDay', cfg.maxRepliesPerContactPerDay);
        set('a-teamTakeoverMin', cfg.teamTakeoverMin);
        $('a-simulateTyping').checked = cfg.simulateTyping !== false;
        set('a-accountsMode', cfg.accountsMode || 'off');
        updateModelKind();
        renderSimPills();
    }
    function updateModelKind() {
        const reasoning = isReasoningModel($('a-aiModel').value);
        $('a-temp-val').textContent = String($('a-aiTemperature').value).replace('.', ',');
        $('model-kind').innerHTML = reasoning
            ? '<span class="pill info"><span class="pdot"></span>Modèle à raisonnement : effort de raisonnement utilisé, température ignorée</span>'
            : '<span class="pill"><span class="pdot"></span>Modèle classique : température utilisée, effort ignoré</span>';
        $('field-effort').classList.toggle('dim', !reasoning);
        $('field-temp').classList.toggle('dim', reasoning);
    }
    $('a-aiModel').addEventListener('input', updateModelKind);
    $('a-aiTemperature').addEventListener('input', updateModelKind);

    async function saveAdvanced(body, okMsg) {
        try {
            const r = await api('POST', '/api/appconfig', body);
            fillAdvanced(r.appConfig);
            if (body.accountsMode === 'mock' && r.accountsMode !== 'mock') toast('Mode « mock » refusé : il n\'est autorisé qu\'en mode local (npm run local).', 'err');
            else toast(okMsg, 'ok');
        } catch (e) { toast(e.message, 'err'); }
    }
    $('adv-ai-save').addEventListener('click', () => {
        const model = $('a-aiModel').value.trim();
        if (!model) return toast('Indiquez un modèle.', 'err');
        saveAdvanced({
            aiModel: model,
            reasoningEffort: $('a-reasoningEffort').value,
            aiTemperature: $('a-aiTemperature').value,
            aiMaxTokens: $('a-aiMaxTokens').value,
            historyLimit: $('a-historyLimit').value
        }, 'Réglages du modèle enregistrés ✅');
    });
    $('adv-timing-save').addEventListener('click', () => saveAdvanced({
        collectorDelaySec: $('a-collectorDelaySec').value,
        maxWaitSec: $('a-maxWaitSec').value,
        notifCooldownMin: $('a-notifCooldownMin').value,
        maxRepliesPerContactPerDay: $('a-maxRepliesPerContactPerDay').value,
        teamTakeoverMin: $('a-teamTakeoverMin').value,
        simulateTyping: $('a-simulateTyping').checked
    }, 'Timings enregistrés ✅'));
    $('adv-accounts-save').addEventListener('click', () => saveAdvanced({ accountsMode: $('a-accountsMode').value }, 'Accès aux comptes enregistré ✅'));

    // Changement du code d'accès : immédiat, toutes les sessions ferment → retour à la page de connexion
    $('adv-code-save').addEventListener('click', async () => {
        const current = $('a-code-current').value;
        const next = $('a-code-new').value;
        const confirmCode = $('a-code-confirm').value;
        if (!current || !next || !confirmCode) return toast('Renseignez le code actuel, le nouveau code et sa confirmation.', 'err');
        if (!confirm('Changer le code d\'accès ?\n\nToutes les sessions seront fermées, y compris la vôtre : reconnexion avec le nouveau code.')) return;
        try {
            await api('POST', '/api/access/code', { current, next, confirm: confirmCode });
            toast('Code changé ✅ Reconnexion…', 'ok');
            setTimeout(() => { location.href = 'connexion'; }, 1200);
        } catch (e) { toast(e.message, 'err'); }
    });

    async function dangerAction(url, what) {
        if (!confirm(`⚠️ ${what}\n\nContinuer ?`)) return;
        if (prompt('Pour confirmer, tapez RESET en majuscules :') !== 'RESET') return toast('Annulé.', '');
        try { await api('POST', url); toast('Fait ✅', 'ok'); loadStats(); loadIntegrations(); } catch (e) { toast(e.message, 'err'); }
    }
    $('reset-data').addEventListener('click', () => dangerAction('/api/reset-data', 'RESET DATA efface les prospects, demandes clients, cas support, liste d\'attente, fiches contacts, conversations et le flux d\'activité.'));
    $('reset-api').addEventListener('click', () => dangerAction('/api/reset-api', 'RESET API supprime la clé OpenAI et les identifiants Telegram saisis dans le dashboard (retour au .env).'));

    // =========================================================
    // TELEGRAM & COÛTS
    // =========================================================
    const SOURCE_TXT = { dashboard: 'dashboard', env: 'fichier .env', none: 'aucune' };
    async function loadIntegrations() {
        try {
            const s = await api('GET', '/api/settings');
            $('openai-mask').textContent = s.openaiKeyMask || '—';
            $('openai-source').textContent = SOURCE_TXT[s.openaiSource] || s.openaiSource;
            $('openai-state').className = `pill ${s.hasOpenaiKey ? 'ok' : 'bad'}`;
            $('openai-state').innerHTML = `<span class="pdot"></span>${s.hasOpenaiKey ? 'Clé configurée' : 'Aucune clé'}`;
            $('tg-mask').textContent = s.telegramTokenMask || '—';
            $('tg-source').textContent = SOURCE_TXT[s.telegramSource] || s.telegramSource;
            if (document.activeElement !== $('set-tg-chat')) $('set-tg-chat').value = s.telegramChatId || '';
        } catch (e) { toast(e.message, 'err'); }
        try {
            const t = await api('GET', '/api/telegram/status');
            const local = !!state.system.localMode;
            $('tg-dot').className = `dot ${local ? 'local' : t.isConnected ? 'on' : 'off'}`;
            $('tg-name').textContent = t.isConnected ? `@${t.botInfo.username}` : (local ? 'Désactivé (mode local)' : 'Non connecté');
            $('tg-info').textContent = t.chatId ? `Chat ID : ${t.chatId}` : 'Aucun destinataire configuré';
            $('tg-state').className = `pill ${t.isConnected ? 'ok' : local ? 'info' : 'bad'}`;
            $('tg-state').innerHTML = `<span class="pdot"></span>${t.isConnected ? 'Connecté' : local ? 'Mode local' : 'Déconnecté'}`;
        } catch (e) { /* statut indisponible */ }
        renderCosts();
    }
    function renderCosts() {
        const u = (state.stats && state.stats.apiUsage) || {};
        const cost = ((u.tokens_4o_in || 0) - (u.tokens_4o_cached || 0)) * 2e-6 + (u.tokens_4o_cached || 0) * 5e-7 + (u.tokens_4o_out || 0) * 8e-6
            + ((u.tokens_4omini_in || 0) - (u.tokens_4omini_cached || 0)) * 1.5e-7 + (u.tokens_4omini_cached || 0) * 7.5e-8 + (u.tokens_4omini_out || 0) * 6e-7;
        $('cost-total').textContent = `≈ ${cost.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
        const tokens = (u.tokens_4o_in || 0) + (u.tokens_4o_out || 0) + (u.tokens_4omini_in || 0) + (u.tokens_4omini_out || 0);
        const cached = (u.tokens_4o_cached || 0) + (u.tokens_4omini_cached || 0);
        $('cost-tokens').textContent = `${nf(tokens)} jetons utilisés (${nf((u.tokens_4o_in || 0) + (u.tokens_4omini_in || 0))} en entrée, dont ${nf(cached)} en cache · ${nf((u.tokens_4o_out || 0) + (u.tokens_4omini_out || 0))} en sortie)`;
    }
    $('openai-save').addEventListener('click', async () => {
        const key = $('set-openai').value.trim();
        if (!key) return toast('Collez une clé (sk-…).', 'err');
        try { await api('POST', '/api/settings', { openaiApiKey: key }); $('set-openai').value = ''; toast('Clé OpenAI enregistrée ✅', 'ok'); loadIntegrations(); } catch (e) { toast(e.message, 'err'); }
    });
    $('openai-test').addEventListener('click', async () => {
        try {
            const r = await api('POST', '/api/settings/test-openai');
            toast(r.valid ? `Clé valide ✅ (${r.models} modèles accessibles)` : `Clé refusée : ${r.error}`, r.valid ? 'ok' : 'err');
        } catch (e) { toast(e.message, 'err'); }
    });
    $('openai-reset').addEventListener('click', async () => {
        if (!confirm('Supprimer la clé saisie ici et revenir à celle du fichier .env ?')) return;
        try { await api('POST', '/api/settings/reset', { target: 'openai' }); toast('Retour au .env', 'ok'); loadIntegrations(); } catch (e) { toast(e.message, 'err'); }
    });
    $('tg-save').addEventListener('click', async () => {
        const body = { telegramBotToken: $('set-tg-token').value.trim(), telegramChatId: $('set-tg-chat').value.trim() };
        if (!body.telegramBotToken && !body.telegramChatId) return toast('Renseignez un token ou un Chat ID.', 'err');
        try {
            const r = await api('POST', '/api/settings', body);
            $('set-tg-token').value = '';
            if (r.telegramReconnected === null) toast('Réglages Telegram enregistrés pour le mode normal.', 'ok');
            else toast(r.telegramReconnected ? 'Telegram reconnecté ✅' : 'Enregistré (connexion Telegram impossible, vérifiez le token).', r.telegramReconnected ? 'ok' : 'err');
            loadIntegrations();
        } catch (e) { toast(e.message, 'err'); }
    });
    $('tg-test').addEventListener('click', async () => {
        try {
            const t = await api('GET', '/api/telegram/status');
            if (!t.isConnected || !t.chatId) return toast(state.system.localMode ? 'Mode local : Telegram est désactivé, rien n\'a été envoyé.' : 'Telegram n\'est pas connecté (token ou Chat ID manquant) : rien n\'a été envoyé.', 'err');
            await api('POST', '/api/telegram/test');
            toast('Message de test envoyé : vérifiez Telegram.', 'ok');
        } catch (e) { toast(e.message, 'err'); }
    });
    $('tg-reset').addEventListener('click', async () => {
        if (!confirm('Supprimer les identifiants Telegram saisis ici et revenir au fichier .env ?')) return;
        try { await api('POST', '/api/settings/reset', { target: 'telegram' }); toast('Retour au .env', 'ok'); loadIntegrations(); } catch (e) { toast(e.message, 'err'); }
    });

    // =========================================================
    // TEMPS RÉEL
    // =========================================================
    const socket = io({ path: window.appPath('/socket.io') });
    socket.on('connect_error', () => window.checkSession?.());
    const rerenderPeople = debounce(() => { renderLeads(); renderRequests(); renderCases(); renderWaitlist(); }, 200);

    socket.on('status', (s) => { state.status = s; renderStatus(); loadWhatsApp(); if ($('qr-modal').classList.contains('show')) renderQr(); });
    socket.on('wa_sends_update', () => loadSends());
    socket.on('qr_code', (qr) => { state.qr = qr; if ($('qr-modal').classList.contains('show')) renderQr(); });
    socket.on('system_state', applySystemState);
    socket.on('config_update', () => loadConfig());
    socket.on('appconfig_update', fillAdvanced);
    socket.on('init_crm', (crm) => { state.crm = crm || {}; rerenderPeople(); });
    socket.on('crm_update', ({ jid, data }) => { state.crm[jid] = data; rerenderPeople(); refreshStats(); });
    socket.on('init_tv', (list) => { state.feed = list || []; renderFeed(); });
    socket.on('agent_feed', (entry) => { state.feed.push(entry); if (state.feed.length > 50) state.feed.shift(); renderFeed(); refreshStats(); });
    socket.on('leads_update', (list) => { state.leads = list || []; renderLeads(); refreshStats(); });
    socket.on('requests_update', (list) => { state.requests = list || []; renderRequests(); refreshStats(); });
    socket.on('cases_update', (list) => { state.cases = list || []; renderCases(); refreshStats(); });
    socket.on('relances_update', (data) => { state.relances = data || { prevues: [], recentes: [] }; renderRelances(); });
    socket.on('waitlist_update', (w) => { state.waitlist = w || { list: [], byCity: [] }; renderWaitlist(); refreshStats(); });
    socket.on('new_message', refreshStats);
    socket.on('disconnect', () => { state.serverDown = true; renderBanners(); $('wa-status').textContent = 'Serveur injoignable…'; $('wa-dot').className = 'dot off'; });
    socket.on('connect', () => { state.serverDown = false; renderStatus(); });

    // =========================================================
    // Navigation mobile, recherche de pages et tableaux en fiches
    // =========================================================
    const sidebar = document.querySelector('.sidebar');
    const menuToggle = $('menu-toggle');
    const mobileLayout = window.matchMedia('(max-width: 900px)');
    const skipLink = document.querySelector('.skip-link');
    function setMenu(open) {
        const wasOpen = sidebar.classList.contains('open');
        sidebar.classList.toggle('open', open);
        menuToggle.setAttribute('aria-expanded', String(open));
        $('nav-scrim').hidden = !open;
        $('workspace-main').inert = open;
        skipLink.inert = open;
        if (open) {
            $('nav-close').focus();
            sidebar.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
        } else if (wasOpen && mobileLayout.matches) {
            menuToggle.focus();
        }
    }
    menuToggle.addEventListener('click', () => setMenu(true));
    $('nav-close').addEventListener('click', () => setMenu(false));
    $('nav-scrim').addEventListener('click', () => setMenu(false));
    mobileLayout.addEventListener('change', () => setMenu(false));
    sidebar.addEventListener('click', (event) => {
        const link = event.target.closest('a');
        if (!link || !sidebar.classList.contains('open')) return;
        setMenu(false);
        if (link.hash && link.pathname === location.pathname) $('page-title').focus({ preventScroll: true });
    });
    skipLink.addEventListener('click', (event) => {
        event.preventDefault();
        $('workspace-content').focus();
    });

    const search = $('workspace-palette');
    const query = $('palette-query');
    const results = $('palette-results');
    const normalize = (value) => value.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const pages = $$('.nav-item', sidebar).map(link => {
        const label = [...link.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim();
        const section = link.closest('[data-group]')?.dataset.group || (link.dataset.page ? 'Pilotage' : 'Aide');
        const [title = label, description = ''] = PAGES[link.dataset.page] || [];
        return { label, section, href: link.getAttribute('href'), target: link.target, searchText: normalize(`${label} ${section} ${title} ${description}`) };
    });
    pages.push({ label: 'Guide de mise en route', section: 'Téléphonie IA', href: 'guide-telephonie.html', target: '_blank', searchText: 'guide de mise en route telephonie aide' });

    function renderSearch() {
        const terms = normalize(query.value).split(' ').filter(Boolean);
        const matches = pages.filter(page => terms.every(term => page.searchText.includes(term)));
        results.replaceChildren(...matches.map(page => {
            const item = document.createElement('li');
            const link = document.createElement('a');
            const name = document.createElement('span');
            const section = document.createElement('small');
            link.href = page.href;
            if (page.target) link.target = page.target;
            if (page.target === '_blank') link.rel = 'noopener';
            name.textContent = page.label;
            section.textContent = page.section;
            link.append(name, section);
            item.append(link);
            return item;
        }));
        $('palette-empty').hidden = !!matches.length;
    }
    function openSearch() {
        if (search.open) return;
        if (sidebar.classList.contains('open')) setMenu(false);
        query.value = '';
        renderSearch();
        search.showModal();
        query.focus();
    }
    $('search-open').addEventListener('click', openSearch);
    $('palette-close').addEventListener('click', () => search.close());
    query.addEventListener('input', renderSearch);
    results.addEventListener('click', (event) => {
        const link = event.target.closest('a');
        if (!link) return;
        search.close();
        if (link.hash && link.pathname === location.pathname) $('page-title').focus({ preventScroll: true });
    });
    search.addEventListener('click', (event) => {
        if (event.target !== search) return;
        const bounds = search.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
            event.clientY < bounds.top || event.clientY > bounds.bottom) search.close();
    });
    search.addEventListener('keydown', (event) => {
        const links = $$('a', results);
        const index = links.indexOf(document.activeElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = index + (event.key === 'ArrowDown' ? 1 : -1);
            if (next < 0 && index >= 0) query.focus();
            else (links[next] || links.at(event.key === 'ArrowDown' ? 0 : -1))?.focus();
        } else if (event.key === 'Enter' && event.target === query && links.length) {
            event.preventDefault();
            links[0].click();
        }
    });
    document.addEventListener('keydown', (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
            event.preventDefault();
            openSearch();
        } else if (event.key === 'Escape' && sidebar.classList.contains('open')) {
            setMenu(false);
        }
    });
    function labelTable(table) {
        const heads = $$('thead th', table).map(th => th.textContent.trim());
        for (const body of table.tBodies) {
            for (const row of body.rows) {
                let column = 0;
                for (const cell of row.cells) {
                    if (!cell.hasAttribute('data-label')) cell.dataset.label = cell.colSpan === 1 ? heads[column] || '' : '';
                    column += cell.colSpan;
                }
            }
        }
    }
    const workspace = $('workspace-content');
    $$('table.tbl', workspace).forEach(labelTable);
    new MutationObserver(changes => {
        const tables = new Set();
        for (const change of changes) {
            const table = change.target.closest?.('table.tbl');
            if (table) tables.add(table);
            for (const node of change.addedNodes) {
                if (node.nodeType !== Node.ELEMENT_NODE) continue;
                if (node.matches('table.tbl')) tables.add(node);
                else $$('table.tbl', node).forEach(item => tables.add(item));
            }
        }
        tables.forEach(labelTable);
    }).observe(workspace, { subtree: true, childList: true });

    // Outils partagés avec la rubrique Prospects (prospects.js)
    window.VuePro = { api, esc, toast, socket, fmtDate, fmtAgo, nf, copyText };

    // =========================================================
    // DÉMARRAGE
    // =========================================================
    // Référentiels (services, étapes, catégories) et listes déroulantes qui en dépendent
    async function refreshMeta() {
        try {
            state.meta = await api('GET', '/api/meta');
        } catch (e) { toast(`Serveur injoignable : ${e.message}`, 'err'); return; }
        const keep = (id, html) => { const el = $(id); const v = el.value; el.innerHTML = html; el.value = [...el.options].some(o => o.value === v) ? v : ''; };
        keep('req-zone', '<option value="">Toutes les zones</option>' + state.meta.zones.map(z => `<option value="${esc(z)}">${esc(ZONE_LABELS[z] || z)}</option>`).join(''));
        keep('req-service', '<option value="">Tous les services</option>' + state.meta.services.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join(''));
        keep('case-cat', '<option value="">Toutes les catégories</option>' + state.meta.caseCategories.map(c => `<option value="${esc(c)}">${esc(CASE_LABELS[c] || c)}</option>`).join(''));
    }

    async function init() {
        await refreshMeta();

        showPage(location.hash.slice(1) || 'overview');
        renderSimThread();
        renderInspector();
        await Promise.all([loadConfig(), api('GET', '/api/appconfig').then(fillAdvanced).catch(() => { }), loadStats()]);
        loadAnalysis();
        setInterval(loadStats, 30000);
    }
    init();
})();
