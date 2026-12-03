'use strict';
// =====================================================================
// Assemblage du module E-mailing IA — Thomas.
// Aucun webhook public : attach(app) se monte APRÈS la couche session.
// Thomas reste l'unique cerveau : même clé, mêmes connaissances,
// mémoire partagée entre canaux, contacts réutilisés de la téléphonie.
// =====================================================================

const { createEmailStore, DEFAULT_TARIFFS } = require('./store');
const { createEmailBrain } = require('./brain');
const { createEmailEngine } = require('./engine');
const { createEmailCampaigns } = require('./campaigns');
const { createEmailNotify } = require('./notify');
const { createEmailDiagnostics } = require('./diagnostics');
const { registerEmailingRoutes } = require('./routes');
const mailAccounts = require('./accounts');

function createEmailing({
    dataDir, logger = console, telegram,
    getOpenAIKey, getAppConfig, getBusinessConfig, getPersona, getKnowledge,
    trackUsage = null,
    shared = { context: async () => '', note: () => { } },
    telephony = null // module téléphonie : base de contacts partagée
}) {
    // ---------- Briques ----------
    const store = createEmailStore({ dataDir, logger });
    const contactsStore = telephony && telephony.store ? telephony.store : null;

    // Coûts : chaque consommation LLM est comptabilisée globalement (trackUsage)
    // ET dans la comptabilité e-mailing (tarifs configurables).
    function trackEmailCost(usage, model) {
        if (trackUsage) trackUsage(usage, model);
        try {
            const t = store.getConfig().tariffs || DEFAULT_TARIFFS;
            const amount = ((usage.prompt_tokens || 0) * (t.llmInPerMillion || 0) +
                (usage.completion_tokens || 0) * (t.llmOutPerMillion || 0)) / 1e6;
            store.addCost({
                kind: 'llm', detail: `Analyse/rédaction e-mail (${model})`,
                amount, tokensIn: usage.prompt_tokens || 0, tokensOut: usage.completion_tokens || 0
            });
        } catch { /* comptabilité non bloquante */ }
    }

    const brain = createEmailBrain({
        getOpenAIKey, getAppConfig, getBusinessConfig, getPersona, getKnowledge,
        trackUsage: trackEmailCost, logger
    });

    // Liaison tardive : notifier ↔ engine/campaigns
    let engineRef = null, campaignsRef = null;
    const notifier = createEmailNotify({
        telegram, store,
        getEngine: () => engineRef, getCampaigns: () => campaignsRef, logger
    });

    const engine = createEmailEngine({
        store, brain, logger, shared, contactsStore,
        notify: (type, text, extra) => notifier.notify(type, text, extra)
    });
    const campaigns = createEmailCampaigns({
        store, brain, engine, contactsStore,
        notify: (type, text, extra) => notifier.notify(type, text, extra), logger
    });
    engineRef = engine; campaignsRef = campaigns;

    const diagnostics = createEmailDiagnostics({
        store, engine, brain, campaigns, accounts: mailAccounts, telegram,
        contactsStore, shared, getKnowledge,
        hasIdentifyHooks: () => engine._hasHooks ? engine._hasHooks() : { crm: false, prospects: false },
        logger
    });

    // ---------- Attachement au serveur (après la couche session) ----------
    function attach(app) {
        registerEmailingRoutes(app, {
            store, engine, brain, campaigns, notifier, diagnostics,
            accounts: mailAccounts, contactsStore, logger
        });

        // Purge des pièces jointes selon la conservation (démarrage puis 1×/jour)
        try { store.cleanupAttachments(); } catch { /* non bloquant */ }
        const cleanupTimer = setInterval(() => {
            try { store.cleanupAttachments(); } catch { /* non bloquant */ }
        }, 24 * 3600000);
        if (cleanupTimer.unref) cleanupTimer.unref();

        engine.start();
        campaigns.startEngine();
        logger.info('[EMAILING] Module E-mailing IA attaché (routes, surveillance, campagnes).');
    }

    return { attach, store, engine, brain, campaigns, notifier, diagnostics };
}

module.exports = { createEmailing };
