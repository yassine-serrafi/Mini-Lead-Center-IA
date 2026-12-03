'use strict';
// Orchestrateur des campagnes téléphoniques : planification, fenêtres horaires,
// cadence (par jour / simultanés), tentatives espacées, budgets, exclusions et
// consentement. Aucun appel automatisé sans consentement du contact et sans
// autorisation explicite (statut « active » posé par l'utilisateur).
const { summarize, budgetStatus, simulateCampaign } = require('./costs');

const TICK_MS = 20000;
const RETRYABLE = new Set(['sans_reponse', 'occupe', 'echec', 'repondeur']);
const FINAL = new Set(['termine', 'interesse', 'non_interesse', 'a_rappeler', 'inscription_en_cours', 'inscription_finalisee', 'ne_plus_contacter', 'numero_invalide', 'intervention_manuelle']);

function createCampaigns({ store, engine, notify = () => { }, logger = console, now = () => Date.now() }) {
    let timer = null;

    const cfg = () => store.getConfig();

    // Synchronise la table de suivi avec les listes associées (nouveaux contacts)
    function syncContacts(c) {
        const members = store.listContacts({}).filter(ct => c.listIds.includes(ct.listId));
        let added = 0;
        for (const m of members) {
            if (!c.contacts[m.id]) { store.setCampaignContact(c.id, m.id, { status: 'en_attente', attempts: 0, cost: 0 }); added++; }
        }
        return { members: members.length, added };
    }

    // Un contact est-il appelable maintenant par cette campagne ?
    function eligibility(c, contact, state, at = now()) {
        if (!contact) return { ok: false, reason: 'contact_introuvable' };
        if (contact.status === 'ne_plus_contacter' || store.isExcluded(contact.phone)) return { ok: false, reason: 'exclu' };
        if (contact.consent !== true) return { ok: false, reason: 'sans_consentement' };
        const s = state || { status: 'en_attente', attempts: 0 };
        if (FINAL.has(s.status)) return { ok: false, reason: 'final' };
        if (s.status === 'en_cours' || s.status === 'programme') return { ok: false, reason: 'deja_en_cours' };
        if (s.attempts >= c.maxAttempts) return { ok: false, reason: 'tentatives_epuisees' };
        if (RETRYABLE.has(s.status)) {
            const due = (s.lastCallAt || 0) + c.retryDelayMin * 60000;
            if (at < due) return { ok: false, reason: 'attente_nouvelle_tentative', nextAt: due };
        }
        return { ok: true };
    }

    // Fenêtre horaire de la campagne (dans son fuseau)
    function inWindow(c, at = now()) {
        const d = new Date(new Date(at).toLocaleString('en-US', { timeZone: c.timezone || 'Europe/Paris' }));
        return c.days.includes(d.getDay()) && d.getHours() >= c.windowStart && d.getHours() < c.windowEnd;
    }

    function spendOf(c) {
        return Object.values(c.contacts || {}).reduce((sum, s) => sum + (s.cost || 0), 0);
    }
    function callsTodayOf(c, at = now()) {
        const key = new Date(at).toLocaleDateString('fr-CA', { timeZone: c.timezone || 'Europe/Paris' });
        return Object.values(c.contacts || {}).filter(s => s.lastCallAt && new Date(s.lastCallAt).toLocaleDateString('fr-CA', { timeZone: c.timezone || 'Europe/Paris' }) === key).length;
    }

    // Bilan affiché AVANT lancement (contacts éligibles, exclusions, budget estimé)
    function preflight(id) {
        const c = store.getCampaign(id);
        if (!c) return { error: 'Campagne introuvable.' };
        syncContacts(c);
        const members = store.listContacts({}).filter(ct => c.listIds.includes(ct.listId));
        const counts = { total: members.length, eligibles: 0, exlus: 0, sansConsentement: 0, dejaTraites: 0, tentativesEpuisees: 0 };
        for (const m of members) {
            const e = eligibility(c, m, c.contacts[m.id]);
            if (e.ok) counts.eligibles++;
            else if (e.reason === 'exclu') counts.exlus++;
            else if (e.reason === 'sans_consentement') counts.sansConsentement++;
            else if (e.reason === 'final') counts.dejaTraites++;
            else if (e.reason === 'tentatives_epuisees') counts.tentativesEpuisees++;
        }
        const estimate = simulateCampaign({ contacts: counts.eligibles }, cfg().tariffs);
        return {
            campaign: { id: c.id, name: c.name, status: c.status },
            counts, estimate,
            budget: c.budget || 0,
            warnings: [
                counts.sansConsentement > 0 && `${counts.sansConsentement} contact(s) sans autorisation de contact ne seront pas appelés.`,
                counts.exlus > 0 && `${counts.exlus} contact(s) sur la liste d'exclusion sont écartés.`,
                c.budget > 0 && estimate.total > c.budget && `Coût estimé (${estimate.total} €) supérieur au budget de la campagne (${c.budget} €).`
            ].filter(Boolean)
        };
    }

    function stats(id) {
        const c = store.getCampaign(id);
        if (!c) return null;
        const states = Object.values(c.contacts || {});
        const count = (pred) => states.filter(pred).length;
        const called = count(s => s.attempts > 0);
        const interested = count(s => s.status === 'interesse' || s.status === 'inscription_en_cours' || s.status === 'inscription_finalisee');
        const notInterested = count(s => s.status === 'non_interesse');
        const done = count(s => FINAL.has(s.status));
        const totalDuration = Object.entries(c.contacts || {}).reduce((sum, [, s]) => sum + (s.lastDurationSec || 0), 0);
        const totalCost = spendOf(c);
        return {
            total: states.length,
            eligibles: count(s => !FINAL.has(s.status) && s.status !== 'en_cours'),
            appeles: called,
            restants: states.length - done,
            reussis: count(s => (s.lastDurationSec || 0) > 20),
            sansReponse: count(s => s.status === 'sans_reponse'),
            interesses: interested,
            nonInteresses: notInterested,
            rappels: count(s => s.status === 'a_rappeler'),
            inscriptions: count(s => s.status === 'inscription_finalisee'),
            tauxReponse: called ? Math.round((count(s => (s.lastDurationSec || 0) > 20) / called) * 100) : 0,
            tauxConversion: called ? Math.round((interested / called) * 100) : 0,
            progression: states.length ? Math.round((done / states.length) * 100) : 0,
            dureeTotaleSec: totalDuration,
            coutTotal: Math.round(totalCost * 100) / 100,
            coutMoyenContact: called ? Math.round((totalCost / called) * 100) / 100 : 0,
            coutMoyenConversion: interested ? Math.round((totalCost / interested) * 100) / 100 : 0
        };
    }

    // ---------- Pilotage ----------
    function start(id, { force = false } = {}) {
        const c = store.getCampaign(id);
        if (!c) return { error: 'Campagne introuvable.' };
        if (!force && c.status === 'active') return { error: 'Campagne déjà active.' };
        const c2 = cfg();
        if (c2.engine.emergencyStop) return { error: 'Arrêt d\'urgence actif.' };
        if (!c2.engine.enabled || !c2.engine.outboundEnabled) return { error: 'Activez la téléphonie et les appels sortants avant de lancer une campagne.' };
        syncContacts(c);
        store.setCampaignStatus(id, 'active');
        store.logActivity('campagne', `Campagne « ${c.name} » démarrée.`);
        if (cfg().notifications.campaign_started) notify('campaign_started', { name: c.name, stats: stats(id) });
        setImmediate(tick);
        return { ok: true };
    }
    function schedule(id, startAt) {
        const c = store.getCampaign(id);
        if (!c) return { error: 'Campagne introuvable.' };
        store.updateCampaign(id, { startAt: startAt || c.startAt });
        store.setCampaignStatus(id, 'programmee');
        store.logActivity('campagne', `Campagne « ${c.name} » programmée (${new Date(startAt || c.startAt).toLocaleString('fr-FR')}).`);
        return { ok: true };
    }
    function pause(id, { auto = false, reason = '' } = {}) {
        const c = store.getCampaign(id);
        if (!c || c.status !== 'active') return { error: 'La campagne n\'est pas active.' };
        store.setCampaignStatus(id, 'pause');
        store.logActivity('campagne', `Campagne « ${c.name} » mise en pause${reason ? ` (${reason})` : ''}.`);
        if (!auto && cfg().notifications.campaign_paused) notify('campaign_paused', { name: c.name, reason });
        if (auto) notify('campaign_paused', { name: c.name, reason: reason || 'automatique' });
        return { ok: true };
    }
    function stop(id) {
        const c = store.getCampaign(id);
        if (!c) return { error: 'Campagne introuvable.' };
        store.setCampaignStatus(id, 'arretee');
        store.logActivity('campagne', `Campagne « ${c.name} » arrêtée définitivement.`);
        return { ok: true };
    }
    function finish(id, reason = '') {
        const c = store.getCampaign(id);
        if (!c) return;
        store.setCampaignStatus(id, 'terminee');
        store.logActivity('campagne', `Campagne « ${c.name} » terminée${reason ? ` (${reason})` : ''}.`);
        if (cfg().notifications.campaign_done) notify('campaign_done', { name: c.name, stats: stats(id), reason });
    }

    // ---------- Boucle de planification ----------
    async function tick() {
        const c0 = cfg();
        if (!c0.engine.enabled || c0.engine.emergencyStop) return;
        for (const c of store.listCampaigns()) {
            try {
                if (c.status === 'programmee' && c.startAt && now() >= c.startAt) start(c.id, { force: true });
                if (c.status !== 'active') continue;
                if (!inWindow(c)) continue;

                // Budgets : campagne et globaux
                const summary = summarize(store.costEntries());
                const bs = budgetStatus(summary, c0.limits, spendOf(c), c.budget || 0);
                if (bs.blocked) {
                    pause(c.id, { auto: true, reason: bs.reasons[0] });
                    notify('budget_exceeded', { name: c.name, reasons: bs.reasons });
                    continue;
                }
                // Avertissement 80 % du budget de campagne (une fois)
                if (c.budget > 0 && !c.budgetWarned && spendOf(c) >= 0.8 * c.budget) {
                    c.budgetWarned = true; store.flush();
                    if (c0.notifications.budget_warning) notify('budget_warning', { name: c.name, spend: spendOf(c), budget: c.budget });
                }

                // Cadence : simultanés et quotidien
                const activeForCampaign = engine.getState().activeSessions.filter(s => {
                    const call = store.getCall(s.callId); return call?.campaignId === c.id;
                }).length;
                if (activeForCampaign >= c.maxConcurrent) continue;
                if (callsTodayOf(c) >= c.maxPerDay) continue;

                syncContacts(c);
                const members = store.listContacts({}).filter(ct => c.listIds.includes(ct.listId));
                const next = members.find(m => eligibility(c, m, c.contacts[m.id]).ok);
                if (!next) {
                    // Plus rien à appeler et plus aucune session en cours → campagne terminée
                    if (activeForCampaign === 0) finish(c.id, 'tous les contacts ont été traités');
                    continue;
                }

                const state = c.contacts[next.id];
                store.setCampaignContact(c.id, next.id, { status: 'programme', attempts: (state?.attempts || 0) + 1, scheduledAt: now() });
                const r = await engine.makeOutboundCall({
                    phone: next.phone, objective: c.objective, instructions: c.instructions,
                    campaignId: c.id, contactId: next.id, voiceId: c.voiceId,
                    maxDurationMin: c.maxCallDurationMin, source: 'campagne'
                });
                if (r.error) {
                    store.setCampaignContact(c.id, next.id, { status: 'echec', lastError: r.error, lastCallAt: now() });
                    logger.warn(`[TELEPHONY] Campagne ${c.name} : ${r.error}`);
                    // Erreur fournisseur persistante → pause de sécurité
                    if (/fournisseur|configur/i.test(r.error)) pause(c.id, { auto: true, reason: r.error });
                }
            } catch (e) {
                logger.error(`[TELEPHONY] Campagne ${c.id} : ${e.message}`);
            }
        }
    }

    function start0() {
        if (timer) return;
        timer = setInterval(tick, TICK_MS);
        timer.unref?.();
        logger.info('[TELEPHONY] Orchestrateur de campagnes démarré.');
    }
    function stop0() { if (timer) clearInterval(timer); timer = null; }

    return { start: start0, stop: stop0, tick, preflight, stats, launchCampaign: start, schedule, pause, stopCampaign: stop, finish, eligibility, inWindow };
}

module.exports = { createCampaigns, RETRYABLE, FINAL };
