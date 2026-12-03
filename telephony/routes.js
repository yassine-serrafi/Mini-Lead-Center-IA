'use strict';
// Routes REST de la téléphonie (espace équipe, session obligatoire — posée par access).
// Les secrets ne sortent jamais : la configuration renvoyée est masquée (publicConfig).
const costs = require('./costs');
const contacts = require('./contacts');

function registerTelephonyRoutes(app, { store, engine, campaigns, inworld, deepgram, sttInworld, notifier, diagnostics, logger = console }) {
    const run = (handler) => async (req, res) => {
        try {
            const result = await handler(req);
            if (result && result.error) return res.status(result.status || 400).json({ error: result.error });
            res.json(result ?? { success: true });
        } catch (e) {
            logger.error(`[TELEPHONY] API ${req.path} : ${e.message}`);
            res.status(500).json({ error: e.message || 'Erreur interne' });
        }
    };
    const cfg = () => store.getConfig();

    // ---------- Tableau de bord ----------
    app.get('/api/telephony/overview', run(() => {
        const c = cfg();
        const calls = store.listCalls({ limit: 500 });
        const today = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
        const isToday = (ts) => new Date(ts).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }) === today;
        const todayCalls = calls.filter(x => isToday(x.startedAt));
        const done = todayCalls.filter(x => (x.durationSec || 0) > 0);
        const state = engine.getState();
        const summary = costs.summarize(store.costEntries());
        const lists = store.listLists();
        const camps = store.listCampaigns();
        return {
            engine: state,
            provider: c.provider.active || '',
            phoneNumber: c.provider.active ? (c.provider[c.provider.active]?.phoneNumber || '') : '',
            voice: { configured: !!c.voice.inworldApiKey, voiceId: c.voice.voiceId, model: c.voice.model },
            stt: (() => {
                const p = c.stt.provider || 'inworld';
                return {
                    provider: p,
                    configured: p === 'deepgram' ? !!c.stt.deepgramApiKey : !!(c.stt.inworldApiKey || c.voice.inworldApiKey),
                    model: p === 'deepgram' ? c.stt.model : c.stt.inworldModel
                };
            })(),
            today: {
                inbound: todayCalls.filter(x => x.direction === 'entrant').length,
                outbound: todayCalls.filter(x => x.direction === 'sortant').length,
                answered: done.length,
                missed: todayCalls.filter(x => ['sans_reponse', 'echec'].includes(x.status)).length,
                avgDurationSec: done.length ? Math.round(done.reduce((s, x) => s + x.durationSec, 0) / done.length) : 0
            },
            activeCalls: state.activeSessions.length,
            contacts: { lists: lists.length, total: store.listContacts({}).length, excluded: store.listExclusions().length },
            prospectsContacted: new Set(calls.filter(x => x.direction === 'sortant' && x.durationSec > 0).map(x => x.phone)).size,
            campaigns: {
                active: camps.filter(x => x.status === 'active').length,
                scheduled: camps.filter(x => x.status === 'programmee').length,
                total: camps.length
            },
            costs: summary,
            activity: store.getActivity(40)
        };
    }));

    // ---------- Configuration ----------
    app.get('/api/telephony/config', run(() => store.publicConfig()));
    app.post('/api/telephony/config', run((req) => {
        const saved = store.saveConfig(req.body || {});
        store.logActivity('config', 'Configuration téléphonie mise à jour.');
        return saved;
    }));
    app.post('/api/telephony/config/tariffs', run((req) => {
        store.saveConfig({ tariffs: req.body || {} });
        return { ok: true };
    }));

    // Fournisseurs téléphoniques
    app.post('/api/telephony/provider/test', run(async (req) => {
        const name = req.body?.provider || cfg().provider.active;
        const { getProvider } = require('./providers');
        const p = getProvider(name);
        if (!p) return { error: 'Fournisseur inconnu.' };
        const pcfg = { ...cfg().provider[name], ...(req.body?.credentials || {}) };
        for (const k of ['authToken', 'apiKey']) if (!req.body?.credentials?.[k]) pcfg[k] = cfg().provider[name]?.[k];
        const r = await p.testConnection(pcfg);
        return r.ok ? { ok: true, detail: r.detail } : { error: r.error };
    }));

    // Voix Inworld
    app.get('/api/telephony/voices', run(async () => {
        const r = await inworld.listVoices();
        if (!r.ok) return { error: r.error === 'non_configure' ? 'Clé Inworld non configurée.' : r.error };
        return { voices: r.voices };
    }));
    app.post('/api/telephony/voice/test', run(async () => {
        const r = await inworld.testConnection();
        return r.ok ? { ok: true, detail: r.detail } : { error: r.error };
    }));
    app.post('/api/telephony/voice/sample', run(async (req) => {
        const { text, voiceId, model, speakingRate } = req.body || {};
        if (!text || !voiceId) return { error: 'Texte et voix requis.' };
        const r = await inworld.synthesize({
            text, voiceId, model: model || cfg().voice.model, speakingRate: speakingRate || cfg().voice.speakingRate,
            encoding: 'MP3', sampleRate: 24000
        });
        if (!r.ok) return { error: r.error };
        store.addCost({ kind: 'inworld', refId: null, detail: `Échantillon vocal (${r.chars} caractères)`, amount: (r.chars / 1e6) * (cfg().tariffs.inworldPerMillionChars || 0), estimated: true });
        return { ok: true, audioBase64: r.audio.toString('base64'), encoding: r.encoding, chars: r.chars };
    }));

    // Écoute (STT) — routé vers le fournisseur sélectionné ; Deepgram jamais appelé tant qu'il est OFF
    app.post('/api/telephony/stt/test', run(async () => {
        const p = cfg().stt.provider || 'inworld';
        if (p === 'deepgram') {
            const r = await deepgram.testConnection();
            return r.ok ? { ok: true, detail: r.detail } : { error: r.error };
        }
        const r = await sttInworld.testConnection();
        return r.ok ? { ok: true, detail: r.detail } : { error: r.error === 'non_configure' ? 'Clé Inworld non configurée (la même clé sert à la voix et à l\'écoute).' : r.error };
    }));

    // ---------- Moteur ----------
    app.get('/api/telephony/engine/state', run(() => engine.getState()));
    app.post('/api/telephony/engine/toggle', run((req) => {
        const { enabled, inboundEnabled, outboundEnabled } = req.body || {};
        const patch = { engine: {} };
        if (enabled !== undefined) patch.engine.enabled = !!enabled;
        if (inboundEnabled !== undefined) patch.engine.inboundEnabled = !!inboundEnabled;
        if (outboundEnabled !== undefined) patch.engine.outboundEnabled = !!outboundEnabled;
        store.saveConfig(patch);
        store.logActivity('config', `Téléphonie : ${store.getConfig().engine.enabled ? 'activée' : 'désactivée'} (entrants ${store.getConfig().engine.inboundEnabled ? 'ON' : 'OFF'}, sortants ${store.getConfig().engine.outboundEnabled ? 'ON' : 'OFF'}).`);
        return engine.getState();
    }));
    app.post('/api/telephony/engine/emergency-stop', run(async () => {
        const n = await engine.emergencyStop();
        store.listCampaigns().filter(x => x.status === 'active').forEach(x => campaigns.pause(x.id, { auto: true, reason: 'arrêt d\'urgence' }));
        notifier.notify('error', { error: `ARRÊT D'URGENCE activé depuis VuePro : ${n} appel(s) interrompu(s).` });
        return { ok: true, interrupted: n, state: engine.getState() };
    }));
    app.post('/api/telephony/engine/emergency-resume', run(() => {
        store.saveConfig({ engine: { emergencyStop: false } });
        store.logActivity('securite', 'Arrêt d\'urgence levé.');
        return { ok: true, state: engine.getState() };
    }));

    // ---------- Appels ----------
    app.post('/api/telephony/calls/outbound', run(async (req) => {
        const { phone, objective, instructions, contactId } = req.body || {};
        if (!phone) return { error: 'Numéro requis.' };
        const { normalizePhone } = require('./util');
        const normalized = normalizePhone(phone);
        if (!normalized) return { error: 'Numéro invalide.' };
        const src = ['interface', 'diagnostic'].includes(req.body?.source) ? req.body.source : 'interface';
        const r = await engine.makeOutboundCall({ phone: normalized, objective, instructions, contactId, source: src });
        return r.error ? { error: r.error } : r;
    }));
    app.get('/api/telephony/calls', run((req) => ({
        items: store.listCalls({
            direction: req.query.direction || '', campaignId: req.query.campaignId || '',
            phone: req.query.phone || '', status: req.query.status || '', limit: Number(req.query.limit) || 200
        }).map(({ transcript, ...c }) => ({ ...c, transcriptTurns: (transcript || []).length }))
    })));
    app.get('/api/telephony/calls/:id', run((req) => {
        const call = store.getCall(req.params.id);
        return call || { error: 'Appel introuvable.', status: 404 };
    }));
    app.delete('/api/telephony/calls/:id', run((req) => {
        // Suppression des données d'un appel (conformité)
        return store.deleteCall(req.params.id) ? { ok: true } : { error: 'Appel introuvable.', status: 404 };
    }));

    // ---------- Listes de contacts ----------
    app.get('/api/telephony/lists', run(() => ({ items: store.listLists() })));
    app.post('/api/telephony/lists', run((req) => {
        const l = store.createList(req.body || {});
        return { list: l };
    }));
    app.put('/api/telephony/lists/:id', run((req) => {
        const l = store.updateList(req.params.id, req.body || {});
        return l ? { list: l } : { error: 'Liste introuvable.', status: 404 };
    }));
    app.delete('/api/telephony/lists/:id', run((req) => {
        return store.deleteList(req.params.id) ? { ok: true } : { error: 'Liste introuvable.', status: 404 };
    }));
    app.post('/api/telephony/lists/:id/duplicate', run((req) => {
        const r = store.duplicateList(req.params.id);
        return r || { error: 'Liste introuvable.', status: 404 };
    }));
    app.post('/api/telephony/lists/merge', run((req) => {
        const { ids, name } = req.body || {};
        if (!Array.isArray(ids) || ids.length < 2) return { error: 'Sélectionnez au moins deux listes.' };
        const merged = store.mergeLists(ids, name);
        return merged ? { list: merged } : { error: 'Fusion impossible.' };
    }));
    app.get('/api/telephony/lists/:id/contacts', run((req) => ({
        items: store.listContacts({ listId: req.params.id, query: req.query.q || '', status: req.query.status || '' })
    })));
    app.post('/api/telephony/lists/:id/contacts', run((req) => {
        const { phone, ...info } = req.body || {};
        const { normalizePhone } = require('./util');
        const normalized = normalizePhone(phone, req.body?.defaultCountry || 'FR');
        if (!normalized) return { error: 'Numéro invalide.' };
        if (store.isExcluded(normalized)) return { error: 'Ce numéro est sur la liste d\'exclusion.' };
        const r = store.addContacts(req.params.id, [{
            phone: normalized, name: info.name || '', email: info.email || '', city: info.city || '',
            country: info.country || '', job: info.job || '', company: info.company || '',
            type: info.type || '', source: info.source || 'manuel', notes: info.notes || '',
            consent: info.consent === true ? true : info.consent === false ? false : null,
            consentAt: info.consent != null ? Date.now() : null, consentSource: 'manuel', status: 'actif', createdAt: Date.now()
        }]);
        return r.error ? r : { ok: true, ...r };
    }));
    app.put('/api/telephony/contacts/:id', run((req) => {
        const c = store.updateContact(req.params.id, req.body || {});
        return c ? { contact: c } : { error: 'Contact introuvable.', status: 404 };
    }));
    app.post('/api/telephony/contacts/delete', run((req) => {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        return { deleted: store.deleteContacts(ids) };
    }));
    app.post('/api/telephony/contacts/move', run((req) => {
        const { ids, targetListId } = req.body || {};
        if (!Array.isArray(ids) || !ids.length) return { error: 'Aucun contact sélectionné.' };
        const r = store.moveContacts(ids, targetListId);
        return r.error ? r : r;
    }));

    // Import (aperçu sans enregistrement, puis validation)
    app.post('/api/telephony/import/preview', run((req) => {
        const { kind, text, filename, contentBase64, defaultCountry, columnMapping } = req.body || {};
        const input = { kind: kind === 'file' ? 'file' : 'text', text, filename, defaultCountry, columnMapping };
        if (kind === 'file') {
            if (!contentBase64) return { error: 'Fichier vide.' };
            input.buffer = Buffer.from(String(contentBase64).replace(/^data:[^,]*,/, ''), 'base64');
        }
        const r = contacts.preview(input, store);
        return r.error ? r : { ...r, contacts: r.contacts.slice(0, 5000) };
    }));
    app.post('/api/telephony/lists/:id/import', run((req) => {
        const { contacts: items, skipKnown, skipExcluded } = req.body || {};
        if (!Array.isArray(items) || !items.length) return { error: 'Aucun contact à importer.' };
        const r = contacts.commit(store, req.params.id, items.slice(0, 20000), { skipKnown: skipKnown !== false, skipExcluded: skipExcluded !== false });
        return r.error ? r : { ok: true, ...r };
    }));
    app.get('/api/telephony/lists/:id/export', (req, res) => {
        if (!store.getList(req.params.id)) return res.status(404).json({ error: 'Liste introuvable.' });
        if (req.query.format === 'json') return res.json({ items: store.listContacts({ listId: req.params.id }) });
        const items = store.listContacts({ listId: req.params.id });
        const format = req.query.format === 'txt' ? 'txt' : 'csv';
        const body = contacts.exportContacts(items, format);
        const list = store.getList(req.params.id);
        const name = (list?.name || 'liste').replace(/[^\wÀ-ÿ -]/g, '').trim().replace(/\s+/g, '-').toLowerCase() || 'liste';
        res.setHeader('Content-Type', format === 'txt' ? 'text/plain; charset=utf-8' : 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${name}.${format}"`);
        res.send('﻿' + body);
    });

    // Exclusions
    app.get('/api/telephony/exclusions', run(() => ({ items: store.listExclusions() })));
    app.post('/api/telephony/exclusions', run((req) => {
        const { normalizePhone } = require('./util');
        const phone = normalizePhone(req.body?.phone || '');
        if (!phone) return { error: 'Numéro invalide.' };
        store.addExclusion(phone, req.body?.reason || '', 'manuel');
        return { ok: true };
    }));
    app.delete('/api/telephony/exclusions/:phone', run((req) => {
        return store.removeExclusion(req.params.phone) ? { ok: true } : { error: 'Numéro non trouvé.', status: 404 };
    }));

    // ---------- Campagnes ----------
    app.get('/api/telephony/campaigns', run(() => ({ items: store.listCampaigns().map(c => ({ ...c, contacts: undefined, stats: campaigns.stats(c.id) })) })));
    app.post('/api/telephony/campaigns', run((req) => {
        const c = campaigns && store.createCampaign(req.body || {});
        return { campaign: c };
    }));
    app.get('/api/telephony/campaigns/:id', run((req) => {
        const c = store.getCampaign(req.params.id);
        return c ? { campaign: c, stats: campaigns.stats(c.id) } : { error: 'Campagne introuvable.', status: 404 };
    }));
    app.put('/api/telephony/campaigns/:id', run((req) => {
        const c = store.updateCampaign(req.params.id, req.body || {});
        return c ? { campaign: c } : { error: 'Campagne introuvable.', status: 404 };
    }));
    app.delete('/api/telephony/campaigns/:id', run((req) => {
        const c = store.setCampaignStatus(req.params.id, 'archivee');
        return c ? { ok: true } : { error: 'Campagne introuvable.', status: 404 };
    }));
    app.post('/api/telephony/campaigns/:id/duplicate', run((req) => {
        const c = store.duplicateCampaign(req.params.id);
        return c ? { campaign: c } : { error: 'Campagne introuvable.', status: 404 };
    }));
    app.get('/api/telephony/campaigns/:id/preflight', run((req) => campaigns.preflight(req.params.id)));
    app.get('/api/telephony/campaigns/:id/stats', run((req) => campaigns.stats(req.params.id) || { error: 'Campagne introuvable.', status: 404 }));
    app.get('/api/telephony/campaigns/:id/contacts', run((req) => ({ items: campaigns ? store.campaignContacts(req.params.id) : [] })));
    app.post('/api/telephony/campaigns/:id/start', run((req) => campaigns.launchCampaign(req.params.id)));
    app.post('/api/telephony/campaigns/:id/schedule', run((req) => campaigns.schedule(req.params.id, req.body?.startAt)));
    app.post('/api/telephony/campaigns/:id/pause', run((req) => campaigns.pause(req.params.id)));
    app.post('/api/telephony/campaigns/:id/stop', run((req) => campaigns.stopCampaign(req.params.id)));
    app.post('/api/telephony/campaigns/:id/test-call', run(async (req) => {
        const c = store.getCampaign(req.params.id);
        if (!c) return { error: 'Campagne introuvable.', status: 404 };
        const { normalizePhone } = require('./util');
        const phone = normalizePhone(req.body?.phone || '');
        if (!phone) return { error: 'Numéro de test invalide.' };
        const r = await engine.makeOutboundCall({ phone, objective: c.objective, instructions: `[TEST DE CAMPAGNE « ${c.name} » sur le numéro de l'équipe] ${c.instructions}`, source: 'test_campagne' });
        return r.error ? { error: r.error } : r;
    }));

    // ---------- Enregistrements audio ----------
    // Les fichiers WAV vivent dans data/telephony/recordings/ et ne sont servis
    // que via ces routes authentifiées (jamais en statique public).
    app.get('/api/telephony/recordings', run(() => ({
        items: store.listRecordings(), stats: store.recordingsStats(),
        config: { enabled: cfg().recording.enabled, retentionDays: cfg().recording.retentionDays, browserTests: cfg().recording.browserTests }
    })));
    app.post('/api/telephony/recordings/delete', run((req) => {
        const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
        return { deleted: store.deleteRecordings(ids) };
    }));
    app.delete('/api/telephony/calls/:id/recording', run((req) => ({
        ok: store.deleteRecording(req.params.id)
    })));
    // Flux audio (lecteur intégré, supporte Range pour avancer/reculer)
    app.get('/api/telephony/calls/:id/recording', (req, res) => {
        const p = store.getRecordingPath(req.params.id);
        if (!p) return res.status(404).json({ error: 'Aucun enregistrement pour cet appel.' });
        res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'private, no-store');
        const download = req.query.download === '1';
        if (download) {
            const c = store.getCall(req.params.id);
            const name = `appel-${(c?.phone || req.params.id).replace(/[^\d+]/g, '')}-${new Date(c?.startedAt || Date.now()).toISOString().slice(0, 10)}.wav`;
            res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        }
        res.sendFile(p);
    });

    // ---------- Diagnostic & tests ----------
    app.get('/api/telephony/diagnostics', run(() => ({
        categories: diagnostics.CATEGORIES, tests: diagnostics.catalog()
    })));
    app.post('/api/telephony/diagnostics/run', run(async (req) => {
        const { ids, all, allowMinor, allowCall } = req.body || {};
        const r = await diagnostics.runTests({
            ids: Array.isArray(ids) ? ids : null,
            all: all === true,
            allowMinor: allowMinor === true,
            allowCall: allowCall === true // réservé : les tests d'appel réel sont client-side avec confirmation
        });
        return r;
    }));
    app.post('/api/telephony/diagnostics/report', run((req) => {
        const { id, ...result } = req.body || {};
        return diagnostics.reportClient(String(id || ''), result);
    }));
    app.get('/api/telephony/diagnostics/history', run(() => ({ runs: diagnostics.history() })));
    // Rapport technique complet (JSON téléchargeable)
    app.get('/api/telephony/diagnostics/export', (req, res) => {
        const { categories, tests } = { categories: diagnostics.CATEGORIES, tests: diagnostics.catalog() };
        const report = {
            generatedAt: new Date().toISOString(),
            app: 'Mini Lead Center — Téléphonie IA (Thomas)',
            engine: engine.getState(),
            categories, tests,
            history: diagnostics.history().slice(0, 10)
        };
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="diagnostic-telephonie-${new Date().toISOString().slice(0, 10)}.json"`);
        res.send(JSON.stringify(report, null, 2));
    });

    // ---------- Coûts ----------
    app.get('/api/telephony/costs', run(() => ({
        summary: costs.summarize(store.costEntries()),
        series: costs.dailySeries(store.costEntries()),
        budgets: costs.budgetStatus(costs.summarize(store.costEntries()), cfg().limits)
    })));
    app.get('/api/telephony/costs/entries', run((req) => ({ items: store.costEntries().slice(-Number(req.query.limit || 200)).reverse() })));
    app.post('/api/telephony/costs/simulate', run((req) => {
        const { contacts: n, avgDurationSec, answerRate } = req.body || {};
        return costs.simulateCampaign({ contacts: Math.max(0, +n || 0), avgDurationSec: +avgDurationSec || 120, answerRate: Math.min(1, Math.max(0, +answerRate || 0.6)) }, cfg().tariffs);
    }));

    logger.info('[TELEPHONY] Routes API enregistrées.');
}

module.exports = { registerTelephonyRoutes };
