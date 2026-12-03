/* ============================================================
   Mini Lead Center — VuePro : E-mailing IA — Thomas
   Surveillance des boîtes, réponses IA, campagnes e-mail.
   Module autonome : n'écrase rien, écoute « vuepro:page ».
   ============================================================ */
(() => {
    'use strict';

    // ---------- Utilitaires ----------
    const $ = (id) => document.getElementById(id);
    const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const nf = (n) => Number(n || 0).toLocaleString('fr-FR');
    const money = (n) => `${Number(n || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 3 })} €`;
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
    function confirmBox(msg) { return window.confirm(msg); }

    const pill = (label, cls = '') => `<span class="pill ${cls}"><span class="pdot"></span>${esc(label)}</span>`;
    const CONV_STATUS = {
        nouveau: ['Nouveau', 'amber'], en_cours: ['En cours', 'green'], validation: ['À valider', 'amber'],
        en_attente: ['En attente', ''], terminee: ['Terminée', '']
    };
    const PRIORITY = { haute: ['Haute', 'red'], normale: ['Normale', ''], basse: ['Basse', ''] };
    const INTENT_LABELS = {
        demande_info: '❓ Demande d\'info', inscription: '📝 Inscription', reclamation: '⚠️ Réclamation',
        relance: '🔁 Relance', devis: '💶 Devis', rdv: '📅 Rendez-vous', spam: '🗑️ Spam', autre: 'Autre', campagne: '📨 Campagne'
    };
    const CAMP_STATUS = {
        brouillon: ['Brouillon', ''], active: ['Active', 'green'], pause: ['En pause', 'amber'],
        terminee: ['Terminée', ''], arretee: ['Arrêtée', 'red'], archivee: ['Archivée', ''], programmee: ['Programmée', 'amber']
    };
    const convBadge = (s) => { const [l, c] = CONV_STATUS[s] || [s, '']; return pill(l, c); };
    const prioBadge = (p) => { const [l, c] = PRIORITY[p] || [p, '']; return pill(l, c); };
    const intentLabel = (i) => INTENT_LABELS[i] || i || '—';

    let configCache = null;
    async function loadConfig(force) {
        if (force || !configCache) configCache = await api('GET', '/api/emailing/config');
        return configCache;
    }

    function emptyBox(text) { return `<div class="empty small">${esc(text)}</div>`; }

    // ============================================================
    // 1. TABLEAU DE BORD
    // ============================================================
    async function renderDashboard(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const o = await api('GET', '/api/emailing/overview');
        const st = o.engine;
        const statePill = st.emergencyStop ? pill('🛑 ARRÊT D\'URGENCE', 'red')
            : st.running ? pill('Surveillance active', 'green') : pill('Moteur arrêté', '');
        const modeLabel = { auto: '🤖 Automatique', validation: '✋ Validation', observation: '👁️ Observation' }[st.mode] || st.mode;
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head wrap">
                <div><h2>✉️ Moteur e-mailing</h2>
                <div class="muted">Mode : ${modeLabel} · ${st.accounts.filter(a => a.watched).length} boîte(s) surveillée(s) · ${nf(st.sendsToday)} envoi(s) aujourd'hui</div></div>
                ${statePill}
            </div>
            <div class="btn-row">
                ${st.emergencyStop
                ? '<button class="btn primary" id="em-resume">✅ Lever l\'arrêt d\'urgence</button>'
                : '<button class="btn danger" id="em-emergency">🛑 ARRÊT D\'URGENCE</button>'}
                <button class="btn" id="em-toggle">${st.running ? '⏸ Arrêter la surveillance' : '▶️ Démarrer la surveillance'}</button>
                <a class="btn ghost" href="#em-config">⚙️ Configuration</a>
            </div>
            <div class="hint">L'arrêt d'urgence bloque immédiatement tout envoi (réponses, relances, campagnes). La surveillance de la boîte continue en lecture.</div>
        </div>
        <div class="grid grid-4 mt">
            <div class="stat"><div class="ic blue">📥</div><div class="val">${nf(o.conversations.today)}</div><div class="lbl">Conversations aujourd'hui</div><div class="sub">${nf(o.conversations.total)} au total</div></div>
            <div class="stat"><div class="ic amber">✋</div><div class="val">${nf(o.pending)}</div><div class="lbl">Réponses à valider</div><div class="sub"><a class="link" href="#em-conversations">voir la file</a></div></div>
            <div class="stat"><div class="ic red">🔥</div><div class="val">${nf(o.conversations.haute)}</div><div class="lbl">Priorité haute</div></div>
            <div class="stat"><div class="ic orange">💶</div><div class="val">${money(o.costs.today)}</div><div class="lbl">Coût aujourd'hui</div><div class="sub">${o.costs.budget.month.toFixed(2)} € / mois${o.costs.budget.monthLimit ? ` (limite ${o.costs.budget.monthLimit} €)` : ''}</div></div>
        </div>
        <div class="grid grid-3 mt">
            <div class="card card-pad">
                <div class="card-head"><h2>Comptes e-mail</h2></div>
                ${o.accounts.length ? o.accounts.map(a => `
                <div class="conn-line"><span class="dot ${a.active ? 'on' : ''}"></span><div><b>${esc(a.label || a.email)}</b>
                <div class="muted">${esc(a.email)} · ${a.active ? 'actif' : 'désactivé'}</div></div></div>`).join('')
                : `<div class="note warn">Aucun compte configuré : suivez <a class="link" href="#em-accounts">Comptes</a> pour connecter votre première adresse (guides Gmail / Outlook / IMAP intégrés).</div>`}
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Accès rapide</h2></div>
                <div class="btn-row wrap">
                    <a class="btn" href="#em-inbox">📥 Boîte de réception</a>
                    <a class="btn" href="#em-compose">✍️ Composer</a>
                    <a class="btn" href="#em-campaigns">📨 Campagnes</a>
                    <a class="btn ghost" href="#em-diag">🩺 Diagnostic</a>
                </div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>File &amp; campagnes</h2></div>
                <div class="conn-line"><span class="dot ${o.pending ? 'on' : ''}"></span><div><b>${nf(o.pending)} réponse(s) à valider</b><div class="muted"><a class="link" href="#em-conversations">file de validation</a></div></div></div>
                <div class="conn-line"><span class="dot ${o.followups ? 'on' : ''}"></span><div><b>${nf(o.followups)} relance(s) programmée(s)</b><div class="muted"><a class="link" href="#em-followups">relances</a></div></div></div>
                <div class="conn-line"><span class="dot ${o.campaigns.active ? 'on' : ''}"></span><div><b>${nf(o.campaigns.active)} campagne(s) active(s)</b><div class="muted">${nf(o.campaigns.total)} au total · ${nf(o.exclusions)} exclu(s)</div></div></div>
            </div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>Dernières activités</h2></div>
            <div class="feed">${o.activity.length ? o.activity.map(a => `
                <div class="feed-item"><span class="feed-ic">${({ envoye: '📤', validation: '✋', relance_proposee: '🔁', campagne: '📨', compte: '📬', moteur: '⚙️', optout: '🚫', exclu: '🚫', erreur_envoi: '❌', erreur_imap: '🔌', erreur_analyse: '⚠️' })[a.kind] || '•'}</span>
                <span class="grow">${esc(a.text)}</span><span class="muted">${fmtDate(a.at)}</span></div>`).join('') : emptyBox('Aucune activité pour le moment.')}</div>
        </div>`;
        root.querySelector('#em-emergency')?.addEventListener('click', async () => {
            if (!confirmBox('🛑 ARRÊT D\'URGENCE\n\nBloque immédiatement tout envoi d\'e-mail (réponses, relances, campagnes).\n\nContinuer ?')) return;
            try { await api('POST', '/api/emailing/engine', { emergencyStop: true }); toast('Arrêt d\'urgence activé.', 'ok'); renderPage('em-dashboard'); }
            catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#em-resume')?.addEventListener('click', async () => {
            try { await api('POST', '/api/emailing/engine', { emergencyStop: false, enabled: true }); toast('Arrêt d\'urgence levé.', 'ok'); renderPage('em-dashboard'); }
            catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#em-toggle')?.addEventListener('click', async () => {
            try { await api('POST', '/api/emailing/engine', { enabled: !st.running }); toast(st.running ? 'Surveillance arrêtée.' : 'Surveillance démarrée.', 'ok'); renderPage('em-dashboard'); }
            catch (e) { toast(e.message, 'err'); }
        });
    }

    // ============================================================
    // 2. BOÎTE DE RÉCEPTION
    // ============================================================
    async function renderInbox(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { conversations } = await api('GET', '/api/emailing/inbox');
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head wrap"><div><h2>📥 Boîte de réception</h2>
            <div class="muted">E-mails reçus, analysés par Thomas. Cliquez pour voir le fil complet.</div></div>
            <button class="btn sm ghost" id="em-inbox-refresh">↻ Actualiser</button></div>
        </div>
        <div class="card mt"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Expéditeur</th><th>Objet</th><th>Intent</th><th>Priorité</th><th>Statut</th><th>Reçu</th></tr></thead>
            <tbody>${conversations.length ? conversations.map(c => `
                <tr class="clickable" data-conv="${esc(c.id)}">
                    <td><b>${esc(c.name || c.email)}</b><div class="muted small">${esc(c.email)}</div></td>
                    <td>${esc(c.subject)}${c.summary ? `<div class="muted small">${esc(c.summary.slice(0, 90))}</div>` : ''}</td>
                    <td>${esc(intentLabel(c.intent))}</td>
                    <td>${prioBadge(c.priority)}</td>
                    <td>${convBadge(c.status)}</td>
                    <td class="muted">${fmtDate(c.lastInboundAt)}</td>
                </tr>`).join('') : `<tr><td colspan="6">${emptyBox('Aucun e-mail reçu pour le moment.')}</td></tr>`}</tbody>
        </table></div></div>`;
        root.querySelector('#em-inbox-refresh').addEventListener('click', () => renderInbox(root));
        $$('[data-conv]', root).forEach(tr => tr.addEventListener('click', () => {
            sessionStorage.setItem('em:openConv', tr.dataset.conv);
            location.hash = '#em-conversations';
        }));
    }

    // ============================================================
    // 3. ENVOYÉS
    // ============================================================
    async function renderSent(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { sent } = await api('GET', '/api/emailing/sent');
        root.innerHTML = `
        <div class="card card-pad"><div class="card-head wrap"><div><h2>📤 E-mails envoyés</h2>
        <div class="muted">Réponses automatiques validées et envois manuels.</div></div>
        <button class="btn sm ghost" id="em-sent-refresh">↻</button></div></div>
        <div class="card mt"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Destinataire</th><th>Objet</th><th>Aperçu</th><th>Envoyé</th></tr></thead>
            <tbody>${sent.length ? sent.map(m => `
                <tr class="clickable" data-conv="${esc(m.convId)}">
                    <td><b>${esc(m.to)}</b></td>
                    <td>${esc(m.subject)}</td>
                    <td class="muted small">${esc(m.snippet)}</td>
                    <td class="muted">${fmtDate(m.at)}</td>
                </tr>`).join('') : `<tr><td colspan="4">${emptyBox('Aucun e-mail envoyé.')}</td></tr>`}</tbody>
        </table></div></div>`;
        root.querySelector('#em-sent-refresh').addEventListener('click', () => renderSent(root));
        $$('[data-conv]', root).forEach(tr => tr.addEventListener('click', () => {
            sessionStorage.setItem('em:openConv', tr.dataset.conv);
            location.hash = '#em-conversations';
        }));
    }

    // ============================================================
    // 4. CONVERSATIONS (fils complets + validation)
    // ============================================================
    async function renderConversations(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [{ conversations }, { pending }] = await Promise.all([
            api('GET', '/api/emailing/conversations?limit=200'),
            api('GET', '/api/emailing/pending')
        ]);
        const openId = sessionStorage.getItem('em:openConv');
        sessionStorage.removeItem('em:openConv');

        root.innerHTML = `
        ${pending.length ? `<div class="card card-pad">
            <div class="card-head"><h2>✋ Réponses en attente de validation (${pending.length})</h2></div>
            ${pending.map(p => `
            <div class="pending-card" data-pending="${esc(p.id)}">
                <div class="muted small">À : <b>${esc(p.to)}</b> · ${esc(intentLabel(p.intent))} · ${fmtDate(p.createdAt)}</div>
                <div class="pending-subject">Objet : ${esc(p.subject)}</div>
                <textarea class="input mono pending-body" rows="6">${esc(p.body)}</textarea>
                <div class="btn-row">
                    <button class="btn primary sm" data-send="${esc(p.id)}">✅ Valider et envoyer</button>
                    <button class="btn danger sm ghost" data-reject="${esc(p.id)}">❌ Rejeter</button>
                </div>
            </div>`).join('')}
        </div>` : ''}
        <div class="card card-pad mt">
            <div class="card-head wrap"><div><h2>💬 Conversations</h2>
            <div class="muted">Fils de discussion réels (regroupés par Message-ID).</div></div>
            <button class="btn sm ghost" id="em-conv-refresh">↻</button></div>
            <div class="em-conv-layout">
                <div class="em-conv-list" id="em-conv-list">
                    ${conversations.length ? conversations.map(c => `
                    <div class="em-conv-item ${openId === c.id ? 'sel' : ''}" data-open="${esc(c.id)}">
                        <b>${esc(c.name || c.email)}</b> ${c.priority === 'haute' ? '🔥' : ''}
                        <div class="muted small">${esc(c.subject)}</div>
                        <div class="muted small">${convBadge(c.status)} ${fmtDate(c.updatedAt)}</div>
                    </div>`).join('') : emptyBox('Aucune conversation.')}
                </div>
                <div class="em-conv-detail" id="em-conv-detail">${openId ? '<div class="muted">Chargement…</div>' : '<div class="muted">Sélectionnez une conversation.</div>'}</div>
            </div>
        </div>`;

        async function openConv(id) {
            const box = root.querySelector('#em-conv-detail');
            box.innerHTML = '<div class="muted">Chargement…</div>';
            $$('.em-conv-item', root).forEach(el => el.classList.toggle('sel', el.dataset.open === id));
            const { conversation: c } = await api('GET', `/api/emailing/conversations/${encodeURIComponent(id)}`);
            box.innerHTML = `
                <div class="card-head wrap"><div><h3>${esc(c.subject)}</h3>
                <div class="muted small">${esc(c.name ? `${c.name} · ` : '')}${esc(c.email)} · ${esc(intentLabel(c.intent))} · ${prioBadge(c.priority)}</div></div>
                ${convBadge(c.status)}</div>
                ${c.summary ? `<div class="note mt-sm">📝 ${esc(c.summary)}${c.nextAction ? `<br>👉 ${esc(c.nextAction)}` : ''}</div>` : ''}
                <div class="em-thread">${c.messages.filter(m => m.text).map(m => `
                    <div class="em-msg ${m.direction === 'entrant' ? 'in' : 'out'}">
                        <div class="muted small">${m.direction === 'entrant' ? esc(m.from) : '🤖 Thomas'} · ${fmtDate(m.at)}</div>
                        <div class="em-msg-body">${esc(m.text).replace(/\n/g, '<br>')}</div>
                        ${(m.attachments || []).length ? `<div class="muted small mt-sm">📎 ${m.attachments.map(a => `<a class="link" href="${window.appPath(`/api/emailing/attachments/${encodeURIComponent(a.filename)}`)}" target="_blank" rel="noopener">${esc(a.originalName || a.filename)}</a>`).join(' · ')}</div>` : ''}
                    </div>`).join('')}</div>
                <div class="btn-row mt">
                    ${c.status !== 'terminee' ? `<button class="btn sm" data-close-conv>✔️ Marquer terminée</button>` : ''}
                    <button class="btn sm ghost" data-reply-conv>✍️ Répondre dans le composer</button>
                    <button class="btn sm danger ghost" data-exclude-conv>🚫 Ne plus contacter</button>
                </div>`;
            box.querySelector('[data-close-conv]')?.addEventListener('click', async () => {
                try { await api('POST', `/api/emailing/conversations/${encodeURIComponent(id)}/status`, { status: 'terminee' }); toast('Conversation terminée.', 'ok'); openConv(id); }
                catch (e) { toast(e.message, 'err'); }
            });
            box.querySelector('[data-reply-conv]')?.addEventListener('click', () => {
                sessionStorage.setItem('em:compose', JSON.stringify({ to: c.email, subject: `Re: ${c.subject}`.replace(/^(Re: )+/i, 'Re: ') }));
                location.hash = '#em-compose';
            });
            box.querySelector('[data-exclude-conv]')?.addEventListener('click', async () => {
                if (!confirmBox(`Ajouter ${c.email} aux exclusions ?\n\nThomas ne lui enverra plus aucun e-mail et ses relances seront annulées.`)) return;
                try { await api('POST', '/api/emailing/exclusions', { email: c.email, reason: 'Exclusion manuelle depuis la conversation' }); toast('Exclu.', 'ok'); openConv(id); }
                catch (e) { toast(e.message, 'err'); }
            });
        }

        root.querySelector('#em-conv-refresh').addEventListener('click', () => renderConversations(root));
        $$('[data-open]', root).forEach(el => el.addEventListener('click', () => openConv(el.dataset.open)));
        $$('[data-send]', root).forEach(b => b.addEventListener('click', async () => {
            const card = b.closest('.pending-card');
            const body = card.querySelector('.pending-body').value;
            try {
                await api('POST', `/api/emailing/pending/${encodeURIComponent(b.dataset.send)}/send`, { body });
                toast('E-mail envoyé ✅', 'ok'); renderConversations(root);
            } catch (e) { toast(e.message, 'err'); }
        }));
        $$('[data-reject]', root).forEach(b => b.addEventListener('click', async () => {
            if (!confirmBox('Rejeter cette réponse ? Elle ne sera pas envoyée.')) return;
            try { await api('POST', `/api/emailing/pending/${encodeURIComponent(b.dataset.reject)}/reject`); toast('Rejetée.', 'ok'); renderConversations(root); }
            catch (e) { toast(e.message, 'err'); }
        }));
        if (openId) openConv(openId);
    }

    // ============================================================
    // 5. COMPOSER INTELLIGENT
    // ============================================================
    async function renderCompose(root) {
        const pre = JSON.parse(sessionStorage.getItem('em:compose') || 'null');
        sessionStorage.removeItem('em:compose');
        const cfg = await loadConfig(true);
        const accounts = cfg.accounts || [];
        root.innerHTML = `
        <div class="grid grid-2">
            <div class="card card-pad">
                <div class="card-head"><h2>✍️ Composer avec Thomas</h2></div>
                <label class="fld"><span>Compte d'envoi</span>
                    <select class="input" id="emc-account">${accounts.map(a => `<option value="${esc(a.id)}">${esc(a.label || a.email)}</option>`).join('')}</select></label>
                <label class="fld"><span>Destinataire</span><input class="input" id="emc-to" type="email" placeholder="prenom@exemple.com" value="${esc(pre?.to || '')}"></label>
                <label class="fld"><span>Objectif de l'e-mail (pour Thomas)</span>
                    <textarea class="input" id="emc-objective" rows="3" placeholder="Ex. : présenter Mini Lead Center et proposer un échange de 15 minutes"></textarea></label>
                <label class="fld"><span>Instructions complémentaires (facultatif)</span>
                    <textarea class="input" id="emc-instructions" rows="2" placeholder="Ex. : mentionner l'ouverture de la ville, rester bref"></textarea></label>
                <div class="grid grid-2">
                    <label class="fld"><span>Ton</span><select class="input" id="emc-tone">
                        <option>professionnel</option><option>chaleureux</option><option>direct</option><option>formel</option></select></label>
                    <label class="fld"><span>Modèle (facultatif)</span><select class="input" id="emc-template">
                        <option value="">— aucun —</option></select></label>
                </div>
                <div class="btn-row"><button class="btn primary" id="emc-draft">🤖 Rédiger avec Thomas</button></div>
                <div class="hint">La rédaction utilise la base de connaissances de Thomas : il n'invente rien. Vous relisez avant tout envoi.</div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>📨 Message</h2></div>
                <label class="fld"><span>Objet</span><input class="input" id="emc-subject" value="${esc(pre?.subject || '')}"></label>
                <label class="fld"><span>Corps</span><textarea class="input mono" id="emc-body" rows="14"></textarea></label>
                <div class="btn-row">
                    <button class="btn primary" id="emc-send">📤 Envoyer maintenant</button>
                </div>
                <div class="hint">L'envoi est immédiat et réel. Les destinataires exclus (désinscrits) sont bloqués automatiquement.</div>
            </div>
        </div>`;
        // Modèles disponibles
        try {
            const { templates } = await api('GET', '/api/emailing/templates');
            const sel = root.querySelector('#emc-template');
            templates.forEach(t => { const o = document.createElement('option'); o.value = t.id; o.textContent = t.name; sel.appendChild(o); });
        } catch (e) { /* facultatif */ }

        root.querySelector('#emc-draft').addEventListener('click', async () => {
            const btn = root.querySelector('#emc-draft');
            btn.disabled = true; btn.textContent = '⏳ Rédaction…';
            try {
                const r = await api('POST', '/api/emailing/compose', {
                    objective: root.querySelector('#emc-objective').value,
                    instructions: root.querySelector('#emc-instructions').value,
                    contactEmail: root.querySelector('#emc-to').value,
                    tone: root.querySelector('#emc-tone').value,
                    templateId: root.querySelector('#emc-template').value || undefined
                });
                root.querySelector('#emc-subject').value = r.subject || '';
                root.querySelector('#emc-body').value = r.body || '';
                toast('Brouillon rédigé — relisez avant envoi.', 'ok');
            } catch (e) { toast(e.message, 'err'); }
            finally { btn.disabled = false; btn.textContent = '🤖 Rédiger avec Thomas'; }
        });
        root.querySelector('#emc-send').addEventListener('click', async () => {
            const to = root.querySelector('#emc-to').value.trim();
            const subject = root.querySelector('#emc-subject').value.trim();
            const body = root.querySelector('#emc-body').value.trim();
            if (!to || !subject || !body) { toast('Destinataire, objet et corps requis.', 'err'); return; }
            if (!confirmBox(`Envoyer réellement cet e-mail à ${to} ?`)) return;
            try {
                await api('POST', '/api/emailing/send', {
                    accountId: root.querySelector('#emc-account').value, to, subject, body
                });
                toast(`E-mail envoyé à ${to} ✅`, 'ok');
                root.querySelector('#emc-body').value = '';
            } catch (e) { toast(e.message, 'err'); }
        });
    }

    // ============================================================
    // 6. LISTES DE CONTACTS (partagées avec la téléphonie)
    // ============================================================
    async function renderLists(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { lists, shared } = await api('GET', '/api/emailing/lists');
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head wrap"><div><h2>📋 Listes de contacts (partagées)</h2>
            <div class="muted">${shared ? 'Même base que la téléphonie : aucune duplication. L\'import et la gestion des contacts se font dans la rubrique téléphonie.' : 'Base de contacts indisponible.'}</div></div>
            <a class="btn" href="#tel-lists">📋 Gérer les listes</a></div>
        </div>
        <div class="card mt"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Liste</th><th>Contacts</th><th>Avec e-mail</th><th>E-mail + consentement</th></tr></thead>
            <tbody>${lists.length ? lists.map(l => `
                <tr><td><b>${esc(l.name)}</b></td><td>${nf(l.count ?? l.contactCount ?? '—')}</td>
                <td>${nf(l.withEmail)}</td><td>${nf(l.consentEmail)} ${l.consentEmail ? pill('prête pour campagne', 'green') : pill('consentements à collecter', 'amber')}</td></tr>`).join('')
                : `<tr><td colspan="4">${emptyBox('Aucune liste de contacts. Créez-en une dans Téléphonie → Listes de contacts.')}</td></tr>`}</tbody>
        </table></div></div>
        <div class="note mt">ℹ️ Seuls les contacts avec une adresse e-mail valide ET un consentement explicite peuvent recevoir une campagne e-mail. Les exclusions téléphonie et e-mail sont respectées.</div>`;
    }

    // ============================================================
    // 7. CAMPAGNES
    // ============================================================
    async function renderCampaigns(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const [{ campaigns }, { lists }, cfg] = await Promise.all([
            api('GET', '/api/emailing/campaigns'),
            api('GET', '/api/emailing/lists'),
            loadConfig(true)
        ]);
        const accounts = cfg.accounts || [];
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head"><h2>📨 Nouvelle campagne e-mail</h2></div>
            <div class="grid grid-3">
                <label class="fld"><span>Nom</span><input class="input" id="ec-name" placeholder="Ex. : Lancement ville de Lyon"></label>
                <label class="fld"><span>Compte d'envoi</span><select class="input" id="ec-account">
                    ${accounts.map(a => `<option value="${esc(a.id)}">${esc(a.label || a.email)}</option>`).join('')}</select></label>
                <label class="fld"><span>Listes de contacts</span><select class="input" id="ec-lists" multiple size="3">
                    ${lists.map(l => `<option value="${esc(l.id)}">${esc(l.name)} (${l.consentEmail} éligibles)</option>`).join('')}</select></label>
            </div>
            <label class="fld"><span>Objectif (ce que Thomas doit accomplir)</span>
                <textarea class="input" id="ec-objective" rows="2" placeholder="Ex. : recontacter les leads de notre pub Instagram « bureau réglable » et leur proposer de finaliser leur commande"></textarea></label>
            <label class="fld"><span>Instructions (facultatif)</span>
                <textarea class="input" id="ec-instructions" rows="2" placeholder="Ton, points à mentionner, appel à l'action…"></textarea></label>
            <div class="grid grid-4">
                <label class="fld"><span>Ton</span><select class="input" id="ec-tone"><option>professionnel</option><option>chaleureux</option><option>direct</option><option>formel</option></select></label>
                <label class="fld"><span>Max / heure</span><input class="input" id="ec-perhour" type="number" value="10" min="1" max="100"></label>
                <label class="fld"><span>Max / jour</span><input class="input" id="ec-perday" type="number" value="50" min="1" max="500"></label>
                <label class="fld"><span>Relances max</span><input class="input" id="ec-followups" type="number" value="2" min="0" max="5"></label>
            </div>
            <div class="grid grid-4">
                <label class="fld"><span>Délai relance (jours)</span><input class="input" id="ec-delay" type="number" value="3" min="1" max="30"></label>
                <label class="fld"><span>Fenêtre début (h)</span><input class="input" id="ec-wstart" type="number" value="9" min="0" max="23"></label>
                <label class="fld"><span>Fenêtre fin (h)</span><input class="input" id="ec-wend" type="number" value="18" min="1" max="24"></label>
                <label class="fld"><span>Budget max (€, 0 = illimité)</span><input class="input" id="ec-budget" type="number" value="0" min="0" step="0.5"></label>
            </div>
            <div class="btn-row"><button class="btn primary" id="ec-create">📝 Créer le brouillon</button></div>
            <div class="hint">La campagne est créée en brouillon : rien n'est envoyé. Vous pourrez vérifier l'éligibilité, générer un aperçu et envoyer un e-mail de test avant le démarrage explicite.</div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head wrap"><h2>Campagnes</h2><button class="btn sm ghost" id="ec-refresh">↻</button></div>
            <div id="ec-list">${campaigns.length ? campaigns.map(c => campaignCard(c)).join('') : emptyBox('Aucune campagne.')}</div>
        </div>`;

        function campaignCard(c) {
            const [label, cls] = CAMP_STATUS[c.status] || [c.status, ''];
            const s = c.stats || {};
            return `
            <div class="pending-card" data-camp="${esc(c.id)}">
                <div class="card-head wrap"><div><b>${esc(c.name)}</b> ${pill(label, cls)}
                <div class="muted small">${nf(s.envoyes || 0)} envoyés · ${nf(s.enValidation || 0)} en validation · ${nf(s.erreurs || 0)} erreurs · coût ${money(s.cout || 0)}${c.budget ? ` / ${c.budget} €` : ''}</div></div></div>
                <div class="btn-row wrap">
                    <button class="btn sm" data-preflight="${esc(c.id)}">🔍 Vérifier</button>
                    <button class="btn sm" data-preview="${esc(c.id)}">👁️ Aperçu IA</button>
                    <button class="btn sm" data-testmail="${esc(c.id)}">📧 E-mail de test</button>
                    ${['brouillon', 'pause', 'programmee'].includes(c.status) ? `<button class="btn sm primary" data-start="${esc(c.id)}">▶️ Démarrer</button>` : ''}
                    ${c.status === 'active' ? `<button class="btn sm" data-pause="${esc(c.id)}">⏸ Pause</button>` : ''}
                    ${c.status === 'pause' ? `<button class="btn sm primary" data-resume="${esc(c.id)}">▶️ Reprendre</button>` : ''}
                    ${['active', 'pause'].includes(c.status) ? `<button class="btn sm danger" data-stop="${esc(c.id)}">🛑 Arrêter</button>` : ''}
                    <a class="btn sm ghost" href="${window.appPath(`/api/emailing/campaigns/${encodeURIComponent(c.id)}/export`)}">⬇️ Export CSV</a>
                    <button class="btn sm ghost" data-dup="${esc(c.id)}">📑 Dupliquer</button>
                </div>
                <div class="em-camp-detail" id="ecd-${esc(c.id)}"></div>
            </div>`;
        }

        root.querySelector('#ec-create').addEventListener('click', async () => {
            const name = root.querySelector('#ec-name').value.trim();
            if (!name) { toast('Nom de campagne requis.', 'err'); return; }
            const listIds = [...root.querySelector('#ec-lists').selectedOptions].map(o => o.value);
            try {
                await api('POST', '/api/emailing/campaigns', {
                    name, accountId: root.querySelector('#ec-account').value, listIds,
                    objective: root.querySelector('#ec-objective').value,
                    instructions: root.querySelector('#ec-instructions').value,
                    tone: root.querySelector('#ec-tone').value,
                    maxPerHour: +root.querySelector('#ec-perhour').value,
                    maxPerDay: +root.querySelector('#ec-perday').value,
                    maxFollowups: +root.querySelector('#ec-followups').value,
                    followupDelayDays: +root.querySelector('#ec-delay').value,
                    windowStart: +root.querySelector('#ec-wstart').value,
                    windowEnd: +root.querySelector('#ec-wend').value,
                    budget: +root.querySelector('#ec-budget').value
                });
                toast('Brouillon créé — vérifiez-le avant démarrage.', 'ok');
                renderCampaigns(root);
            } catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#ec-refresh').addEventListener('click', () => renderCampaigns(root));

        const detail = (id) => root.querySelector(`#ecd-${CSS.escape(id)}`);
        // onclick (et non addEventListener) : root est conservé d'un affichage à l'autre,
        // un écouteur ajouté à chaque affichage ferait agir chaque clic plusieurs fois.
        root.onclick = async (ev) => {
            const b = ev.target.closest('button'); if (!b) return;
            const d = b.dataset;
            try {
                if (d.preflight) {
                    const r = await api('POST', `/api/emailing/campaigns/${d.preflight}/preflight`);
                    detail(d.preflight).innerHTML = `<div class="note ${r.ok ? 'ok' : 'warn'} mt-sm">
                        ${r.ok ? '✅ Prête au démarrage.' : '⚠️ ' + r.errors.map(esc).join('<br>⚠️ ')}
                        <br>Contacts : ${r.estimate.contacts} · Éligibles : <b>${r.estimate.eligibles}</b> · Sans consentement : ${r.estimate.sansConsentement} · Exclus : ${r.estimate.exclus}
                        · Coût estimé : <b>${r.estimate.coutEstime} €</b></div>`;
                } else if (d.preview) {
                    detail(d.preview).innerHTML = '<div class="muted mt-sm">⏳ Rédaction des exemples…</div>';
                    const r = await api('POST', `/api/emailing/campaigns/${d.preview}/preview`, { count: 2 });
                    if (!r.ok) throw new Error(r.error);
                    detail(d.preview).innerHTML = r.samples.map(s => s.error
                        ? `<div class="note warn mt-sm">${esc(s.to)} : ${esc(s.error)}</div>`
                        : `<div class="note mt-sm"><b>À : ${esc(s.to)}</b><br><b>Objet : ${esc(s.subject)}</b><br>${esc(s.body.slice(0, 600)).replace(/\n/g, '<br>')}${s.body.length > 600 ? '…' : ''}</div>`).join('');
                } else if (d.testmail) {
                    const email = prompt('Adresse e-mail pour recevoir l\'e-mail de test :');
                    if (!email) return;
                    const r = await api('POST', `/api/emailing/campaigns/${d.testmail}/test-email`, { email });
                    if (!r.ok) throw new Error(r.error);
                    toast(`E-mail de test envoyé à ${email} ✅`, 'ok');
                } else if (d.start) {
                    if (!confirmBox('▶️ Démarrer réellement cette campagne ?\n\nLes e-mails seront envoyés selon le mode du moteur (automatique ou validation).')) return;
                    const r = await api('POST', `/api/emailing/campaigns/${d.start}/start`);
                    if (!r.ok) throw new Error(r.error);
                    toast('Campagne démarrée.', 'ok'); renderCampaigns(root);
                } else if (d.pause) { await api('POST', `/api/emailing/campaigns/${d.pause}/pause`); toast('En pause.', 'ok'); renderCampaigns(root); }
                else if (d.resume) { await api('POST', `/api/emailing/campaigns/${d.resume}/resume`); toast('Reprise.', 'ok'); renderCampaigns(root); }
                else if (d.stop) {
                    if (!confirmBox('🛑 Arrêter DÉFINITIVEMENT cette campagne ?')) return;
                    await api('POST', `/api/emailing/campaigns/${d.stop}/stop`); toast('Arrêtée.', 'ok'); renderCampaigns(root);
                } else if (d.dup) { await api('POST', `/api/emailing/campaigns/${d.dup}/duplicate`); toast('Dupliquée (brouillon).', 'ok'); renderCampaigns(root); }
            } catch (e) { toast(e.message, 'err'); }
        };
    }

    // ============================================================
    // 8. RELANCES
    // ============================================================
    async function renderFollowups(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { followups } = await api('GET', '/api/emailing/followups');
        const STATUS = { programme: ['Programmée', 'amber'], envoye: ['Proposée', 'green'], suspendu: ['Suspendue (réponse reçue)', ''], annule: ['Annulée', 'red'], erreur: ['Erreur', 'red'] };
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head"><h2>🔁 Programmer une relance manuelle</h2></div>
            <div class="grid grid-4">
                <label class="fld"><span>Adresse e-mail</span><input class="input" id="ef-email" type="email"></label>
                <label class="fld"><span>Motif</span><input class="input" id="ef-reason" placeholder="Ex. : pas de réponse au devis"></label>
                <label class="fld"><span>Délai (jours)</span><input class="input" id="ef-delay" type="number" value="3" min="1" max="30"></label>
                <label class="fld"><span>&nbsp;</span><button class="btn primary" id="ef-add">➕ Programmer</button></label>
            </div>
            <div class="hint">Chaque relance est rédigée par Thomas et passe par la file de validation. Si le contact répond entre-temps, elle est annulée automatiquement.</div>
        </div>
        <div class="card mt"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Adresse</th><th>Motif</th><th>Prévue le</th><th>Statut</th><th></th></tr></thead>
            <tbody>${followups.length ? followups.map(f => { const [l, c] = STATUS[f.status] || [f.status, '']; return `
                <tr><td><b>${esc(f.email)}</b></td><td>${esc(f.reason)}</td><td class="muted">${fmtDate(f.at)}</td><td>${pill(l, c)}</td>
                <td>${f.status === 'programme' ? `<button class="btn sm danger ghost" data-cancel="${esc(f.id)}">Annuler</button>` : ''}</td></tr>`; }).join('')
                : `<tr><td colspan="5">${emptyBox('Aucune relance.')}</td></tr>`}</tbody>
        </table></div></div>`;
        root.querySelector('#ef-add').addEventListener('click', async () => {
            try {
                await api('POST', '/api/emailing/followups', {
                    email: root.querySelector('#ef-email').value,
                    reason: root.querySelector('#ef-reason').value,
                    delayDays: +root.querySelector('#ef-delay').value
                });
                toast('Relance programmée.', 'ok'); renderFollowups(root);
            } catch (e) { toast(e.message, 'err'); }
        });
        $$('[data-cancel]', root).forEach(b => b.addEventListener('click', async () => {
            try { await api('POST', `/api/emailing/followups/${encodeURIComponent(b.dataset.cancel)}/cancel`); toast('Annulée.', 'ok'); renderFollowups(root); }
            catch (e) { toast(e.message, 'err'); }
        }));
    }

    // ============================================================
    // 9. MODÈLES
    // ============================================================
    async function renderTemplates(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { templates } = await api('GET', '/api/emailing/templates');
        root.innerHTML = `
        <div class="grid grid-2">
            <div class="card card-pad">
                <div class="card-head"><h2>📝 Nouveau modèle</h2></div>
                <input type="hidden" id="et-id">
                <label class="fld"><span>Nom</span><input class="input" id="et-name"></label>
                <label class="fld"><span>Objet (facultatif)</span><input class="input" id="et-subject"></label>
                <label class="fld"><span>Corps de référence</span><textarea class="input mono" id="et-body" rows="10"></textarea></label>
                <div class="btn-row"><button class="btn primary" id="et-save">💾 Enregistrer</button>
                <button class="btn ghost" id="et-reset">↺ Réinitialiser</button></div>
                <div class="hint">Thomas s'inspire du modèle et le personnalise pour chaque destinataire — il ne le copie jamais tel quel.</div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Modèles enregistrés</h2></div>
                ${templates.length ? templates.map(t => `
                <div class="pending-card">
                    <b>${esc(t.name)}</b> <span class="muted small">${esc(t.kind || '')}</span>
                    <div class="muted small">${esc(t.subject || '(objet généré)')}</div>
                    <div class="btn-row"><button class="btn sm" data-edit="${esc(t.id)}">✏️ Modifier</button>
                    <button class="btn sm danger ghost" data-del="${esc(t.id)}">🗑️</button></div>
                </div>`).join('') : emptyBox('Aucun modèle.')}
            </div>
        </div>`;
        const all = templates;
        root.querySelector('#et-save').addEventListener('click', async () => {
            try {
                await api('POST', '/api/emailing/templates', {
                    id: root.querySelector('#et-id').value || undefined,
                    name: root.querySelector('#et-name').value,
                    subject: root.querySelector('#et-subject').value,
                    body: root.querySelector('#et-body').value
                });
                toast('Modèle enregistré.', 'ok'); renderTemplates(root);
            } catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#et-reset').addEventListener('click', () => {
            ['et-id', 'et-name', 'et-subject', 'et-body'].forEach(id => { root.querySelector('#' + id).value = ''; });
        });
        $$('[data-edit]', root).forEach(b => b.addEventListener('click', () => {
            const t = all.find(x => x.id === b.dataset.edit); if (!t) return;
            root.querySelector('#et-id').value = t.id;
            root.querySelector('#et-name').value = t.name;
            root.querySelector('#et-subject').value = t.subject || '';
            root.querySelector('#et-body').value = t.body || '';
        }));
        $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
            if (!confirmBox('Supprimer ce modèle ?')) return;
            try { await api('DELETE', `/api/emailing/templates/${encodeURIComponent(b.dataset.del)}`); toast('Supprimé.', 'ok'); renderTemplates(root); }
            catch (e) { toast(e.message, 'err'); }
        }));
    }

    // ============================================================
    // 10. COMPTES (guides de connexion intégrés)
    // ============================================================
    const PROVIDER_PRESETS = {
        gmail: { label: 'Gmail / Google Workspace', imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
            guide: ['Activez la validation en 2 étapes sur myaccount.google.com/security', 'Créez un mot de passe d\'application : myaccount.google.com/apppasswords', 'Collez ce mot de passe de 16 lettres (pas votre mot de passe habituel) dans les champs IMAP et SMTP ci-dessous', 'Si la lecture échoue, activez IMAP dans Gmail → Paramètres → Transfert et POP/IMAP'] },
        outlook: { label: 'Outlook / Microsoft 365', imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp.office365.com', port: 587, secure: false },
            guide: ['Sans double authentification : votre mot de passe habituel peut suffire', 'Avec double authentification : créez un mot de passe d\'application sur account.live.com/proofs/AppPassword', 'Si IMAP est refusé, votre administrateur Microsoft 365 doit l\'activer pour cette boîte'] },
        ovh: { label: 'OVH / MX Plan', imap: { host: 'ssl0.ovh.net', port: 993, secure: true }, smtp: { host: 'ssl0.ovh.net', port: 465, secure: true },
            guide: ['Utilisez l\'adresse e-mail complète comme identifiant', 'Le mot de passe est celui défini dans l\'espace client OVH → E-mails → votre adresse'] },
        custom: { label: 'IMAP / SMTP générique', imap: { host: '', port: 993, secure: true }, smtp: { host: '', port: 465, secure: true },
            guide: ['Renseignez les hôtes et ports fournis par votre hébergeur de messagerie', 'IMAP : port 993 (SSL) en standard · SMTP : port 465 (SSL) ou 587 (STARTTLS)', 'L\'identifiant est généralement l\'adresse e-mail complète'] }
    };

    async function renderAccounts(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const cfg = await loadConfig(true);
        const accounts = cfg.accounts || [];
        root.innerHTML = `
        <div class="grid grid-2">
            <div class="card card-pad">
                <div class="card-head"><h2>📬 Connecter une adresse e-mail</h2></div>
                <input type="hidden" id="ea-id">
                <label class="fld"><span>Fournisseur (remplit les serveurs automatiquement)</span>
                    <select class="input" id="ea-preset">${Object.entries(PROVIDER_PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
                <div class="note mt-sm" id="ea-guide"></div>
                <div class="grid grid-2">
                    <label class="fld"><span>Nom affiché</span><input class="input" id="ea-label" placeholder="Thomas Mini Lead Center"></label>
                    <label class="fld"><span>Adresse e-mail</span><input class="input" id="ea-email" type="email" placeholder="contact@leadcenter.com"></label>
                </div>
                <div class="grid grid-2">
                    <label class="fld"><span>Serveur IMAP</span><input class="input" id="ea-imap-host"></label>
                    <label class="fld"><span>Port IMAP</span><input class="input" id="ea-imap-port" type="number" value="993"></label>
                </div>
                <label class="fld"><span>Mot de passe IMAP (d'application)</span><input class="input" id="ea-imap-pass" type="password" placeholder="laisser vide = inchangé"></label>
                <div class="grid grid-2">
                    <label class="fld"><span>Serveur SMTP</span><input class="input" id="ea-smtp-host"></label>
                    <label class="fld"><span>Port SMTP</span><input class="input" id="ea-smtp-port" type="number" value="465"></label>
                </div>
                <label class="fld"><span>Mot de passe SMTP (d'application)</span><input class="input" id="ea-smtp-pass" type="password" placeholder="laisser vide = inchangé"></label>
                <label class="fld"><span>Relevé de la boîte (minutes)</span><input class="input" id="ea-poll" type="number" value="5" min="1" max="60"></label>
                <div class="btn-row">
                    <button class="btn primary" id="ea-save">💾 Enregistrer</button>
                    <button class="btn ghost" id="ea-reset">↺ Nouveau compte</button>
                </div>
                <div class="hint">Les mots de passe sont stockés localement sur ce serveur et ne sont jamais renvoyés à l'interface (champs masqués). Aucune donnée ne transite par un tiers autre que votre fournisseur de messagerie.</div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Comptes configurés</h2></div>
                ${accounts.length ? accounts.map(a => `
                <div class="pending-card" data-acc="${esc(a.id)}">
                    <div class="card-head wrap"><div><b>${esc(a.label || a.email)}</b> ${a.active !== false ? pill('actif', 'green') : pill('désactivé', '')}
                    <div class="muted small">${esc(a.email)} · IMAP ${esc(a.imap?.host || '—')} · SMTP ${esc(a.smtp?.host || '—')}</div></div></div>
                    <div class="btn-row wrap">
                        <button class="btn sm" data-test="${esc(a.id)}">🔌 Tester IMAP + SMTP</button>
                        <button class="btn sm" data-check="${esc(a.id)}">🔄 Relever maintenant</button>
                        <button class="btn sm ghost" data-editacc="${esc(a.id)}">✏️ Modifier</button>
                        <button class="btn sm danger ghost" data-delacc="${esc(a.id)}">🗑️</button>
                    </div>
                    <div class="em-acc-result" id="ear-${esc(a.id)}"></div>
                </div>`).join('') : emptyBox('Aucun compte. Connectez votre première adresse avec le formulaire ci-contre.')}
            </div>
        </div>`;

        const presetSel = root.querySelector('#ea-preset');
        function applyPreset() {
            const p = PROVIDER_PRESETS[presetSel.value];
            if (p.imap.host) root.querySelector('#ea-imap-host').value = p.imap.host;
            root.querySelector('#ea-imap-port').value = p.imap.port;
            if (p.smtp.host) root.querySelector('#ea-smtp-host').value = p.smtp.host;
            root.querySelector('#ea-smtp-port').value = p.smtp.port;
            root.querySelector('#ea-guide').innerHTML = `<b>Guide ${esc(p.label)} :</b><ol>${p.guide.map(g => `<li>${esc(g)}</li>`).join('')}</ol>`;
        }
        presetSel.addEventListener('change', applyPreset);
        applyPreset();

        root.querySelector('#ea-reset').addEventListener('click', () => {
            ['ea-id', 'ea-label', 'ea-email', 'ea-imap-pass', 'ea-smtp-pass'].forEach(id => { root.querySelector('#' + id).value = ''; });
        });
        root.querySelector('#ea-save').addEventListener('click', async () => {
            const email = root.querySelector('#ea-email').value.trim();
            const user = email;
            try {
                await api('POST', '/api/emailing/accounts', {
                    id: root.querySelector('#ea-id').value || undefined,
                    label: root.querySelector('#ea-label').value,
                    email,
                    imap: { host: root.querySelector('#ea-imap-host').value, port: +root.querySelector('#ea-imap-port').value, secure: true, user, pass: root.querySelector('#ea-imap-pass').value },
                    smtp: { host: root.querySelector('#ea-smtp-host').value, port: +root.querySelector('#ea-smtp-port').value, secure: +root.querySelector('#ea-smtp-port').value === 465, user, pass: root.querySelector('#ea-smtp-pass').value },
                    pollMinutes: +root.querySelector('#ea-poll').value
                });
                toast('Compte enregistré.', 'ok'); configCache = null; renderAccounts(root);
            } catch (e) { toast(e.message, 'err'); }
        });
        // onclick : un seul gestionnaire, même après plusieurs affichages (voir renderCampaigns)
        root.onclick = async (ev) => {
            const b = ev.target.closest('button'); if (!b) return;
            const d = b.dataset;
            try {
                if (d.test) {
                    const box = root.querySelector(`#ear-${CSS.escape(d.test)}`);
                    box.innerHTML = '<div class="muted mt-sm">⏳ Test en cours (jusqu\'à 15 s)…</div>';
                    const r = await api('POST', `/api/emailing/accounts/${d.test}/test`);
                    box.innerHTML = `<div class="note ${r.imap?.ok && r.smtp?.ok ? 'ok' : 'warn'} mt-sm">
                        IMAP : ${r.imap?.ok ? `✅ ${r.imap.messages} messages (${r.imap.unseen} non lus)` : `❌ ${esc(r.imap?.error || 'échec')}`}<br>
                        SMTP : ${r.smtp?.ok ? '✅ prêt à envoyer' : `❌ ${esc(r.smtp?.error || 'échec')}`}</div>`;
                } else if (d.check) {
                    b.disabled = true;
                    const r = await api('POST', `/api/emailing/accounts/${d.check}/check`);
                    b.disabled = false;
                    if (!r.ok) throw new Error(r.error);
                    toast(`Relevé terminé : ${r.found} message(s) neuf(s) traité(s).`, 'ok');
                } else if (d.editacc) {
                    const a = accounts.find(x => x.id === d.editacc); if (!a) return;
                    root.querySelector('#ea-id').value = a.id;
                    root.querySelector('#ea-label').value = a.label || '';
                    root.querySelector('#ea-email').value = a.email;
                    root.querySelector('#ea-imap-host').value = a.imap?.host || '';
                    root.querySelector('#ea-imap-port').value = a.imap?.port || 993;
                    root.querySelector('#ea-smtp-host').value = a.smtp?.host || '';
                    root.querySelector('#ea-smtp-port').value = a.smtp?.port || 465;
                    root.querySelector('#ea-poll').value = a.pollMinutes || 5;
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } else if (d.delacc) {
                    if (!confirmBox('Supprimer ce compte ? La surveillance associée s\'arrêtera.')) return;
                    await api('DELETE', `/api/emailing/accounts/${d.delacc}`);
                    toast('Supprimé.', 'ok'); configCache = null; renderAccounts(root);
                }
            } catch (e) { toast(e.message, 'err'); }
        };
    }

    // ============================================================
    // 11. CONFIGURATION
    // ============================================================
    async function renderConfig(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const cfg = await loadConfig(true);
        const NOTIF_LABELS = {
            new_important: 'Nouvel e-mail important', new_prospect: 'Nouveau prospect', reply_received: 'Réponse automatique envoyée',
            interested: 'Contact intéressé', callback_requested: 'Rappel demandé', validation_needed: 'Réponse à valider',
            urgent: 'Urgent', manual_needed: 'Action requise', campaign_started: 'Campagne démarrée',
            campaign_done: 'Campagne terminée', send_failed: 'Échec d\'envoi', conn_error: 'Erreur de connexion boîte',
            budget_warning: 'Budget bientôt atteint', budget_exceeded: 'Budget dépassé'
        };
        root.innerHTML = `
        <div class="grid grid-2">
            <div class="card card-pad">
                <div class="card-head"><h2>⚙️ Moteur &amp; mode de réponse</h2></div>
                <label class="fld"><span>Mode de fonctionnement</span>
                    <select class="input" id="ecf-mode">
                        <option value="auto" ${cfg.engine.mode === 'auto' ? 'selected' : ''}>🤖 Automatique — Thomas répond seul aux demandes simples</option>
                        <option value="validation" ${cfg.engine.mode === 'validation' ? 'selected' : ''}>✋ Validation — chaque réponse attend votre accord</option>
                        <option value="observation" ${cfg.engine.mode === 'observation' ? 'selected' : ''}>👁️ Observation — analyse et résumés seulement</option>
                    </select></label>
                <label class="check"><input type="checkbox" id="ecf-autosimple" ${cfg.rules.autoForSimple ? 'checked' : ''}> <span>Réponses automatiques aux demandes simples (en mode automatique)</span></label>
                <label class="check"><input type="checkbox" id="ecf-sensitive" ${cfg.rules.sensitiveToValidation ? 'checked' : ''}> <span>Sujets sensibles (litige, paiement, données) toujours en validation</span></label>
                <div class="grid grid-2">
                    <label class="fld"><span>Envois max / heure</span><input class="input" id="ecf-maxhour" type="number" value="${cfg.limits.maxPerHour}" min="1"></label>
                    <label class="fld"><span>Envois max / jour</span><input class="input" id="ecf-maxday" type="number" value="${cfg.limits.maxPerDay}" min="1"></label>
                </div>
                <div class="grid grid-2">
                    <label class="fld"><span>Budget / jour (€, 0 = illimité)</span><input class="input" id="ecf-budday" type="number" value="${cfg.limits.budgetPerDay}" min="0" step="0.5"></label>
                    <label class="fld"><span>Budget / mois (€, 0 = illimité)</span><input class="input" id="ecf-budmonth" type="number" value="${cfg.limits.budgetPerMonth}" min="0" step="1"></label>
                </div>
                <div class="grid grid-2">
                    <label class="fld"><span>Pièces jointes max (Mo)</span><input class="input" id="ecf-attmb" type="number" value="${cfg.attachments.maxMB}" min="1" max="25"></label>
                    <label class="fld"><span>Conservation PJ (jours)</span><input class="input" id="ecf-attdays" type="number" value="${cfg.attachments.retentionDays}" min="1" max="365"></label>
                </div>
                <div class="btn-row"><button class="btn primary" id="ecf-save">💾 Enregistrer</button></div>
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>🔔 Notifications Telegram</h2></div>
                ${Object.entries(NOTIF_LABELS).map(([k, label]) => `
                <label class="check"><input type="checkbox" data-notif="${k}" ${cfg.notifications[k] ? 'checked' : ''}> <span>${esc(label)}</span></label>`).join('')}
                <div class="note mt-sm">Les réponses à valider peuvent aussi être envoyées / rejetées directement depuis Telegram (boutons ✅ / ❌).</div>
                <div class="card-head mt"><h2>💶 Tarifs de référence (estimation des coûts)</h2></div>
                <div class="grid grid-2">
                    <label class="fld"><span>Entrées LLM (€ / M jetons)</span><input class="input" id="ecf-tin" type="number" value="${cfg.tariffs.llmInPerMillion}" step="0.01" min="0"></label>
                    <label class="fld"><span>Sorties LLM (€ / M jetons)</span><input class="input" id="ecf-tout" type="number" value="${cfg.tariffs.llmOutPerMillion}" step="0.01" min="0"></label>
                </div>
            </div>
        </div>
        <div class="card card-pad mt">
            <div class="card-head"><h2>🚫 Exclusions (désinscriptions)</h2></div>
            <div class="muted small mb-sm">Ces adresses ne recevront plus jamais d'e-mail de Thomas. Leurs relances sont annulées automatiquement.</div>
            <div id="ecf-exclusions"><div class="muted">Chargement…</div></div>
            <div class="btn-row mt-sm">
                <input class="input" id="ecf-excl-email" type="email" placeholder="adresse@exemple.com" style="max-width:280px">
                <button class="btn" id="ecf-excl-add">🚫 Exclure</button>
            </div>
        </div>`;

        async function loadExclusions() {
            const { exclusions } = await api('GET', '/api/emailing/exclusions');
            root.querySelector('#ecf-exclusions').innerHTML = exclusions.length ? exclusions.map(x => `
                <div class="feed-item"><span class="feed-ic">🚫</span><span class="grow"><b>${esc(x.email)}</b> <span class="muted small">${esc(x.reason || x.source)} · ${fmtDate(x.at)}</span></span>
                <button class="btn sm ghost" data-unexcl="${esc(x.email)}">Réintégrer</button></div>`).join('') : emptyBox('Aucune exclusion.');
            $$('[data-unexcl]', root).forEach(b => b.addEventListener('click', async () => {
                try { await api('DELETE', `/api/emailing/exclusions/${encodeURIComponent(b.dataset.unexcl)}`); toast('Réintégré.', 'ok'); loadExclusions(); }
                catch (e) { toast(e.message, 'err'); }
            }));
        }
        loadExclusions();

        root.querySelector('#ecf-excl-add').addEventListener('click', async () => {
            const email = root.querySelector('#ecf-excl-email').value.trim();
            if (!email) return;
            try { await api('POST', '/api/emailing/exclusions', { email, reason: 'Exclusion manuelle' }); toast('Exclu.', 'ok'); loadExclusions(); }
            catch (e) { toast(e.message, 'err'); }
        });
        root.querySelector('#ecf-save').addEventListener('click', async () => {
            const notifications = {};
            $$('[data-notif]', root).forEach(cb => { notifications[cb.dataset.notif] = cb.checked; });
            try {
                await api('POST', '/api/emailing/config', {
                    engine: { mode: root.querySelector('#ecf-mode').value },
                    rules: {
                        autoForSimple: root.querySelector('#ecf-autosimple').checked,
                        sensitiveToValidation: root.querySelector('#ecf-sensitive').checked
                    },
                    limits: {
                        maxPerHour: +root.querySelector('#ecf-maxhour').value,
                        maxPerDay: +root.querySelector('#ecf-maxday').value,
                        budgetPerDay: +root.querySelector('#ecf-budday').value,
                        budgetPerMonth: +root.querySelector('#ecf-budmonth').value
                    },
                    attachments: {
                        maxMB: +root.querySelector('#ecf-attmb').value,
                        retentionDays: +root.querySelector('#ecf-attdays').value
                    },
                    tariffs: {
                        llmInPerMillion: +root.querySelector('#ecf-tin').value,
                        llmOutPerMillion: +root.querySelector('#ecf-tout').value
                    },
                    notifications
                });
                configCache = null;
                toast('Configuration enregistrée.', 'ok');
            } catch (e) { toast(e.message, 'err'); }
        });
    }

    // ============================================================
    // 12. HISTORIQUE (journal d'activité)
    // ============================================================
    async function renderHistory(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { activity } = await api('GET', '/api/emailing/activity');
        const ICONS = {
            envoye: '📤', validation: '✋', relance_proposee: '🔁', relance_annulee: '🔁', campagne: '📨',
            compte: '📬', moteur: '⚙️', optout: '🚫', exclu: '🚫', exclusion: '🚫',
            erreur_envoi: '❌', erreur_imap: '🔌', erreur_analyse: '⚠️', erreur_parse: '⚠️',
            auto_ignore: '🤖', rejet: '❌', doublon: '🔁'
        };
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head wrap"><div><h2>🕘 Journal d'activité</h2>
            <div class="muted">Tous les événements du module e-mailing (envois, validations, erreurs, exclusions).</div></div>
            <button class="btn sm ghost" id="eh-refresh">↻</button></div>
            <div class="feed">${activity.length ? activity.map(a => `
                <div class="feed-item"><span class="feed-ic">${ICONS[a.kind] || '•'}</span>
                <span class="grow">${esc(a.text)}</span><span class="muted">${fmtDate(a.at)}</span></div>`).join('') : emptyBox('Aucun événement.')}</div>
        </div>`;
        root.querySelector('#eh-refresh').addEventListener('click', () => renderHistory(root));
    }

    // ============================================================
    // 13. COÛTS
    // ============================================================
    async function renderCosts(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { budget, totals, tariffs, entries } = await api('GET', '/api/emailing/costs');
        root.innerHTML = `
        <div class="grid grid-4">
            <div class="stat"><div class="ic orange">💶</div><div class="val">${money(totals.today)}</div><div class="lbl">Aujourd'hui</div><div class="sub">${budget.dayLimit ? `limite ${budget.dayLimit} €` : 'sans limite'}</div></div>
            <div class="stat"><div class="ic blue">📅</div><div class="val">${money(totals.month)}</div><div class="lbl">Ce mois</div><div class="sub">${budget.monthLimit ? `limite ${budget.monthLimit} €` : 'sans limite'}</div></div>
            <div class="stat"><div class="ic green">🧮</div><div class="val">${money(totals.all)}</div><div class="lbl">Total (estimé)</div></div>
            <div class="stat"><div class="ic amber">⚙️</div><div class="val">${nf(entries.length)}</div><div class="lbl">Opérations comptées</div></div>
        </div>
        <div class="note mt">Estimations basées sur les tarifs de référence configurables (Configuration e-mailing) : ${tariffs.llmInPerMillion} € / M jetons en entrée, ${tariffs.llmOutPerMillion} € / M en sortie. L'e-mail lui-même (SMTP) n'a pas de coût unitaire chez la plupart des fournisseurs.</div>
        <div class="card mt"><div class="tbl-wrap"><table class="tbl">
            <thead><tr><th>Date</th><th>Type</th><th>Détail</th><th>Jetons</th><th>Coût</th></tr></thead>
            <tbody>${entries.length ? entries.map(e => `
                <tr><td class="muted">${fmtDate(e.at)}</td><td>${esc(e.kind)}</td><td>${esc(e.detail)}</td>
                <td class="muted">${nf((e.tokensIn || 0) + (e.tokensOut || 0))}</td><td>${money(e.amount)}</td></tr>`).join('')
                : `<tr><td colspan="5">${emptyBox('Aucune consommation enregistrée.')}</td></tr>`}</tbody>
        </table></div></div>`;
    }

    // ============================================================
    // 14. RAPPORTS
    // ============================================================
    async function renderReports(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const r = await api('GET', '/api/emailing/reports');
        const intents = Object.entries(r.parIntent).sort((a, b) => b[1] - a[1]);
        const max = Math.max(1, ...intents.map(([, n]) => n));
        root.innerHTML = `
        <div class="grid grid-4">
            <div class="stat"><div class="ic blue">💬</div><div class="val">${nf(r.conversations)}</div><div class="lbl">Conversations</div></div>
            <div class="stat"><div class="ic green">📤</div><div class="val">${nf(r.envoyes)}</div><div class="lbl">Envois aujourd'hui</div></div>
            <div class="stat"><div class="ic red">🚫</div><div class="val">${nf(r.exclusions)}</div><div class="lbl">Exclusions</div></div>
            <div class="stat"><div class="ic orange">💶</div><div class="val">${money(r.budget.month)}</div><div class="lbl">Coût du mois</div></div>
        </div>
        <div class="grid grid-2 mt">
            <div class="card card-pad">
                <div class="card-head"><h2>Répartition par nature de demande</h2></div>
                ${intents.length ? intents.map(([k, n]) => `
                    <div class="em-bar-row"><span class="em-bar-lbl">${esc(intentLabel(k))}</span>
                    <span class="em-bar-track"><span class="em-bar-fill" style="width:${Math.round(n / max * 100)}%"></span></span>
                    <b>${nf(n)}</b></div>`).join('') : emptyBox('Pas encore de données.')}
            </div>
            <div class="card card-pad">
                <div class="card-head"><h2>Campagnes</h2></div>
                ${r.campagnes.length ? r.campagnes.map(c => { const [l, cl] = CAMP_STATUS[c.status] || [c.status, '']; return `
                    <div class="conn-line"><span class="dot ${c.status === 'active' ? 'on' : ''}"></span><div><b>${esc(c.name)}</b> ${pill(l, cl)}
                    <div class="muted">${nf(c.stats?.envoyes || 0)} envoyés · ${nf(c.stats?.erreurs || 0)} erreurs · ${money(c.stats?.cout || 0)}</div></div></div>`; }).join('')
                    : emptyBox('Aucune campagne.')}
            </div>
        </div>`;
    }

    // ============================================================
    // 15. DIAGNOSTIC
    // ============================================================
    async function renderDiag(root) {
        root.innerHTML = '<div class="muted">Chargement…</div>';
        const { catalog, categories } = await api('GET', '/api/emailing/diagnostics');
        const byCat = {};
        for (const t of catalog) (byCat[t.category] = byCat[t.category] || []).push(t);
        const STATUS_PILL = { ok: ['OK', 'green'], fail: ['ÉCHEC', 'red'], skipped: ['NON CONFIGURÉ', ''], never: ['JAMAIS TESTÉ', ''] };
        root.innerHTML = `
        <div class="card card-pad">
            <div class="card-head wrap"><div><h2>🩺 Diagnostic e-mailing</h2>
            <div class="muted">${catalog.length} vérifications réelles. Les tests payants ne se lancent qu'avec votre accord ; l'envoi de test va uniquement vers l'adresse du compte elle-même.</div></div>
            <div class="btn-row">
                <button class="btn primary" id="ed-run-free">▶️ Tests gratuits</button>
                <button class="btn" id="ed-run-minor">▶️ Inclure tests mineurs (&lt; 0,01 €)</button>
                <button class="btn danger" id="ed-run-call">📧 Envoi test vers soi-même</button>
            </div></div>
        </div>
        ${Object.entries(byCat).map(([cat, tests]) => `
        <div class="card card-pad mt">
            <div class="card-head"><h2>${esc(categories[cat] || cat)}</h2></div>
            ${tests.map(t => { const [l, c] = STATUS_PILL[t.last?.status || 'never'] || STATUS_PILL.never; return `
            <div class="diag-row" data-test="${esc(t.id)}">
                <div class="grow">
                    <b>${esc(t.label)}</b> ${t.cost !== 'free' ? pill(t.cost === 'minor' ? 'symbolique' : 'envoi réel', 'amber') : ''}
                    <div class="muted small">${esc(t.desc)}</div>
                    ${t.costNote ? `<div class="muted small">💶 ${esc(t.costNote)}</div>` : ''}
                    <div class="diag-result" id="edr-${esc(t.id)}">${t.last ? `${pill(l, c)} <span class="muted small">${esc(t.last.detail || t.last.error || '')}${t.last.origin ? ` — origine : ${esc(t.last.origin)}` : ''}</span>${t.last.solution ? `<div class="note warn mt-sm">💡 ${esc(t.last.solution)}</div>` : ''}` : '<span class="muted small">Jamais exécuté.</span>'}</div>
                </div>
                <button class="btn sm ghost" data-run-one="${esc(t.id)}">▶️</button>
            </div>`; }).join('')}
        </div>`).join('')}`;

        function paintResults(results) {
            for (const r of results) {
                const box = root.querySelector(`#edr-${CSS.escape(r.id)}`);
                if (!box) continue;
                const [l, c] = STATUS_PILL[r.status] || STATUS_PILL.never;
                box.innerHTML = `${pill(l, c)} <span class="muted small">${esc(r.detail || r.error || '')}${r.origin ? ` — origine : ${esc(r.origin)}` : ''}${r.latencyMs != null ? ` (${r.latencyMs} ms)` : ''}</span>${r.solution ? `<div class="note warn mt-sm">💡 ${esc(r.solution)}</div>` : ''}`;
            }
        }
        async function runAll(opts) {
            const btns = $$('.btn', root).filter(b => b.id.startsWith('ed-run'));
            btns.forEach(b => { b.disabled = true; });
            try {
                const r = await api('POST', '/api/emailing/diagnostics/run', { all: true, ...opts });
                paintResults(r.results);
                const fails = r.results.filter(x => x.status === 'fail').length;
                toast(fails ? `${fails} test(s) en échec — voir les solutions.` : 'Tests terminés ✅', fails ? 'err' : 'ok');
            } catch (e) { toast(e.message, 'err'); }
            finally { btns.forEach(b => { b.disabled = false; }); }
        }
        root.querySelector('#ed-run-free').addEventListener('click', () => runAll({}));
        root.querySelector('#ed-run-minor').addEventListener('click', () => runAll({ allowMinor: true }));
        root.querySelector('#ed-run-call').addEventListener('click', () => {
            if (!confirmBox('📧 ENVOI RÉEL DE TEST\n\nUn e-mail de diagnostic sera envoyé du compte actif vers SA PROPRE adresse. Aucun tiers contacté.\n\nContinuer ?')) return;
            runAll({ allowMinor: true, allowCall: true });
        });
        $$('[data-run-one]', root).forEach(b => b.addEventListener('click', async () => {
            const t = catalog.find(x => x.id === b.dataset.runOne);
            const opts = { ids: [b.dataset.runOne] };
            if (t?.cost === 'minor') opts.allowMinor = true;
            if (t?.cost === 'call') {
                if (!confirmBox('📧 Envoi réel de test vers l\'adresse du compte elle-même. Continuer ?')) return;
                opts.allowCall = true;
            }
            try { const r = await api('POST', '/api/emailing/diagnostics/run', opts); paintResults(r.results); }
            catch (e) { toast(e.message, 'err'); }
        }));
    }

    // ============================================================
    // ROUTAGE
    // ============================================================
    const RENDERERS = {
        'em-dashboard': renderDashboard,
        'em-inbox': renderInbox,
        'em-sent': renderSent,
        'em-conversations': renderConversations,
        'em-compose': renderCompose,
        'em-lists': renderLists,
        'em-campaigns': renderCampaigns,
        'em-followups': renderFollowups,
        'em-templates': renderTemplates,
        'em-accounts': renderAccounts,
        'em-config': renderConfig,
        'em-history': renderHistory,
        'em-costs': renderCosts,
        'em-reports': renderReports,
        'em-diag': renderDiag
    };

    async function renderPage(name) {
        const root = $(`${name}-root`);
        if (!root) return;
        const fn = RENDERERS[name];
        if (!fn) return;
        try { await fn(root); }
        catch (e) { root.innerHTML = `<div class="card card-pad"><div class="note warn">⚠️ ${esc(e.message)}</div></div>`; }
    }

    document.addEventListener('vuepro:page', (e) => {
        const name = e.detail?.page || e.detail;
        if (typeof name === 'string' && name.startsWith('em-')) renderPage(name);
    });
    // Entrée directe par hash (rechargement sur une page e-mailing)
    if (location.hash.startsWith('#em-')) {
        const h = location.hash.slice(1);
        if (RENDERERS[h]) renderPage(h);
    }
})();
