'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : moteur de surveillance et de réponse.
//  - surveillance IMAP par compte (intervalle configurable, défaut 5 min)
//  - anti-boucle : jamais de réponse aux messages automatiques
//  - dédup fiable (persistant) : un Message-ID n'est jamais traité 2 fois
//  - 3 modes : auto / validation / observation
//  - arrêt d'urgence : bloque TOUT envoi immédiatement
//  - relances : vérification de l'état du prospect avant chaque envoi
// AUCUN envoi réel pendant les diagnostics (hors test payant vers soi-même).
// =====================================================================

const mailAccounts = require('./accounts');
const mailParser = require('./mail');
const { normalizeEmail, isEmail } = require('./store');

const DEFAULT_POLL_MINUTES = 5;

function createEmailEngine({
    store, brain, logger = console,
    shared = { context: async () => '', note: () => { } },
    notify = () => { },
    contactsStore = null, // listes de contacts de la téléphonie (réutilisées, pas de 2e base)
    trackCost = null      // (usage, model) => void — câblé sur les coûts emailing
}) {
    const timers = new Map();   // accountId -> interval
    let followupTimer = null;
    let running = false;
    const sendLog = [];         // timestamps des envois (limites horaire/journalière)
    const lastCheck = {};       // accountId -> { at, ok, error, found }

    // Hooks d'identification (fiche CRM, prospects Google Sheets) — posés par server.js
    let identifyHooks = { crm: null, prospects: null };
    function setIdentifyHooks(hooks) {
        identifyHooks = { ...identifyHooks, ...(hooks || {}) };
    }
    function _hasHooks() { return { crm: !!identifyHooks.crm, prospects: !!identifyHooks.prospects }; }

    const config = () => store.getConfig();
    const engineMode = () => {
        const m = config().engine.mode;
        return ['auto', 'validation', 'observation'].includes(m) ? m : 'validation';
    };

    function log(type, detail) {
        try { store.logActivity(type, detail); } catch { /* journal indisponible */ }
    }

    // ---------------- Limites d'envoi ----------------
    function pruneSendLog() {
        const dayAgo = Date.now() - 86400000;
        while (sendLog.length && sendLog[0] < dayAgo) sendLog.shift();
    }
    function sendsLastHour() { pruneSendLog(); return sendLog.filter((t) => t > Date.now() - 3600000).length; }
    function sendsToday() { pruneSendLog(); return sendLog.length; }
    function canSendNow() {
        const c = config();
        if (c.engine.emergencyStop) return { ok: false, reason: 'arrêt d\'urgence actif' };
        const lim = c.limits || {};
        if (lim.maxPerHour > 0 && sendsLastHour() >= lim.maxPerHour) return { ok: false, reason: `limite horaire atteinte (${lim.maxPerHour})` };
        if (lim.maxPerDay > 0 && sendsToday() >= lim.maxPerDay) return { ok: false, reason: `limite journalière atteinte (${lim.maxPerDay})` };
        return { ok: true };
    }
    function budgetState() {
        const c = config();
        const lim = c.limits || {};
        const entries = store.costEntries();
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
        const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
        const sum = (from) => entries.filter((e) => e.at >= from.getTime()).reduce((s, e) => s + (e.amount || 0), 0);
        return {
            day: sum(dayStart), dayLimit: lim.budgetPerDay || 0,
            month: sum(monthStart), monthLimit: lim.budgetPerMonth || 0
        };
    }
    function budgetExceeded() {
        const b = budgetState();
        return (b.dayLimit > 0 && b.day >= b.dayLimit) || (b.monthLimit > 0 && b.month >= b.monthLimit);
    }

    // ---------------- Identification de l'interlocuteur ----------------
    async function identify(email) {
        const out = { contact: null, contactSheet: '', contactId: null };
        const e = normalizeEmail(email);
        // 1. Listes de contacts partagées (téléphonie) — pas de deuxième base
        if (contactsStore && typeof contactsStore.findContactByEmail === 'function') {
            try {
                const found = contactsStore.findContactByEmail(e);
                if (found) {
                    out.contact = found;
                    out.contactId = found.id || null;
                    out.contactSheet = [
                        `Contact connu : ${[found.firstName, found.lastName].filter(Boolean).join(' ') || found.name || e}`,
                        found.company ? `Société : ${found.company}` : '',
                        found.phone ? `Téléphone : ${found.phone}` : '',
                        found.tags ? `Étiquettes : ${found.tags}` : '',
                        found.notes ? `Notes : ${String(found.notes).slice(0, 300)}` : ''
                    ].filter(Boolean).join('\n');
                }
            } catch { /* recherche contacts indisponible */ }
        }
        // 2. Fiche CRM Thomas
        if (identifyHooks.crm) {
            try {
                const crm = await identifyHooks.crm(e);
                if (crm && crm.sheet) {
                    out.contactSheet = [out.contactSheet, crm.sheet].filter(Boolean).join('\n');
                    if (!out.contact && crm.name) out.contact = { name: crm.name, email: e };
                }
            } catch { /* CRM indisponible */ }
        }
        // 3. Prospects Google Sheets (lecture seule)
        if (identifyHooks.prospects) {
            try {
                const p = await identifyHooks.prospects(e);
                if (p) {
                    out.contactSheet = [out.contactSheet, `Prospect Google Sheets : ${[p.name, p.job, p.city, p.campaign].filter(Boolean).join(', ')}`].filter(Boolean).join('\n');
                    if (!out.contact && p.name) out.contact = { name: p.name, email: e };
                    out.prospect = p;
                }
            } catch { /* prospects indisponibles */ }
        }
        return out;
    }

    // ---------------- Traitement d'un message entrant ----------------
    async function processMessage(account, parsed) {
        const fromEmail = parsed.from ? parsed.from.email : '';
        if (!fromEmail || !isEmail(fromEmail)) return { skipped: 'expéditeur illisible' };

        // Anti-boucle : messages automatiques → archivés sans analyse ni réponse
        if (parsed.autoMessage) {
            log('auto_ignore', `${fromEmail} — ${parsed.subject}`);
            return { skipped: 'message_automatique' };
        }

        const cfg = config();

        // Conversation existante (threading) ou nouvelle
        let conv = store.findConversationByMessageId(parsed.inReplyTo) ||
            store.findConversationByEmail(fromEmail, account.id);
        if (!conv) {
            conv = store.createConversation({
                accountId: account.id, email: fromEmail,
                name: parsed.from ? parsed.from.name : '',
                subject: parsed.subject
            });
        }

        // Pièces jointes : politique stricte avant tout stockage
        const att = mailParser.saveAttachments(parsed.attachments, store, cfg.attachments.maxMB);
        // Extraction texte des PDF (donnée pour l'analyse, jamais exécutée)
        const attachmentsInfo = [];
        for (const a of att.saved) {
            const info = { filename: a.filename, isImage: a.isImage, isPdf: a.isPdf };
            if (a.isPdf) {
                info.extractedText = await mailParser.extractPdfText(a.filename, store, 3000);
            }
            attachmentsInfo.push(info);
        }

        // Dédup fiable : un Message-ID déjà connu n'est jamais retraité
        const savedMsg = store.addMessage(conv.id, {
            messageId: parsed.messageId, direction: 'entrant',
            from: fromEmail, to: account.email, subject: parsed.subject,
            text: parsed.text, attachments: att.saved, at: parsed.date
        });
        if (!savedMsg) return { skipped: 'doublon' };

        // Demande de désinscription explicite ?
        if (store.isExcluded(fromEmail)) {
            log('exclu', `${fromEmail} (déjà exclu)`);
            return { skipped: 'exclu' };
        }

        // Toute réponse reçue suspend les relances de cette adresse
        store.suspendFollowupsFor(fromEmail);

        // Identification + contexte partagé (mémoire entre canaux)
        const id = await identify(fromEmail);
        if (id.contactId && !conv.contactId) store.updateConversation(conv.id, { contactId: id.contactId });
        const sharedContext = await shared.context(fromEmail).catch(() => '');

        const history = conv.messages.slice(-10).map((m) => ({
            who: m.direction === 'entrant' ? 'contact' : 'thomas', text: m.text
        }));

        // Analyse IA
        const analysis = await brain.analyzeIncoming({
            from: parsed.from.name ? `${parsed.from.name} <${fromEmail}>` : fromEmail,
            subject: parsed.subject, text: parsed.text, history,
            contactSheet: id.contactSheet, sharedContext, attachmentsInfo
        });
        if (!analysis.ok) {
            log('erreur_analyse', `${fromEmail} : ${analysis.error}`);
            notify('manual_needed', `⚠️ Analyse e-mail impossible (${fromEmail}) : ${analysis.error}`);
            return { error: analysis.error };
        }
        const a = analysis.analysis;

        store.updateConversation(conv.id, {
            intent: a.intent, priority: a.priority, type: a.typeInterlocuteur,
            summary: a.summary, nextAction: a.nextAction
        });
        store.addMessage(conv.id, { direction: 'entrant', from: fromEmail, subject: '(analyse)', text: '', analysis: a, at: Date.now() });

        // Mémoire partagée : les autres canaux se souviennent de cet échange
        try { shared.note(fromEmail, `✉️ E-mail reçu (${a.intent}) : ${a.summary || parsed.subject}`); } catch { /* mémo indisponible */ }

        // Opt-out : exclusion immédiate, aucune réponse automatique
        if (a.optOut) {
            store.addExclusion(fromEmail, 'Demande de ne plus être contacté (e-mail)', 'email');
            store.updateConversation(conv.id, { status: 'terminee' });
            notify('manual_needed', `🚫 ${fromEmail} demande à ne plus être contacté — ajouté aux exclusions.`);
            log('optout', fromEmail);
            return { handled: 'optout' };
        }

        const mode = engineMode();

        // Observation : résumé seul, jamais de brouillon envoyé
        if (mode === 'observation') {
            store.updateConversation(conv.id, { status: 'nouveau' });
            if (cfg.notifications.new_important || a.priority === 'haute') {
                notify('new_important', `👁️ [Observation] ${fromEmail} — ${parsed.subject}\n${a.summary}`);
            }
            return { handled: 'observation' };
        }

        // Besoin humain ou sujet sensible → validation
        const mustValidate = mode === 'validation' || a.needsHuman || a.sensitive ||
            !cfg.rules.autoForSimple || (a.sensitive && cfg.rules.sensitiveToValidation);

        if (mustValidate) {
            const pending = store.addPendingReply({
                convId: conv.id, accountId: account.id, to: fromEmail,
                subject: mailParser.replySubject(parsed.subject),
                body: a.replyText || '', intent: a.intent
            });
            store.updateConversation(conv.id, { status: 'validation' });
            if (cfg.notifications.validation_needed) {
                notify('validation_needed', `✉️ Réponse à valider pour ${fromEmail}\nObjet : ${parsed.subject}\n${a.summary}`, {
                    pendingId: pending.id
                });
            }
            log('validation', `${fromEmail} — ${a.intent}`);
            return { handled: 'validation', pendingId: pending.id };
        }

        // Mode automatique, demande simple : envoi direct
        if (!a.replyText) {
            notify('manual_needed', `⚠️ Pas de brouillon généré pour ${fromEmail} — intervention requise.`);
            return { handled: 'manual' };
        }
        const sendResult = await sendReply({
            account, to: fromEmail,
            subject: mailParser.replySubject(parsed.subject), body: a.replyText,
            originalMessage: parsed, convId: conv.id
        });
        if (sendResult.ok) {
            store.updateConversation(conv.id, { status: 'en_cours' });
            notify('reply_received', `📤 Réponse automatique envoyée à ${fromEmail} (${a.intent})`);
            return { handled: 'auto', messageId: sendResult.messageId };
        }
        store.addPendingReply({
            convId: conv.id, accountId: account.id, to: fromEmail,
            subject: mailParser.replySubject(parsed.subject), body: a.replyText, intent: a.intent
        });
        notify('send_failed', `❌ Envoi automatique échoué vers ${fromEmail} : ${sendResult.error} — mis en attente de validation.`);
        return { error: sendResult.error };
    }

    // ---------------- Envoi effectif ----------------
    async function sendReply({ account, to, subject, body, originalMessage, convId }) {
        const gate = canSendNow();
        if (!gate.ok) return { ok: false, error: gate.reason };
        if (budgetExceeded()) {
            notify('budget_exceeded', '💸 Budget e-mailing atteint — envois suspendus.');
            return { ok: false, error: 'budget atteint' };
        }
        if (store.isExcluded(to)) return { ok: false, error: 'destinataire exclu' };
        try {
            const headers = mailParser.buildReplyHeaders(originalMessage);
            const res = await mailAccounts.sendMail(account, {
                to, subject, text: body,
                inReplyTo: headers.inReplyTo, references: headers.references
            });
            sendLog.push(Date.now());
            store.addMessage(convId, {
                messageId: res.messageId || '', direction: 'sortant',
                from: account.email, to, subject, text: body, at: Date.now()
            });
            try { shared.note(to, `✉️ E-mail envoyé : ${subject}`); } catch { /* mémo indisponible */ }
            log('envoye', `${to} — ${subject}`);
            return { ok: true, messageId: res.messageId };
        } catch (err) {
            log('erreur_envoi', `${to} : ${err.message}`);
            return { ok: false, error: err.message };
        }
    }

    // Valider une réponse en attente → envoi réel
    async function sendPendingReply(id) {
        const p = store.getPendingReply(id);
        if (!p) return { ok: false, error: 'Réponse introuvable.' };
        if (p.status !== 'en_attente') return { ok: false, error: `Déjà ${p.status}.` };
        const account = store.getAccount(p.accountId);
        if (!account) return { ok: false, error: 'Compte e-mail introuvable.' };
        const conv = store.getConversation(p.convId);
        const lastInbound = conv && conv.messages.filter((m) => m.direction === 'entrant' && m.messageId).slice(-1)[0];
        // Réservée avant l'envoi : une seconde validation pendant l'envoi est refusée (« Déjà envoi »)
        store.setPendingReplyStatus(id, 'envoi');
        let res;
        try {
            res = await sendReply({
                account, to: p.to, subject: p.subject, body: p.body,
                originalMessage: lastInbound ? { messageId: lastInbound.messageId, references: [] } : null,
                convId: p.convId
            });
        } catch (err) {
            res = { ok: false, error: err.message };
        }
        if (!res.ok) {
            store.setPendingReplyStatus(id, 'en_attente'); // échec : la réponse reste à valider
            if (config().notifications.send_failed) notify('send_failed', `❌ Envoi validé échoué vers ${p.to} : ${res.error}`);
            return res;
        }
        store.setPendingReplyStatus(id, 'envoye');
        if (conv) store.updateConversation(conv.id, { status: 'en_cours' });
        return res;
    }

    function rejectPendingReply(id) {
        const p = store.setPendingReplyStatus(id, 'rejete');
        if (p) log('rejet', `${p.to} — ${p.subject}`);
        return p;
    }

    // ---------------- Vérification d'un compte ----------------
    async function checkAccountNow(accountId) {
        const account = store.getAccount(accountId);
        if (!account) return { ok: false, error: 'Compte introuvable.' };
        if (!account.imap || !account.imap.host) return { ok: false, error: 'IMAP non configuré.' };
        const stamp = { at: Date.now(), ok: false, error: null, found: 0 };
        lastCheck[accountId] = stamp;
        try {
            const batch = await mailAccounts.fetchUnseen(account, { limit: 30 });
            stamp.found = batch.length;
            for (const item of batch) {
                let parsed;
                try {
                    parsed = await mailParser.parseMessage(item.raw);
                } catch (err) {
                    log('erreur_parse', `${account.email} : ${err.message}`);
                    continue;
                }
                const result = await processMessage(account, parsed);
                // Marquer lu uniquement si traité ou volontairement ignoré (jamais sur erreur)
                if (!result.error) {
                    try { await mailAccounts.markSeen(account, item.uid); }
                    catch { /* retraité au prochain cycle */ }
                }
            }
            stamp.ok = true;
            return { ok: true, found: batch.length };
        } catch (err) {
            stamp.error = err.message;
            log('erreur_imap', `${account.email} : ${err.message}`);
            if (config().notifications.conn_error) {
                notify('conn_error', `🔌 Boîte ${account.email} injoignable : ${err.message}`);
            }
            return { ok: false, error: err.message };
        }
    }

    // ---------------- Relances ----------------
    async function processFollowups() {
        const cfg = config();
        if (!cfg.engine.enabled || cfg.engine.emergencyStop) return;
        for (const f of store.dueFollowups()) {
            if (store.isExcluded(f.email)) { store.setFollowup(f.id, { status: 'annule' }); continue; }
            // Vérification de l'état du prospect avant envoi : inscrit / désinscrit / a répondu ?
            let skipReason = null;
            if (identifyHooks.prospects) {
                try {
                    const p = await identifyHooks.prospects(f.email);
                    if (p && /inscrit|finalis|désinscrit|desinscrit|refus/i.test(String(p.status || p.etat || ''))) {
                        skipReason = 'état prospect : ' + (p.status || p.etat);
                    }
                } catch { /* on continue prudemment */ }
            }
            const conv = f.convId ? store.getConversation(f.convId) : store.findConversationByEmail(f.email, f.accountId);
            if (conv && conv.lastInboundAt && conv.lastInboundAt > f.createdAt) {
                skipReason = 'le contact a répondu entre-temps';
            }
            if (skipReason) {
                store.setFollowup(f.id, { status: 'annule', note: skipReason });
                log('relance_annulee', `${f.email} : ${skipReason}`);
                continue;
            }

            const account = store.getAccount(f.accountId);
            if (!account) { store.setFollowup(f.id, { status: 'annule', note: 'compte supprimé' }); continue; }

            const composed = await brain.composeEmail({
                objective: 'Relancer ce contact qui n\'a pas répondu.',
                instructions: f.instructions || `Motif : ${f.reason}. Reste bref, courtois, propose une action simple.`,
                contactSheet: conv ? conv.summary : '', history: conv ? conv.messages.slice(-6).map((m) => ({ who: m.direction === 'entrant' ? 'contact' : 'thomas', text: m.text })) : []
            });
            if (!composed.ok) {
                store.setFollowup(f.id, { status: 'erreur', note: composed.error });
                continue;
            }
            // Relances : validation par défaut (jamais d'envoi direct sans feu vert)
            const convId = conv ? conv.id : (store.createConversation({
                accountId: account.id, email: f.email, subject: composed.subject
            })).id;
            store.addPendingReply({
                convId, accountId: account.id, to: f.email,
                subject: composed.subject, body: composed.body, intent: 'relance'
            });
            store.setFollowup(f.id, { status: 'envoye', attempts: f.attempts + 1 });
            notify('validation_needed', `🔁 Relance à valider pour ${f.email}\n${f.reason}`);
            log('relance_proposee', f.email);
        }
    }

    // ---------------- Surveillance (timers) ----------------
    function scheduleAccount(account) {
        clearAccount(account.id);
        const cfg = config();
        const minutes = Number(account.pollMinutes) || DEFAULT_POLL_MINUTES;
        const t = setInterval(() => {
            checkAccountNow(account.id).catch((e) => logger.error('[EMAILING] Cycle : ' + e.message));
        }, Math.max(1, minutes) * 60000);
        if (t.unref) t.unref();
        timers.set(account.id, t);
    }
    function clearAccount(accountId) {
        const t = timers.get(accountId);
        if (t) { clearInterval(t); timers.delete(accountId); }
    }

    function start() {
        if (running) return;
        running = true;
        const cfg = config();
        if (!cfg.engine.enabled) { running = false; return; }
        for (const account of cfg.accounts || []) {
            if (account.active !== false) scheduleAccount(account);
        }
        followupTimer = setInterval(() => {
            processFollowups().catch((e) => logger.error('[EMAILING] Relances : ' + e.message));
        }, 15 * 60000);
        if (followupTimer.unref) followupTimer.unref();
        log('moteur', 'démarré');
    }

    function stop() {
        for (const id of [...timers.keys()]) clearAccount(id);
        if (followupTimer) { clearInterval(followupTimer); followupTimer = null; }
        running = false;
        log('moteur', 'arrêté');
    }

    function restart() { stop(); start(); }

    function getState() {
        return {
            running,
            mode: engineMode(),
            accounts: (config().accounts || []).map((a) => ({
                id: a.id, email: a.email, active: a.active !== false,
                watched: timers.has(a.id), lastCheck: lastCheck[a.id] || null
            })),
            sendsLastHour: sendsLastHour(), sendsToday: sendsToday(),
            budget: budgetState(),
            emergencyStop: !!config().engine.emergencyStop
        };
    }

    return {
        start, stop, restart, getState,
        checkAccountNow, processMessage, sendReply,
        sendPendingReply, rejectPendingReply, processFollowups,
        setIdentifyHooks, canSendNow, budgetState, _hasHooks
    };
}

module.exports = { createEmailEngine };
