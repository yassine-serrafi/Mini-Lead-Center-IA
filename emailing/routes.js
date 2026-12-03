'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : routes REST (espace équipe, session obligatoire).
// Les secrets ne sortent jamais : la configuration renvoyée est masquée.
// Aucun envoi sans action explicite (validation, composer → envoyer,
// démarrage de campagne, e-mail de test vers le propriétaire).
// =====================================================================

const { isEmail, normalizeEmail } = require('./store');

function registerEmailingRoutes(app, {
    store, engine, brain, campaigns, notifier, diagnostics, accounts,
    contactsStore = null, logger = console
}) {
    const run = (handler) => async (req, res) => {
        try {
            const result = await handler(req, res);
            if (res.headersSent) return;
            if (result && result.error) return res.status(result.status || 400).json({ error: result.error });
            res.json(result ?? { success: true });
        } catch (e) {
            logger.error(`[EMAILING] API ${req.path} : ${e.message}`);
            res.status(500).json({ error: e.message || 'Erreur interne' });
        }
    };
    const cfg = () => store.getConfig();

    // ---------- Tableau de bord ----------
    app.get('/api/emailing/overview', run(() => {
        const state = engine.getState();
        const convs = store.listConversations({ limit: 1000 });
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
        const todayConvs = convs.filter((c) => c.updatedAt >= dayStart.getTime());
        const entries = store.costEntries();
        const todayCosts = entries.filter((e) => e.at >= dayStart.getTime()).reduce((s, e) => s + (e.amount || 0), 0);
        const camps = store.listCampaigns();
        return {
            engine: state,
            accounts: (cfg().accounts || []).map((a) => ({ id: a.id, email: a.email, label: a.label, active: a.active !== false })),
            conversations: {
                total: convs.length, today: todayConvs.length,
                validation: convs.filter((c) => c.status === 'validation').length,
                haute: convs.filter((c) => c.priority === 'haute' && c.status !== 'terminee').length
            },
            pending: store.listPendingReplies('en_attente').length,
            followups: store.listFollowups().filter((f) => f.status === 'programme').length,
            campaigns: { active: camps.filter((c) => c.status === 'active').length, total: camps.length },
            exclusions: store.listExclusions().length,
            costs: { today: Math.round(todayCosts * 1000) / 1000, budget: engine.budgetState() },
            activity: store.getActivity(40)
        };
    }));

    // ---------- Configuration ----------
    app.get('/api/emailing/config', run(() => store.publicConfig()));
    app.post('/api/emailing/config', run((req) => {
        const out = store.saveConfig(req.body || {});
        return { config: out };
    }));
    app.get('/api/emailing/state', run(() => engine.getState()));
    app.post('/api/emailing/engine', run((req) => {
        const { enabled, mode, emergencyStop } = req.body || {};
        const patch = { engine: {} };
        if (enabled !== undefined) patch.engine.enabled = !!enabled;
        if (emergencyStop !== undefined) patch.engine.emergencyStop = !!emergencyStop;
        if (mode && ['auto', 'validation', 'observation'].includes(mode)) patch.engine.mode = mode;
        store.saveConfig(patch);
        if (enabled === true) engine.restart();
        if (enabled === false || emergencyStop === true) engine.stop();
        if (enabled === undefined && emergencyStop === undefined) engine.restart();
        return { state: engine.getState() };
    }));

    // ---------- Comptes ----------
    app.get('/api/emailing/accounts', run(() =>
        (store.publicConfig().accounts || []).map((a) => a)
    ));
    app.post('/api/emailing/accounts', run((req) => {
        const a = req.body || {};
        if (!a.email || !isEmail(a.email)) return { error: 'Adresse e-mail invalide.' };
        if (a.imap && !a.imap.host) return { error: 'Hôte IMAP requis.' };
        if (a.smtp && !a.smtp.host) return { error: 'Hôte SMTP requis.' };
        const accounts = cfg().accounts || [];
        const id = a.id || `acc-${Date.now().toString(36)}`;
        const existing = accounts.find((x) => x.id === id);
        const record = { ...existing, ...a, id, email: normalizeEmail(a.email) };
        // Ne jamais écraser un mot de passe par une chaîne vide (géré aussi dans saveConfig)
        const next = existing ? accounts.map((x) => (x.id === id ? record : x)) : [...accounts, record];
        store.saveConfig({ accounts: next });
        engine.restart();
        store.logActivity('compte', `Compte ${record.email} ${existing ? 'mis à jour' : 'ajouté'}.`);
        return { id, accounts: store.publicConfig().accounts };
    }));
    app.delete('/api/emailing/accounts/:id', run((req) => {
        const accounts = (cfg().accounts || []).filter((x) => x.id !== req.params.id);
        store.saveConfig({ accounts });
        engine.restart();
        return { accounts: store.publicConfig().accounts };
    }));
    app.post('/api/emailing/accounts/:id/test', run(async (req) => {
        const a = store.getAccount(req.params.id);
        if (!a) return { error: 'Compte introuvable.', status: 404 };
        const out = { imap: null, smtp: null };
        try { out.imap = await accounts.testImap(a); } catch (e) { out.imap = { ok: false, error: e.message }; }
        try { out.smtp = await accounts.testSmtp(a); } catch (e) { out.smtp = { ok: false, error: e.message }; }
        return out;
    }));
    app.post('/api/emailing/accounts/:id/check', run((req) => engine.checkAccountNow(req.params.id)));

    // ---------- Boîte de réception / conversations ----------
    app.get('/api/emailing/conversations', run((req) => ({
        conversations: store.listConversations({
            status: req.query.status || null,
            intent: req.query.intent || null,
            priority: req.query.priority || null,
            q: req.query.q || null,
            accountId: req.query.accountId || null,
            limit: Math.min(500, +req.query.limit || 100)
        })
    })));
    app.get('/api/emailing/conversations/:id', run((req) => {
        const c = store.getConversation(req.params.id);
        if (!c) return { error: 'Conversation introuvable.', status: 404 };
        return { conversation: c };
    }));
    app.post('/api/emailing/conversations/:id/status', run((req) => {
        const c = store.updateConversation(req.params.id, { status: String(req.body?.status || '') });
        if (!c) return { error: 'Conversation introuvable ou statut invalide.', status: 404 };
        return { conversation: c };
    }));
    // Boîte de réception = conversations avec au moins un message entrant
    app.get('/api/emailing/inbox', run((req) => {
        const convs = store.listConversations({ limit: 200 })
            .filter((c) => c.lastInboundAt)
            .sort((a, b) => b.lastInboundAt - a.lastInboundAt);
        return { conversations: convs };
    }));
    // Envoyés = messages sortants
    app.get('/api/emailing/sent', run(() => {
        const sent = [];
        for (const c of store.listConversations({ limit: 300 })) {
            for (const m of c.messages.filter((x) => x.direction === 'sortant')) {
                sent.push({ convId: c.id, to: m.to, subject: m.subject, at: m.at, snippet: m.text.slice(0, 160) });
            }
        }
        sent.sort((a, b) => b.at - a.at);
        return { sent: sent.slice(0, 200) };
    }));
    // Pièce jointe (affichage dans le navigateur, jamais téléchargement exécutable)
    app.get('/api/emailing/attachments/:name', (req, res) => {
        try {
            const safe = String(req.params.name).replace(/[^\w.\-() ]+/g, '_');
            const p = store.attachmentPath(safe);
            if (!require('fs').existsSync(p)) return res.status(404).json({ error: 'Pièce jointe introuvable.' });
            res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Disposition', 'inline');
            res.sendFile(p);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ---------- Composer intelligent ----------
    app.post('/api/emailing/compose', run(async (req) => {
        const { objective, instructions, contactEmail, tone, language, templateId } = req.body || {};
        const template = templateId ? store.listTemplates().find((t) => t.id === templateId) : null;
        let contactSheet = '';
        if (contactEmail && contactsStore) {
            const ct = contactsStore.findContactByEmail(contactEmail);
            if (ct) contactSheet = `Contact : ${ct.name || contactEmail}${ct.company ? ` · ${ct.company}` : ''}${ct.notes ? `\nNotes : ${ct.notes}` : ''}`;
        }
        const r = await brain.composeEmail({ objective, instructions, contactSheet, tone, language, template });
        if (!r.ok) return { error: r.error };
        return { subject: r.subject, body: r.body };
    }));
    // Envoi explicite depuis le composer (action humaine directe)
    app.post('/api/emailing/send', run(async (req) => {
        const { accountId, to, subject, body } = req.body || {};
        if (!isEmail(to)) return { error: 'Destinataire invalide.' };
        if (!subject || !body) return { error: 'Objet et corps requis.' };
        const account = store.getAccount(accountId) || (cfg().accounts || [])[0];
        if (!account) return { error: 'Aucun compte d\'envoi configuré.' };
        if (store.isExcluded(to)) return { error: 'Ce destinataire est exclu (désinscrit).' };
        const conv = store.createConversation({ accountId: account.id, email: normalizeEmail(to), subject });
        const res = await engine.sendReply({ account, to: normalizeEmail(to), subject, body, originalMessage: null, convId: conv.id });
        if (!res.ok) return { error: res.error };
        return { ok: true, messageId: res.messageId };
    }));

    // ---------- File de validation ----------
    app.get('/api/emailing/pending', run(() => ({ pending: store.listPendingReplies('en_attente') })));
    app.post('/api/emailing/pending/:id/send', run(async (req) => {
        // Déjà envoyée, en cours d'envoi ou rejetée : on ne la remet jamais en file (double clic, Telegram + VuePro)
        const current = store.getPendingReply(req.params.id);
        if (current && current.status !== 'en_attente') return { error: `Réponse déjà ${current.status}.` };
        // Corps éventuellement modifié par l'équipe avant envoi
        if (req.body && (req.body.body || req.body.subject)) {
            const p = current;
            if (p) store.setPendingReplyStatus(p.id, 'en_attente', {
                body: String(req.body.body ?? p.body).slice(0, 20000),
                subject: String(req.body.subject ?? p.subject).slice(0, 300)
            });
        }
        const res = await engine.sendPendingReply(req.params.id);
        if (!res.ok) return { error: res.error };
        return res;
    }));
    app.post('/api/emailing/pending/:id/reject', run((req) => {
        const p = engine.rejectPendingReply(req.params.id);
        if (!p) return { error: 'Réponse introuvable.', status: 404 };
        return { ok: true };
    }));

    // ---------- Relances ----------
    app.get('/api/emailing/followups', run(() => ({ followups: store.listFollowups() })));
    app.post('/api/emailing/followups', run((req) => {
        const { email, reason, instructions, delayDays } = req.body || {};
        if (!isEmail(email)) return { error: 'Adresse invalide.' };
        if (store.isExcluded(email)) return { error: 'Cette adresse est exclue.' };
        const account = (cfg().accounts || [])[0];
        const f = store.addFollowup({
            email, reason: reason || 'Relance manuelle', instructions,
            accountId: account ? account.id : '',
            at: Date.now() + Math.max(1, +delayDays || 3) * 86400000
        });
        return { followup: f };
    }));
    app.post('/api/emailing/followups/:id/cancel', run((req) => {
        const f = store.setFollowup(req.params.id, { status: 'annule' });
        if (!f) return { error: 'Relance introuvable.', status: 404 };
        return { ok: true };
    }));

    // ---------- Modèles ----------
    app.get('/api/emailing/templates', run(() => ({ templates: store.listTemplates() })));
    app.post('/api/emailing/templates', run((req) => {
        const { id, name, subject, body, kind } = req.body || {};
        if (!name || !body) return { error: 'Nom et corps requis.' };
        const t = store.saveTemplate({ id, name, subject, body, kind });
        return { template: t };
    }));
    app.delete('/api/emailing/templates/:id', run((req) => {
        store.deleteTemplate(req.params.id);
        return { ok: true };
    }));

    // ---------- Listes de contacts (réutilisées de la téléphonie) ----------
    app.get('/api/emailing/lists', run(() => {
        if (!contactsStore) return { lists: [], shared: false };
        const lists = contactsStore.listLists().map((l) => ({
            ...l,
            withEmail: store && contactsStore.listContacts({ listId: l.id }).filter((c) => isEmail(c.email)).length,
            consentEmail: contactsStore.listContacts({ listId: l.id }).filter((c) => isEmail(c.email) && c.consent === true).length
        }));
        return { lists, shared: true };
    }));

    // ---------- Campagnes ----------
    app.get('/api/emailing/campaigns', run(() => ({
        campaigns: store.listCampaigns().map((c) => ({ ...c, stats: campaigns.stats(c.id) }))
    })));
    app.post('/api/emailing/campaigns', run((req) => {
        const c = store.createCampaign(req.body || {});
        return { campaign: c };
    }));
    app.get('/api/emailing/campaigns/:id', run((req) => {
        const c = store.getCampaign(req.params.id);
        if (!c) return { error: 'Campagne introuvable.', status: 404 };
        return { campaign: c, stats: campaigns.stats(c.id) };
    }));
    app.post('/api/emailing/campaigns/:id/update', run((req) => {
        const c = store.updateCampaign(req.params.id, req.body || {});
        if (!c) return { error: 'Campagne introuvable.', status: 404 };
        return { campaign: c };
    }));
    app.post('/api/emailing/campaigns/:id/preflight', run((req) => campaigns.preflight(req.params.id)));
    app.post('/api/emailing/campaigns/:id/preview', run(async (req) => campaigns.preview(req.params.id, Math.min(3, +req.body?.count || 2))));
    app.post('/api/emailing/campaigns/:id/test-email', run(async (req) => {
        const r = await campaigns.sendTest(req.params.id, req.body?.email);
        if (!r.ok) return { error: r.error };
        return r;
    }));
    app.post('/api/emailing/campaigns/:id/start', run((req) => campaigns.start(req.params.id)));
    app.post('/api/emailing/campaigns/:id/pause', run((req) => campaigns.pause(req.params.id)));
    app.post('/api/emailing/campaigns/:id/resume', run((req) => campaigns.resume(req.params.id)));
    app.post('/api/emailing/campaigns/:id/stop', run((req) => campaigns.stop(req.params.id)));
    app.post('/api/emailing/campaigns/:id/duplicate', run((req) => {
        const c = store.duplicateCampaign(req.params.id);
        if (!c) return { error: 'Campagne introuvable.', status: 404 };
        return { campaign: c };
    }));
    app.post('/api/emailing/campaigns/:id/archive', run((req) => campaigns.archive(req.params.id)));
    app.get('/api/emailing/campaigns/:id/export', run((req, res2) => {
        const csv = campaigns.exportCsv(req.params.id);
        if (!csv) return { error: 'Campagne introuvable.', status: 404 };
        res2.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res2.setHeader('Content-Disposition', `attachment; filename="campagne-${req.params.id}.csv"`);
        res2.send('﻿' + csv);
        return undefined;
    }));

    // ---------- Exclusions ----------
    app.get('/api/emailing/exclusions', run(() => ({ exclusions: store.listExclusions() })));
    app.post('/api/emailing/exclusions', run((req) => {
        const { email, reason } = req.body || {};
        if (!isEmail(email)) return { error: 'Adresse invalide.' };
        const e = store.addExclusion(email, reason || '', 'manuel');
        if (!e) return { error: 'Déjà exclu ou invalide.' };
        return { ok: true, email: e };
    }));
    app.delete('/api/emailing/exclusions/:email', run((req) => {
        return { ok: store.removeExclusion(req.params.email) };
    }));

    // ---------- Coûts, activité, rapports ----------
    app.get('/api/emailing/costs', run(() => {
        const entries = store.costEntries();
        const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
        const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
        const sum = (from) => entries.filter((e) => e.at >= from).reduce((s, e) => s + (e.amount || 0), 0);
        return {
            budget: engine.budgetState(),
            totals: {
                today: Math.round(sum(dayStart.getTime()) * 1000) / 1000,
                month: Math.round(sum(monthStart.getTime()) * 100) / 100,
                all: Math.round(entries.reduce((s, e) => s + (e.amount || 0), 0) * 100) / 100
            },
            tariffs: cfg().tariffs,
            entries: entries.slice(-200).reverse()
        };
    }));
    app.get('/api/emailing/activity', run(() => ({ activity: store.getActivity(100) })));
    app.get('/api/emailing/reports', run(() => {
        const convs = store.listConversations({ limit: 1000 });
        const byIntent = {};
        for (const c of convs) if (c.intent) byIntent[c.intent] = (byIntent[c.intent] || 0) + 1;
        const state = engine.getState();
        return {
            periode: 'tout l\'historique local',
            conversations: convs.length,
            parIntent: byIntent,
            envoyes: state.sendsToday,
            exclusions: store.listExclusions().length,
            campagnes: store.listCampaigns().map((c) => ({ name: c.name, status: c.status, stats: campaigns.stats(c.id) })),
            budget: engine.budgetState()
        };
    }));

    // ---------- Diagnostics ----------
    app.get('/api/emailing/diagnostics', run(() => ({ catalog: diagnostics.catalog(), categories: diagnostics.CATEGORIES })));
    app.post('/api/emailing/diagnostics/run', run(async (req) => {
        const { ids, all, allowMinor, allowCall } = req.body || {};
        return diagnostics.runTests({ ids, all: !!all, allowMinor: !!allowMinor, allowCall: !!allowCall });
    }));
    app.get('/api/emailing/diagnostics/history', run(() => ({ runs: diagnostics.history() })));
}

module.exports = { registerEmailingRoutes };
