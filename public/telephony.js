/* ============================================================
   Mini Lead Center — VuePro : Téléphonie IA — Thomas
   Moteur vocal natif (Twilio/Telnyx + écoute Inworld STT-1 ou Deepgram + Thomas + voix Inworld).
   Module autonome : n'écrase rien de vuepro.js, écoute « vuepro:page ».
   ============================================================ */
(() => {
    'use strict';

    // ---------- Utilitaires ----------
    const $ = (id) => document.getElementById(id);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const nf = (n) => Number(n || 0).toLocaleString('fr-FR');
    const money = (n) => `${Number(n || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;
    const fmtDur = (s) => { s = Math.round(s || 0); return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60 ? `${s % 60} s` : ''}`.trim() : `${s} s`; };
    const fmtDate = (ts) => ts ? new Date(ts).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';

    let toastTimer;
    function toast(msg, kind = '') {
        const t = $('toast'); if (!t) return;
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
        try { data = await res.json(); } catch (e) { /* vide */ }
        if (!res.ok) throw new Error((data && data.error) || `Erreur ${res.status}`);
        return data;
    }
    async function copyText(text) {
        try { await navigator.clipboard.writeText(text); toast('Copié ✅', 'ok'); }
        catch (e) { toast('Copie impossible.', 'err'); }
    }
    function confirmBox(msg) { return window.confirm(msg); }

    const CALL_STATUS = {
        en_cours: ['En cours', 'amber'], en_sonnerie: ['Sonnerie…', 'amber'], termine: ['Terminé', 'green'],
        sans_reponse: ['Sans réponse', ''], occupe: ['Occupé', ''], repondeur: ['Répondeur', ''],
        numero_invalide: ['Numéro invalide', 'red'], echec: ['Échec', 'red'],
        messagerie: ['Sur le répondeur', 'amber'], message_vocal: ['Message vocal', 'green'], sans_message: ['Répondeur, sans message', '']
    };
    const CONTACT_STATUS = {
        en_attente: 'En attente', programme: 'Appel programmé', en_cours: 'Appel en cours', termine: 'Appel terminé',
        sans_reponse: 'Sans réponse', occupe: 'Occupé', repondeur: 'Répondeur', numero_invalide: 'Numéro invalide',
        echec: 'Appel échoué', interesse: 'Intéressé', non_interesse: 'Non intéressé', a_rappeler: 'À rappeler',
        inscription_en_cours: 'Commande en cours', inscription_finalisee: 'Commande finalisée',
        ne_plus_contacter: 'Ne plus contacter', intervention_manuelle: 'À traiter à la main'
    };
    const CAMPAIGN_STATUS = {
        brouillon: ['Brouillon', ''], programmee: ['Programmée', 'amber'], active: ['Active', 'green'],
        pause: ['En pause', 'amber'], terminee: ['Terminée', ''], arretee: ['Arrêtée', 'red'], archivee: ['Archivée', '']
    };
    const RESULT_LABELS = {
        interesse: '✅ Intéressé', non_interesse: '❌ Non intéressé', a_rappeler: '🔁 À rappeler',
        inscription_en_cours: '📝 Commande en cours', inscription_finalisee: '🎉 Commande finalisée',
        information_donnee: 'ℹ️ Informé', intervention_manuelle: '🙋 À traiter à la main', sans_interet: 'Sans intérêt', autre: 'Autre'
    };
    const pill = (label, cls = '') => `<span class="pill ${cls}"><span class="pdot"></span>${esc(label)}</span>`;
    const callBadge = (s) => { const [l, c] = CALL_STATUS[s] || [s, '']; return pill(l, c); };

    // ---------- État partagé du module ----------
    let overviewCache = null;
    let configCache = null;
    const loadConfig = async (force = false) => {
        if (!configCache || force) configCache = await api('GET', '/api/telephony/config');
        return configCache;
    };

    function engineCard(o) {
        const st = o.engine;
        const statePill = st.emergencyStop ? pill('🛑 ARRÊT D\'URGENCE', 'red')
            : st.enabled ? pill('Moteur activé', 'green') : pill('Moteur désactivé', '');
        return `
        <div class="card card-pad">
            <div class="card-head wrap">
                <div><h2>☎️ Moteur téléphonique</h2>
                <div class="muted">Entrants ${st.inboundEnabled ? '✅' : '⛔'} · Sortants ${st.outboundEnabled ? '✅' : '⛔'} · ${st.activeSessions.length} appel(s) en cours</div></div>
                ${statePill}
            </div>
            <div class="btn-row">
                ${st.emergencyStop
                ? '<button class="btn primary" id="tel-resume">✅ Lever l\'arrêt d\'urgence</button>'
                : '<button class="btn danger" id="tel-emergency">🛑 ARRÊT D\'URGENCE</button>'}
                <a class="btn ghost" href="#tel-config">⚙️ Configuration</a>
            </div>
            <div class="hint">L'arrêt d'urgence interrompt les appels en cours, met toutes les campagnes en pause et bloque tout nouvel appel.</div>
        </div>`;
    }

    function bindEngineButtons(root) {
        root.querySelector('#tel-emergency')?.addEventListener('click', async () => {
            if (!confirmBox('🛑 ARRÊT D\'URGENCE\n\nInterrompt tous les appels en cours, met les campagnes en pause et bloque tout nouvel appel.\n\nContinuer ?')) return;
            try {
                const r = await api('POST', '/api/telephony/engine/emergency-stop');
                toast(`Arrêt d'urgence activé (${r.interrupted} appel(s) interrompu(s)).`, 'ok');
                renderPage('tel-dashboard');
            } catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#tel-resume')?.addEventListener('click', async () => {
            try {
                await api('POST', '/api/telephony/engine/emergency-resume');
                toast('Arrêt d\'urgence levé.', 'ok');
                renderPage('tel-dashboard');
            } catch (e) { toast(e.message, 'err'); }
        });
    }

    // ============================================================
    // 1. TABLEAU DE BORD
    // ============================================================
    async function renderDashboard(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const o = await api('GET', '/api/telephony/overview');
        overviewCache = o;
        const c = await loadConfig(true);
        const provState = !o.provider ? pill('Fournisseur non configuré', 'red') : pill(o.provider === 'twilio' ? 'Twilio' : 'Telnyx', 'green');
        root.innerHTML = `
        ${engineCard(o)}
        <div class="grid grid-4 mt">
            <div class="stat"><div class="ic blue">📥</div><div class="val">${nf(o.today.inbound)}</div><div class="lbl">Appels entrants aujourd'hui</div></div>
            <div class="stat"><div class="ic green">📤</div><div class="val">${nf(o.today.outbound)}</div><div class="lbl">Appels sortants aujourd'hui</div></div>
            <div class="stat"><div class="ic amber">📵</div><div class="val">${nf(o.today.missed)}</div><div class="lbl">Manqués / échoués</div></div>
            <div class="stat"><div class="ic orange">⏱️</div><div class="val">${fmtDur(o.today.avgDurationSec)}</div><div class="lbl">Durée moyenne</div></div>
        </div>
        <div class="grid grid-4 mt">
            <div class="stat"><div class="ic blue">📋</div><div class="val">${nf(o.contacts.total)}</div><div class="lbl">Contacts dans ${nf(o.contacts.lists)} liste(s)</div><div class="sub">${nf(o.contacts.excluded)} exclu(s)</div></div>
            <div class="stat"><div class="ic green">🎯</div><div class="val">${nf(o.prospectsContacted)}</div><div class="lbl">Prospects contactés (total)</div></div>
            <div class="stat"><div class="ic amber">🚀</div><div class="val">${nf(o.campaigns.active)}</div><div class="lbl">Campagnes actives</div><div class="sub">${nf(o.campaigns.scheduled)} programmée(s)</div></div>
            <div class="stat"><div class="ic orange">💶</div><div class="val">${money(o.costs.today)}</div><div class="lbl">Coût aujourd'hui</div><div class="sub">${money(o.costs.week)} / sem. · ${money(o.costs.month)} / mois (estimé)</div></div>
        </div>
        <div class="grid grid-3 mt">
            <div class="card card-pad">
                <div class="card-head"><h2>Chaîne vocale</h2></div>
                <div class="conn-line"><span class="dot ${o.provider ? 'on' : ''}"></span><div><b>Fournisseur téléphonique</b><div class="muted">${provState} ${o.phoneNumber ? `· ${esc(o.phoneNumber)}` : '· aucun numéro'}</div></div></div>
                <div class="conn-line"><span class="dot ${o.voice.configured ? 'on' : ''}"></span><div><b>Voix (Inworld)</b><div class="muted">${o.voice.configured ? `Configuré · ${esc(o.voice.model)} · voix ${esc(o.voice.voiceId || 'à choisir')}` : 'Clé API non configurée'}</div></div></div>
                <div class="conn-line"><span class="dot ${o.stt.configured ? 'on' : ''}"></span><div><b>Écoute (${o.stt.provider === 'deepgram' ? 'Deepgram' : 'Inworld STT-1'})</b><div class="muted">${o.stt.configured ? `Configuré · ${esc(o.stt.model)}` : 'Clé API non configurée'}</div></div></div>
                ${(!o.provider || !o.voice.configured || !o.stt.configured) ? `<div class="note warn mt-sm">Configuration incomplète : suivez <a class="link" href="#tel-config">Config. téléphonique</a> puis <a class="link" href="#tel-voice">Config. vocale &amp; IA</a>. Les <a class="link" href="#tel-test">tests vocaux navigateur</a> ne demandent ni fournisseur ni numéro. 📖 <a class="link" href="guide-telephonie.html" target="_blank" rel="noopener">Guide de mise en route pas à pas</a></div>` : ''}
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Accès rapide</h2></div>
                <div class="btn-row wrap">
                    <a class="btn" href="#tel-dial">☎️ Passer un appel</a>
                    <a class="btn" href="#tel-test">🎧 Test vocal navigateur</a>
                    <a class="btn" href="#tel-lists">📋 Listes de contacts</a>
                    <a class="btn" href="#tel-campaigns">🚀 Campagnes</a>
                    <a class="btn ghost" href="#tel-history">🕘 Historique</a>
                </div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>URL des webhooks</h2></div>
                <div class="muted small">À coller chez votre fournisseur (Twilio / Telnyx) :</div>
                <div class="webhook-line"><code id="wh-voice">${esc(webhookUrl(c, 'voice'))}</code><button class="btn sm" data-copy="${esc(webhookUrl(c, 'voice'))}">📋</button></div>
                <div class="muted small mt-sm">Statuts des appels :</div>
                <div class="webhook-line"><code>${esc(webhookUrl(c, 'status'))}</code><button class="btn sm" data-copy="${esc(webhookUrl(c, 'status'))}">📋</button></div>
                ${!c.publicBaseUrl ? '<div class="note warn mt-sm">URL publique non configurée : renseignez-la dans « Config. téléphonique » pour recevoir les appels.</div>' : ''}
            </div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Dernières activités</h2></div>
            <div class="feed">${o.activity.length ? o.activity.map(a => `
                <div class="feed-item"><span class="feed-ic">${({ appel: '📞', campagne: '🚀', liste: '📋', config: '⚙️', securite: '🛑', exclusion: '🚫' })[a.kind] || '•'}</span>
                <span class="grow">${esc(a.text)}</span><span class="muted">${fmtDate(a.at)}</span></div>`).join('') : '<div class="empty small">Aucune activité pour le moment.</div>'}</div>
        </div>`;
        bindEngineButtons(root);
        $$('[data-copy]', root).forEach(b => b.addEventListener('click', () => copyText(b.dataset.copy)));
    }

    function webhookUrl(c, kind) {
        const base = (c.publicBaseUrl || '').replace(/\/+$/, '') || '(URL publique à configurer)';
        const prov = c.provider?.active || 'twilio';
        return kind === 'status'
            ? `${base}/telephony/hooks/${prov === 'telnyx' ? 'telnyx' : 'twilio-status'}/${c.webhookSecret}`
            : `${base}/telephony/hooks/${prov}/${c.webhookSecret}`;
    }

    // ============================================================
    // 2 & 3. APPELS ENTRANTS / SORTANTS
    // ============================================================
    async function renderCallList(root, direction) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [o, c] = await Promise.all([api('GET', '/api/telephony/overview'), loadConfig(true)]);
        const enabled = direction === 'entrant' ? o.engine.inboundEnabled : o.engine.outboundEnabled;
        const calls = (await api('GET', `/api/telephony/calls?direction=${direction}&limit=150`)).items;
        root.innerHTML = `
        <div class="card card-pad">
            <div class="toggle-row">
                <div><div class="t-name">${direction === 'entrant' ? '📥 Appels entrants' : '📤 Appels sortants'}</div>
                <div class="t-desc">${direction === 'entrant'
                ? 'Thomas décroche et converse quand quelqu\'un appelle votre numéro.'
                : 'Thomas peut passer des appels (manuellement, par campagne ou via Telegram).'}</div></div>
                <label class="switch"><input type="checkbox" id="tel-dir-toggle" ${enabled ? 'checked' : ''}><span class="slider"></span></label>
            </div>
        </div>
        <div class="toolbar mt">
            <input class="input grow" id="tel-cl-search" type="search" placeholder="Rechercher un numéro, un nom…">
            <select class="input" id="tel-cl-status"><option value="">Tous les statuts</option>
                ${Object.entries(CALL_STATUS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
            <span class="muted" id="tel-cl-count"></span>
        </div>
        <div class="card"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Date</th><th>Contact</th><th>Numéro</th><th>Durée</th><th>Statut</th><th>Résultat</th><th>Coût</th><th></th></tr></thead>
            <tbody id="tel-cl-tbody"></tbody></table></div>
            <div class="empty" id="tel-cl-empty" hidden><div class="big">${direction === 'entrant' ? '📥' : '📤'}</div>Aucun appel ${direction} pour le moment.</div>
        </div>`;
        root.querySelector('#tel-dir-toggle').addEventListener('change', async (e) => {
            try {
                await api('POST', '/api/telephony/engine/toggle', direction === 'entrant' ? { inboundEnabled: e.target.checked } : { outboundEnabled: e.target.checked });
                toast(`Appels ${direction === 'entrant' ? 'entrants' : 'sortants'} ${e.target.checked ? 'activés' : 'désactivés'}.`, 'ok');
            } catch (err) { toast(err.message, 'err'); e.target.checked = !e.target.checked; }
        });
        const draw = () => {
            const q = (root.querySelector('#tel-cl-search').value || '').toLowerCase();
            const st = root.querySelector('#tel-cl-status').value;
            const items = calls.filter(x => (!st || x.status === st) && (!q || `${x.name} ${x.phone} ${x.summary}`.toLowerCase().includes(q)));
            root.querySelector('#tel-cl-count').textContent = `${items.length} appel(s)`;
            root.querySelector('#tel-cl-empty').hidden = items.length > 0;
            root.querySelector('#tel-cl-tbody').innerHTML = items.map(x => `
                <tr><td>${fmtDate(x.startedAt)}</td><td><b>${esc(x.name || '—')}</b></td><td class="mono">${esc(x.phone)}</td>
                <td>${fmtDur(x.durationSec)}</td><td>${callBadge(x.status)}</td>
                <td>${x.result ? esc(RESULT_LABELS[x.result] || x.result) : '—'}</td>
                <td>${x.cost?.total ? money(x.cost.total) : '—'}</td>
                <td><a class="link" href="#tel-history" data-call="${x.id}">Détail</a></td></tr>`).join('');
            $$('a[data-call]', root).forEach(a => a.addEventListener('click', () => { sessionStorage.setItem('tel-open-call', a.dataset.call); }));
        };
        root.querySelector('#tel-cl-search').addEventListener('input', draw);
        root.querySelector('#tel-cl-status').addEventListener('change', draw);
        draw();
    }

    // ============================================================
    // 4. PASSER UN APPEL
    // ============================================================
    // Boutons qui préremplissent l'objectif et les consignes d'un appel (modifiables avant de lancer)
    const CALL_PRESETS = [
        { label: '📘 Lead de publicité à rappeler',
            objective: "Rappeler une personne qui a laissé ses coordonnées sur notre publicité Facebook / Instagram, comprendre ce qui l'intéresse et l'aider à commander.",
            instructions: "Dis que tu appelles à la suite de sa demande sur notre publicité et demande si elle a une minute. Demande ce qui l'intéresse : le produit, les dimensions, les couleurs, la livraison.\nRéponds avec la base de connaissances, puis guide-la vers le lien de commande. Si elle hésite, propose de lui envoyer le lien par SMS ou WhatsApp et de la rappeler.\nUn seul sujet à la fois, ton chaleureux. Ne promets ni délai ni prix qui ne figurent pas dans la base." },
        { label: '🛒 Aider à finaliser une commande',
            objective: "Aider un lead qui a commencé sa commande à la terminer : répondre à ses questions sur le produit, la livraison et le paiement.",
            instructions: "Demande où elle en est et ce qui la bloque. Vérifie avec elle le produit choisi, la taille, la couleur, l'adresse de livraison et le moyen de paiement.\nTout se fait via le lien de commande : ne prends ni paiement ni coordonnées bancaires au téléphone.\nNe dis pas que tu as consulté sa commande." },
        { label: '🔁 Relance après un premier appel',
            objective: "Relancer un lead déjà contacté qui s'était dit intéressé, et l'accompagner jusqu'à la commande.",
            instructions: "Rappelle brièvement le contexte de votre dernier échange, demande si elle a eu le temps de regarder le lien envoyé.\nRéponds aux objections avec les éléments de la base de connaissances. Propose une réponse courte par SMS ou WhatsApp si elle préfère.\nS'il refuse, remercie-le, note le refus et termine poliment." },
        { label: '🤝 Présenter le catalogue',
            objective: "Présenter nos produits à un lead et obtenir son accord pour recevoir le lien de commande.",
            instructions: "Demande s'il a une minute, puis ce qu'il recherche. Présente en une phrase ce que propose Mini Lead Center pour le compte de la boutique, avec un argument à la fois.\nNe promets ni stock ni délai qui ne sont pas dans la base de connaissances, n'annonce aucun prix non listé.\nS'il est intéressé, demande son accord pour que le lien de commande lui soit envoyé par SMS ou WhatsApp. S'il refuse, remercie-le et termine." }
    ];

    async function renderDial(root) {
        root.innerHTML = `
        <div class="grid grid-2">
            <div class="card card-pad">
                <h2 class="h2">☎️ Nouvel appel</h2>
                <p class="muted mb">Thomas appelle ce numéro avec sa voix et son intelligence. Décrivez l'objectif : il adapte naturellement son discours.</p>
                <div class="field"><label for="tel-dial-phone">Numéro à appeler</label>
                    <input id="tel-dial-phone" class="input" type="tel" placeholder="+33612345678 ou 06 12 34 56 78"></div>
                <div class="field"><label>Préremplir pour…</label>
                    <div class="btn-row" style="flex-wrap:wrap">${CALL_PRESETS.map((p, i) => `<button type="button" class="btn sm ghost" data-preset="${i}">${esc(p.label)}</button>`).join('')}</div></div>
                <div class="field"><label for="tel-dial-objective">Objectif de l'appel</label>
                    <textarea id="tel-dial-objective" class="input" rows="3" placeholder="Ex. : rappeler un lead qui a laissé son numéro sur notre pub Instagram pour un bureau réglable, répondre à ses questions et l'aider à commander."></textarea></div>
                <div class="field"><label for="tel-dial-instructions">Instructions spécifiques (facultatif)</label>
                    <textarea id="tel-dial-instructions" class="input" rows="8" placeholder="Ex. : ton chaleureux, mentionner la livraison offerte, proposer un rappel s'il est occupé."></textarea></div>
                <div class="btn-row">
                    <button class="btn primary" id="tel-dial-go">📞 Lancer l'appel</button>
                </div>
                <div class="note" id="tel-dial-msg" hidden></div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Appels en cours</h2><button class="btn sm ghost" id="tel-dial-refresh">↻</button></div>
                <div id="tel-dial-active"></div>
            </div>
        </div>`;
        const refresh = async () => {
            const st = await api('GET', '/api/telephony/engine/state');
            const box = root.querySelector('#tel-dial-active');
            box.innerHTML = st.activeSessions.length ? st.activeSessions.map(s => `
                <div class="conn-line"><span class="dot on pulse"></span>
                <div class="grow"><b>${esc(s.phone)}</b><div class="muted">${s.direction} · ${s.speaking ? 'Thomas parle…' : 'à l\'écoute'} · depuis ${fmtDate(s.startedAt)}</div></div></div>`).join('')
                : '<div class="empty small">Aucun appel en cours.</div>';
        };
        await refresh();
        root.querySelectorAll('[data-preset]').forEach((button) => button.addEventListener('click', () => {
            const preset = CALL_PRESETS[+button.dataset.preset];
            root.querySelector('#tel-dial-objective').value = preset.objective;
            root.querySelector('#tel-dial-instructions').value = preset.instructions;
            root.querySelectorAll('[data-preset]').forEach((other) => other.classList.toggle('primary', other === button));
        }));
        root.querySelector('#tel-dial-refresh').addEventListener('click', refresh);
        root.querySelector('#tel-dial-go').addEventListener('click', async () => {
            const msg = root.querySelector('#tel-dial-msg');
            msg.hidden = true;
            const phone = root.querySelector('#tel-dial-phone').value.trim();
            if (!phone) { msg.hidden = false; msg.textContent = 'Saisissez un numéro.'; return; }
            if (!confirmBox(`Lancer un appel de Thomas vers ${phone} ?`)) return;
            const go = root.querySelector('#tel-dial-go');
            if (go.disabled) return;
            go.disabled = true; // un seul appel par clic
            setTimeout(() => { go.disabled = false; }, 8000);
            try {
                await api('POST', '/api/telephony/calls/outbound', {
                    phone,
                    objective: root.querySelector('#tel-dial-objective').value.trim(),
                    instructions: root.querySelector('#tel-dial-instructions').value.trim()
                });
                msg.hidden = false; msg.className = 'note ok';
                msg.textContent = '📞 Appel lancé. Thomas décroche dès que la personne répond.';
                toast('Appel lancé ✅', 'ok');
                refresh();
            } catch (e) { msg.hidden = false; msg.className = 'note warn'; msg.textContent = e.message; }
        });
    }

    // ============================================================
    // 5. LISTES DE CONTACTS (+ import + exclusions)
    // ============================================================
    const listsState = { current: null, tab: 'contacts', preview: null };

    async function renderLists(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const lists = (await api('GET', '/api/telephony/lists')).items;
        if (!listsState.current || !lists.some(l => l.id === listsState.current)) listsState.current = lists[0]?.id || null;
        root.innerHTML = `
        <div class="tel-lists-layout">
            <div class="card card-pad tel-lists-side">
                <div class="card-head"><h2>Listes</h2><button class="btn sm primary" id="tl-new">＋</button></div>
                <div id="tl-side"></div>
                <div class="btn-row mt-sm wrap">
                    <button class="btn sm ghost" id="tl-merge">🔀 Fusionner</button>
                </div>
                <hr class="sep">
                <button class="btn sm ${listsState.tab === 'exclusions' ? 'primary' : 'ghost'} grow" id="tl-excl">🚫 Liste d'exclusion</button>
            </div>
            <div class="tel-lists-main" id="tl-main"></div>
        </div>`;

        const drawSide = () => {
            root.querySelector('#tl-side').innerHTML = lists.length ? lists.map(l => `
                <div class="tl-item ${l.id === listsState.current && listsState.tab === 'contacts' ? 'active' : ''}" data-id="${l.id}">
                    <div class="grow"><b>${esc(l.name)}</b><div class="muted small">${nf(l.contactCount)} contact(s)${l.archived ? ' · archivée' : ''}</div></div>
                    <span class="muted">›</span>
                </div>`).join('') : '<div class="empty small">Aucune liste. Créez-en une pour importer vos contacts.</div>';
            $$('.tl-item', root).forEach(el => el.addEventListener('click', () => { listsState.current = el.dataset.id; listsState.tab = 'contacts'; drawSide(); drawMain(); }));
        };
        root.querySelector('#tl-new').addEventListener('click', async () => {
            const name = prompt('Nom de la nouvelle liste :');
            if (!name) return;
            await api('POST', '/api/telephony/lists', { name });
            toast('Liste créée ✅', 'ok');
            renderLists(root);
        });
        root.querySelector('#tl-merge').addEventListener('click', async () => {
            const names = lists.map(l => `${l.id} : ${l.name}`).join('\n');
            const ids = prompt(`Fusionner plusieurs listes. Notez les identifiants séparés par des virgules :\n\n${names}`);
            if (!ids) return;
            const name = prompt('Nom de la liste fusionnée :', 'Liste fusionnée');
            try {
                await api('POST', '/api/telephony/lists/merge', { ids: ids.split(',').map(s => s.trim()).filter(Boolean), name });
                toast('Listes fusionnées ✅', 'ok');
                renderLists(root);
            } catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#tl-excl').addEventListener('click', () => { listsState.tab = 'exclusions'; drawSide(); drawMain(); });

        async function drawMain() {
            const main = root.querySelector('#tl-main');
            if (listsState.tab === 'exclusions') return drawExclusions(main);
            const l = lists.find(x => x.id === listsState.current);
            if (!l) { main.innerHTML = '<div class="card card-pad"><div class="empty"><div class="big">📋</div>Créez une première liste de contacts, puis importez vos numéros (CSV, Excel, texte ou copier-coller).</div></div>'; return; }
            const contacts = (await api('GET', `/api/telephony/lists/${l.id}/contacts`)).items;
            main.innerHTML = `
            <div class="card card-pad">
                <div class="card-head wrap">
                    <div><h2>📋 ${esc(l.name)}</h2><div class="muted">${esc(l.description || '')}</div></div>
                    <div class="btn-row wrap">
                        <button class="btn sm" id="tl-rename">✏️ Renommer</button>
                        <button class="btn sm" id="tl-dup">📑 Dupliquer</button>
                        <button class="btn sm" id="tl-export">📤 Exporter</button>
                        <button class="btn sm" id="tl-archive">${l.archived ? '📦 Désarchiver' : '📦 Archiver'}</button>
                        <button class="btn sm danger" id="tl-del">🗑️</button>
                    </div>
                </div>
                <div class="btn-row wrap mt-sm">
                    <button class="btn primary sm" id="tl-import">📥 Importer (CSV, Excel, TXT, collage)</button>
                    <button class="btn sm" id="tl-add">＋ Ajouter un contact</button>
                </div>
                <div id="tl-import-zone"></div>
            </div>
            <div class="toolbar mt">
                <input class="input grow" id="tl-search" type="search" placeholder="Rechercher : nom, numéro, ville, produit…">
                <span class="muted" id="tl-count">${nf(contacts.length)} contact(s)</span>
            </div>
            <div class="card"><div class="tbl-wrap"><table class="tbl">
                <thead><tr><th><input type="checkbox" id="tl-all"></th><th>Nom</th><th>Téléphone</th><th>Ville</th><th>Produit / besoin</th><th>Consentement</th><th>Statut</th><th></th></tr></thead>
                <tbody id="tl-tbody"></tbody></table></div>
                <div class="empty" id="tl-empty" ${contacts.length ? 'hidden' : ''}><div class="big">📇</div>Aucun contact. Importez un fichier ou collez des numéros.</div>
            </div>
            <div class="btn-row mt-sm" id="tl-bulk" hidden>
                <span class="muted" id="tl-sel-count"></span>
                <button class="btn sm" id="tl-move">↪ Déplacer vers…</button>
                <button class="btn sm" id="tl-consent">✅ Marquer consentement</button>
                <button class="btn sm danger" id="tl-rm">🗑️ Supprimer</button>
            </div>`;

            const drawRows = () => {
                const q = (main.querySelector('#tl-search').value || '').toLowerCase();
                const items = contacts.filter(c => !q || `${c.name} ${c.phone} ${c.city} ${c.job} ${c.email}`.toLowerCase().includes(q));
                main.querySelector('#tl-count').textContent = `${nf(items.length)} contact(s)`;
                main.querySelector('#tl-tbody').innerHTML = items.map(c => `
                    <tr>
                        <td><input type="checkbox" class="tl-check" data-id="${c.id}"></td>
                        <td><b>${esc(c.name || '—')}</b>${c.alreadyKnown ? ' <span class="pill soft">connu</span>' : ''}</td>
                        <td class="mono">${esc(c.phone)}</td>
                        <td>${esc(c.city || '—')}</td><td>${esc(c.job || '—')}</td>
                        <td>${c.consent === true ? '✅' : c.consent === false ? '🚫' : '—'}</td>
                        <td>${esc(CONTACT_STATUS[c.status] || c.status || 'actif')}</td>
                        <td><button class="btn sm ghost tl-edit" data-id="${c.id}">✏️</button></td>
                    </tr>`).join('');
                $$('.tl-check', main).forEach(ch => ch.addEventListener('change', updateBulk));
                $$('.tl-edit', main).forEach(b => b.addEventListener('click', () => editContact(contacts.find(c => c.id === b.dataset.id))));
            };
            const selected = () => $$('.tl-check:checked', main).map(c => c.dataset.id);
            const updateBulk = () => {
                const n = selected().length;
                main.querySelector('#tl-bulk').hidden = !n;
                main.querySelector('#tl-sel-count').textContent = `${n} sélectionné(s)`;
            };
            main.querySelector('#tl-all').addEventListener('change', (e) => { $$('.tl-check', main).forEach(c => { c.checked = e.target.checked; }); updateBulk(); });
            main.querySelector('#tl-search').addEventListener('input', drawRows);
            main.querySelector('#tl-rename').addEventListener('click', async () => {
                const name = prompt('Nouveau nom :', l.name); if (!name) return;
                const description = prompt('Description :', l.description || '') ?? l.description;
                await api('PUT', `/api/telephony/lists/${l.id}`, { name, description });
                renderLists(root);
            });
            main.querySelector('#tl-dup').addEventListener('click', async () => { await api('POST', `/api/telephony/lists/${l.id}/duplicate`); toast('Liste dupliquée ✅', 'ok'); renderLists(root); });
            main.querySelector('#tl-archive').addEventListener('click', async () => { await api('PUT', `/api/telephony/lists/${l.id}`, { archived: !l.archived }); renderLists(root); });
            main.querySelector('#tl-del').addEventListener('click', async () => {
                if (!confirmBox(`Supprimer la liste « ${l.name} » et tous ses contacts ?`)) return;
                await api('DELETE', `/api/telephony/lists/${l.id}`); listsState.current = null; renderLists(root);
            });
            main.querySelector('#tl-export').addEventListener('click', () => {
                const fmt = prompt('Format : csv, txt ou json ?', 'csv') || 'csv';
                window.open(window.appPath(`/api/telephony/lists/${l.id}/export?format=${encodeURIComponent(fmt)}`), '_blank');
            });
            main.querySelector('#tl-add').addEventListener('click', async () => {
                const phone = prompt('Numéro de téléphone :'); if (!phone) return;
                const name = prompt('Nom (facultatif) :') || '';
                const consent = confirmBox('Ce contact a-t-il accepté d\'être appelé ? (OK = oui, Annuler = non renseigné)');
                try {
                    await api('POST', `/api/telephony/lists/${l.id}/contacts`, { phone, name, consent: consent ? true : null });
                    toast('Contact ajouté ✅', 'ok'); drawMain();
                } catch (e) { toast(e.message, 'err'); }
            });
            main.querySelector('#tl-move').addEventListener('click', async () => {
                const names = lists.filter(x => x.id !== l.id).map(x => `${x.id} : ${x.name}`).join('\n');
                const target = prompt(`Déplacer ${selected().length} contact(s) vers :\n\n${names}`);
                if (!target) return;
                await api('POST', '/api/telephony/contacts/move', { ids: selected(), targetListId: target.trim() });
                toast('Contacts déplacés ✅', 'ok'); drawMain();
            });
            main.querySelector('#tl-consent').addEventListener('click', async () => {
                for (const id of selected()) await api('PUT', `/api/telephony/contacts/${id}`, { consent: true });
                toast('Consentement enregistré ✅', 'ok'); drawMain();
            });
            main.querySelector('#tl-rm').addEventListener('click', async () => {
                if (!confirmBox(`Supprimer ${selected().length} contact(s) ?`)) return;
                await api('POST', '/api/telephony/contacts/delete', { ids: selected() });
                drawMain();
            });
            main.querySelector('#tl-import').addEventListener('click', () => drawImportWizard(main, l));

            async function editContact(c) {
                if (!c) return;
                const name = prompt('Nom :', c.name || ''); if (name === null) return;
                const city = prompt('Ville :', c.city || '') ?? c.city;
                const job = prompt('Produit / besoin :', c.job || '') ?? c.job;
                const notes = prompt('Notes :', c.notes || '') ?? c.notes;
                await api('PUT', `/api/telephony/contacts/${c.id}`, { name, city, job, notes });
                toast('Contact mis à jour ✅', 'ok'); drawMain();
            }
            drawRows();
        }

        async function drawExclusions(main) {
            const items = (await api('GET', '/api/telephony/exclusions')).items;
            main.innerHTML = `
            <div class="card card-pad">
                <h2>🚫 Liste d'exclusion globale</h2>
                <p class="muted">Ces numéros ne seront <b>jamais</b> appelés, par aucune campagne ni aucun appel manuel. Ils sont ajoutés ici ou automatiquement quand quelqu'un demande à ne plus être contacté.</p>
                <div class="btn-row"><input class="input" id="te-phone" type="tel" placeholder="+33612345678"><button class="btn sm primary" id="te-add">＋ Exclure</button></div>
            </div>
            <div class="card mt"><div class="tbl-wrap"><table class="tbl">
                <thead><tr><th>Numéro</th><th>Motif</th><th>Source</th><th>Date</th><th></th></tr></thead>
                <tbody>${items.length ? items.map(e => `<tr><td class="mono">${esc(e.phone)}</td><td>${esc(e.reason || '—')}</td><td>${esc(e.source)}</td><td>${fmtDate(e.at)}</td>
                    <td><button class="btn sm ghost te-rm" data-phone="${esc(e.phone)}">↩ Réintégrer</button></td></tr>`).join('') : '<tr><td colspan="5" class="muted">Aucune exclusion.</td></tr>'}</tbody>
            </table></div></div>`;
            main.querySelector('#te-add').addEventListener('click', async () => {
                const phone = main.querySelector('#te-phone').value;
                const reason = prompt('Motif (facultatif) :', 'Demande de la personne') || '';
                try { await api('POST', '/api/telephony/exclusions', { phone, reason }); toast('Numéro exclu ✅', 'ok'); drawExclusions(main); }
                catch (e) { toast(e.message, 'err'); }
            });
            $$('.te-rm', main).forEach(b => b.addEventListener('click', async () => {
                await api('DELETE', `/api/telephony/exclusions/${encodeURIComponent(b.dataset.phone)}`);
                toast('Numéro réintégré ✅', 'ok'); drawExclusions(main);
            }));
        }

        drawSide();
        drawMain();
    }

    // Assistant d'importation : fichier ou collage → aperçu → validation
    function drawImportWizard(main, list) {
        const zone = main.querySelector('#tl-import-zone');
        zone.innerHTML = `
        <div class="import-box">
            <div class="card-head"><h3>📥 Importation dans « ${esc(list.name)} »</h3><button class="btn sm ghost" id="ti-close">✕</button></div>
            <div class="grid grid-2">
                <div>
                    <div class="field"><label>Fichier CSV, Excel (.xlsx, .xls) ou texte</label>
                        <label class="btn">📁 Choisir un fichier<input type="file" id="ti-file" accept=".csv,.txt,.tsv,.xlsx,.xls" class="visually-hidden"></label>
                        <span class="muted small" id="ti-filename"></span></div>
                    <div class="field"><label>… ou collez directement les contacts / numéros</label>
                        <textarea id="ti-paste" class="input" rows="5" placeholder="Un numéro par ligne, ou colonnes : nom ; téléphone ; ville ; produit…"></textarea></div>
                    <div class="form-grid">
                        <div class="field"><label>Pays par défaut</label>
                            <select id="ti-country" class="input"><option value="FR">France (+33)</option><option value="BE">Belgique (+32)</option><option value="CH">Suisse (+41)</option><option value="LU">Luxembourg (+352)</option><option value="MA">Maroc (+212)</option><option value="SN">Sénégal (+221)</option><option value="CI">Côte d'Ivoire (+225)</option><option value="US">USA / Canada (+1)</option></select></div>
                    </div>
                    <button class="btn primary" id="ti-preview">🔍 Analyser</button>
                </div>
                <div id="ti-result"></div>
            </div>
        </div>`;
        zone.querySelector('#ti-close').addEventListener('click', () => { zone.innerHTML = ''; listsState.preview = null; });
        zone.querySelector('#ti-file').addEventListener('change', (e) => {
            const f = e.target.files[0];
            zone.querySelector('#ti-filename').textContent = f ? `${f.name} (${Math.round(f.size / 1024)} Ko)` : '';
        });
        zone.querySelector('#ti-preview').addEventListener('click', async () => {
            const file = zone.querySelector('#ti-file').files[0];
            const text = zone.querySelector('#ti-paste').value;
            const country = zone.querySelector('#ti-country').value;
            if (!file && !text.trim()) { toast('Choisissez un fichier ou collez des contacts.', 'err'); return; }
            let body;
            if (file) {
                const buf = await file.arrayBuffer();
                body = { kind: 'file', filename: file.name, contentBase64: btoa(String.fromCharCode(...new Uint8Array(buf.slice(0, 8 * 1024 * 1024)))), defaultCountry: country };
            } else {
                body = { kind: 'text', text, defaultCountry: country };
            }
            const out = zone.querySelector('#ti-result');
            out.innerHTML = '<div class="muted">Analyse…</div>';
            try {
                const r = await api('POST', '/api/telephony/import/preview', body);
                if (r.error) { out.innerHTML = `<div class="note warn">${esc(r.error)}</div>`; return; }
                listsState.preview = r.contacts;
                const s = r.stats;
                out.innerHTML = `
                <div class="note ${s.valid ? 'ok' : 'warn'}">
                    <b>${nf(s.valid)} contact(s) valides</b> sur ${nf(s.total)} ligne(s) ·
                    ${nf(s.duplicatesInFile)} doublon(s) dans le fichier ·
                    ${nf(s.alreadyKnown)} déjà connu(s) ·
                    ${nf(s.excluded)} exclu(s) ·
                    ${nf(s.invalid)} invalide(s)
                    ${s.noConsent ? ` · ${nf(s.noConsent)} refus de contact` : ''}
                </div>
                ${r.hasHeader ? `<div class="muted small">En-tête détecté. Colonnes reconnues : ${esc(Object.values(r.mapping).join(', ') || 'aucune (vérifiez le fichier)')}</div>` : '<div class="muted small">Aucun en-tête : numéros seuls détectés.</div>'}
                ${s.invalid ? `<details class="mt-sm"><summary class="link">Voir ${nf(s.invalid)} ligne(s) invalide(s)</summary><div class="mono small">${(r.sampleInvalid || []).map(esc).join('<br>')}</div></details>` : ''}
                <div class="tbl-wrap gs-preview mt-sm"><table class="tbl"><thead><tr><th>Nom</th><th>Téléphone</th><th>Ville</th><th>Produit / besoin</th></tr></thead>
                <tbody>${r.contacts.slice(0, 8).map(c => `<tr><td>${esc(c.name || '—')}</td><td class="mono">${esc(c.phone)}</td><td>${esc(c.city || '')}</td><td>${esc(c.job || '')}</td></tr>`).join('')}</tbody></table>
                ${r.contacts.length > 8 ? `<div class="muted small">… et ${nf(r.contacts.length - 8)} autre(s)</div>` : ''}</div>
                <div class="btn-row mt-sm">
                    <button class="btn primary" id="ti-commit">✅ Importer ${nf(s.valid - s.alreadyKnown - s.excluded > 0 ? s.valid - s.alreadyKnown - s.excluded : s.valid)} contact(s)</button>
                    <label class="muted small"><input type="checkbox" id="ti-keep-known"> inclure les contacts déjà connus</label>
                </div>
                <div class="hint">Aucun appel ne sera déclenché automatiquement. Les contacts sans consentement ne seront jamais appelés par une campagne.</div>`;
                out.querySelector('#ti-commit').addEventListener('click', async () => {
                    try {
                        const r2 = await api('POST', `/api/telephony/lists/${list.id}/import`, {
                            contacts: listsState.preview,
                            skipKnown: !out.querySelector('#ti-keep-known').checked
                        });
                        toast(`${nf(r2.added)} contact(s) importé(s) ✅`, 'ok');
                        zone.innerHTML = ''; listsState.preview = null;
                        renderLists($('tel-lists-root').closest('.page').querySelector('.tel-root') || $('tel-lists-root'));
                    } catch (e) { toast(e.message, 'err'); }
                });
            } catch (e) { out.innerHTML = `<div class="note warn">${esc(e.message)}</div>`; }
        });
    }

    // ============================================================
    // 6. CAMPAGNES
    // ============================================================
    const campState = { current: null };

    async function renderCampaigns(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [camps, lists] = await Promise.all([
            api('GET', '/api/telephony/campaigns').then(r => r.items),
            api('GET', '/api/telephony/lists').then(r => r.items)
        ]);
        root.innerHTML = `
        <div class="toolbar">
            <button class="btn primary" id="tc-new">＋ Nouvelle campagne</button>
            <span class="muted">${camps.length} campagne(s)</span>
        </div>
        <div id="tc-form-zone"></div>
        <div id="tc-list" class="mt">${camps.length ? '' : '<div class="card card-pad"><div class="empty"><div class="big">🚀</div>Aucune campagne. Créez-en une : Thomas appellera vos listes de contacts avec l\'objectif que vous définissez.<br><b>Aucune campagne ne démarre sans votre autorisation explicite.</b></div></div>'}</div>`;

        const drawList = () => {
            const box = root.querySelector('#tc-list');
            if (!camps.length) return;
            box.innerHTML = camps.map(c => {
                const [lbl, cls] = CAMPAIGN_STATUS[c.status] || [c.status, ''];
                const s = c.stats || {};
                return `
                <div class="card card-pad mt">
                    <div class="card-head wrap">
                        <div><h2>🚀 ${esc(c.name)}</h2>
                        <div class="muted">${esc(c.objective || c.description || '').slice(0, 120)}</div></div>
                        ${pill(lbl, cls)}
                    </div>
                    <div class="grid grid-4">
                        <div class="stat"><div class="val">${nf(s.total || 0)}</div><div class="lbl">Contacts</div></div>
                        <div class="stat"><div class="val">${s.progression || 0} %</div><div class="lbl">Progression</div></div>
                        <div class="stat"><div class="val">${nf(s.interesses || 0)}</div><div class="lbl">Intéressés</div></div>
                        <div class="stat"><div class="val">${money(s.coutTotal || 0)}</div><div class="lbl">Coût</div></div>
                    </div>
                    <div class="btn-row wrap mt-sm">
                        <button class="btn sm" data-act="detail" data-id="${c.id}">📊 Suivi</button>
                        ${c.status === 'brouillon' || c.status === 'pause' || c.status === 'programmee' ? `<button class="btn sm primary" data-act="preflight" data-id="${c.id}">▶ ${c.status === 'pause' ? 'Reprendre' : 'Démarrer'}</button>` : ''}
                        ${c.status === 'active' ? `<button class="btn sm" data-act="pause" data-id="${c.id}">⏸ Pause</button>` : ''}
                        ${['active', 'pause', 'programmee'].includes(c.status) ? `<button class="btn sm danger" data-act="stop" data-id="${c.id}">🛑 Arrêter</button>` : ''}
                        <button class="btn sm ghost" data-act="edit" data-id="${c.id}">✏️ Modifier</button>
                        <button class="btn sm ghost" data-act="dup" data-id="${c.id}">📑 Dupliquer</button>
                        <button class="btn sm ghost" data-act="test" data-id="${c.id}">📱 Tester sur mon numéro</button>
                        <button class="btn sm ghost" data-act="report" data-id="${c.id}">📤 Rapport CSV</button>
                    </div>
                    <div class="tc-detail" id="tc-detail-${c.id}"></div>
                </div>`;
            }).join('');
            $$('#tc-list [data-act]', root).forEach(b => b.addEventListener('click', () => campaignAction(b.dataset.act, b.dataset.id, root)));
        };

        root.querySelector('#tc-new').addEventListener('click', () => drawCampaignForm(root, null, lists));
        drawList();
    }

    function drawCampaignForm(root, camp, lists) {
        const zone = root.querySelector('#tc-form-zone');
        const c = camp || { name: '', description: '', listIds: [], objective: '', instructions: '', context: '', extra: '', voiceId: '', language: 'fr-FR', timezone: 'Europe/Paris', days: [1, 2, 3, 4, 5], windowStart: 9, windowEnd: 19, maxPerDay: 30, maxConcurrent: 1, maxAttempts: 2, retryDelayMin: 1440, maxCallDurationMin: 8, budget: 0 };
        zone.innerHTML = `
        <div class="card card-pad import-box">
            <div class="card-head"><h2>${camp ? '✏️ Modifier la campagne' : '＋ Nouvelle campagne'}</h2><button class="btn sm ghost" id="tf-close">✕</button></div>
            <div class="form-grid">
                <div class="field"><label>Nom de la campagne</label><input class="input" id="tf-name" value="${esc(c.name)}"></div>
                <div class="field"><label>Description</label><input class="input" id="tf-desc" value="${esc(c.description || '')}"></div>
            </div>
            <div class="field"><label>Listes de contacts associées</label>
                <div class="chip-list">${lists.length ? lists.map(l => `<label class="chip"><input type="checkbox" class="tf-list" value="${l.id}" ${c.listIds.includes(l.id) ? 'checked' : ''}> ${esc(l.name)} (${nf(l.contactCount)})</label>`).join('') : '<span class="muted">Aucune liste — créez-en une d\'abord dans « Listes de contacts ».</span>'}</div></div>
            <div class="field"><label>Objectif de la campagne (ce que Thomas doit accomplir)</label>
                <textarea class="input" id="tf-objective" rows="2" placeholder="Ex. : rappeler les leads de notre campagne Instagram « bureau réglable », répondre à leurs questions et les aider à commander.">${esc(c.objective || '')}</textarea></div>
            <div class="field"><label>Instructions spécifiques pour Thomas</label>
                <textarea class="input" id="tf-instructions" rows="2" placeholder="Ex. : ton chaleureux et direct, proposer un rappel si la personne est occupée, noter le produit qui l'intéresse et sa ville.">${esc(c.instructions || '')}</textarea></div>
            <div class="form-grid">
                <div class="field"><label>Contexte produit (facultatif)</label><input class="input" id="tf-context" value="${esc(c.context || '')}"></div>
                <div class="field"><label>Informations complémentaires (facultatif)</label><input class="input" id="tf-extra" value="${esc(c.extra || '')}"></div>
                <div class="field"><label>Fuseau horaire</label><select class="input" id="tf-tz"><option>Europe/Paris</option></select></div>
                <div class="field"><label>Démarrage programmé (facultatif)</label><input class="input" id="tf-startat" type="datetime-local"></div>
                <div class="field"><label>Jours autorisés</label>
                    <div class="chip-list">${['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'].map((d, i) => `<label class="chip"><input type="checkbox" class="tf-day" value="${i}" ${c.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div></div>
                <div class="field"><label>Plage horaire</label>
                    <div class="sleep-row"><label>de <input class="input xs" id="tf-wstart" type="number" min="0" max="23" value="${c.windowStart}"> h</label>
                    <label>à <input class="input xs" id="tf-wend" type="number" min="0" max="23" value="${c.windowEnd}"> h</label></div></div>
                <div class="field"><label>Appels max / jour</label><input class="input" id="tf-maxday" type="number" min="1" max="500" value="${c.maxPerDay}"></div>
                <div class="field"><label>Appels simultanés max</label><input class="input" id="tf-maxconc" type="number" min="1" max="10" value="${c.maxConcurrent}"></div>
                <div class="field"><label>Tentatives max / contact</label><input class="input" id="tf-maxatt" type="number" min="1" max="5" value="${c.maxAttempts}"></div>
                <div class="field"><label>Délai entre tentatives (minutes)</label><input class="input" id="tf-retry" type="number" min="30" value="${c.retryDelayMin}"></div>
                <div class="field"><label>Durée max / appel (minutes)</label><input class="input" id="tf-maxdur" type="number" min="1" max="30" value="${c.maxCallDurationMin}"></div>
                <div class="field"><label>Budget max de la campagne (€, 0 = illimité)</label><input class="input" id="tf-budget" type="number" min="0" step="0.01" value="${c.budget}"></div>
                <div class="field"><label>Enregistrement audio</label>
                    <select class="input" id="tf-recording">
                        <option value="" ${c.recording === null || c.recording === undefined ? 'selected' : ''}>Suivre la configuration globale</option>
                        <option value="on" ${c.recording === true ? 'selected' : ''}>Activé pour cette campagne</option>
                        <option value="off" ${c.recording === false ? 'selected' : ''}>Désactivé pour cette campagne</option>
                    </select>
                    <div class="hint">L'enregistrement suit la configuration globale sauf si vous forcez ici activé ou désactivé pour cette campagne.</div></div>
            </div>
            <div class="btn-row mt">
                <button class="btn" id="tf-draft">💾 Enregistrer le brouillon</button>
                <button class="btn ghost" id="tf-schedule">🗓 Programmer</button>
            </div>
        </div>`;
        zone.querySelector('#tf-close').addEventListener('click', () => { zone.innerHTML = ''; });
        const gather = () => ({
            name: zone.querySelector('#tf-name').value.trim(),
            description: zone.querySelector('#tf-desc').value.trim(),
            listIds: $$('.tf-list:checked', zone).map(x => x.value),
            objective: zone.querySelector('#tf-objective').value.trim(),
            instructions: zone.querySelector('#tf-instructions').value.trim(),
            context: zone.querySelector('#tf-context').value.trim(),
            extra: zone.querySelector('#tf-extra').value.trim(),
            timezone: 'Europe/Paris',
            days: $$('.tf-day:checked', zone).map(x => Number(x.value)),
            windowStart: Number(zone.querySelector('#tf-wstart').value),
            windowEnd: Number(zone.querySelector('#tf-wend').value),
            maxPerDay: Number(zone.querySelector('#tf-maxday').value),
            maxConcurrent: Number(zone.querySelector('#tf-maxconc').value),
            maxAttempts: Number(zone.querySelector('#tf-maxatt').value),
            retryDelayMin: Number(zone.querySelector('#tf-retry').value),
            maxCallDurationMin: Number(zone.querySelector('#tf-maxdur').value),
            budget: Number(zone.querySelector('#tf-budget').value),
            recording: zone.querySelector('#tf-recording').value === 'on' ? true : zone.querySelector('#tf-recording').value === 'off' ? false : null
        });
        zone.querySelector('#tf-draft').addEventListener('click', async () => {
            const data = gather();
            if (!data.name) { toast('Nom de campagne requis.', 'err'); return; }
            if (!camp && !data.listIds.length) { toast('Associez au moins une liste de contacts.', 'err'); return; }
            try {
                if (camp) await api('PUT', `/api/telephony/campaigns/${camp.id}`, data);
                else await api('POST', '/api/telephony/campaigns', data);
                toast('Campagne enregistrée ✅', 'ok');
                zone.innerHTML = '';
                renderCampaigns(root.closest('.tel-root'));
            } catch (e) { toast(e.message, 'err'); }
        });
        zone.querySelector('#tf-schedule').addEventListener('click', async () => {
            const data = gather();
            const at = zone.querySelector('#tf-startat').value;
            if (!at) { toast('Choisissez une date et heure de démarrage.', 'err'); return; }
            try {
                let id = camp?.id;
                if (!id) { const r = await api('POST', '/api/telephony/campaigns', data); id = r.campaign.id; }
                else await api('PUT', `/api/telephony/campaigns/${id}`, data);
                await api('POST', `/api/telephony/campaigns/${id}/schedule`, { startAt: new Date(at).getTime() });
                toast('Campagne programmée ✅ — elle démarrera automatiquement à l\'heure prévue.', 'ok');
                zone.innerHTML = '';
                renderCampaigns(root.closest('.tel-root'));
            } catch (e) { toast(e.message, 'err'); }
        });
    }

    async function campaignAction(act, id, root) {
        try {
            if (act === 'pause') { await api('POST', `/api/telephony/campaigns/${id}/pause`); toast('Campagne en pause.', 'ok'); return renderCampaigns(root); }
            if (act === 'stop') {
                if (!confirmBox('Arrêter DÉFINITIVEMENT cette campagne ? (les appels en cours se terminent normalement)')) return;
                await api('POST', `/api/telephony/campaigns/${id}/stop`); toast('Campagne arrêtée.', 'ok'); return renderCampaigns(root);
            }
            if (act === 'dup') { await api('POST', `/api/telephony/campaigns/${id}/duplicate`); toast('Campagne dupliquée ✅', 'ok'); return renderCampaigns(root); }
            if (act === 'edit') {
                const { campaign } = await api('GET', `/api/telephony/campaigns/${id}`);
                const lists = (await api('GET', '/api/telephony/lists')).items;
                drawCampaignForm(root, campaign, lists);
                window.scrollTo({ top: 0, behavior: 'smooth' });
                return;
            }
            if (act === 'test') {
                const phone = prompt('Votre numéro pour l\'appel de test :');
                if (!phone) return;
                const r = await api('POST', `/api/telephony/campaigns/${id}/test-call`, { phone });
                toast(r.ok ? '📞 Appel de test lancé ✅' : r.error, r.ok ? 'ok' : 'err');
                return;
            }
            if (act === 'report') { return downloadCampaignReport(id); }
            if (act === 'preflight') {
                const pf = await api('GET', `/api/telephony/campaigns/${id}/preflight`);
                const s = pf.counts, e = pf.estimate;
                const ok = confirmBox(
                    `Vérification avant lancement — ${pf.campaign.name}\n\n` +
                    `• Contacts éligibles : ${s.eligibles}\n` +
                    `• Exclus (opposition) : ${s.exlus}\n` +
                    `• Sans consentement (non appelés) : ${s.sansConsentement}\n` +
                    `• Déjà traités : ${s.dejaTraites}\n\n` +
                    `Estimation (à confirmer par les fournisseurs) :\n` +
                    `• ${e.answered} appels aboutis estimés · ${e.totalMinutes} min\n` +
                    `• Coût total estimé : ${e.total} € (${e.perContactAnswered} € / contact)\n` +
                    (pf.warnings.length ? `\n⚠️ ${pf.warnings.join('\n⚠️ ')}\n` : '') +
                    `\nDémarrer la campagne ?`);
                if (!ok) return;
                const r = await api('POST', `/api/telephony/campaigns/${id}/start`);
                if (r.error) { toast(r.error, 'err'); return; }
                toast('🚀 Campagne démarrée ✅', 'ok');
                return renderCampaigns(root);
            }
            if (act === 'detail') { return drawCampaignDetail(root, id); }
        } catch (e) { toast(e.message, 'err'); }
    }

    async function drawCampaignDetail(root, id) {
        const box = root.querySelector(`#tc-detail-${id}`);
        if (box.dataset.open) { box.dataset.open = ''; box.innerHTML = ''; return; }
        box.dataset.open = '1';
        const [stats, contacts] = await Promise.all([
            api('GET', `/api/telephony/campaigns/${id}/stats`),
            api('GET', `/api/telephony/campaigns/${id}/contacts`).then(r => r.items)
        ]);
        box.innerHTML = `
        <div class="grid grid-4 mt-sm">
            <div class="stat"><div class="val">${nf(stats.appeles)}</div><div class="lbl">Appelés</div><div class="sub">${nf(stats.restants)} restants</div></div>
            <div class="stat"><div class="val">${stats.tauxReponse} %</div><div class="lbl">Taux de réponse</div></div>
            <div class="stat"><div class="val">${stats.tauxConversion} %</div><div class="lbl">Conversion</div></div>
            <div class="stat"><div class="val">${money(stats.coutMoyenContact)}</div><div class="lbl">Coût / contact</div><div class="sub">${money(stats.coutMoyenConversion)} / conversion</div></div>
        </div>
        <div class="tbl-wrap mt-sm"><table class="tbl">
            <thead><tr><th>Contact</th><th>Numéro</th><th>Statut</th><th>Tentatives</th><th>Dernier appel</th><th>Durée</th><th>Résumé</th><th>Prochaine action</th></tr></thead>
            <tbody>${contacts.length ? contacts.map(x => `
                <tr><td><b>${esc(x.contact?.name || '—')}</b></td><td class="mono">${esc(x.contact?.phone || '')}</td>
                <td>${esc(CONTACT_STATUS[x.status] || x.status)}</td><td>${nf(x.attempts)}</td>
                <td>${fmtDate(x.lastCallAt)}</td><td>${x.lastDurationSec ? fmtDur(x.lastDurationSec) : '—'}</td>
                <td class="small">${esc((x.summary || '').slice(0, 90))}</td><td class="small">${esc((x.nextAction || '').slice(0, 60))}</td></tr>`).join('')
                : '<tr><td colspan="8" class="muted">Aucun contact suivi pour le moment.</td></tr>'}</tbody>
        </table></div>`;
    }

    async function downloadCampaignReport(id) {
        const [c, contacts] = await Promise.all([
            api('GET', `/api/telephony/campaigns/${id}`).then(r => r.campaign),
            api('GET', `/api/telephony/campaigns/${id}/contacts`).then(r => r.items)
        ]);
        const head = 'nom;telephone;statut;tentatives;dernier_appel;duree_sec;cout_eur;resume;prochaine_action';
        const escCsv = (v) => { const s = String(v ?? ''); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
        const rows = contacts.map(x => [
            escCsv(x.contact?.name || ''), escCsv(x.contact?.phone || ''), escCsv(CONTACT_STATUS[x.status] || x.status),
            x.attempts || 0, x.lastCallAt ? new Date(x.lastCallAt).toISOString() : '', x.lastDurationSec || 0,
            (x.cost || 0).toFixed(3), escCsv(x.summary || ''), escCsv(x.nextAction || '')
        ].join(';'));
        const blob = new Blob(['﻿' + [head, ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `campagne-${(c.name || id).replace(/[^\wà-ÿ -]/gi, '').trim().replace(/\s+/g, '-').toLowerCase()}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
        toast('Rapport exporté ✅', 'ok');
    }

    // ============================================================
    // 7. HISTORIQUE DES APPELS
    // ============================================================
    async function renderHistory(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const calls = (await api('GET', '/api/telephony/calls?limit=300')).items;
        let recData = null;
        try { recData = await api('GET', '/api/telephony/recordings'); } catch { /* enregistrements indisponibles */ }
        root.innerHTML = `
        <div class="toolbar">
            <select class="input" id="th-dir"><option value="">Toutes directions</option><option value="entrant">Entrants</option><option value="sortant">Sortants</option></select>
            <select class="input" id="th-status"><option value="">Tous les statuts</option>${Object.entries(CALL_STATUS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
            <input class="input grow" id="th-q" type="search" placeholder="Numéro, nom, résumé…">
            <span class="muted" id="th-count"></span>
        </div>
        <div class="card"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Date</th><th>Dir.</th><th>Contact</th><th>Type</th><th>Durée</th><th>Statut</th><th>Résumé</th><th>Coût</th></tr></thead>
            <tbody id="th-tbody"></tbody></table></div>
            <div class="empty" id="th-empty" ${calls.length ? 'hidden' : ''}><div class="big">🕘</div>Aucun appel enregistré.</div>
        </div>
        ${recData && (recData.items.length || recData.config.enabled) ? `
        <div class="card card-pad mt">
            <div class="card-head"><h2>🎧 Enregistrements audio</h2>
                <span class="muted small">${recData.stats.count} fichier(s) · ${(recData.stats.bytes / 1048576).toFixed(2)} Mo${recData.config.retentionDays > 0 ? ` · conservation ${recData.config.retentionDays} j` : ' · conservation illimitée'}</span></div>
            ${recData.items.length ? `
            <div class="btn-row">
                <button class="btn sm danger" id="tr-del-selected" disabled>🗑️ Supprimer la sélection</button>
            </div>
            <div class="tbl-wrap"><table class="tbl">
                <thead><tr><th><input type="checkbox" id="tr-all"></th><th>Date</th><th>Contact</th><th>Durée</th><th>Taille</th><th>Écoute</th><th></th></tr></thead>
                <tbody>${recData.items.map(x => `
                    <tr>
                        <td><input type="checkbox" class="tr-check" data-id="${x.id}"></td>
                        <td>${fmtDate(x.startedAt)}</td>
                        <td><b>${esc(x.name || '—')}</b><div class="muted small mono">${esc(x.phone)}</div></td>
                        <td>${fmtDur(x.recordingMeta?.durationSec)}</td>
                        <td class="small">${nf(Math.round((x.recordingMeta?.bytes || 0) / 1024))} ko</td>
                        <td><audio controls preload="none" class="rec-player sm" src="${window.appPath(`/api/telephony/calls/${x.id}/recording`)}"></audio></td>
                        <td class="btn-row">
                            <a class="btn sm ghost" title="Télécharger (WAV)" href="${window.appPath(`/api/telephony/calls/${x.id}/recording?download=1`)}">⬇️</a>
                            <button class="btn sm ghost tr-del" title="Supprimer" data-id="${x.id}">🗑️</button>
                        </td>
                    </tr>`).join('')}</tbody></table></div>`
            : '<div class="empty">Aucun enregistrement pour le moment. L\'enregistrement est activé par défaut et se règle dans <a class="link" href="#tel-config">Configuration</a>.</div>'}
        </div>` : ''}
        <div class="drawer-overlay" id="th-overlay" hidden></div>
        <aside class="drawer" id="th-drawer" aria-hidden="true"><div id="th-drawer-body"></div></aside>`;

        const draw = () => {
            const dir = root.querySelector('#th-dir').value, st = root.querySelector('#th-status').value;
            const q = (root.querySelector('#th-q').value || '').toLowerCase();
            const items = calls.filter(x => (!dir || x.direction === dir) && (!st || x.status === st) && (!q || `${x.name} ${x.phone} ${x.summary}`.toLowerCase().includes(q)));
            root.querySelector('#th-count').textContent = `${items.length} appel(s)`;
            root.querySelector('#th-empty').hidden = items.length > 0;
            root.querySelector('#th-tbody').innerHTML = items.map(x => `
                <tr class="th-row" data-id="${x.id}">
                    <td>${fmtDate(x.startedAt)}</td><td>${x.direction === 'entrant' ? '📥' : '📤'}</td>
                    <td><b>${esc(x.name || '—')}</b><div class="muted small mono">${esc(x.phone)}</div></td>
                    <td class="small">${esc(x.interlocutorType || '—')}</td><td>${fmtDur(x.durationSec)}</td>
                    <td>${callBadge(x.status)}</td><td class="small">${esc((x.summary || '').slice(0, 80)) || '—'}</td>
                    <td>${x.cost?.total ? money(x.cost.total) : '—'}</td></tr>`).join('');
            $$('.th-row', root).forEach(r => r.addEventListener('click', () => openCallDetail(root, r.dataset.id)));
        };
        ['#th-dir', '#th-status', '#th-q'].forEach(sel => root.querySelector(sel).addEventListener('input', draw));
        draw();

        // Gestion des enregistrements (sélection groupée + suppression individuelle)
        const updateSel = () => {
            const n = $$('.tr-check:checked', root).length;
            const b = root.querySelector('#tr-del-selected');
            if (b) { b.disabled = !n; b.textContent = `🗑️ Supprimer la sélection (${n})`; }
        };
        root.querySelector('#tr-all')?.addEventListener('change', (e) => {
            $$('.tr-check', root).forEach(ch => { ch.checked = e.target.checked; });
            updateSel();
        });
        $$('.tr-check', root).forEach(ch => ch.addEventListener('change', updateSel));
        root.querySelector('#tr-del-selected')?.addEventListener('click', async () => {
            const ids = $$('.tr-check:checked', root).map(ch => ch.dataset.id);
            if (!ids.length || !confirmBox(`Supprimer définitivement ${ids.length} enregistrement(s) audio ?`)) return;
            await api('POST', '/api/telephony/recordings/delete', { ids });
            toast('Enregistrements supprimés ✅', 'ok');
            renderHistory(root);
        });
        $$('.tr-del', root).forEach(b => b.addEventListener('click', async () => {
            if (!confirmBox('Supprimer cet enregistrement audio ?')) return;
            await api('DELETE', `/api/telephony/calls/${b.dataset.id}/recording`);
            toast('Enregistrement supprimé ✅', 'ok');
            renderHistory(root);
        }));

        const wanted = sessionStorage.getItem('tel-open-call');
        if (wanted) { sessionStorage.removeItem('tel-open-call'); openCallDetail(root, wanted); }
    }

    async function openCallDetail(root, id) {
        const c = await api('GET', `/api/telephony/calls/${id}`);
        if (c.error) { toast(c.error, 'err'); return; }
        const overlay = root.querySelector('#th-overlay'), drawer = root.querySelector('#th-drawer');
        const close = () => { overlay.hidden = true; drawer.classList.remove('open'); drawer.setAttribute('aria-hidden', 'true'); };
        overlay.hidden = false; drawer.classList.add('open'); drawer.setAttribute('aria-hidden', 'false');
        overlay.onclick = close;
        root.querySelector('#th-drawer-body').innerHTML = `
        <div class="cp-header"><span class="cp-title">${c.direction === 'entrant' ? '📥 Appel entrant' : '📤 Appel sortant'} — ${esc(c.name || c.phone)}</span>
            <button class="btn sm ghost" id="th-close">✕</button></div>
        <div class="cp-body drawer-body">
            <div class="cp-section"><div class="cp-label">Numéro · type</div><div class="cp-value mono">${esc(c.phone)} · ${esc(c.interlocutorType || 'inconnu')}</div></div>
            <div class="cp-section"><div class="cp-label">Date · durée · statut</div><div class="cp-value">${fmtDate(c.startedAt)} · ${fmtDur(c.durationSec)} · ${esc((CALL_STATUS[c.status] || [c.status])[0])}</div></div>
            ${c.provider ? `<div class="cp-section"><div class="cp-label">Fournisseur</div><div class="cp-value">${esc(c.provider)}</div></div>` : ''}
            ${c.email || c.emailStatus ? `<div class="cp-section"><div class="cp-label">📧 Adresse e-mail</div><div class="cp-value">${c.email ? `<span class="mono">${esc(c.email)}</span> · ` : ''}${c.emailStatus === 'confirmee' ? '✅ épelée et confirmée par la personne' : c.emailStatus === 'refusee' ? 'non donnée' : '⚠️ NON confirmée : à vérifier avant d\'écrire'}</div></div>` : ''}
            ${c.objective ? `<div class="cp-section"><div class="cp-label">Objectif</div><div class="cp-value">${esc(c.objective)}</div></div>` : ''}
            ${c.summary ? `<div class="cp-section"><div class="cp-label">Résumé intelligent</div><div class="cp-value cp-pre">${esc(c.summary)}</div></div>` : ''}
            ${c.result ? `<div class="cp-section"><div class="cp-label">Résultat</div><div class="cp-value">${esc(RESULT_LABELS[c.result] || c.result)}</div></div>` : ''}
            ${c.nextAction ? `<div class="cp-section"><div class="cp-label">Prochaine action recommandée</div><div class="cp-value">${esc(c.nextAction)}</div></div>` : ''}
            ${(c.facts || []).length ? `<div class="cp-section"><div class="cp-label">Informations recueillies</div><div class="cp-value">${c.facts.map(f => `• ${esc(f)}`).join('<br>')}</div></div>` : ''}
            <div class="cp-section"><div class="cp-label">Coût détaillé (estimé)</div><div class="cp-value">Téléphonie ${money(c.cost?.telephony)} · Écoute ${money(c.cost?.stt)} · Voix ${money(c.cost?.tts)} · IA ${money(c.cost?.llm)} — <b>Total ${money(c.cost?.total)}</b></div></div>
            ${c.recordingFile ? `
            <div class="cp-section"><div class="cp-label">⏺️ Enregistrement audio</div><div class="cp-value">
                <div class="muted small">${fmtDur(c.recordingMeta?.durationSec)} · ${nf(Math.round((c.recordingMeta?.bytes || 0) / 1024))} ko · WAV ${((c.recordingMeta?.sampleRate || 8000) / 1000).toLocaleString('fr-FR')} kHz · ${c.voicemail ? 'message laissé sur le répondeur' : 'les deux interlocuteurs'}</div>
                <audio controls preload="metadata" class="rec-player" src="${window.appPath(`/api/telephony/calls/${c.id}/recording`)}"></audio>
                <div class="btn-row">
                    <a class="btn sm" href="${window.appPath(`/api/telephony/calls/${c.id}/recording?download=1`)}">⬇️ Télécharger (WAV)</a>
                    <button class="btn sm danger" id="th-rec-delete">🗑️ Supprimer l'enregistrement</button>
                </div>
            </div></div>` : ''}
            ${(c.errors || []).length ? `<div class="cp-section"><div class="cp-label">Erreurs techniques</div><div class="cp-value red">${c.errors.map(esc).join('<br>')}</div></div>` : ''}
            <div class="cp-section"><div class="cp-label">Transcription (${(c.transcript || []).length} tours)</div>
                <div class="cp-value transcript">${(c.transcript || []).length ? c.transcript.map(t => `
                    <div class="tr-line ${t.who}"><b>${t.who === 'thomas' ? '🤖 Thomas' : '👤'} :</b> ${esc(t.text)}</div>`).join('')
                : '<span class="muted">Aucune transcription conservée.</span>'}</div></div>
            <div class="btn-row mt">
                <button class="btn danger sm" id="th-delete">🗑️ Supprimer cet appel (données)</button>
            </div>
        </div>`;
        root.querySelector('#th-close').addEventListener('click', close);
        root.querySelector('#th-rec-delete')?.addEventListener('click', async () => {
            if (!confirmBox('Supprimer définitivement cet enregistrement audio ?')) return;
            await api('DELETE', `/api/telephony/calls/${id}/recording`);
            toast('Enregistrement supprimé ✅', 'ok'); close();
            renderHistory(root.querySelector('.tel-root'));
        });
        root.querySelector('#th-delete').addEventListener('click', async () => {
            if (!confirmBox('Supprimer définitivement les données de cet appel ?')) return;
            await api('DELETE', `/api/telephony/calls/${id}`);
            toast('Appel supprimé ✅', 'ok'); close();
            renderHistory(root.querySelector('.tel-root'));
        });
    }

    // ============================================================
    // 8. CONFIGURATION TÉLÉPHONIQUE
    // ============================================================
    async function renderConfig(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const c = await loadConfig(true);
        const prov = c.provider.active || '';
        root.innerHTML = `
        <div class="note">📖 Première installation ? Suivez le <a class="link" href="guide-telephonie.html" target="_blank" rel="noopener">guide de mise en route pas à pas</a> (clés, numéro, webhooks, premier appel).</div>
        <div class="card card-pad">
            <div class="card-head"><h2>🔌 Moteur téléphonique</h2>${c.engine.enabled ? pill('Activé', 'green') : pill('Désactivé', '')}</div>
            <div class="toggle-row"><div><div class="t-name">Téléphonie activée</div><div class="t-desc">Interrupteur général : quand il est coupé, aucun traitement audio ne tourne.</div></div>
                <label class="switch"><input type="checkbox" id="tc-enabled" ${c.engine.enabled ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="toggle-row"><div><div class="t-name">Appels entrants</div><div class="t-desc">Thomas décroche quand on appelle votre numéro.</div></div>
                <label class="switch"><input type="checkbox" id="tc-inbound" ${c.engine.inboundEnabled ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="toggle-row"><div><div class="t-name">Appels sortants</div><div class="t-desc">Thomas peut passer des appels.</div></div>
                <label class="switch"><input type="checkbox" id="tc-outbound" ${c.engine.outboundEnabled ? 'checked' : ''}><span class="slider"></span></label></div>
        </div>

        <div class="card card-pad mt">
            <div class="card-head"><h2>📡 Fournisseur téléphonique</h2><span id="tc-prov-state">${prov ? pill(prov === 'twilio' ? 'Twilio' : 'Telnyx', 'green') : pill('Non configuré', 'red')}</span></div>
            <div class="field"><label>Fournisseur actif</label>
                <select class="input" id="tc-provider">
                    <option value="">— Choisir —</option>
                    <option value="twilio" ${prov === 'twilio' ? 'selected' : ''}>Twilio</option>
                    <option value="telnyx" ${prov === 'telnyx' ? 'selected' : ''}>Telnyx</option>
                </select></div>

            <details class="gs-help"><summary>📖 Comment créer un compte et obtenir un numéro (Twilio ou Telnyx)</summary>
                <ol>
                    <li><b>Twilio</b> : créez un compte sur <a class="link" href="https://www.twilio.com/try-twilio" target="_blank" rel="noopener">twilio.com</a> → console → <i>Phone Numbers → Buy a number</i> (choisissez un numéro français avec capacité voix). Vos identifiants <i>Account SID</i> et <i>Auth Token</i> sont sur la page d'accueil de la console.</li>
                    <li><b>Telnyx</b> : créez un compte sur <a class="link" href="https://telnyx.com" target="_blank" rel="noopener">telnyx.com</a> → <i>Numbers → Search & Buy</i>, puis créez une <i>Call Control Application</i> (profil « Voice API ») et associez-lui votre numéro. La clé API se crée dans <i>Keys & Credentials</i>.</li>
                    <li>Collez l'<b>URL du webhook vocal</b> (affichée sur le tableau de bord) dans la configuration voix de votre numéro chez le fournisseur.</li>
                    <li>Renseignez ci-dessous vos identifiants, votre numéro et cliquez « Vérifier la connexion ».</li>
                </ol>
            </details>

            <div id="tc-twilio" ${prov === 'telnyx' ? 'hidden' : ''}>
                <h3 class="gs-step">Twilio</h3>
                <div class="form-grid">
                    <div class="field"><label>Account SID</label><input class="input" id="tc-tw-sid" value="${esc(c.provider.twilio.accountSid)}" placeholder="ACxxxxxxxx"></div>
                    <div class="field"><label>Auth Token ${c.provider.twilio.hasAuthToken ? `<span class="muted">(actuel : ${esc(c.provider.twilio.authToken)})</span>` : ''}</label><input class="input" id="tc-tw-token" type="password" placeholder="Laisser vide pour ne pas changer" autocomplete="off"></div>
                    <div class="field"><label>Numéro Twilio (format international)</label><input class="input" id="tc-tw-phone" value="${esc(c.provider.twilio.phoneNumber)}" placeholder="+33xxxxxxxxx"></div>
                </div>
            </div>
            <div id="tc-telnyx" ${prov !== 'telnyx' ? 'hidden' : ''}>
                <h3 class="gs-step">Telnyx</h3>
                <div class="form-grid">
                    <div class="field"><label>Clé API v2 ${c.provider.telnyx.hasApiKey ? `<span class="muted">(actuelle : ${esc(c.provider.telnyx.apiKey)})</span>` : ''}</label><input class="input" id="tc-tx-key" type="password" placeholder="Laisser vide pour ne pas changer" autocomplete="off"></div>
                    <div class="field"><label>ID de l'application Call Control</label><input class="input" id="tc-tx-conn" value="${esc(c.provider.telnyx.connectionId)}" placeholder="27xxxxxxxxx"></div>
                    <div class="field"><label>Numéro Telnyx (format international)</label><input class="input" id="tc-tx-phone" value="${esc(c.provider.telnyx.phoneNumber)}" placeholder="+33xxxxxxxxx"></div>
                </div>
            </div>
            <div class="field"><label>URL publique du serveur (HTTPS, vue par le fournisseur)</label>
                <input class="input" id="tc-baseurl" value="${esc(c.publicBaseUrl)}" placeholder="https://votre-domaine.fr">
                <div class="hint">Indispensable pour les vrais appels : webhooks et flux audio. En développement, un tunnel (ex. cloudflared) convient.</div></div>
            <div class="btn-row">
                <button class="btn primary" id="tc-save">💾 Enregistrer</button>
                <button class="btn" id="tc-test">⚡ Vérifier la connexion</button>
            </div>
            <div class="note" id="tc-msg" hidden></div>
        </div>

        <div class="card card-pad mt">
            <h2 class="h2">⏱️ Disponibilité et limites</h2>
            <div class="form-grid">
                <div class="field"><label>Durée max d'un appel (min)</label><input class="input" id="tc-maxdur" type="number" min="1" max="30" value="${c.limits.maxCallDurationMin}"></div>
                <div class="field"><label>Appels simultanés max</label><input class="input" id="tc-maxconc" type="number" min="1" max="10" value="${c.limits.maxConcurrentCalls}"></div>
                <div class="field"><label>Appels max / jour</label><input class="input" id="tc-maxday" type="number" min="1" value="${c.limits.maxCallsPerDay}"></div>
                <div class="field"><label>Plage horaire (heure de Paris)</label>
                    <div class="sleep-row"><label>de <input class="input xs" id="tc-hstart" type="number" min="0" max="23" value="${c.limits.availabilityStart}"> h</label>
                    <label>à <input class="input xs" id="tc-hend" type="number" min="0" max="23" value="${c.limits.availabilityEnd}"> h</label></div></div>
                <div class="field"><label>Jours autorisés</label>
                    <div class="chip-list">${['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'].map((d, i) => `<label class="chip"><input type="checkbox" class="tc-day" value="${i}" ${(c.limits.availabilityDays || []).includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div></div>
            </div>
            <button class="btn primary" id="tc-limits-save">💾 Enregistrer les limites</button>
        </div>

        <div class="card card-pad mt">
            <h2 class="h2">💰 Plafonds budgétaires</h2>
            <div class="form-grid">
                <div class="field"><label>Budget max / appel (€, 0 = aucun)</label><input class="input" id="tc-bcall" type="number" min="0" step="0.01" value="${c.limits.budgetPerCall}"></div>
                <div class="field"><label>Budget max / jour (€, 0 = aucun)</label><input class="input" id="tc-bday" type="number" min="0" step="0.01" value="${c.limits.budgetPerDay}"></div>
                <div class="field"><label>Budget max / mois (€, 0 = aucun)</label><input class="input" id="tc-bmonth" type="number" min="0" step="0.01" value="${c.limits.budgetPerMonth}"></div>
            </div>
            <div class="hint">Plafond atteint : les nouveaux appels sortants sont bloqués et vous recevez une notification Telegram.</div>
            <button class="btn primary mt-sm" id="tc-budget-save">💾 Enregistrer les plafonds</button>
        </div>

        <div class="card card-pad mt">
            <h2 class="h2">🔔 Notifications Telegram (téléphonie)</h2>
            <div class="grid grid-2">
                ${Object.entries({
            inbound_call: 'Appel entrant terminé', outbound_done: 'Appel sortant terminé', missed: 'Appel manqué',
            interested: 'Prospect intéressé', manual_needed: 'Action requise', callback_requested: 'Rappel demandé',
            campaign_started: 'Campagne démarrée', campaign_paused: 'Campagne en pause', campaign_done: 'Campagne terminée',
            campaign_report: 'Rapport de campagne', error: 'Erreur technique', provider_down: 'Fournisseur indisponible',
            budget_warning: 'Budget bientôt atteint', budget_exceeded: 'Budget dépassé', sms_inbound: 'SMS reçu (sans son texte)', voicemail: 'Message vocal sur le répondeur'
        }).map(([k, label]) => `
                <div class="toggle-row flat"><div><div class="t-name">${label}</div></div>
                    <label class="switch"><input type="checkbox" class="tc-notif" data-k="${k}" ${c.notifications[k] ? 'checked' : ''}><span class="slider"></span></label></div>`).join('')}
            </div>
            <button class="btn primary mt" id="tc-notif-save">💾 Enregistrer les notifications</button>
        </div>

        <div class="card card-pad mt">
            <div class="card-head"><h2>⏺️ Enregistrements et transcriptions</h2><span id="tc-rec-stats" class="muted small"></span></div>
            <div class="toggle-row"><div><div class="t-name">Conservation des transcriptions</div><div class="t-desc">Texte des échanges, consultable dans l'historique des appels.</div></div>
                <label class="switch"><input type="checkbox" id="tc-transcripts" ${c.recording.transcriptsKept ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="toggle-row"><div><div class="t-name">Enregistrement audio des appels</div><div class="t-desc">Activé par défaut : tous les appels sont enregistrés (les deux interlocuteurs, mixés en WAV). Désactivable ici à tout moment, et réglable individuellement par campagne.</div></div>
                <label class="switch"><input type="checkbox" id="tc-recording" ${c.recording.enabled ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="toggle-row"><div><div class="t-name">Annoncer l'enregistrement à l'interlocuteur</div><div class="t-desc">Désactivée par défaut : l'interlocuteur n'est pas informé. Si vous l'activez, Thomas déclare l'enregistrement en début d'appel (recommandé pour la conformité RGPD/CNIL).</div></div>
                <label class="switch"><input type="checkbox" id="tc-inform" ${c.recording.informCaller ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="toggle-row"><div><div class="t-name">Enregistrer aussi les tests navigateur</div><div class="t-desc">Pour évaluer la voix et le raisonnement de Thomas en réécoutant vos propres tests vocaux.</div></div>
                <label class="switch"><input type="checkbox" id="tc-rectests" ${c.recording.browserTests ? 'checked' : ''}><span class="slider"></span></label></div>
            <div class="form-grid">
                <div class="field"><label class="lbl">Durée de conservation (jours, 0 = illimitée)</label><input class="input" id="tc-retention" type="number" min="0" max="365" value="${c.recording.retentionDays}"><div class="hint">Suppression automatique au-delà, vérifiée chaque jour.</div></div>
                <div class="field"><label class="lbl">Durée maximale enregistrée (min/appel)</label><input class="input" id="tc-recmax" type="number" min="1" max="60" value="${c.recording.maxMinutes || 15}"></div>
            </div>
            <div class="btn-row">
                <button class="btn primary" id="tc-rec-save">💾 Enregistrer</button>
                <a class="btn ghost" href="#tel-history">🎧 Gérer les enregistrements</a>
            </div>
        </div>`;

        const msg = root.querySelector('#tc-msg');
        const say = (text, ok = true) => { msg.hidden = false; msg.className = `note ${ok ? 'ok' : 'warn'}`; msg.textContent = text; };
        const saveEngine = async (patch) => { const r = await api('POST', '/api/telephony/engine/toggle', patch); configCache = null; return r; };
        root.querySelector('#tc-enabled').addEventListener('change', e => saveEngine({ enabled: e.target.checked }).then(() => toast(`Téléphonie ${e.target.checked ? 'activée' : 'désactivée'}.`, 'ok')).catch(err => { toast(err.message, 'err'); e.target.checked = !e.target.checked; }));
        root.querySelector('#tc-inbound').addEventListener('change', e => saveEngine({ inboundEnabled: e.target.checked }).then(() => toast('Enregistré ✅', 'ok')).catch(err => { toast(err.message, 'err'); e.target.checked = !e.target.checked; }));
        root.querySelector('#tc-outbound').addEventListener('change', e => saveEngine({ outboundEnabled: e.target.checked }).then(() => toast('Enregistré ✅', 'ok')).catch(err => { toast(err.message, 'err'); e.target.checked = !e.target.checked; }));

        root.querySelector('#tc-provider').addEventListener('change', (e) => {
            root.querySelector('#tc-twilio').hidden = e.target.value === 'telnyx';
            root.querySelector('#tc-telnyx').hidden = e.target.value !== 'telnyx';
        });
        root.querySelector('#tc-save').addEventListener('click', async () => {
            try {
                const provider = root.querySelector('#tc-provider').value;
                await api('POST', '/api/telephony/config', {
                    provider: {
                        active: provider,
                        twilio: { accountSid: root.querySelector('#tc-tw-sid').value.trim(), authToken: root.querySelector('#tc-tw-token').value, phoneNumber: root.querySelector('#tc-tw-phone').value.trim() },
                        telnyx: { apiKey: root.querySelector('#tc-tx-key').value, connectionId: root.querySelector('#tc-tx-conn').value.trim(), phoneNumber: root.querySelector('#tc-tx-phone').value.trim() }
                    },
                    publicBaseUrl: root.querySelector('#tc-baseurl').value.trim()
                });
                configCache = null;
                say('Configuration enregistrée ✅'); toast('Configuration enregistrée ✅', 'ok');
            } catch (e) { say(e.message, false); }
        });
        root.querySelector('#tc-test').addEventListener('click', async () => {
            msg.hidden = false; msg.className = 'note'; msg.textContent = 'Vérification…';
            try {
                const r = await api('POST', '/api/telephony/provider/test', {});
                if (r.error) say(`❌ ${r.error}`, false);
                else say(`✅ Connexion réussie : ${r.detail}`);
            } catch (e) { say(`❌ ${e.message}`, false); }
        });
        root.querySelector('#tc-limits-save').addEventListener('click', async () => {
            await api('POST', '/api/telephony/config', {
                limits: {
                    maxCallDurationMin: +root.querySelector('#tc-maxdur').value, maxConcurrentCalls: +root.querySelector('#tc-maxconc').value,
                    maxCallsPerDay: +root.querySelector('#tc-maxday').value,
                    availabilityStart: +root.querySelector('#tc-hstart').value, availabilityEnd: +root.querySelector('#tc-hend').value,
                    availabilityDays: $$('.tc-day:checked', root).map(x => +x.value)
                }
            });
            configCache = null; toast('Limites enregistrées ✅', 'ok');
        });
        root.querySelector('#tc-budget-save').addEventListener('click', async () => {
            await api('POST', '/api/telephony/config', {
                limits: { budgetPerCall: +root.querySelector('#tc-bcall').value, budgetPerDay: +root.querySelector('#tc-bday').value, budgetPerMonth: +root.querySelector('#tc-bmonth').value }
            });
            configCache = null; toast('Plafonds enregistrés ✅', 'ok');
        });
        root.querySelector('#tc-notif-save').addEventListener('click', async () => {
            const notifications = {};
            $$('.tc-notif', root).forEach(x => { notifications[x.dataset.k] = x.checked; });
            await api('POST', '/api/telephony/config', { notifications });
            configCache = null; toast('Notifications enregistrées ✅', 'ok');
        });
        root.querySelector('#tc-rec-save').addEventListener('click', async () => {
            await api('POST', '/api/telephony/config', {
                recording: {
                    transcriptsKept: root.querySelector('#tc-transcripts').checked,
                    enabled: root.querySelector('#tc-recording').checked,
                    informCaller: root.querySelector('#tc-inform').checked,
                    browserTests: root.querySelector('#tc-rectests').checked,
                    retentionDays: +root.querySelector('#tc-retention').value,
                    maxMinutes: +root.querySelector('#tc-recmax').value
                }
            });
            configCache = null; toast('Enregistré ✅', 'ok');
        });
        // Espace disque des enregistrements
        try {
            const r = await api('GET', '/api/telephony/recordings');
            const el = root.querySelector('#tc-rec-stats');
            if (el) el.textContent = `${r.stats.count} enregistrement(s) · ${(r.stats.bytes / 1048576).toFixed(2)} Mo`;
        } catch { /* statistiques indisponibles */ }
    }

    // ============================================================
    // 9. CONFIGURATION VOCALE ET IA
    // ============================================================
    async function renderVoice(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const c = await loadConfig(true);
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head"><h2>🎙️ Voix de Thomas (Inworld)</h2><span id="tv-state">${c.voice.hasInworldKey ? pill('Clé enregistrée', 'green') : pill('Non configuré', 'red')}</span></div>
            <details class="gs-help"><summary>📖 Comment obtenir une clé Inworld</summary>
                <ol><li>Créez un compte sur <a class="link" href="https://platform.inworld.ai" target="_blank" rel="noopener">platform.inworld.ai</a>.</li>
                <li>Dans <i>Integrations → API Keys</i>, créez une clé (Base64) et collez-la ci-dessous.</li>
                <li>Le plan « On-Demand » suffit pour démarrer : TTS-2 Flash ≈ 15 $ / million de caractères (~1,5 cent / minute de parole).</li></ol>
            </details>
            <div class="form-grid">
                <div class="field"><label>Clé API Inworld ${c.voice.hasInworldKey ? `<span class="muted">(actuelle : ${esc(c.voice.inworldApiKey)})</span>` : ''}</label>
                    <input class="input" id="tv-key" type="password" placeholder="Laisser vide pour ne pas changer" autocomplete="off"></div>
                <div class="field"><label>Modèle vocal</label>
                    <select class="input" id="tv-model">
                        <option value="inworld-tts-2-flash" ${c.voice.model === 'inworld-tts-2-flash' ? 'selected' : ''}>TTS-2 Flash (rapide, recommandé)</option>
                        <option value="inworld-tts-2" ${c.voice.model === 'inworld-tts-2' ? 'selected' : ''}>TTS-2 (qualité maximale)</option>
                    </select></div>
                <div class="field"><label>Vitesse de parole : <b id="tv-speed-val">${c.voice.speakingRate || 1}</b></label>
                    <input id="tv-speed" type="range" min="0.7" max="1.3" step="0.05" value="${c.voice.speakingRate || 1}"></div>
                <div class="field"><label>Langue</label><select class="input" id="tv-lang"><option value="fr-FR" selected>Français (France)</option></select></div>
            </div>
            <div class="btn-row">
                <button class="btn primary" id="tv-save">💾 Enregistrer</button>
                <button class="btn" id="tv-test">⚡ Tester la connexion</button>
                <button class="btn" id="tv-voices">🎤 Charger les voix disponibles</button>
            </div>
            <div class="note" id="tv-msg" hidden></div>
            <div id="tv-voices-zone" class="mt"></div>
        </div>

        <div class="card card-pad mt">
            <h2 class="h2">🧪 Échantillon vocal</h2>
            <div class="field"><label>Texte personnalisé</label>
                <textarea class="input" id="tv-sample-text" rows="2">Bonjour, je suis Thomas, l'assistant vocal d'Mini Lead Center. Comment puis-je vous aider aujourd'hui ?</textarea></div>
            <div class="btn-row"><button class="btn primary" id="tv-sample">🔊 Écouter avec la voix sélectionnée</button><span class="muted" id="tv-sample-info"></span></div>
            <div class="hint">Chaque échantillon consomme quelques caractères Inworld (suivis dans « Coûts &amp; conso »).</div>
        </div>

        <div class="card card-pad mt">
            <div class="card-head"><h2>👂 Reconnaissance vocale (écoute)</h2>${(c.stt.provider || 'inworld') === 'inworld'
                ? (c.stt.hasInworldSttKey ? pill('Inworld STT-1 · actif', 'green') : pill('Inworld STT-1 · clé manquante', 'red'))
                : (c.stt.hasDeepgramKey ? pill('Deepgram Nova-3 · actif', 'green') : pill('Deepgram · clé manquante', 'red'))}</div>
            <div class="field"><label>Fournisseur d'écoute</label>
                <select class="input" id="td-provider">
                    <option value="inworld" ${(c.stt.provider || 'inworld') === 'inworld' ? 'selected' : ''}>Inworld STT-1 (recommandé — même clé que la voix)</option>
                    <option value="deepgram" ${c.stt.provider === 'deepgram' ? 'selected' : ''}>Deepgram Nova-3 (alternatif)</option>
                </select></div>
            <div class="hint">Un seul fournisseur actif à la fois. Le fournisseur non sélectionné n'est jamais appelé — il reste simplement configuré pour une réactivation en un clic.</div>

            <div id="td-zone-inworld" ${(c.stt.provider || 'inworld') === 'inworld' ? '' : 'hidden'}>
                <details class="gs-help"><summary>📖 Comment connecter Inworld pour l'écoute</summary>
                    <ol><li>Dans <a class="link" href="https://platform.inworld.ai" target="_blank" rel="noopener">Inworld Portal</a> → <i>Manage → API Keys</i>, créez une clé de type <b>Standard</b>.</li>
                    <li><b>La même clé sert à la voix et à l'écoute</b> : si la clé de la voix (ci-dessus) est déjà enregistrée, laissez le champ ci-dessous vide.</li>
                    <li>Le modèle STT-1 reconnaît le français en temps réel, 0,15 $ / heure (~0,0025 $ / minute).</li></ol>
                </details>
                <div class="form-grid">
                    <div class="field"><label>Clé API Inworld dédiée à l'écoute <span class="muted">(optionnel — vide = même clé que la voix${c.stt.inworldApiKey ? ` · actuelle : ${esc(c.stt.inworldApiKey)}` : ''})</span></label>
                        <input class="input" id="td-iw-key" type="password" placeholder="Laisser vide pour réutiliser la clé de la voix" autocomplete="off"></div>
                    <div class="field"><label>Modèle</label>
                        <input class="input" id="td-iw-model" value="${esc(c.stt.inworldModel || 'inworld/inworld-stt-1')}"></div>
                    <div class="field"><label>Langue</label><select class="input" id="td-iw-lang"><option value="fr" ${(c.stt.language || 'fr') === 'fr' ? 'selected' : ''}>Français</option></select></div>
                </div>
            </div>

            <div id="td-zone-deepgram" ${c.stt.provider === 'deepgram' ? '' : 'hidden'}>
                <div class="note ${c.stt.provider === 'deepgram' ? 'ok' : 'warn'}">${c.stt.provider === 'deepgram'
                    ? 'Deepgram est le fournisseur d\'écoute actif.'
                    : '⏸️ Deepgram est actuellement désactivé (alternatif). Son intégration reste complète : sélectionnez-le ci-dessus pour le réactiver. Aucun appel n\'est fait vers Deepgram tant qu\'il n\'est pas sélectionné.'}</div>
                <details class="gs-help"><summary>📖 Comment obtenir une clé Deepgram</summary>
                    <ol><li>Créez un compte sur <a class="link" href="https://console.deepgram.com" target="_blank" rel="noopener">console.deepgram.com</a> (200 $ de crédit offerts au départ).</li>
                    <li>Dans <i>API Keys</i>, créez une clé et collez-la ci-dessous.</li>
                    <li>Le modèle Nova-3 reconnaît le français en temps réel, ~0,0043 $ / minute.</li></ol>
                </details>
                <div class="form-grid">
                    <div class="field"><label>Clé API Deepgram ${c.stt.hasDeepgramKey ? `<span class="muted">(actuelle : ${esc(c.stt.deepgramApiKey)})</span>` : ''}</label>
                        <input class="input" id="td-key" type="password" placeholder="Laisser vide pour ne pas changer" autocomplete="off"></div>
                    <div class="field"><label>Modèle</label>
                        <select class="input" id="td-model"><option value="nova-3" ${c.stt.model === 'nova-3' ? 'selected' : ''}>Nova-3 (recommandé)</option><option value="nova-2" ${c.stt.model === 'nova-2' ? 'selected' : ''}>Nova-2</option></select></div>
                    <div class="field"><label>Langue</label><select class="input" id="td-lang"><option value="fr" selected>Français</option><option value="multi" ${c.stt.language === 'multi' ? 'selected' : ''}>Multilingue</option></select></div>
                </div>
            </div>
            <div class="btn-row"><button class="btn primary" id="td-save">💾 Enregistrer</button><button class="btn" id="td-test">⚡ Tester la connexion</button></div>
        </div>

        <div class="card card-pad mt">
            <h2 class="h2">🧠 Cerveau pendant les appels</h2>
            <p class="muted">Par défaut, Thomas utilise le même modèle que sur WhatsApp (réglages avancés). Vous pouvez choisir un modèle plus rapide pour la voix.</p>
            <div class="form-grid">
                <div class="field"><label>Modèle vocal (vide = même que Thomas)</label>
                    <input class="input" id="tl-model" list="tel-model-list" value="${esc(c.llm.model || '')}" placeholder="ex. gpt-4o-mini">
                    <datalist id="tel-model-list"><option value=""></option><option value="gpt-4o-mini"></option><option value="gpt-4o"></option><option value="gpt-4.1-mini"></option><option value="gpt-4.1"></option></datalist></div>
                <div class="field"><label>Longueur max des répliques (jetons)</label><input class="input" id="tl-maxtokens" type="number" min="80" max="1000" value="${c.llm.maxTokens || 260}"></div>
            </div>
            <button class="btn primary" id="tl-save">💾 Enregistrer</button>
        </div>`;

        const msg = root.querySelector('#tv-msg');
        const say = (t, ok = true) => { msg.hidden = false; msg.className = `note ${ok ? 'ok' : 'warn'}`; msg.textContent = t; };
        root.querySelector('#tv-speed').addEventListener('input', e => { root.querySelector('#tv-speed-val').textContent = e.target.value; });
        root.querySelector('#tv-save').addEventListener('click', async () => {
            try {
                await api('POST', '/api/telephony/config', {
                    voice: { inworldApiKey: root.querySelector('#tv-key').value, model: root.querySelector('#tv-model').value, speakingRate: +root.querySelector('#tv-speed').value, language: 'fr-FR' }
                });
                configCache = null; say('Configuration vocale enregistrée ✅');
            } catch (e) { say(e.message, false); }
        });
        root.querySelector('#tv-test').addEventListener('click', async () => {
            say('Test en cours…', true);
            try { const r = await api('POST', '/api/telephony/voice/test'); r.error ? say(`❌ ${r.error}`, false) : say(`✅ Connexion réussie : ${r.detail}`); }
            catch (e) { say(`❌ ${e.message}`, false); }
        });
        root.querySelector('#tv-voices').addEventListener('click', async () => {
            const zone = root.querySelector('#tv-voices-zone');
            zone.innerHTML = '<div class="muted">Chargement des voix…</div>';
            try {
                const r = await api('GET', '/api/telephony/voices');
                if (r.error) { zone.innerHTML = `<div class="note warn">${esc(r.error)}</div>`; return; }
                const males = r.voices.filter(v => v.gender === 'male');
                const others = r.voices.filter(v => v.gender !== 'male');
                const row = (v) => `
                    <div class="voice-item ${configCache?.voice?.voiceId === v.voiceId ? 'active' : ''}" data-id="${esc(v.voiceId)}">
                        <div class="grow"><b>${esc(v.name)}</b> <span class="muted small">${v.gender === 'male' ? 'homme' : v.gender === 'female' ? 'femme' : ''}</span>
                        <div class="muted small">${esc(v.description || (v.languages || []).slice(0, 4).join(', '))}</div></div>
                        <button class="btn sm ghost tv-listen" data-id="${esc(v.voiceId)}">🔊</button>
                        <button class="btn sm ${configCache?.voice?.voiceId === v.voiceId ? 'primary' : ''} tv-pick" data-id="${esc(v.voiceId)}">${configCache?.voice?.voiceId === v.voiceId ? '✓ Voix de Thomas' : 'Choisir'}</button>
                    </div>`;
                zone.innerHTML = `
                    <h3 class="gs-step">Voix masculines françaises (${males.length})</h3>
                    ${males.length ? males.map(row).join('') : '<div class="muted small">Aucune voix masculine française remontée par l\'API — toutes les voix sont listées ci-dessous.</div>'}
                    <details class="mt-sm"><summary class="link">Toutes les voix (${others.length})</summary>${others.map(row).join('')}</details>`;
                $$('.tv-pick', zone).forEach(b => b.addEventListener('click', async () => {
                    await api('POST', '/api/telephony/config', { voice: { voiceId: b.dataset.id } });
                    configCache = null;
                    toast(`Voix de Thomas : ${b.dataset.id} ✅`, 'ok');
                    renderVoice(root.closest('.tel-root'));
                }));
                $$('.tv-listen', zone).forEach(b => b.addEventListener('click', async (e) => {
                    e.stopPropagation();
                    b.disabled = true;
                    try {
                        const r = await api('POST', '/api/telephony/voice/sample', { text: root.querySelector('#tv-sample-text')?.value || 'Bonjour, je suis Thomas.', voiceId: b.dataset.id });
                        if (r.error) { toast(r.error, 'err'); return; }
                        new Audio(`data:audio/mp3;base64,${r.audioBase64}`).play();
                    } catch (err) { toast(err.message, 'err'); } finally { b.disabled = false; }
                }));
            } catch (e) { zone.innerHTML = `<div class="note warn">${esc(e.message)}</div>`; }
        });
        root.querySelector('#tv-sample').addEventListener('click', async () => {
            const info = root.querySelector('#tv-sample-info');
            if (!configCache?.voice?.voiceId) { toast('Choisissez d\'abord une voix (bouton « Charger les voix »).', 'err'); return; }
            info.textContent = 'Génération…';
            try {
                const r = await api('POST', '/api/telephony/voice/sample', { text: root.querySelector('#tv-sample-text').value, voiceId: configCache.voice.voiceId, speakingRate: +root.querySelector('#tv-speed').value });
                if (r.error) { info.textContent = `❌ ${r.error}`; return; }
                info.textContent = `${r.chars} caractères synthétisés`;
                new Audio(`data:audio/mp3;base64,${r.audioBase64}`).play();
            } catch (e) { info.textContent = `❌ ${e.message}`; }
        });
        root.querySelector('#td-provider').addEventListener('change', (e) => {
            const p = e.target.value;
            root.querySelector('#td-zone-inworld').hidden = p !== 'inworld';
            root.querySelector('#td-zone-deepgram').hidden = p !== 'deepgram';
        });
        root.querySelector('#td-save').addEventListener('click', async () => {
            const provider = root.querySelector('#td-provider').value;
            const stt = { provider };
            if (provider === 'inworld') {
                stt.inworldApiKey = root.querySelector('#td-iw-key').value;
                stt.inworldModel = root.querySelector('#td-iw-model').value.trim() || 'inworld/inworld-stt-1';
                stt.language = root.querySelector('#td-iw-lang').value;
            } else {
                stt.deepgramApiKey = root.querySelector('#td-key').value;
                stt.model = root.querySelector('#td-model').value;
                stt.language = root.querySelector('#td-lang').value;
            }
            await api('POST', '/api/telephony/config', { stt });
            configCache = null;
            toast(provider === 'inworld' ? 'Écoute Inworld STT-1 enregistrée ✅' : 'Écoute Deepgram enregistrée ✅', 'ok');
            renderVoice(root.closest('.tel-root'));
        });
        root.querySelector('#td-test').addEventListener('click', async () => {
            try { const r = await api('POST', '/api/telephony/stt/test'); toast(r.error ? `❌ ${r.error}` : `✅ ${r.detail}`, r.error ? 'err' : 'ok'); }
            catch (e) { toast(`❌ ${e.message}`, 'err'); }
        });
        root.querySelector('#tl-save').addEventListener('click', async () => {
            await api('POST', '/api/telephony/config', { llm: { model: root.querySelector('#tl-model').value.trim(), maxTokens: +root.querySelector('#tl-maxtokens').value } });
            configCache = null; toast('Cerveau vocal enregistré ✅', 'ok');
        });
    }

    // ============================================================
    // 10. TEST VOCAL (navigateur — sans fournisseur téléphonique)
    // ============================================================
    // Chaîne : micro → PCM 16 kHz → socket.io → STT actif (Inworld STT-1 par défaut, Deepgram en alternatif) → Thomas → Inworld → haut-parleurs.
    const testState = {
        socket: null, bound: false, sessionId: null, callId: null, running: false,
        audioCtx: null, playTime: 0, sources: [], micStream: null, micNode: null, micGain: null,
        lastFinalAt: 0, firstAudioAfterFinal: false, root: null
    };

    function floatToInt16(f32) {
        const out = new Int16Array(f32.length);
        for (let i = 0; i < f32.length; i++) {
            const s = Math.max(-1, Math.min(1, f32[i]));
            out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
        }
        return out;
    }
    function downsampleTo16k(f32, srcRate) {
        if (srcRate === 16000) return f32;
        const ratio = srcRate / 16000;
        const out = new Float32Array(Math.floor(f32.length / ratio));
        for (let i = 0; i < out.length; i++) out[i] = f32[Math.floor(i * ratio)];
        return out;
    }

    function testStatus(msg, kind = '') {
        const el = testState.root?.querySelector('#tt-status');
        if (el) el.innerHTML = msg ? `<span class="pill ${kind}"><span class="pdot"></span>${esc(msg)}</span>` : '';
    }
    function testLatency(ms) {
        const el = testState.root?.querySelector('#tt-latency');
        if (el && ms != null) el.textContent = `Latence (fin de phrase → voix de Thomas) : ${nf(Math.round(ms))} ms`;
    }
    function testAppendLine(who, text) {
        const box = testState.root?.querySelector('#tt-transcript');
        if (!box) return;
        const live = box.querySelector('.tr-live'); if (live) live.remove();
        box.insertAdjacentHTML('beforeend', `<div class="tr-line ${who}"><b>${who === 'thomas' ? '🤖 Thomas' : '🎙️ Vous'}</b><span>${esc(text)}</span></div>`);
        box.scrollTop = box.scrollHeight;
    }
    function testLiveLine(text) {
        const box = testState.root?.querySelector('#tt-transcript');
        if (!box) return;
        let live = box.querySelector('.tr-live');
        if (!live) {
            box.insertAdjacentHTML('beforeend', '<div class="tr-line person tr-live"><b>🎙️ Vous</b><span class="muted"></span></div>');
            live = box.querySelector('.tr-live');
        }
        live.querySelector('span').textContent = text;
        box.scrollTop = box.scrollHeight;
    }

    function playTestAudio(arrayBuf) {
        const ctx = testState.audioCtx;
        if (!ctx || !testState.running) return;
        // Latence : premier audio après la fin de phrase de l'utilisateur
        if (testState.firstAudioAfterFinal && testState.lastFinalAt) {
            testLatency(Date.now() - testState.lastFinalAt);
            testState.firstAudioAfterFinal = false;
        }
        const pcm = new Int16Array(arrayBuf);
        const f32 = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) f32[i] = pcm[i] / 0x8000;
        const buf = ctx.createBuffer(1, f32.length, 16000); // resamplé automatiquement vers le taux du contexte
        buf.getChannelData(0).set(f32);
        const src = ctx.createBufferSource();
        src.buffer = buf; src.connect(ctx.destination);
        testState.playTime = Math.max(ctx.currentTime + 0.02, testState.playTime);
        src.start(testState.playTime);
        testState.playTime += buf.duration;
        testState.sources.push(src);
        src.onended = () => { testState.sources = testState.sources.filter(s => s !== src); };
        const st = testState.root?.querySelector('#tt-speaking'); if (st) st.style.display = '';
    }
    function stopTestPlayback() {
        for (const s of testState.sources) { try { s.stop(); } catch (e) { /* déjà stoppé */ } }
        testState.sources = [];
        if (testState.audioCtx) testState.playTime = testState.audioCtx.currentTime;
        const st = testState.root?.querySelector('#tt-speaking'); if (st) st.style.display = 'none';
    }

    function bindTestSocket() {
        if (testState.bound) return;
        testState.bound = true;
        const s = testState.socket;
        s.on('tel:test:audio', (data) => {
            const buf = data instanceof ArrayBuffer ? data : (data?.buffer || data);
            if (buf) playTestAudio(buf);
        });
        s.on('tel:test:interrupt', () => stopTestPlayback());
        s.on('tel:test:live', (d) => { if (d?.text) testLiveLine(d.text); });
        s.on('tel:test:transcript', (d) => {
            if (!d?.text) return;
            if (d.who === 'person') { testState.lastFinalAt = Date.now(); testState.firstAudioAfterFinal = true; }
            testAppendLine(d.who === 'thomas' ? 'thomas' : 'person', d.text);
        });
        s.on('tel:test:end', async (d) => {
            toast(`Test terminé (${d?.reason || 'fin'}).`, 'ok');
            await finishTestUI();
        });
        s.on('tel:test:error', (d) => { toast(`❌ ${d?.message || d || 'Erreur test vocal'}`, 'err'); });
    }

    async function startBrowserTest(root) {
        if (testState.running) return;
        testState.root = root;
        const cfgC = await loadConfig(true);
        const sttOk = (cfgC.stt?.provider || 'inworld') === 'deepgram' ? cfgC.stt?.hasDeepgramKey : cfgC.stt?.hasInworldSttKey;
        if (!sttOk) { toast(`Configurez d'abord la clé ${cfgC.stt?.provider === 'deepgram' ? 'Deepgram' : 'Inworld'} (page Voix).`, 'err'); return; }
        if (!cfgC.voice?.hasInworldKey) { toast('Configurez d\'abord la clé Inworld (page Voix).', 'err'); return; }
        testStatus('Demande du micro…', 'amber');
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
        } catch (e) {
            testStatus('Micro refusé ou indisponible', 'red');
            toast('Autorisez le micro dans le navigateur pour lancer le test.', 'err');
            return;
        }
        testState.micStream = stream;
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        testState.audioCtx = ctx;
        testState.playTime = ctx.currentTime;

        if (!testState.socket) testState.socket = io({ path: window.appPath ? window.appPath('/socket.io') : '/socket.io' });
        bindTestSocket();

        testStatus('Connexion à Thomas…', 'amber');
        const opts = {
            simulateProfile: root.querySelector('#tt-profile')?.value || '',
            objective: root.querySelector('#tt-objective')?.value.trim() || '',
            instructions: root.querySelector('#tt-instructions')?.value.trim() || ''
        };
        testState.socket.emit('tel:test:start', opts, (ack) => {
            if (ack?.error) { testStatus(ack.error, 'red'); toast(ack.error, 'err'); stopBrowserTest(true); return; }
            testState.sessionId = ack.sessionId; testState.callId = ack.callId; testState.running = true;
            testStatus('En conversation avec Thomas', 'green');
            root.querySelector('#tt-start').style.display = 'none';
            root.querySelector('#tt-stop').style.display = '';
            root.querySelector('#tt-transcript').innerHTML = '';
            testLatency(null);
            const lat = root.querySelector('#tt-latency'); if (lat) lat.textContent = '';
            // Capture micro → PCM Int16 16 kHz
            const src = ctx.createMediaStreamSource(stream);
            const proc = ctx.createScriptProcessor(4096, 1, 1);
            const mute = ctx.createGain(); mute.gain.value = 0;
            src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
            testState.micNode = proc; testState.micGain = mute;
            proc.onaudioprocess = (ev) => {
                if (!testState.running) return;
                const f32 = downsampleTo16k(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
                testState.socket.emit('tel:test:audio', floatToInt16(f32).buffer);
            };
        });
    }

    async function finishTestUI() {
        const root = testState.root;
        testState.running = false;
        stopTestPlayback();
        if (testState.micNode) { try { testState.micNode.disconnect(); } catch (e) { /* ok */ } testState.micNode = null; }
        if (testState.micGain) { try { testState.micGain.disconnect(); } catch (e) { /* ok */ } testState.micGain = null; }
        if (testState.micStream) { testState.micStream.getTracks().forEach(t => t.stop()); testState.micStream = null; }
        if (root) {
            const b1 = root.querySelector('#tt-start'), b2 = root.querySelector('#tt-stop');
            if (b1) b1.style.display = ''; if (b2) b2.style.display = 'none';
        }
        testStatus('Test terminé', '');
        // Durée + coût réels de la session (journalisés comme un appel « test_navigateur »)
        if (testState.callId) {
            try {
                const call = await api('GET', `/api/telephony/calls/${testState.callId}`);
                const info = testState.root?.querySelector('#tt-result');
                if (info && call && !call.error) {
                    info.innerHTML = `Durée : <b>${fmtDur(call.durationSec)}</b> · Coût de la session : <b>${money(call.cost?.total)}</b>${call.cost?.estimated ? ' <span class="muted small">(estimation)</span>' : ''} · <a href="#tel-history" class="link">Voir dans l'historique</a>`;
                }
            } catch (e) { /* historique non disponible */ }
        }
        testState.sessionId = null; testState.callId = null;
    }

    function stopBrowserTest(silent = false) {
        if (testState.socket && testState.sessionId) {
            testState.socket.emit('tel:test:stop', () => { /* ack */ });
        }
        if (silent) { // échec avant démarrage : nettoyage local immédiat
            testState.running = false;
            if (testState.micNode) { try { testState.micNode.disconnect(); } catch (e) { /* ok */ } testState.micNode = null; }
            if (testState.micStream) { testState.micStream.getTracks().forEach(t => t.stop()); testState.micStream = null; }
        }
        // sinon finishTestUI sera appelé par l'événement tel:test:end
    }

    async function renderTest(root) {
        testState.root = root;
        const cfgC = await loadConfig();
        const useDg = cfgC.stt?.provider === 'deepgram';
        const sttOk = useDg ? cfgC.stt?.hasDeepgramKey : cfgC.stt?.hasInworldSttKey;
        const sttName = useDg ? 'Deepgram' : 'Inworld (écoute)';
        const ready = sttOk && cfgC.voice?.hasInworldKey;
        root.innerHTML = `
        <div class="h2">🎧 Test vocal en direct</div>
        <div class="sub">Parlez à Thomas depuis le navigateur : même voix, même cerveau, même mémoire qu'au téléphone. Aucun fournisseur téléphonique requis — seules les clés Inworld (voix${useDg ? '' : ' et écoute'})${useDg ? ' et Deepgram (écoute)' : ''} sont nécessaires.</div>
        ${ready ? '' : `
        <div class="note warn">⚠️ ${!sttOk ? sttName : ''}${!sttOk && !cfgC.voice?.hasInworldKey ? ' et ' : ''}${!cfgC.voice?.hasInworldKey ? 'Inworld (voix)' : ''} non configuré(s). Renseignez les clés dans <a href="#tel-voice" class="link">Voix & écoute</a> avant de lancer un test.</div>`}
        <div class="card card-pad mt">
            <div class="form-grid">
                <div class="field"><label class="lbl">Profil simulé</label>
                    <select class="input" id="tt-profile">
                        <option value="">Aucun (conversation libre)</option>
                        <option value="prospect">Nouveau lead</option>
                        <option value="client">Client (suivi commande)</option>
                        <option value="prestataire">Lead qualifié</option>
                    </select>
                    <div class="hint">La personne au micro joue ce rôle — idéal pour tester une campagne sans appeler les contacts.</div>
                </div>
                <div class="field"><label class="lbl">Objectif de l'appel (optionnel)</label>
                    <input class="input" id="tt-objective" placeholder="Ex : présenter Mini Lead Center et qualifier le prospect">
                </div>
                <div class="field" style="grid-column:1/-1"><label class="lbl">Instructions particulières (optionnel)</label>
                    <input class="input" id="tt-instructions" placeholder="Ex : le prospect est pressé et sceptique sur le prix">
                </div>
            </div>
            <div class="btn-row">
                <button class="btn primary" id="tt-start" ${ready ? '' : 'disabled'}>🎙️ Démarrer le test</button>
                <button class="btn danger" id="tt-stop" style="display:none">⏹️ Terminer</button>
                <span id="tt-status"></span>
                <span class="pill green" id="tt-speaking" style="display:none"><span class="pdot"></span>Thomas parle…</span>
            </div>
            <div class="muted small" id="tt-latency"></div>
            <div class="hint">Le test utilise votre micro et vos haut-parleurs. Vous pouvez couper Thomas en parlant par-dessus lui, comme au téléphone.</div>
            ${cfgC.recording?.enabled && cfgC.recording?.browserTests ? '<div class="note info">⏺️ Les tests navigateur sont actuellement <b>enregistrés</b> (réglage dans Configuration) : vous pourrez réécouter cette session dans l\'historique.</div>' : ''}
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Transcription</h2></div>
            <div class="transcript" id="tt-transcript"><div class="empty">La conversation s'affichera ici en direct.</div></div>
            <div class="muted small mt" id="tt-result"></div>
        </div>`;
        root.querySelector('#tt-start').addEventListener('click', () => startBrowserTest(root));
        root.querySelector('#tt-stop').addEventListener('click', () => stopBrowserTest());
    }

    // ============================================================
    // 11. COÛTS
    // ============================================================
    function bars30(series, fmtVal) {
        const max = Math.max(0.0001, ...series.map(s => s.amount ?? s.value ?? 0));
        const cols = series.map((s, i) => {
            const v = s.amount ?? s.value ?? 0;
            const h = v ? Math.max(4, Math.round((v / max) * 82)) : 2;
            const label = s.day || s.label || '';
            return `<div class="m-col" data-tip="${esc(label)} : ${esc(fmtVal(v))}">${v ? `<div class="m-num">${esc(fmtVal(v))}</div>` : ''}<div class="m-bar${i === series.length - 1 ? ' today' : ''}${v ? '' : ' zero'}" style="height:${h}%"></div></div>`;
        }).join('');
        return `<div class="mchart"><div class="m-bars">${cols}</div></div>`;
    }

    async function renderCosts(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [c, cfgC] = await Promise.all([api('GET', '/api/telephony/costs'), loadConfig(true)]);
        const s = c.summary, t = cfgC.tariffs || {};
        const lim = cfgC.limits || {};
        const budgetLine = (label, value, cap, ratio) => cap > 0 ? `
            <div class="toggle-row"><span>${esc(label)}</span><b>${money(value)} / ${money(cap)}</b></div>
            <div class="hprog"><div class="hprog-fill${ratio >= 1 ? ' over' : ratio >= 0.8 ? ' warn' : ''}" style="width:${Math.min(100, Math.round((ratio || 0) * 100))}%"></div></div>` : '';
        const kindLabels = { telephony: 'Téléphonie', stt: 'Écoute (STT)', 'inworld-stt': 'Écoute (Inworld STT-1)', deepgram: 'Écoute (Deepgram)', tts: 'Voix (Inworld)', llm: 'Cerveau (LLM)', sms: 'SMS' };

        root.innerHTML = `
        <div class="h2">💶 Coûts</div>
        <div class="sub">Suivi des dépenses téléphonie + voix + écoute + cerveau. Les montants sont des <b>estimations</b> à partir de vos tarifs tant que le fournisseur ne remonte pas ses propres montants.</div>
        <div class="grid-stats mt">
            <div class="stat"><div class="val">${money(s.today)}</div><div class="muted">Aujourd'hui</div></div>
            <div class="stat"><div class="val">${money(s.week)}</div><div class="muted">Cette semaine</div></div>
            <div class="stat"><div class="val">${money(s.month)}</div><div class="muted">Ce mois</div></div>
            <div class="stat"><div class="val">${money(s.total)}</div><div class="muted">Total</div></div>
        </div>
        <div class="muted small mt">Dont ${money(s.estimated)} estimés et ${money(s.reported)} remontés par les fournisseurs. Répartition : ${Object.entries(s.byKind || {}).map(([k, v]) => `${kindLabels[k] || k} ${money(v)}`).join(' · ') || '—'}</div>
        ${(lim.budgetPerDay > 0 || lim.budgetPerMonth > 0) ? `
        <div class="card card-pad mt">
            <div class="card-head"><h2>Plafonds budgétaires</h2>${c.budgets?.blocked ? pill('Plafond atteint — appels sortants bloqués', 'red') : pill('Sous les plafonds', 'green')}</div>
            ${budgetLine('Budget journalier', s.today, lim.budgetPerDay, c.budgets?.ratios?.day)}
            ${budgetLine('Budget mensuel', s.month, lim.budgetPerMonth, c.budgets?.ratios?.month)}
            <div class="hint">Les plafonds se règlent dans <a href="#tel-config" class="link">Configuration → Limites & budgets</a>.</div>
        </div>` : ''}
        <div class="card card-pad mt">
            <div class="card-head"><h2>Dépenses des 30 derniers jours</h2></div>
            ${bars30(c.series || [], (v) => money(v))}
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Tarifs utilisés pour les estimations</h2></div>
            <div class="form-grid">
                <div class="field"><label class="lbl">Entrant (€/min)</label><input class="input" type="number" step="0.001" id="tc-in" value="${t.inboundPerMin ?? 0}"></div>
                <div class="field"><label class="lbl">Sortant (€/min)</label><input class="input" type="number" step="0.001" id="tc-out" value="${t.outboundPerMin ?? 0}"></div>
                <div class="field"><label class="lbl">Numéro (€/mois)</label><input class="input" type="number" step="0.01" id="tc-rent" value="${t.phoneRentalPerMonth ?? 0}"></div>
                <div class="field"><label class="lbl">Inworld STT-1 (€/heure)</label><input class="input" type="number" step="0.01" id="tc-iwstt" value="${t.inworldSttPerHour ?? 0.15}"></div>
                <div class="field"><label class="lbl">Deepgram (€/min) <span class="muted">(alternatif)</span></label><input class="input" type="number" step="0.0001" id="tc-dg" value="${t.deepgramPerMin ?? 0}"></div>
                <div class="field"><label class="lbl">Inworld (€/M caractères)</label><input class="input" type="number" step="0.5" id="tc-iw" value="${t.inworldPerMillionChars ?? 0}"></div>
                <div class="field"><label class="lbl">LLM entrée (€/M jetons)</label><input class="input" type="number" step="0.01" id="tc-li" value="${t.llmInPerMillion ?? 0}"></div>
                <div class="field"><label class="lbl">LLM sortie (€/M jetons)</label><input class="input" type="number" step="0.01" id="tc-lo" value="${t.llmOutPerMillion ?? 0}"></div>
                <div class="field"><label class="lbl">SMS (€/segment)</label><input class="input" type="number" step="0.001" id="tc-sms" value="${t.smsPerSegment ?? 0.075}"></div>
            </div>
            <div class="btn-row"><button class="btn primary" id="tc-save">💾 Enregistrer les tarifs</button></div>
            <div class="hint">Vérifiez ces montants sur les consoles Twilio/Telnyx, Deepgram et Inworld — les estimations ne valent que par ces tarifs.</div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Simulateur de campagne</h2></div>
            <div class="form-grid">
                <div class="field"><label class="lbl">Nombre de contacts</label><input class="input" type="number" id="ts-contacts" value="100" min="0"></div>
                <div class="field"><label class="lbl">Durée moyenne (s)</label><input class="input" type="number" id="ts-dur" value="120" min="0"></div>
                <div class="field"><label class="lbl">Taux de réponse (%)</label><input class="input" type="number" id="ts-rate" value="60" min="0" max="100"></div>
            </div>
            <div class="btn-row"><button class="btn" id="ts-run">🧮 Estimer</button></div>
            <div id="ts-result"></div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Journal des coûts</h2><button class="btn sm ghost" id="tc-refresh">🔄</button></div>
            <div class="tbl-wrap" id="tc-journal"><div class="muted">Chargement…</div></div>
        </div>`;

        const drawJournal = async () => {
            const { items } = await api('GET', '/api/telephony/costs/entries?limit=100');
            const zone = root.querySelector('#tc-journal');
            if (!items.length) { zone.innerHTML = '<div class="empty">Aucun coût enregistré pour le moment.</div>'; return; }
            zone.innerHTML = `<table class="tbl"><thead><tr><th>Date</th><th>Type</th><th>Détail</th><th>Montant</th><th>Source</th></tr></thead><tbody>
                ${items.map(e => `<tr><td>${fmtDate(e.at)}</td><td>${esc(kindLabels[e.kind] || e.kind)}</td><td class="muted">${esc(e.detail || '—')}</td><td class="mono">${money(e.amount)}</td><td>${e.estimated ? '<span class="muted">estimé</span>' : pill('fournisseur', 'green')}</td></tr>`).join('')}
            </tbody></table>`;
        };
        await drawJournal();
        root.querySelector('#tc-refresh').addEventListener('click', drawJournal);
        root.querySelector('#tc-save').addEventListener('click', async () => {
            const v = (id) => +root.querySelector(id).value || 0;
            await api('POST', '/api/telephony/config/tariffs', {
                inboundPerMin: v('#tc-in'), outboundPerMin: v('#tc-out'), phoneRentalPerMonth: v('#tc-rent'),
                deepgramPerMin: v('#tc-dg'), inworldSttPerHour: v('#tc-iwstt'), inworldPerMillionChars: v('#tc-iw'),
                llmInPerMillion: v('#tc-li'), llmOutPerMillion: v('#tc-lo'), smsPerSegment: v('#tc-sms')
            });
            configCache = null; toast('Tarifs enregistrés ✅', 'ok');
        });
        root.querySelector('#ts-run').addEventListener('click', async () => {
            const zone = root.querySelector('#ts-result');
            zone.innerHTML = '<div class="muted">Calcul…</div>';
            try {
                const r = await api('POST', '/api/telephony/costs/simulate', {
                    contacts: +root.querySelector('#ts-contacts').value || 0,
                    avgDurationSec: +root.querySelector('#ts-dur').value || 120,
                    answerRate: (+root.querySelector('#ts-rate').value || 0) / 100
                });
                zone.innerHTML = `
                <div class="grid-stats mt">
                    <div class="stat"><div class="val">${nf(r.answered)}</div><div class="muted">réponses estimées / ${nf(r.contacts)}</div></div>
                    <div class="stat"><div class="val">${nf(r.totalMinutes)} min</div><div class="muted">de conversation</div></div>
                    <div class="stat"><div class="val">${money(r.total)}</div><div class="muted">coût total estimé</div></div>
                    <div class="stat"><div class="val">${money(r.perContactAnswered)}</div><div class="muted">par contact joint</div></div>
                </div>
                <div class="muted small mt">Détail : téléphonie ${money(r.breakdown.telephony)} · écoute ${money(r.breakdown.stt)} · voix ${money(r.breakdown.tts)} · cerveau ${money(r.breakdown.llm)} · soit ~${money(r.perMinute)}/min.</div>`;
            } catch (e) { zone.innerHTML = `<div class="note warn">${esc(e.message)}</div>`; }
        });
    }

    // ============================================================
    // 12. RAPPORTS
    // ============================================================
    async function renderReports(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [{ items: calls }, { items: camps }] = await Promise.all([
            api('GET', '/api/telephony/calls?limit=500'),
            api('GET', '/api/telephony/campaigns')
        ]);
        const done = calls.filter(c => c.status === 'termine');
        const answered = calls.filter(c => c.answeredAt);
        const totalDur = answered.reduce((a, c) => a + (c.durationSec || 0), 0);
        const totalCost = calls.reduce((a, c) => a + (c.cost?.total || 0), 0);
        const results = {};
        for (const c of calls) if (c.result) results[c.result] = (results[c.result] || 0) + 1;

        // Appels par jour (30 j)
        const days = [];
        for (let i = 29; i >= 0; i--) {
            const d = new Date(Date.now() - i * 86400000);
            days.push({ day: d.toLocaleDateString('fr-CA'), label: d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }), value: 0 });
        }
        const idx = new Map(days.map((d, i) => [d.day, i]));
        for (const c of calls) {
            const k = new Date(c.startedAt).toLocaleDateString('fr-CA');
            if (idx.has(k)) days[idx.get(k)].value++;
        }
        const maxRes = Math.max(1, ...Object.values(results));
        const campRows = camps.map(c => {
            const st = c.stats || {};
            const total = st.total || Object.keys(c.contacts || {}).length || 0;
            const doneN = (st.interesse || 0) + (st.non_interesse || 0) + (st.a_rappeler || 0) + (st.termine || 0) + (st.sans_reponse || 0) + (st.autre || 0);
            return { name: c.name, status: c.status, total, done: st.done ?? doneN, interested: st.interesse || 0 };
        }).sort((a, b) => b.interested - a.interested).slice(0, 8);

        root.innerHTML = `
        <div class="h2">📈 Rapports</div>
        <div class="sub">Activité téléphonique sur les ${calls.length >= 500 ? '500 derniers appels' : `${calls.length} appels enregistrés`}.</div>
        <div class="grid-stats mt">
            <div class="stat"><div class="val">${nf(calls.length)}</div><div class="muted">appels au total</div></div>
            <div class="stat"><div class="val">${nf(answered.length)}</div><div class="muted">décrochés</div></div>
            <div class="stat"><div class="val">${fmtDur(totalDur)}</div><div class="muted">de conversation</div></div>
            <div class="stat"><div class="val">${money(totalCost)}</div><div class="muted">coût cumulé (estimé)</div></div>
            <div class="stat"><div class="val">${answered.length ? fmtDur(totalDur / answered.length) : '—'}</div><div class="muted">durée moyenne</div></div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Appels par jour (30 jours)</h2><button class="btn sm ghost" id="tr-csv">⬇️ Export CSV</button></div>
            ${bars30(days.map(d => ({ day: d.label, amount: d.value })), (v) => nf(v))}
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Résultats des appels</h2></div>
            ${Object.keys(results).length ? Object.entries(results).sort((a, b) => b[1] - a[1]).map(([r, n]) => `
                <div class="toggle-row"><span>${esc(RESULT_LABELS[r] || r)}</span><b>${nf(n)}</b></div>
                <div class="hprog"><div class="hprog-fill" style="width:${Math.round((n / maxRes) * 100)}%"></div></div>`).join('')
            : '<div class="empty">Aucun résultat enregistré pour le moment.</div>'}
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Campagnes les plus concluantes</h2></div>
            ${campRows.length ? `<table class="tbl"><thead><tr><th>Campagne</th><th>Statut</th><th>Contacts</th><th>Traités</th><th>Intéressés</th></tr></thead><tbody>
                ${campRows.map(c => `<tr><td>${esc(c.name)}</td><td>${(CAMPAIGN_STATUS[c.status] || [c.status, '']).map((x, i) => i === 0 ? `<span class="pill ${CAMPAIGN_STATUS[c.status]?.[1] || ''}"><span class="pdot"></span>${esc(x)}</span>` : '').join('')}</td><td>${nf(c.total)}</td><td>${nf(c.done)}</td><td><b>${nf(c.interested)}</b></td></tr>`).join('')}
            </tbody></table>` : '<div class="empty">Aucune campagne pour le moment.</div>'}
        </div>
        <div class="hint mt">Pour l'analyse détaillée d'une campagne (taux de réponse, motifs d'échec, export complet), ouvrez la campagne dans <a href="#tel-campaigns" class="link">Campagnes</a>.</div>`;

        root.querySelector('#tr-csv').addEventListener('click', () => {
            const head = ['date', 'direction', 'numero', 'nom', 'statut', 'duree_s', 'resultat', 'campagne', 'cout_eur'];
            const campName = new Map(camps.map(c => [c.id, c.name]));
            const rows = calls.map(c => [
                new Date(c.startedAt).toISOString(), c.direction, c.phone, (c.name || '').replace(/["\n;]/g, ' '),
                c.status, c.durationSec || 0, c.result || '', campName.get(c.campaignId) || '', (c.cost?.total ?? 0).toFixed(5)
            ]);
            const csv = [head, ...rows].map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\n');
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([`﻿${csv}`], { type: 'text/csv;charset=utf-8' }));
            a.download = `minileadcenter-appels-${new Date().toISOString().slice(0, 10)}.csv`;
            a.click(); URL.revokeObjectURL(a.href);
            toast('Export CSV téléchargé ✅', 'ok');
        });
    }

    // ============================================================
    // 13. DIAGNOSTIC & TESTS
    // ============================================================
    const DIAG_STATUS = {
        ok: ['✅ Réussi', 'green'], fail: ['❌ Échoué', 'red'],
        skipped: ['⏭️ Non configuré / ignoré', ''], never: ['○ Jamais testé', ''],
        running: ['⏳ En cours…', 'amber']
    };
    const COST_BADGES = {
        free: ['Gratuit', 'green'], minor: ['Quasi gratuit', 'amber'],
        call: ['📞 Appel réel payant', 'red'], manual: ['Manuel', '']
    };
    const diagState = { socket: null, bound: false, micStream: null, micNode: null, running: new Set() };

    function diagSocket() {
        if (!diagState.socket) diagState.socket = io({ path: window.appPath ? window.appPath('/socket.io') : '/socket.io' });
        return diagState.socket;
    }
    async function diagReport(id, result) {
        try { await api('POST', '/api/telephony/diagnostics/report', { id, ...result }); } catch { /* persistance silencieuse */ }
    }
    const diagPill = (st) => { const [l, c] = DIAG_STATUS[st] || DIAG_STATUS.never; return pill(l, c); };

    // ----- Tests exécutés dans le navigateur -----
    async function runWsMediaTest() {
        const t0 = performance.now();
        return await new Promise((resolve) => {
            const proto = location.protocol === 'https:' ? 'wss' : 'ws';
            const sock = new WebSocket(`${proto}://${location.host}${window.appPath ? window.appPath('/telephony/ws/media') : '/telephony/ws/media'}`);
            const timer = setTimeout(() => { try { sock.close(); } catch { /* ok */ } resolve({ status: 'fail', latencyMs: Math.round(performance.now() - t0), error: 'aucune réponse (5 s)', origin: 'network', solution: 'Le serveur ne répond pas sur le WebSocket des flux audio : vérifier qu\'il tourne bien.' }); }, 5000);
            sock.onclose = (e) => {
                clearTimeout(timer);
                const ms = Math.round(performance.now() - t0);
                if (e.code === 4403) resolve({ status: 'ok', latencyMs: ms, detail: `point d'entrée vivant et protégé (refus sans jeton, code 4403, comme attendu)` });
                else resolve({ status: 'ok', latencyMs: ms, detail: `point d'entrée joignable (fermeture code ${e.code || '1006'})` });
            };
            sock.onerror = () => { /* onclose suit */ };
        });
    }
    async function runRealtimeTest() {
        const s = diagSocket();
        const t0 = performance.now();
        return await new Promise((resolve) => {
            const timer = setTimeout(() => resolve({ status: 'fail', error: 'pas de réponse du canal temps réel (5 s)', origin: 'network', solution: 'Rechargez la page ; si le problème persiste, vérifiez que le serveur socket.io tourne.' }), 5000);
            s.emit('tel:diag:ping', (ack) => {
                clearTimeout(timer);
                if (!ack?.t) resolve({ status: 'fail', error: 'réponse invalide', origin: 'internal', solution: 'Le serveur ne reconnaît pas le ping de diagnostic — redémarrez-le.' });
                else resolve({ status: 'ok', latencyMs: Math.round(performance.now() - t0), detail: 'canal socket.io opérationnel (celui du test vocal et des événements temps réel)' });
            });
        });
    }
    async function runSttMicTest(root) {
        const t0 = performance.now();
        let stream;
        try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } }); }
        catch { return { status: 'fail', error: 'micro refusé ou indisponible', origin: 'config', solution: 'Autorisez le micro dans le navigateur (cadenas dans la barre d\'adresse).' }; }
        const s = diagSocket();
        return await new Promise((resolve) => {
            let done = false;
            const finish = async (r) => {
                if (done) return; done = true;
                stream.getTracks().forEach(t => t.stop());
                resolve(r);
            };
            s.emit('tel:diag:stt:start', async (ack) => {
                if (ack?.error) return finish({ status: 'fail', error: ack.error, origin: 'config', solution: 'Renseignez la clé du fournisseur d\'écoute actif dans Voix & écoute.' });
                const ctx = new (window.AudioContext || window.webkitAudioContext)();
                const src = ctx.createMediaStreamSource(stream);
                const proc = ctx.createScriptProcessor(4096, 1, 1);
                const mute = ctx.createGain(); mute.gain.value = 0;
                src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
                proc.onaudioprocess = (ev) => {
                    const f32 = downsampleTo16k(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
                    s.emit('tel:diag:stt:audio', floatToInt16(f32).buffer);
                };
                const zone = root.querySelector('#diag-stt-live');
                const onLive = (d) => { if (zone && d?.text) zone.textContent = `🎙️ ${d.interim ? '(…) ' : ''}${d.text}`; };
                s.on('tel:diag:stt:live', onLive);
                toast('🎙️ Parlez pendant 5 secondes…', 'ok');
                setTimeout(() => {
                    s.off('tel:diag:stt:live', onLive);
                    proc.disconnect(); mute.disconnect(); ctx.close().catch(() => { });
                    s.emit('tel:diag:stt:stop', (r) => {
                        const ms = Math.round(performance.now() - t0);
                        if (r?.error) return finish({ status: 'fail', latencyMs: ms, error: r.error, origin: 'provider', solution: 'Le flux d\'écoute a renvoyé une erreur : vérifiez la clé et le modèle du fournisseur actif.' });
                        const heard = (r?.transcripts || []).join(' ').trim();
                        if (heard) finish({ status: 'ok', latencyMs: ms, detail: `reconnu : « ${heard.slice(0, 120)} »` });
                        else if (!r?.opened) finish({ status: 'fail', latencyMs: ms, error: 'le flux d\'écoute ne s\'est pas ouvert', origin: 'provider', solution: 'Vérifiez la clé du fournisseur d\'écoute actif et le réseau (WSS).' });
                        else finish({ status: 'fail', latencyMs: ms, error: 'aucune parole reconnue en 5 s', origin: 'config', solution: 'Vérifiez que le micro capte (niveau sonore) et parlez plus près.' });
                    });
                }, 5000);
            });
        });
    }
    async function runRecordingReadTest() {
        const t0 = performance.now();
        const recs = await api('GET', '/api/telephony/recordings');
        if (!recs.items.length) return { status: 'skipped', detail: 'Aucun enregistrement sur disque : le test se fera dès qu\'un appel aura été enregistré.' };
        const id = recs.items[0].id;
        try {
            const res = await fetch(`/api/telephony/calls/${id}/recording`, { headers: { Range: 'bytes=0-99' } });
            if (!res.ok && res.status !== 206) return { status: 'fail', error: `HTTP ${res.status}`, origin: 'internal', solution: 'Le flux d\'enregistrement ne répond pas : vérifier les routes et les droits du dossier recordings/.' };
            await res.arrayBuffer();
            return { status: 'ok', latencyMs: Math.round(performance.now() - t0), detail: `lecture du dernier enregistrement OK (${nf(Math.round((recs.items[0].recordingMeta?.bytes || 0) / 1024))} ko) · téléchargement disponible dans l'historique` };
        } catch (e) {
            return { status: 'fail', error: e.message, origin: 'network', solution: 'Rechargez la page et réessayez.' };
        }
    }

    async function renderDiag(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const data = await api('GET', '/api/telephony/diagnostics');
        const hist = await api('GET', '/api/telephony/diagnostics/history');
        const byCat = {};
        for (const t of data.tests) (byCat[t.category] = byCat[t.category] || []).push(t);
        const tested = data.tests.filter(t => t.last && t.last.status !== 'never');
        const okN = tested.filter(t => t.last.status === 'ok').length;
        const failN = tested.filter(t => t.last.status === 'fail').length;

        root.innerHTML = `
        <div class="h2">🩺 Diagnostic & tests</h2>
        <div class="sub">Vérification réelle de chaque composant : aucun succès n'est simulé. Les tests payants ou déclenchant un appel sont marqués et demandent votre confirmation.</div>
        <div class="card card-pad mt">
            <div class="card-head wrap">
                <div><h2>Vérification globale</h2>
                <div class="muted">${tested.length ? `${okN} réussi(s) · ${failN} échoué(s) · ${data.tests.length - tested.length} jamais testé(s)` : 'Aucun test exécuté pour le moment'}</div></div>
                ${failN ? pill(`${failN} en échec`, 'red') : tested.length ? pill('Tout est au vert', 'green') : ''}
            </div>
            <div class="btn-row">
                <button class="btn primary" id="dg-run-all">▶️ Lancer tous les diagnostics</button>
                <a class="btn ghost" href="${window.appPath('/api/telephony/diagnostics/export')}">⬇️ Exporter le rapport technique (JSON)</a>
            </div>
            <div class="hint">Le lancement global n'exécute que les tests sans appel réel. Il vous sera demandé si les tests « quasi gratuits » (moins de 0,01 € au total : quelques caractères de voix, 1 tour de raisonnement) peuvent être inclus. Les tests navigateur (micro, WebSocket) se lancent individuellement ci-dessous.</div>
        </div>
        ${Object.entries(byCat).map(([cat, tests]) => `
        <div class="card card-pad mt">
            <div class="card-head"><h2>${esc(data.categories[cat] || cat)}</h2></div>
            ${tests.map(t => {
            const [cl, cc] = COST_BADGES[t.cost] || COST_BADGES.free;
            const last = t.last;
            return `
            <div class="diag-row" data-id="${t.id}">
                <div class="diag-main">
                    <div class="t-name">${esc(t.label)} <span class="pill ${cc}"><span class="pdot"></span>${cl}</span>${t.costNote ? `<span class="muted small"> ${esc(t.costNote)}</span>` : ''}</div>
                    <div class="t-desc">${esc(t.desc)}</div>
                    <div class="diag-result" id="dg-r-${t.id}">
                        ${last ? `${diagPill(last.status)} <span class="muted small">${esc(last.detail || last.error || '')}</span>
                        ${last.latencyMs != null ? `<span class="pill"><span class="pdot"></span>${nf(last.latencyMs)} ms</span>` : ''}
                        ${last.error ? `<div class="note warn diag-err">⚠️ ${esc(last.error)}${last.origin ? ` · origine : ${esc(last.origin)}` : ''}${last.solution ? `<br>💡 ${esc(last.solution)}` : ''}</div>` : ''}
                        <div class="muted small">${last.derived ? 'statut réel (historique)' : 'dernier test'} : ${fmtDate(last.at)}</div>` : '<span class="muted small">Jamais exécuté.</span>'}
                    </div>
                </div>
                <div class="diag-actions">
                    ${t.id === 'voice-pipeline' || t.id === 'barge-in' ? `<a class="btn sm" href="#tel-test">🎧 Ouvrir le test vocal</a>` : ''}
                    ${t.id === 'call-inbound' ? `<span class="muted small">appelez votre numéro pour tester</span>` : ''}
                    ${t.id === 'call-outbound' ? `
                        <input class="input xs" id="dg-phone" placeholder="+336…" style="width:130px">
                        <button class="btn sm danger" id="dg-call-btn">📞 Appeler (payant)</button>` : ''}
                    ${!['voice-pipeline', 'barge-in', 'call-inbound', 'call-outbound'].includes(t.id) ? `<button class="btn sm dg-run-one" data-id="${t.id}">▶️ Tester</button>` : ''}
                </div>
            </div>`;
        }).join('')}
        </div>`).join('')}
        <div id="diag-stt-live" class="muted small mt"></div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Historique des diagnostics</h2><button class="btn sm ghost" id="dg-refresh">🔄</button></div>
            ${hist.runs.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Date</th><th>Déclencheur</th><th>Résultats</th></tr></thead><tbody>
                ${hist.runs.map(r => `<tr><td>${fmtDate(r.at)}</td><td>${esc(r.trigger)}</td>
                    <td>${r.results.filter(x => x.status === 'ok').length} ✅ · ${r.results.filter(x => x.status === 'fail').length} ❌ · ${r.results.filter(x => x.status === 'skipped').length} ⏭️ (${r.results.length} tests)</td></tr>`).join('')}
            </tbody></table></div>` : '<div class="empty">Aucun diagnostic exécuté pour le moment.</div>'}
        </div>`;

        const setRunning = (id, on) => {
            if (on) diagState.running.add(id); else diagState.running.delete(id);
            const row = root.querySelector(`.diag-row[data-id="${id}"] .diag-result`);
            if (row && on) row.innerHTML = diagPill('running');
        };
        const showResult = (id, r) => {
            const row = root.querySelector(`#dg-r-${id}`);
            if (!row) return;
            row.innerHTML = `${diagPill(r.status)} <span class="muted small">${esc(r.detail || r.error || '')}</span>
                ${r.latencyMs != null ? `<span class="pill"><span class="pdot"></span>${nf(r.latencyMs)} ms</span>` : ''}
                ${r.error ? `<div class="note warn diag-err">⚠️ ${esc(r.error)}${r.origin ? ` · origine : ${esc(r.origin)}` : ''}${r.solution ? `<br>💡 ${esc(r.solution)}` : ''}</div>` : ''}
                <div class="muted small">à l'instant</div>`;
            if (r._audio?.audioBase64) new Audio(`data:${r._audio.audioType};base64,${r._audio.audioBase64}`).play().catch(() => { });
        };

        const CLIENT_RUNNERS = { 'ws-media': runWsMediaTest, 'ws-realtime': runRealtimeTest, 'stt-mic': runSttMicTest, 'recording-read': runRecordingReadTest };

        async function runOne(id, { allowMinor = false } = {}) {
            if (diagState.running.has(id)) return;
            setRunning(id, true);
            try {
                if (CLIENT_RUNNERS[id]) {
                    const r = await CLIENT_RUNNERS[id](root);
                    showResult(id, r);
                    diagReport(id, r);
                    return;
                }
                const r = await api('POST', '/api/telephony/diagnostics/run', { ids: [id], allowMinor });
                const res = r.results[0];
                if (res?.status === 'skipped' && /symbolique non autorisée/.test(res.detail || '')) {
                    if (confirmBox(`Ce test consomme une quantité symbolique de service payant (< 0,001 €).\n\nAutoriser et lancer ?`)) return runOne(id, { allowMinor: true });
                }
                showResult(id, res || { status: 'fail', error: 'aucun résultat' });
            } catch (e) {
                showResult(id, { status: 'fail', error: e.message, origin: 'internal', solution: 'Voir les logs du serveur.' });
            } finally { setRunning(id, false); }
        }

        root.querySelector('#dg-run-all').addEventListener('click', async () => {
            const allowMinor = confirmBox('Lancer tous les diagnostics SANS appel réel.\n\nOK = inclure aussi les tests « quasi gratuits » (moins de 0,01 € au total : 30 caractères de voix, 1 tour de raisonnement, 5 s d\'écoute).\nAnnuler = tests 100 % gratuits uniquement.');
            const btn = root.querySelector('#dg-run-all');
            btn.disabled = true; btn.textContent = '⏳ Diagnostics en cours…';
            try {
                const r = await api('POST', '/api/telephony/diagnostics/run', { all: true, allowMinor });
                for (const res of r.results) showResult(res.id, res);
                toast('Diagnostics terminés ✅', 'ok');
            } catch (e) { toast(e.message, 'err'); }
            btn.disabled = false; btn.textContent = '▶️ Lancer tous les diagnostics';
        });
        $$('.dg-run-one', root).forEach(b => b.addEventListener('click', () => runOne(b.dataset.id)));
        root.querySelector('#dg-refresh').addEventListener('click', () => renderDiag(root));
        root.querySelector('#dg-call-btn')?.addEventListener('click', async () => {
            const phone = root.querySelector('#dg-phone').value.trim();
            if (!phone) { toast('Entrez votre numéro au format international (+33…).', 'err'); return; }
            if (!confirmBox(`📞 APPEL RÉEL PAYANT\n\nThomas va appeler le ${phone} maintenant (frais télécom + voix + écoute, environ 0,05–0,10 €/min).\n\nConfirmer l'appel ?`)) return;
            setRunning('call-outbound', true);
            try {
                const r = await api('POST', '/api/telephony/calls/outbound', { phone, objective: 'Appel de diagnostic technique : vérifier la chaîne complète', instructions: 'Appel de test lancé par l\'équipe depuis le centre de diagnostic.', source: 'diagnostic' });
                if (r.error) { showResult('call-outbound', { status: 'fail', error: r.error, origin: 'provider', solution: 'Vérifiez la configuration fournisseur et les limites (horaires, budgets).' }); }
                else {
                    showResult('call-outbound', { status: 'ok', detail: `appel lancé vers ${phone} — décrochez et parlez à Thomas. Le résultat complet sera dans l'historique.` });
                    toast('📞 Appel de diagnostic lancé.', 'ok');
                }
            } catch (e) { showResult('call-outbound', { status: 'fail', error: e.message }); }
            setRunning('call-outbound', false);
        });
    }

    // ============================================================
    // Routeur + badge de navigation
    // ============================================================
    const RENDERERS = {
        'tel-dashboard': renderDashboard,
        'tel-inbound': (root) => renderCallList(root, 'entrant'),
        'tel-outbound': (root) => renderCallList(root, 'sortant'),
        'tel-dial': renderDial,
        'tel-lists': renderLists,
        'tel-campaigns': renderCampaigns,
        'tel-history': renderHistory,
        'tel-config': renderConfig,
        'tel-voice': renderVoice,
        'tel-test': renderTest,
        'tel-diag': renderDiag,
        'tel-costs': renderCosts,
        'tel-reports': renderReports
    };

    async function renderPage(name) {
        const root = document.getElementById(`${name}-root`);
        if (!root) return;
        // Quitter la page de test vocal arrête proprement la session en cours
        if (name !== 'tel-test' && (testState.running || testState.sessionId)) stopBrowserTest();
        const fn = RENDERERS[name];
        if (!fn) return;
        try { await fn(root); }
        catch (e) { root.innerHTML = `<div class="note warn">❌ ${esc(e.message)}</div>`; }
    }

    document.addEventListener('vuepro:page', (e) => {
        const name = e.detail?.page || e.detail;
        if (typeof name === 'string' && name.startsWith('tel-')) renderPage(name);
    });
    // Accès direct par ancre (#tel-xxx) au chargement
    window.addEventListener('hashchange', () => {
        const h = location.hash.replace('#', '');
        if (h.startsWith('tel-') && RENDERERS[h]) renderPage(h);
    });

    // Badge « appel en cours » dans la navigation (toutes les 15 s, onglet visible uniquement)
    async function refreshNavBadge() {
        if (document.hidden) return;
        const badge = $('nav-tel-active');
        if (!badge) return;
        try {
            const st = await api('GET', '/api/telephony/engine/state');
            const n = (st.activeSessions || []).length;
            badge.hidden = !n;
            badge.textContent = n;
        } catch (e) { /* hors-ligne : silencieux */ }
    }
    setInterval(refreshNavBadge, 15000);
    refreshNavBadge();
})();
