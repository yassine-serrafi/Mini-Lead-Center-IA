'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : campagnes d'e-mails.
//  - préflight complet avant tout démarrage (compte, listes, consentement,
//    budget) — JAMAIS de démarrage sans action explicite
//  - aperçu (2-3 e-mails d'exemple), simulation de coût, e-mail de test
//    vers l'adresse du propriétaire avec confirmation
//  - fenêtres horaires + limites horaire/journalière
//  - relances automatiques (configurables, annulées dès réponse)
// =====================================================================

const { normalizeEmail, isEmail } = require('./store');

function createEmailCampaigns({
    store, brain, engine, contactsStore,
    notify = () => { }, logger = console, now = () => Date.now()
}) {
    let timer = null;

    const cfg = () => store.getConfig();

    // ---------------- Contacts de la campagne ----------------
    function resolveContacts(c) {
        const out = [];
        if (!contactsStore) return out;
        const seen = new Set(); // une même adresse présente dans plusieurs listes ne reçoit qu'un e-mail
        for (const listId of c.listIds || []) {
            for (const contact of contactsStore.listContacts({ listId }) || []) {
                const email = normalizeEmail(contact.email);
                if (!isEmail(email) || seen.has(email)) continue;
                seen.add(email);
                out.push({ ...contact, email });
            }
        }
        return out;
    }

    function eligibility(c, contact) {
        if (!isEmail(contact.email)) return { ok: false, reason: 'e-mail absent ou invalide' };
        if (contact.consent !== true) return { ok: false, reason: 'pas de consentement' };
        if (contact.status && contact.status !== 'actif') return { ok: false, reason: `statut ${contact.status}` };
        if (store.isExcluded(contact.email)) return { ok: false, reason: 'exclu (désinscrit)' };
        const st = c.contacts[contact.id];
        if (st && ['envoye', 'repondu', 'termine'].includes(st.status)) return { ok: false, reason: 'déjà traité' };
        return { ok: true };
    }

    function inWindow(c, at = now()) {
        const d = new Date(at);
        const day = d.getDay() === 0 ? 7 : d.getDay(); // lundi = 1
        if (!c.days.includes(day)) return false;
        const h = d.getHours();
        return h >= c.windowStart && h < c.windowEnd;
    }

    function campaignSendsToday(c, at = now()) {
        const start = new Date(at); start.setHours(0, 0, 0, 0);
        return Object.values(c.contacts).filter((s) => s.sentAt && s.sentAt >= start.getTime()).length;
    }
    function campaignSpend(c) {
        return Object.values(c.contacts).reduce((s, x) => s + (x.cost || 0), 0);
    }

    // ---------------- Préflight ----------------
    function preflight(id) {
        const c = store.getCampaign(id);
        if (!c) return { ok: false, errors: ['Campagne introuvable.'] };
        const errors = [];
        const account = store.getAccount(c.accountId);
        if (!account) errors.push('Aucun compte d\'envoi sélectionné.');
        else if (account.active === false) errors.push(`Le compte ${account.email} est désactivé.`);
        if (!c.listIds.length) errors.push('Aucune liste de contacts sélectionnée.');
        if (!c.objective && !c.templateId) errors.push('Objectif ou modèle requis.');
        if (c.subjectMode === 'fixed' && !c.fixedSubject) errors.push('Objet fixe vide.');

        const contacts = resolveContacts(c);
        const eligibles = contacts.filter((ct) => eligibility(c, ct).ok);
        if (!eligibles.length) errors.push('Aucun contact éligible (e-mail + consentement requis).');

        const noConsent = contacts.filter((ct) => ct.consent !== true).length;
        const excluded = contacts.filter((ct) => store.isExcluded(ct.email)).length;

        // Simulation de coût : 1 rédaction (~1 200 jetons) par contact éligible
        const t = cfg().tariffs || {};
        const estPerContact = ((t.llmInPerMillion || 0) * 900 + (t.llmOutPerMillion || 0) * 300) / 1e6;
        const estimate = {
            contacts: contacts.length, eligibles: eligibles.length,
            sansConsentement: noConsent, exclus: excluded,
            coutEstime: Math.round(estPerContact * eligibles.length * (1 + (c.maxFollowups || 0) * 0.4) * 100) / 100,
            budget: c.budget || 0
        };
        if (c.budget > 0 && estimate.coutEstime > c.budget) {
            errors.push(`Coût estimé (${estimate.coutEstime} €) supérieur au budget (${c.budget} €).`);
        }
        return { ok: errors.length === 0, errors, estimate };
    }

    // ---------------- Aperçu : 2-3 e-mails d'exemple ----------------
    async function preview(id, count = 2) {
        const c = store.getCampaign(id);
        if (!c) return { ok: false, error: 'Campagne introuvable.' };
        const eligibles = resolveContacts(c).filter((ct) => eligibility(c, ct).ok).slice(0, count);
        if (!eligibles.length) return { ok: false, error: 'Aucun contact éligible pour l\'aperçu.' };
        const template = c.templateId ? store.listTemplates().find((t) => t.id === c.templateId) : null;
        const samples = [];
        for (const contact of eligibles) {
            const composed = await brain.composeEmail({
                objective: c.objective, instructions: c.instructions,
                contactSheet: contactSheetFor(contact),
                tone: c.tone, language: c.language, template
            });
            if (composed.ok) {
                samples.push({
                    to: contact.email,
                    subject: c.subjectMode === 'fixed' ? c.fixedSubject : composed.subject,
                    body: composed.body
                });
            } else {
                samples.push({ to: contact.email, error: composed.error });
            }
        }
        return { ok: true, samples };
    }

    // ---------------- E-mail de test vers le propriétaire ----------------
    async function sendTest(id, ownerEmail) {
        const c = store.getCampaign(id);
        if (!c) return { ok: false, error: 'Campagne introuvable.' };
        if (!isEmail(ownerEmail)) return { ok: false, error: 'Adresse de test invalide.' };
        const account = store.getAccount(c.accountId);
        if (!account) return { ok: false, error: 'Compte d\'envoi introuvable.' };
        const sample = resolveContacts(c)[0] || { email: ownerEmail, name: 'Contact Test' };
        const template = c.templateId ? store.listTemplates().find((t) => t.id === c.templateId) : null;
        const composed = await brain.composeEmail({
            objective: c.objective, instructions: c.instructions,
            contactSheet: contactSheetFor(sample), tone: c.tone, language: c.language, template
        });
        if (!composed.ok) return { ok: false, error: composed.error };
        const subject = `[TEST] ${c.subjectMode === 'fixed' ? c.fixedSubject : composed.subject}`;
        const res = await engine.sendReply({
            account, to: ownerEmail, subject, body: composed.body,
            originalMessage: null,
            convId: store.createConversation({ accountId: account.id, email: ownerEmail, subject }).id
        });
        return res;
    }

    function contactSheetFor(contact) {
        return [
            `Contact : ${contact.name || contact.email}`,
            contact.company ? `Société : ${contact.company}` : '',
            contact.city ? `Ville : ${contact.city}` : '',
            contact.job ? `Métier : ${contact.job}` : '',
            contact.notes ? `Notes : ${String(contact.notes).slice(0, 300)}` : ''
        ].filter(Boolean).join('\n');
    }

    // ---------------- Cycle de vie ----------------
    function start(id) {
        const c = store.getCampaign(id);
        if (!c) return { ok: false, error: 'Campagne introuvable.' };
        if (['active', 'terminee'].includes(c.status)) return { ok: false, error: `Campagne déjà ${c.status}.` };
        const pre = preflight(id);
        if (!pre.ok) return { ok: false, error: pre.errors.join(' ') };
        store.setCampaignStatus(id, 'active', { startedAt: now() });
        store.logActivity('campagne', `Campagne « ${c.name} » démarrée (${pre.estimate.eligibles} éligibles).`);
        if (cfg().notifications.campaign_started) {
            notify('campaign_started', `📨 Campagne e-mail « ${c.name} » démarrée — ${pre.estimate.eligibles} contacts éligibles.`);
        }
        tick().catch((e) => logger.error('[EMAILING] Campagne tick : ' + e.message));
        return { ok: true };
    }
    function pause(id) { const c = store.setCampaignStatus(id, 'pause'); return c ? { ok: true } : { ok: false, error: 'Introuvable.' }; }
    function resume(id) {
        const c = store.getCampaign(id);
        if (!c || c.status !== 'pause') return { ok: false, error: 'Pas en pause.' };
        store.setCampaignStatus(id, 'active');
        return { ok: true };
    }
    function stop(id) {
        const c = store.setCampaignStatus(id, 'arretee', { endedAt: now() });
        if (c) store.logActivity('campagne', `Campagne « ${c.name} » arrêtée.`);
        return c ? { ok: true } : { ok: false, error: 'Introuvable.' };
    }
    function archive(id) { const c = store.setCampaignStatus(id, 'archivee'); return c ? { ok: true } : { ok: false, error: 'Introuvable.' }; }

    // ---------------- Tick : envoie les e-mails dus ----------------
    // Un seul passage à la fois : un passage peut durer plus d'une minute (rédaction IA + SMTP),
    // et deux passages simultanés enverraient deux fois le même e-mail au même contact.
    let ticking = false;
    async function tick() {
        if (ticking) return;
        ticking = true;
        try { await runTick(); }
        finally { ticking = false; }
    }

    async function runTick() {
        const mode = (cfg().engine.mode || 'validation');
        for (const c of store.listCampaigns()) {
            if (c.status !== 'active') continue;
            if (!inWindow(c)) continue;
            if (c.budget > 0 && campaignSpend(c) >= c.budget) {
                store.setCampaignStatus(c.id, 'pause');
                notify('budget_exceeded', `💸 Campagne « ${c.name} » en pause : budget atteint.`);
                continue;
            }
            if (campaignSendsToday(c) >= c.maxPerDay) continue;
            const gate = engine.canSendNow();
            if (!gate.ok) continue;

            const account = store.getAccount(c.accountId);
            if (!account || account.active === false) continue;
            const template = c.templateId ? store.listTemplates().find((t) => t.id === c.templateId) : null;

            const pending = resolveContacts(c).filter((ct) => {
                const st = c.contacts[ct.id];
                return !st || st.status === 'en_attente';
            }).filter((ct) => eligibility(c, ct).ok);

            const hourQuota = Math.min(c.maxPerHour, cfg().limits.maxPerHour || c.maxPerHour);
            let sentThisTick = 0;

            for (const contact of pending) {
                if (sentThisTick >= hourQuota) break;
                if (campaignSendsToday(c) >= c.maxPerDay) break;
                if (c.budget > 0 && campaignSpend(c) >= c.budget) break;

                const composed = await brain.composeEmail({
                    objective: c.objective, instructions: c.instructions,
                    contactSheet: contactSheetFor(contact), tone: c.tone, language: c.language, template
                });
                if (!composed.ok) {
                    store.setCampaignContact(c.id, contact.id, { status: 'erreur', note: composed.error });
                    continue;
                }
                const subject = c.subjectMode === 'fixed' ? c.fixedSubject : composed.subject;

                if (mode === 'auto') {
                    const conv = store.createConversation({ accountId: account.id, email: contact.email, name: contact.name || '', subject, contactId: contact.id, type: 'campagne' });
                    const res = await engine.sendReply({ account, to: contact.email, subject, body: composed.body, originalMessage: null, convId: conv.id });
                    if (res.ok) {
                        store.setCampaignContact(c.id, contact.id, { status: 'envoye', sentAt: now(), messageId: res.messageId });
                        scheduleFollowups(c, contact, account, conv);
                        sentThisTick++;
                    } else {
                        store.setCampaignContact(c.id, contact.id, { status: 'erreur', note: res.error });
                        if (cfg().notifications.send_failed) notify('send_failed', `❌ Campagne « ${c.name} » : envoi échoué vers ${contact.email} — ${res.error}`);
                    }
                } else {
                    // validation / observation : chaque e-mail de campagne passe par la file
                    const conv = store.createConversation({ accountId: account.id, email: contact.email, name: contact.name || '', subject, contactId: contact.id, type: 'campagne' });
                    const p = store.addPendingReply({
                        convId: conv.id, accountId: account.id, to: contact.email,
                        subject, body: composed.body, intent: 'campagne'
                    });
                    store.setCampaignContact(c.id, contact.id, { status: 'validation', pendingId: p.id });
                    sentThisTick++;
                }
            }

            // Fin de campagne : plus aucun contact en attente
            const remaining = Object.values(store.getCampaign(c.id).contacts).filter((s) => ['en_attente'].includes(s.status)).length;
            const eligLeft = resolveContacts(c).filter((ct) => !c.contacts[ct.id] && eligibility(c, ct).ok).length;
            if (remaining === 0 && eligLeft === 0 && Object.keys(c.contacts).length) {
                store.setCampaignStatus(c.id, 'terminee', { endedAt: now() });
                if (cfg().notifications.campaign_done) {
                    const s = stats(c.id);
                    notify('campaign_done', `✅ Campagne « ${c.name} » terminée : ${s.envoyes} envoyés, ${s.erreurs} erreurs.`);
                }
            }
        }
    }

    function scheduleFollowups(c, contact, account, conv) {
        for (let i = 1; i <= (c.maxFollowups || 0); i++) {
            store.addFollowup({
                email: contact.email, contactId: contact.id, convId: conv.id, accountId: account.id,
                kind: 'sans_reponse', reason: `Campagne « ${c.name} » — relance ${i}/${c.maxFollowups}`,
                instructions: c.instructions,
                at: now() + i * c.followupDelayDays * 86400000, maxAttempts: 1
            });
        }
    }

    // ---------------- Statistiques & export ----------------
    function stats(id) {
        const c = store.getCampaign(id);
        if (!c) return null;
        const states = Object.values(c.contacts);
        return {
            total: resolveContacts(c).length,
            traites: states.length,
            envoyes: states.filter((s) => s.status === 'envoye').length,
            enValidation: states.filter((s) => s.status === 'validation').length,
            erreurs: states.filter((s) => s.status === 'erreur').length,
            cout: Math.round(campaignSpend(c) * 100) / 100
        };
    }

    function exportCsv(id) {
        const c = store.getCampaign(id);
        if (!c) return null;
        const contacts = resolveContacts(c);
        const rows = [['email', 'nom', 'statut', 'envoye_le', 'message_id', 'note']];
        for (const ct of contacts) {
            const st = c.contacts[ct.id] || {};
            rows.push([
                ct.email, ct.name || '', st.status || 'en_attente',
                st.sentAt ? new Date(st.sentAt).toISOString() : '',
                st.messageId || '', (st.note || '').replace(/[\r\n;]/g, ' ')
            ]);
        }
        return rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n');
    }

    function startEngine() {
        if (timer) return;
        timer = setInterval(() => tick().catch((e) => logger.error('[EMAILING] Campagnes : ' + e.message)), 60000);
        if (timer.unref) timer.unref();
    }
    function stopEngine() { if (timer) { clearInterval(timer); timer = null; } }

    return {
        preflight, preview, sendTest, start, pause, resume, stop, archive,
        stats, exportCsv, tick, startEngine, stopEngine, eligibility, inWindow
    };
}

module.exports = { createEmailCampaigns };
