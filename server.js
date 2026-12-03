const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { default: makeWASocket, useMultiFileAuthState, delay, downloadMediaMessage, fetchLatestBaileysVersion, DEFAULT_CONNECTION_CONFIG } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
// Tous les chemins (data/, public/, .env) sont relatifs au dossier du projet,
// même si le serveur est lancé depuis ailleurs (service Windows, pm2…)
process.chdir(__dirname);
require('dotenv').config();
const logger = require('./logger');
const telegram = require('./telegram'); // Notifications système, pilotage et tickets support

// --- CERVEAU DE THOMAS & DONNÉES Mini Lead Center ---
const { createBrain } = require('./brain');
const { simulateTurn } = require('./brain/simulate');
const { styleReport } = require('./brain/style');
const { analyzeTurn, isTeamActive, lastClientTs } = require('./brain/turns');
const { detectEntryRef, buildEntryLinks } = require('./brain/entry');
const { updateContact, formatContactSheet, phoneFromJid, mergeProfile } = require('./brain/contact');
const S = require('./brain/schema');
const { createLeadCenterStore } = require('./leadcenter/store');
const { applyResult } = require('./leadcenter/actions');
const { createRelanceStore, decide, isOptOut, DEFAULT_WINDOW } = require('./leadcenter/relances');
const { notificationKind, retryDue, markSent, markFailed, formatTicket, announcement, dateMentions } = require('./leadcenter/escalade');
const { createAccounts, formatAccountBlock } = require('./leadcenter/accounts');
const { createAccess } = require('./access'); // Page de connexion, sessions, protection anti-scan
// --- WHATSAPP : liaison (QR, reconnexion) et lecture des messages ---
const { createConnection, pickVersion } = require('./whatsapp/connection');
const { cleanJid: normalizeJid, readContent, messageTime, insertByTime, identify, conversationKey, VOICE_UNHEARD } = require('./whatsapp/messages');
// API officielle WhatsApp Cloud (méthode par défaut)
const { createWhatsAppConfig } = require('./whatsapp/config');
const { createCloudClient, ACCOUNT_CODES, RETRY_CODES, phoneJid, userJid } = require('./whatsapp/cloud');
const { createCloudService, WINDOW_MS } = require('./whatsapp/service');
// --- PROSPECTS GOOGLE SHEETS ---
const { createProspects } = require('./prospects');
const { registerProspectRoutes } = require('./prospects/routes');
const { createProspectCommands } = require('./prospects/commands');
// --- TÉLÉPHONIE IA (moteur vocal natif Node.js, sans Docker) ---
const { createTelephony } = require('./telephony');
const { normalizePhone } = require('./telephony/util');
const { createEmailing } = require('./emailing');

// --- MODE LOCAL (npm run local) ---
// Le mode local désactive WhatsApp et Telegram. Les autres intégrations suivent leur configuration.
const LOCAL_MODE = process.argv.includes('--local') || process.env.LEADCENTER_LOCAL === '1';

// --- ANTI-SPAM TELEGRAM ---
const notificationCache = new Map(); // {key: timestamp}

function shouldSendNotification(type, jid) {
    const key = `${type}:${jid}`;
    const lastSent = notificationCache.get(key);
    const now = Date.now();

    if (lastSent && (now - lastSent) < ((appConfig.notifCooldownMin || 5) * 60000)) {
        logger.debug(`🔕 Notification ${type} ignorée pour ${jid} (cooldown actif)`);
        return false;
    }

    notificationCache.set(key, now);
    return true;
}




process.on('uncaughtException', async (err) => {
    logger.error('🔥 CRASH (Uncaught Exception): %O', err);
    await telegram.sendConnectionAlert('SERVER_CRASH', err.message);
    process.exit(1);
});
process.on('unhandledRejection', async (reason, promise) => {
    logger.error('🔥 CRASH (Unhandled Rejection) à: %O, raison: %O', promise, reason);
    // On ne kill pas forcément le process ici, mais on notifie
    telegram.sendConnectionAlert('SERVER_ERROR', reason);
});

// Gestion arrêt propre (CTRL+C ou Kill)
process.on('SIGINT', async () => {
    logger.info("🛑 Arrêt manuel détecté (SIGINT)...");
    await telegram.sendConnectionAlert('SERVER_STOP');
    process.exit(0);
});

const app = express();
const server = http.createServer(app);

// --- ACCÈS À L'ESPACE ÉQUIPE ---
// Console, VuePro, documentation, API et temps réel exigent une session : page de connexion (code + captcha local).
// Le code se définit avec « npm run code » ou dans Réglages avancés (seule son empreinte est gardée dans data/access.json).
const ACCESS_FILE = './data/access.json';
const { verifyCode: verifyAccessCode, saveCode: saveAccessCode, createCodeReader: createAccessCodeReader } = require('./access/password');
const access = createAccess({ file: ACCESS_FILE, logger, trustProxy: process.env.TRUST_PROXY === '1', basePath: process.env.BASE_PATH });
const readAccessCode = createAccessCodeReader(ACCESS_FILE);
const io = new Server(server, access.socketOptions);
access.protectSockets(io);

// Par défaut, le serveur n'écoute que sur cette machine (127.0.0.1). Pour l'ouvrir au réseau : HOST=0.0.0.0 dans .env.
let HOST = (process.env.HOST || '127.0.0.1').trim();
const isLoopback = h => ['127.0.0.1', 'localhost', '::1'].includes(h);
if (!isLoopback(HOST) && !access.isConfigured()) {
    logger.error(`⛔ HOST=${HOST} demandé sans code d'accès (npm run code). Repli sur 127.0.0.1.`);
    HOST = '127.0.0.1';
}
// Webhooks des fournisseurs téléphoniques : appelés de l'extérieur, sans session.
// Le routeur est monté AVANT l'accès ; le module téléphonie y ajoute ses routes
// (protégées par secret d'URL + signature du fournisseur).
const telephonyHooks = express.Router();
app.use(telephonyHooks);

access.install(app); // à garder avant toute route

// --- MIDDLEWARE ---
app.use(express.static('public')); // Servir le frontend
app.use(express.json({ limit: '10mb' })); // Parser les JSON bodies (10 Mo : imports de listes d'appels)

let sock = null;       // connexion courante (tenue à jour par la liaison WhatsApp)
let whatsapp = null;   // cycle de vie de la liaison (whatsapp/connection.js)
let currentQR = null;
let currentStatus = 'INITIALIZING';
let chatHistory = {};
let crmData = {};
let tvHistory = [];
let sleepConfig = { enabled: false, start: 23, end: 8 };
let aiStopped = false; // Kill Switch (Telegram / dashboard)
let jidAliases = {}; // Map pour associer un vrai numéro (Phone JID) à son LID d'origine
// Méthode de connexion : API officielle de Meta par défaut, QR code (WhatsApp Web) éteint
const WHATSAPP_DIR = './data/whatsapp';
const waConfig = createWhatsAppConfig({ dir: WHATSAPP_DIR, logger });
const usesApi = () => waConfig.get().mode === 'api';
let cloud = null;      // liaison par l'API (whatsapp/service.js)
let accounts = null; // P6 — accès aux comptes Mini Lead Center (local uniquement), initialisé plus bas

// --- CONFIG Mini Lead Center — paramétrable depuis le dashboard ---
let businessConfig = {
    brandName: "Mini Lead Center",
    agentName: "Thomas",
    openCities: ["Nice", "Lyon", "Toulouse"],
    links: {
        betaPro: "https://votre-site.fr/catalogue",   // lien catalogue / présentation des produits
        express: "https://votre-site.fr/commande"      // lien de commande en ligne
    },
    whatsappNumber: "",   // numéro WhatsApp de Thomas (sert à générer les liens wa.me)
    incidentNote: "",     // incident en cours annoncé par l'équipe (vide = aucun)
    servicesProOnly: [...S.SERVICES_PRO_ONLY], // catalogue principal
    servicesOpen: [...S.SERVICES_OPEN]         // options et services associés (livraison, montage…)
};

// --- RÉGLAGES AVANCÉS (IA + timings) — configurables depuis le dashboard ---
let appConfig = {
    aiModel: "gpt-4o",          // modèle utilisé par Thomas
    aiTemperature: 0.5,          // ignorée par les modèles à raisonnement
    aiMaxTokens: 1200,           // analyse + fiche + mémo + message
    reasoningEffort: "medium",   // modèles à raisonnement (famille o / gpt-5) : low | medium | high
    historyLimit: 30,            // nombre de messages d'historique envoyés au modèle
    collectorDelaySec: 7,        // temps d'attente pour regrouper les messages d'une personne
    maxWaitSec: 20,              // attente max avant de répondre malgré tout
    notifCooldownMin: 5,         // anti-spam des notifications techniques Telegram
    simulateTyping: true,        // simuler la frappe humaine avant d'envoyer
    accountsMode: "off",         // P6 : "off" | "mock" (mock refusé hors mode local)
    maxRepliesPerContactPerDay: 60, // protection des coûts : au-delà, Thomas ne répond plus à ce contact jusqu'au lendemain
    relancesEnabled: false,       // relances automatiques : éteintes tant que l'équipe ne les active pas
    escaladeEnabled: true,        // tickets support envoyés sur Telegram quand un humain doit agir
    teamTakeoverMin: 0            // 0 = Thomas répond toujours tout de suite, même juste après un message de l'équipe
                                  // (pour que l'équipe gère seule une conversation : bouton « STOP THOMAS »)
};

// --- REFRESH STATE FUNCTION ---
function getSystemState() {
    return {
        isSleeping: sleepConfig.enabled || false,
        sleepStart: sleepConfig.start,
        sleepEnd: sleepConfig.end,
        aiStopped: aiStopped || false,
        incidentNote: businessConfig.incidentNote || '',
        localMode: LOCAL_MODE,
        whatsappMode: waConfig.get().mode,
        accountsMode: accounts ? accounts.mode : 'off',
        relancesEnabled: !!appConfig.relancesEnabled,
        escaladeEnabled: !!appConfig.escaladeEnabled,
        telegramReady: !!telegram.getStatus().isConnected,
        connectionStatus: currentStatus || 'DISCONNECTED'
    };
}

function broadcastSystemState() {
    const state = getSystemState();
    io.emit('system_state', state);
    telegram.updateSystemState(state); // Sync Telegram internal state
    logger.debug("📡 State broadcast: %O", state);
}

// --- SECRETS CONFIGURABLES (OpenAI / Telegram) — surcharge le .env ---
// Vides => on retombe sur les variables d'environnement.
let runtimeSettings = { openaiApiKey: '', telegramBotToken: '', telegramChatId: '' };
function getOpenAIKey() { return runtimeSettings.openaiApiKey || process.env.OPENAI_API_KEY || ''; }
function loadSettings() {
    try {
        if (fs.existsSync('./data/settings.json')) {
            runtimeSettings = { ...runtimeSettings, ...JSON.parse(fs.readFileSync('./data/settings.json', 'utf-8')) };
            logger.info(`🔐 Settings chargés (OpenAI: ${runtimeSettings.openaiApiKey ? 'custom' : 'env'} | Telegram: ${runtimeSettings.telegramBotToken ? 'custom' : 'env'})`);
        }
    } catch (e) { logger.error("Err lecture settings: %O", e); }
}
loadSettings();
function saveSettings() { safeWriteJSON('./data/settings.json', runtimeSettings); }

// Init Telegram (notifications système + pilotage). Désactivé en mode local.
if (!LOCAL_MODE) {
    telegram.setCredentials(runtimeSettings.telegramBotToken, runtimeSettings.telegramChatId);
    telegram.initTelegram();
} else {
    logger.info('🧪 [LOCAL] Telegram désactivé.');
}
// Callback Stop (Kill Switch)
telegram.setStopCallback((state) => {
    aiStopped = state;
    saveKillSwitchConfig();
    logger.warn(`🛑 KILL SWITCH ${state ? 'ACTIVÉ' : 'DÉSACTIVÉ'} via Telegram`);
    broadcastSystemState();
});
// Callback Wake (Réveil forcé)
telegram.setWakeCallback(() => {
    sleepConfig.enabled = false;
    saveSleepConfig();
    logger.warn(`☀️ SLEEP MODE DÉSACTIVÉ via Telegram (/rev)`);
    broadcastSystemState();
});
// Callback Dormir (Sommeil Forcé)
telegram.setSleepCallback((state) => {
    sleepConfig.enabled = state;
    saveSleepConfig();
    logger.warn(`💤 SLEEP MODE ACTIVÉ via Telegram (/dormir)`);
    broadcastSystemState();
});
// Callback Incident (/incident <texte> et /incidentoff)
telegram.setIncidentCallback((note) => {
    setIncidentNote(note);
    logger.warn(`📢 INCIDENT ${note ? `ANNONCÉ : ${note}` : 'TERMINÉ'} via Telegram`);
});
// Callback Rapport (/rapport)
telegram.setRapportCallback(() => {
    sendDailyReport();
    logger.info("📊 [TELEGRAM] Rapport manuel généré via /rapport.");
});
// Callback /leads — résumé de l'entonnoir des leads
telegram.setLeadsCallback(() => buildLeadsSummary());
// Callback /valide et /enligne <numéro> — étapes posées par l'équipe
telegram.setLeadStageCallback((phone, stage) => {
    const lead = leadCenterStore.findLeadByPhone(phone);
    if (!lead) return null;
    const updated = leadCenterStore.setLeadStage(lead.jid, stage, 'equipe (Telegram)');
    broadcastLeadCenter('leads');
    agentTalk(`✅ ${updated.prenom || updated.phone || lead.jid.split('@')[0]} — étape posée par l'équipe : ${S.LEAD_STAGE_LABELS[stage]}.`);
    return updated;
});

// Variables Globales pour le collector & message tracking
const messageBuffers = {};
const processingLocks = new Set();
const pendingQueue = {};
// Timings du collecteur de messages — dérivés d'appConfig (modifiables à chaud)
const COLLECTOR_DELAY_MS = () => (appConfig.collectorDelaySec || 7) * 1000;
const MAX_WAIT_MS = () => (appConfig.maxWaitSec || 20) * 1000;
const MAX_HISTORY_PER_JID = 50; // Limite de messages en mémoire pour éviter les fuites
const processedMsgIds = new Set(); // Set O(1) — anti-doublon performant
const MAX_PROCESSED_CACHE = 500;

const DATA_DIR = './data';
const CRM_FILE = './data/crm.json';
const SLEEP_FILE = './data/sleep_config.json';
const KILL_SWITCH_FILE = './data/kill_switch_config.json';
const TV_HISTORY_FILE = './data/tv_history.json';
const HISTORY_FILE = './data/history.json';
const PROMPT_FILE = './data/prompt.txt';                 // Personnalité de Thomas (éditable)
const KNOWLEDGE_FILE = './data/knowledge/leadcenter.md';      // Base de connaissances Mini Lead Center (éditable)
const EXAMPLES_FILE = './data/examples.md';              // Conversations de référence : le ton de Thomas (éditable)
const MOCK_ACCOUNTS_FILE = './data/mock_accounts.json';  // P6 : comptes de test (mode local)
const AUTH_DIR = './data/auth_info';
const ALIASES_FILE = './data/jid_aliases.json'; // Stockage des alias JID
const API_USAGE_FILE = './data/api_usage.json'; // Tracker de couts OpenAI
const BUSINESS_CONFIG_FILE = './data/business_config.json'; // Config Mini Lead Center (marque, agent, villes, liens...)
const SETTINGS_FILE = './data/settings.json'; // Secrets configurables (OpenAI, Telegram) — surcharge le .env
const APP_CONFIG_FILE = './data/app_config.json'; // Réglages avancés (IA, timings)

let apiUsage = {
    tokens_4o_in: 0,
    tokens_4o_out: 0,
    tokens_4omini_in: 0,
    tokens_4omini_out: 0,
    last_alerted_cost: 0 // Seuil d'alerte (0, 5, 10, 15...)
};

// --- PERSONNALITÉ & BASE DE CONNAISSANCES (relues à chaud après modification dans le dashboard) ---
let personaText = "";
let knowledgeBase = "";
let examplesText = "";
function loadBrainFiles() {
    try {
        personaText = fs.existsSync(PROMPT_FILE) ? fs.readFileSync(PROMPT_FILE, 'utf8') : '';
    } catch (e) { logger.error("Erreur lecture personnalité: %O", e); }
    try {
        examplesText = fs.existsSync(EXAMPLES_FILE) ? fs.readFileSync(EXAMPLES_FILE, 'utf8') : '';
    } catch (e) { logger.error("Erreur lecture exemples de ton: %O", e); }
    try {
        knowledgeBase = fs.existsSync(KNOWLEDGE_FILE) ? fs.readFileSync(KNOWLEDGE_FILE, 'utf8') : '';
        if (knowledgeBase) logger.info(`✅ Base de connaissances Mini Lead Center chargée (${knowledgeBase.length} caractères)`);
        else logger.warn(`⚠️ Base de connaissances introuvable ou vide (${KNOWLEDGE_FILE}) : Thomas ne pourra rien affirmer sur Mini Lead Center.`);
    } catch (e) { logger.error("Erreur lecture base de connaissances: %O", e); }
}
loadBrainFiles();

function readJSONFile(file, fallback) {
    try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : fallback; }
    catch (e) { logger.error(`Err lecture ${file}: %O`, e); return fallback; }
}

// --- CHARGEMENT INITIAL DES DONNÉES ---
function loadData() {
    if (fs.existsSync(HISTORY_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(HISTORY_FILE));
            chatHistory = {};
            // Migration/Fusion vers JIDs normalisés
            Object.keys(raw).forEach(jid => {
                const clean = normalizeJid(jid);
                if (!chatHistory[clean]) chatHistory[clean] = [];
                chatHistory[clean] = [...chatHistory[clean], ...raw[jid]];
                // Tri chronologique après fusion pour éviter les désordres JID/LID
                chatHistory[clean].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
                if (chatHistory[clean].length > MAX_HISTORY_PER_JID) {
                    chatHistory[clean] = chatHistory[clean].slice(-MAX_HISTORY_PER_JID);
                }
                if (jid !== clean) logger.info(`🔗 Fusion Historique détectée pour ${clean} (depuis ${jid})`);
            });
        } catch (e) { chatHistory = {}; }
    }
    if (fs.existsSync(CRM_FILE)) {
        try {
            const raw = JSON.parse(fs.readFileSync(CRM_FILE));
            crmData = {};
            // Migration/Fusion vers JIDs normalisés (la fiche Thomas est fusionnée sans perte)
            Object.keys(raw).forEach(jid => {
                const clean = normalizeJid(jid);
                if (!crmData[clean]) {
                    crmData[clean] = raw[jid];
                } else {
                    const a = crmData[clean], b = raw[jid];
                    crmData[clean] = {
                        ...a, ...b,
                        notes: (a.notes || "") + (b.notes ? "\n" + b.notes : ""),
                        profile: mergeProfile(a.profile || {}, b.profile || {}),
                        memo: [a.memo, b.memo].filter(Boolean).join(' '),
                        aiEnabled: (a.aiEnabled !== false) && (b.aiEnabled !== false)
                    };
                    logger.info(`🔗 Fusion CRM détectée pour ${clean}`);
                }
            });
        } catch (e) { crmData = {}; }
    }
    const savedConfig = readJSONFile(BUSINESS_CONFIG_FILE, null);
    if (savedConfig) {
        businessConfig = { ...businessConfig, ...savedConfig, links: { ...businessConfig.links, ...(savedConfig.links || {}) } };
        logger.info(`🏷️ Config chargée : ${businessConfig.brandName} / agent ${businessConfig.agentName} / villes ${businessConfig.openCities.join(', ')}`);
    }
    const savedApp = readJSONFile(APP_CONFIG_FILE, null);
    if (savedApp) { appConfig = { ...appConfig, ...savedApp }; logger.info(`⚙️ Réglages avancés chargés (modèle ${appConfig.aiModel})`); }
    const savedSleep = readJSONFile(SLEEP_FILE, null);
    if (savedSleep) sleepConfig = savedSleep;
    const kill = readJSONFile(KILL_SWITCH_FILE, null);
    if (kill) { aiStopped = kill.aiStopped || false; logger.info(`🛑 Config Kill Switch chargée: ${aiStopped}`); }
    tvHistory = readJSONFile(TV_HISTORY_FILE, []);
    const aliases = readJSONFile(ALIASES_FILE, null);
    if (aliases) { jidAliases = aliases; logger.info(`🔗 Mapping d'Alias chargé (${Object.keys(jidAliases).length} alias)`); }
    const usage = readJSONFile(API_USAGE_FILE, null);
    if (usage) apiUsage = { ...apiUsage, ...usage };
}
loadData();
// Liste des services : celle de la configuration (modifiable dans le dashboard)
if (!S.setServices({ proOnly: businessConfig.servicesProOnly, open: businessConfig.servicesOpen })) {
    logger.warn('⚠️ Liste des services vide dans la configuration : services par défaut conservés.');
}

function saveHistory() {
    safeWriteJSON(HISTORY_FILE, chatHistory);
}
function saveCRM() {
    safeWriteJSON(CRM_FILE, crmData);
}
function saveSleepConfig() {
    safeWriteJSON(SLEEP_FILE, sleepConfig);
}
function saveKillSwitchConfig() {
    safeWriteJSON(KILL_SWITCH_FILE, { aiStopped });
}
function saveTVHistory() {
    safeWriteJSON(TV_HISTORY_FILE, tvHistory.slice(-50));
}
function saveBusinessConfig() {
    safeWriteJSON(BUSINESS_CONFIG_FILE, businessConfig);
}
function saveAppConfig() {
    safeWriteJSON(APP_CONFIG_FILE, appConfig);
}
function saveAliases() {
    safeWriteJSON(ALIASES_FILE, jidAliases);
}
function saveApiUsage() {
    safeWriteJSON(API_USAGE_FILE, apiUsage);

    // --- LOGIQUE ALERTE BUDGET OPENAI (Tous les 5$) — tarifs gpt-4.1 / gpt-4o-mini, tokens en cache décomptés au tarif réduit ---
    const COST_4O_IN = 2.00 / 1000000;
    const COST_4O_CACHED = 0.50 / 1000000;
    const COST_4O_OUT = 8.00 / 1000000;
    const COST_MINI_IN = 0.15 / 1000000;
    const COST_MINI_CACHED = 0.075 / 1000000;
    const COST_MINI_OUT = 0.60 / 1000000;

    const cached4o = Math.min(apiUsage.tokens_4o_cached || 0, apiUsage.tokens_4o_in || 0);
    const cachedMini = Math.min(apiUsage.tokens_4omini_cached || 0, apiUsage.tokens_4omini_in || 0);
    const totalCost = (((apiUsage.tokens_4o_in || 0) - cached4o) * COST_4O_IN) +
        (cached4o * COST_4O_CACHED) +
        ((apiUsage.tokens_4o_out || 0) * COST_4O_OUT) +
        (((apiUsage.tokens_4omini_in || 0) - cachedMini) * COST_MINI_IN) +
        (cachedMini * COST_MINI_CACHED) +
        ((apiUsage.tokens_4omini_out || 0) * COST_MINI_OUT);

    const threshold = Math.floor(totalCost / 5) * 5; // ex: 3.4 -> 0, 8.2 -> 5, 11 => 10

    if (threshold >= 5 && threshold > (apiUsage.last_alerted_cost || 0)) {
        apiUsage.last_alerted_cost = threshold;
        safeWriteJSON(API_USAGE_FILE, apiUsage); // Resave with new threshold

        logger.info(`💸 [BUDGET] Pallier de ${threshold}$ franchi ! Envoi alerte Telegram.`);
        if (telegram && telegram.sendCostAlert) {
            telegram.sendCostAlert(threshold, totalCost);
        }
    }
}

// =========================================================================
// --- THOMAS : CERVEAU, MÉMOIRE DES CONTACTS ET DONNÉES Mini Lead Center ---
// =========================================================================
const leadCenterStore = createLeadCenterStore({ dataDir: DATA_DIR, writeJSON: safeWriteJSON, logger });

// L'import des prospects met à jour les fiches sans lancer de prise de contact.
const prospects = createProspects({
    dataDir: DATA_DIR, writeJSON: safeWriteJSON, logger, http: axios, localMode: LOCAL_MODE,
    telegram: { isReady: telegram.isReady, send: telegram.sendProspect },
    onChange: () => io.emit('prospects_changed')
});
registerProspectRoutes(app, prospects, logger);
telegram.setExtension(createProspectCommands(prospects));
prospects.start();

function initAccounts() {
    accounts = createAccounts({ mode: appConfig.accountsMode, localMode: LOCAL_MODE, file: MOCK_ACCOUNTS_FILE, logger });
    if (accounts.mode !== 'off') logger.info(`🧪 [COMPTES] Accès aux comptes : mode "${accounts.mode}" (données de test locales).`);
}
initAccounts();

// Suivi des jetons consommés (coûts réels dans le dashboard : les tokens en cache sont comptés à part, tarif réduit)
function trackUsage(usage, model) {
    const mini = /mini|nano/i.test(model || '');
    const kIn = mini ? 'tokens_4omini_in' : 'tokens_4o_in';
    const kOut = mini ? 'tokens_4omini_out' : 'tokens_4o_out';
    const kCached = mini ? 'tokens_4omini_cached' : 'tokens_4o_cached';
    apiUsage[kIn] = (apiUsage[kIn] || 0) + (usage.prompt_tokens || 0);
    apiUsage[kOut] = (apiUsage[kOut] || 0) + (usage.completion_tokens || 0);
    apiUsage[kCached] = (apiUsage[kCached] || 0) + (usage.prompt_tokens_details?.cached_tokens || 0);
    saveApiUsage();
}

const brain = createBrain({
    getApiKey: getOpenAIKey,
    getAppConfig: () => appConfig,
    logger,
    onUsage: trackUsage
});

// =========================================================================
// --- TÉLÉPHONIE IA : moteur vocal natif (Twilio/Telnyx + Deepgram + Thomas + Inworld) ---
// Thomas reste l'unique cerveau : même clé, mêmes connaissances, mémoire partagée entre canaux.
// =========================================================================
// Mémoire partagée : contexte des autres canaux lu avant l'appel, résumé de l'appel
// rangé dans l'historique de la personne (Thomas s'en souvient partout).
const telephonyShared = {
    context: async (phone) => {
        const jid = jidFromPhone(phone);
        if (!jid || !chatHistory[jid]?.length) return '';
        const recent = chatHistory[jid].slice(-8).map(m => {
            const who = m.from === 'client' ? 'La personne' : (m.from === 'system' ? 'Note interne' : 'Thomas');
            return `${who} : ${String(m.text || '').slice(0, 200)}`;
        });
        return recent.length ? `Échanges récents sur WhatsApp :\n${recent.join('\n')}` : '';
    },
    note: (phone, note) => {
        const jid = jidFromPhone(phone);
        if (!jid) return; // personne inconnue de WhatsApp : l'appel reste dans l'historique téléphonie
        if (!chatHistory[jid]) chatHistory[jid] = [];
        chatHistory[jid].push({ from: 'system', text: `📞 ${note}`, timestamp: Date.now() });
        saveHistory();
        if (crmData[jid]) {
            const stamp = new Date().toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
            crmData[jid].memo = [crmData[jid].memo, `[${stamp}] ${note}`].filter(Boolean).join(' ').slice(0, 1500);
            saveCRM();
        }
    }
};
const telephony = createTelephony({
    dataDir: path.resolve(DATA_DIR), logger, telegram, localMode: LOCAL_MODE,
    getOpenAIKey,
    getAppConfig: () => appConfig,
    getBusinessConfig: () => businessConfig,
    getPersona: () => personaText,
    getKnowledge: () => knowledgeBase,
    trackUsage,
    shared: telephonyShared
});
telephonyHooks.use(telephony.publicRouter);
telephony.attach(app, server, io);
telegram.setExtension(telephony.notifier.extension);

// Recherche du JID WhatsApp d'un numéro (mémoire partagée téléphone ↔ WhatsApp)
function jidFromPhone(e164) {
    const phone = normalizePhone(e164);
    if (!phone) return null;
    for (const jid of Object.keys(crmData)) {
        if (normalizePhone(contactPhone(jid)) === phone) return jid;
    }
    return null;
}
// Identification de l'interlocuteur : fiche Thomas (CRM) puis prospects Google Sheets
telephony.engine.setIdentifyHooks({
    crm: async (phone) => {
        const jid = jidFromPhone(phone);
        if (!jid || !crmData[jid]) return null;
        const contact = crmData[jid];
        return {
            name: contact.profile?.prenom || contact.name || '',
            role: contact.profile?.role || '',
            type: '',
            sheet: formatContactSheet(contact, { lead: leadCenterStore.getLead(jid), cases: leadCenterStore.listCases().filter(c => c.jid === jid && c.status === 'ouvert') })
        };
    },
    prospects: async (phone) => prospects.findByPhone(phone)
});
// Mémoire partagée injectée à la création (telephonyShared) : rien de plus à câbler ici.

// =========================================================================
// --- E-MAILING IA : surveillance des boîtes, réponses et campagnes ---
// Même cerveau Thomas, mémoire partagée par adresse e-mail, base de contacts
// réutilisée de la téléphonie (aucune deuxième base de contacts).
// =========================================================================
// Recherche du JID WhatsApp à partir d'une adresse e-mail (mémoire partagée)
function jidFromEmail(email) {
    const target = String(email || '').trim().toLowerCase();
    if (!target) return null;
    for (const jid of Object.keys(crmData)) {
        const e = String(crmData[jid]?.profile?.email || crmData[jid]?.email || '').trim().toLowerCase();
        if (e && e === target) return jid;
    }
    return null;
}
const emailingShared = {
    context: async (email) => {
        const jid = jidFromEmail(email);
        if (!jid || !chatHistory[jid]?.length) return '';
        const recent = chatHistory[jid].slice(-8).map(m => {
            const who = m.from === 'client' ? 'La personne' : (m.from === 'system' ? 'Note interne' : 'Thomas');
            return `${who} : ${String(m.text || '').slice(0, 200)}`;
        });
        return recent.length ? `Échanges récents sur WhatsApp :\n${recent.join('\n')}` : '';
    },
    note: (email, note) => {
        const jid = jidFromEmail(email);
        if (!jid) return; // inconnue de WhatsApp : l'échange reste dans l'historique e-mailing
        if (!chatHistory[jid]) chatHistory[jid] = [];
        chatHistory[jid].push({ from: 'system', text: note, timestamp: Date.now() });
        saveHistory();
        if (crmData[jid]) {
            const stamp = new Date().toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
            crmData[jid].memo = [crmData[jid].memo, `[${stamp}] ${note}`].filter(Boolean).join(' ').slice(0, 1500);
            saveCRM();
        }
    }
};
const emailing = createEmailing({
    dataDir: path.resolve(DATA_DIR), logger, telegram,
    getOpenAIKey,
    getAppConfig: () => appConfig,
    getBusinessConfig: () => businessConfig,
    getPersona: () => personaText,
    getKnowledge: () => knowledgeBase,
    trackUsage,
    shared: emailingShared,
    telephony // base de contacts partagée (listes, exclusions téléphone)
});
emailing.engine.setIdentifyHooks({
    crm: async (email) => {
        const jid = jidFromEmail(email);
        if (!jid || !crmData[jid]) return null;
        const contact = crmData[jid];
        return {
            name: contact.profile?.prenom || contact.name || '',
            role: contact.profile?.role || '',
            sheet: formatContactSheet(contact, { lead: leadCenterStore.getLead(jid), cases: leadCenterStore.listCases().filter(c => c.jid === jid && c.status === 'ouvert') })
        };
    },
    prospects: async (email) => {
        const target = String(email || '').trim().toLowerCase();
        if (!target) return null;
        return (prospects.list() || []).find(p => String(p.email || '').trim().toLowerCase() === target) || null;
    }
});
emailing.attach(app);
telegram.setExtension(emailing.notifier.extension);

function setIncidentNote(note) {
    businessConfig.incidentNote = String(note || '').trim().slice(0, 500);
    saveBusinessConfig();
    io.emit('config_update', businessConfig);
    broadcastSystemState();
}

// Diffuse une collection Mini Lead Center mise à jour vers tous les dashboards
function leadcenterPayload(name) {
    switch (name) {
        case 'leads': return leadCenterStore.listLeads();
        case 'requests': return leadCenterStore.listRequests();
        case 'cases': return leadCenterStore.listCases();
        case 'waitlist': return { list: leadCenterStore.listWaitlist(), byCity: leadCenterStore.waitlistByCity() };
        default: return null;
    }
}
function broadcastLeadCenter(name) {
    const payload = leadcenterPayload(name);
    if (payload) io.emit(`${name}_update`, payload);
}

// Message honnête si Thomas ne peut pas répondre (OpenAI indisponible...). Au plus une fois toutes les 10 min par contact.
const FALLBACK_COOLDOWN_MS = 10 * 60000;
const lastFallbackAt = {};
function fallbackMessage(jid) {
    const now = Date.now();
    if (lastFallbackAt[jid] && now - lastFallbackAt[jid] < FALLBACK_COOLDOWN_MS) return '';
    lastFallbackAt[jid] = now;
    return "Désolé, j'ai un petit souci technique et je n'arrive pas à vous répondre correctement pour le moment. Pouvez-vous me renvoyer votre message dans quelques minutes ?";
}

// Interroge Thomas pour un contact réel (historique + fiche + compte éventuel). Aucun effet de bord.
// turnStart : horodatage du premier message du tour en cours (ces messages sont passés dans "text", pas dans l'historique).
// Le numéro de la personne : celui de sa fiche quand la conversation est rangée sous un identifiant masqué
function contactPhone(jid) {
    return crmData[jid]?.phone || phoneFromJid(jid);
}

async function askThomas(jid, text, images = [], { turnStart = null, supervisorNote = '' } = {}) {
    const full = chatHistory[jid] || [];
    const history = turnStart ? full.filter(m => !(m.from === 'client' && (m.timestamp || 0) >= turnStart)) : full;
    const isFirstMessage = !history.some(m => m.from === 'client' || m.from === 'me');
    const contact = crmData[jid] || {};
    const account = accounts.lookup(contactPhone(jid));
    return brain.think({
        text, history, images,
        config: businessConfig,
        persona: personaText,
        knowledge: knowledgeBase,
        examples: examplesText,
        contactSheet: formatContactSheet(contact, {
            lead: leadCenterStore.getLead(jid),
            cases: leadCenterStore.listCases().filter(c => c.jid === jid && c.status === 'ouvert'),
            isFirstMessage
        }),
        accountBlock: formatAccountBlock(account, accounts.mode),
        incidentNote: businessConfig.incidentNote,
        relances: !!appConfig.relancesEnabled,
        escalade: !!appConfig.escaladeEnabled,
        transmis: leadCenterStore.listCases().some(c => c.jid === jid && c.status === 'ouvert' && c.escalade?.notifiedAt),
        supervisorNote
    });
}

// Enregistre ce que Thomas a compris (fiche, mémo, données Mini Lead Center) et renvoie le message à envoyer.
// refTs : dernier message de la personne couvert par cette réponse (tout message plus récent annule la relance)
function recordThomasResult(jid, result, { refTs = Date.now() } = {}) {
    if (!result || !result.ok) return '';
    const prev = crmData[jid] || { status: 'open', priority: 'normal', notes: '', aiEnabled: true, firstSeenAt: Date.now() };
    const next = updateContact(prev, result);
    crmData[jid] = next;
    saveCRM();
    io.emit('crm_update', { jid, data: next });

    const { changed, events, caseId } = applyResult(leadCenterStore, { jid, phone: contactPhone(jid), result, contact: next });
    result.caseId = caseId;
    changed.forEach(broadcastLeadCenter);
    events.forEach(agentTalk);
    io.emit('thomas_analysis', { jid, analyse: result.analyse, profile: next.profile, memo: next.memo, at: Date.now() });

    logger.info(`🧠 [THOMAS] ${jid} → rôle ${next.profile.role || '?'} | compte ${next.profile.a_un_compte || '?'}${changed.length ? ` | enregistré : ${changed.join(', ')}` : ''}${result.silent ? ' | silence' : ''}`);
    planRelances(jid, result, refTs);
    return result.silent ? [] : result.messages; // bulles à envoyer, dans l'ordre
}

// =========================================================================
// --- REMONTÉE AU SUPPORT (tickets Telegram) ---
// =========================================================================
const notifying = new Set();

// Envoie le ticket. Renvoie true seulement si la notification est réellement partie.
// En mode local, rien n'est envoyé : l'envoi est simulé et affiché dans le flux d'activité.
async function notifyTicket(entry, kind) {
    if (notifying.has(entry.id)) return false;
    notifying.add(entry.id);
    try {
        const message = formatTicket(entry, crmData[entry.jid] || {}, { kind, phone: contactPhone(entry.jid), dates: dateMentions(chatHistory[entry.jid] || []) });
        const ok = LOCAL_MODE ? true : await telegram.sendSupportTicket(message);
        if (ok) markSent(entry, Date.now(), { simulated: LOCAL_MODE });
        else markFailed(entry);
        leadCenterStore.saveCases();
        broadcastLeadCenter('cases');
        if (LOCAL_MODE) agentTalk(`📨 (test local, rien envoyé sur Telegram)\n${message.replace(/<[^>]+>/g, '')}`);
        else if (ok) agentTalk(`📨 ${entry.escalade.numero} envoyé sur Telegram.`);
        else if (entry.escalade.tries === 1) {
            agentTalk(`⚠️ ${entry.escalade.numero} non envoyé : vérifiez Telegram (« Telegram & Coûts »). Nouvel essai automatique.`);
        }
        logger.info(`📨 [SUPPORT] ${entry.escalade.numero} (${entry.escalade.priorite}, ${kind}) : ${ok ? (LOCAL_MODE ? 'simulé' : 'envoyé') : 'échec'}`);
        return ok;
    } finally {
        notifying.delete(entry.id);
    }
}

// Après la réponse de Thomas : renvoie la phrase à ajouter, uniquement si le ticket est parti
async function escalate(jid, result) {
    if (!appConfig.escaladeEnabled || !result?.caseId || !result.cas_support?.remontee) return '';
    const entry = leadCenterStore.listCases().find(c => c.id === result.caseId);
    const kind = notificationKind(entry);
    if (!kind) return '';
    return (await notifyTicket(entry, kind)) ? announcement(result.cas_support.annonce) : '';
}
const withAnnouncement = (bubbles, note) => {
    const list = bubbles || [];
    if (!note) return list;
    return list.length >= 3 ? [...list.slice(0, -1), `${list[list.length - 1]}\n\n${note}`] : [...list, note];
};

// Tickets restés en attente (Telegram absent ou en panne) : renvoyés automatiquement
setInterval(async () => {
    if (!appConfig.escaladeEnabled || LOCAL_MODE) return;
    const now = Date.now();
    const waiting = leadCenterStore.listCases().filter(c => notificationKind(c, now) && retryDue(c, now)
        && now - (c.escalade.createdAt || 0) > 60000).slice(0, 3);
    for (const entry of waiting) {
        try { await notifyTicket(entry, notificationKind(entry, now)); }
        catch (e) { logger.error('🔥 Erreur ticket support: %O', e); }
    }
}, 60000);

// =========================================================================
// --- RELANCES AUTOMATIQUES ---
// =========================================================================
const relanceStore = createRelanceStore({ file: './data/relances.json', writeJSON: safeWriteJSON, logger });
const relanceWindow = () => DEFAULT_WINDOW;
const relancePayload = () => ({ prevues: relanceStore.pending(), recentes: relanceStore.recent(15) });
const broadcastRelances = () => io.emit('relances_update', relancePayload());

function cancelRelances(jid, reason) {
    if (relanceStore.cancel(jid, reason)) broadcastRelances();
}
// Tout message de la personne annule ce qui était prévu ; « stop » est retenu définitivement
function noteIncoming(jid, text) {
    cancelRelances(jid, 'la personne a répondu');
    if (isOptOut(text)) {
        relanceStore.optOut(jid);
        logger.info(`🔕 [RELANCE] ${jid} ne souhaite plus être contacté : aucune relance.`);
        broadcastRelances();
    }
}
function planRelances(jid, result, refTs) {
    if (!appConfig.relancesEnabled || !result.relance) return;
    if (result.relance.ne_plus_contacter) { relanceStore.optOut(jid); return broadcastRelances(); }
    if (result.cas_support?.categorie === 'securite') return cancelRelances(jid, 'situation de sécurité');
    const planned = relanceStore.plan(jid, result.relance.items, {
        refTs, phone: contactPhone(jid), window: relanceWindow(),
        caseIds: leadCenterStore.listCases().filter(c => c.jid === jid && c.status === 'ouvert').map(c => c.id)
    });
    for (const r of planned) logger.info(`⏰ [RELANCE] ${jid} : prévue le ${new Date(r.dueAt).toLocaleString('fr-FR', { timeZone: r.tz })}`);
    broadcastRelances();
}

async function sendRelance(entry) {
    const jid = entry.jid;
    relanceStore.update(entry.id, { status: 'envoi' }); // marqué avant l'envoi : jamais deux fois
    let ok = true;
    if (LOCAL_MODE) {
        const t = Date.now();
        pushHistory(jid, { from: 'me', by: 'thomas', relance: true, text: entry.texte, time: new Date().toLocaleTimeString(), timestamp: t, id: `local_relance_${t}` });
    } else {
        ok = await deliverMessage(jid, crmData[jid]?.lastRawJid || jid, entry.texte, { extra: { relance: true } });
    }
    relanceStore.update(entry.id, ok ? { status: 'envoyee', sentAt: Date.now() } : { status: 'echec', reason: "envoi impossible" });
    if (ok) agentTalk(`⏰ Relance envoyée à ${crmData[jid]?.name || jid.split('@')[0]}.`);
    return ok;
}

// Une relance au plus à la fois, pour éviter les rafales. `only` : test local (« envoyer maintenant »).
let relanceRunning = false;
async function processRelances({ now = Date.now(), only = null } = {}) {
    if (relanceRunning || !appConfig.relancesEnabled || aiStopped) return null;
    if (!LOCAL_MODE && (currentStatus !== 'CONNECTED' || !sock)) return null;
    if (sleepConfig.enabled && isSleepWindowNow()) return null;
    relanceRunning = true;
    try {
        for (const entry of only ? [only] : relanceStore.pending().filter(r => r.dueAt <= now)) {
            if (processingLocks.has(entry.jid) || messageBuffers[entry.jid]) continue;
            const verdict = decide(entry, {
                history: chatHistory[entry.jid] || [], contact: crmData[entry.jid] || null,
                lead: leadCenterStore.getLead(entry.jid), cases: leadCenterStore.listCases(),
                previous: relanceStore.previousOf(entry), optedOut: relanceStore.isOptedOut(entry.jid),
                now, tz: entry.tz, window: relanceWindow()
            });
            if (verdict.action === 'cancel') {
                relanceStore.update(entry.id, { status: 'annulee', reason: verdict.reason });
                broadcastRelances();
                if (only) return { sent: false, reason: verdict.reason };
                continue;
            }
            if (verdict.action === 'wait') { if (only) return { sent: false, reason: verdict.reason }; continue; }
            if (!LOCAL_MODE && usesApi() && now - lastClientTs(chatHistory[entry.jid] || []) > WINDOW_MS) {
                const reason = 'plus de 24 h : WhatsApp exige un modèle approuvé';
                relanceStore.update(entry.id, { status: 'annulee', reason });
                broadcastRelances();
                if (only) return { sent: false, reason };
                continue;
            }
            processingLocks.add(entry.jid);
            try { const ok = await sendRelance(entry); broadcastRelances(); return { sent: ok, jid: entry.jid, texte: entry.texte }; }
            finally { processingLocks.delete(entry.jid); }
        }
        return null;
    } finally {
        relanceRunning = false;
    }
}
setInterval(() => processRelances().catch(e => logger.error('🔥 Erreur relances: %O', e)), 60000);

app.get('/api/relances', (req, res) => res.json(relancePayload()));
app.delete('/api/relances/:id', (req, res) => {
    const r = relanceStore.pending().find(x => x.id === req.params.id);
    if (!r) return res.status(404).json({ error: 'Relance introuvable' });
    relanceStore.update(r.id, { status: 'annulee', reason: "annulée par l'équipe" });
    broadcastRelances();
    res.json({ success: true });
});
// Test local uniquement : joue la prochaine relance comme si son heure était arrivée
app.post('/api/local/relances/suivante', async (req, res) => {
    if (!LOCAL_MODE) return res.status(403).json({ error: 'Disponible uniquement en mode local.' });
    const next = relanceStore.pending()[0];
    if (!next) return res.json({ sent: false, reason: 'aucune relance prévue' });
    // La seconde relance suppose que la première date d'au moins 24 h : on vieillit la première pour le test
    const previous = relanceStore.previousOf(next);
    if (previous?.status === 'envoyee') relanceStore.update(previous.id, { sentAt: next.dueAt - 25 * 3600000 });
    const outcome = await processRelances({ now: next.dueAt, only: next });
    res.json(outcome || { sent: false, reason: 'relances désactivées ou Thomas coupé' });
});

function agentTalk(text) {
    const time = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
    const entry = { time, text };
    tvHistory.push(entry);
    if (tvHistory.length > 50) tvHistory.shift();
    saveTVHistory();
    io.emit('agent_feed', entry);
}
function updateTicket(rawJid, updates) {
    const jid = normalizeJid(rawJid);
    const isNew = !crmData[jid];
    if (isNew) crmData[jid] = { status: 'open', priority: 'normal', notes: '', aiEnabled: true, firstSeenAt: Date.now() };
    crmData[jid] = { ...crmData[jid], ...updates };
    if (updates.status === 'closed') cancelRelances(jid, 'conversation close');
    if (updates.aiEnabled === false) cancelRelances(jid, 'Thomas est coupé pour ce contact');
    saveCRM();
    io.emit('crm_update', { jid, data: crmData[jid] });
    if (updates.aiEnabled !== undefined) {
        io.emit('ai_status', { jid, active: updates.aiEnabled });
    }
    if (isNew) {
        agentTalk(`Nouveau contact (${contactPhone(jid) || 'numéro masqué'}). ${businessConfig.agentName} prend la conversation. 👋`);
    }
}

// --- HELPER WRITES ATOMIQUES (ANTI-CORRUPTION) ---
function safeWriteJSON(filePath, data) {
    try {
        const tmpPath = `${filePath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
        fs.renameSync(tmpPath, filePath); // Atomique : Écrase le fichier cible uniquement si succès
    } catch (e) {
        logger.error(`🔥 ERREUR CRITIQUE SAUVEGARDE ${filePath}: %O`, e);
    }
}

// --- API GESTION PROMPT ---
// Initialiser le fichier s'il n'existe pas (fallback)
if (!fs.existsSync(PROMPT_FILE)) {
    fs.writeFileSync(PROMPT_FILE, "Tu es Thomas, l'assistant officiel d'Mini Lead Center sur WhatsApp.");
}

app.get('/api/prompt', (req, res) => {
    try {
        const prompt = fs.readFileSync(PROMPT_FILE, 'utf8');
        res.json({ prompt });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- RAPPORT IA : ce que révèlent les conversations récentes (objections, manques de la base, frictions) ---
async function generateAiCoachReport() {
    const recent = Object.entries(chatHistory)
        .map(([jid, h]) => ({ jid, h, last: (h[h.length - 1] || {}).timestamp || 0 }))
        .filter(x => x.h.some(m => m.from === 'client'))
        .sort((a, b) => b.last - a.last)
        .slice(0, 6)
        .map(({ jid, h }) => {
            const p = crmData[jid]?.profile || {};
            const msgs = h.slice(-8).map(m => `${m.from === 'client' ? 'Personne' : businessConfig.agentName}: ${String(m.text || '').slice(0, 300)}`).join('\n');
            return `Contact …${jid.split('@')[0].slice(-4)} (rôle : ${p.role || 'inconnu'})\n${msgs}`;
        });

    if (recent.length === 0) {
        return `<div class="ai-tip"><span class="tip-icon">💡</span><div class="tip-text">Pas encore de conversation à analyser.</div></div>`;
    }

    const s = leadCenterStore.stats();
    const stages = Object.entries(s.leads.byStage).filter(([, n]) => n > 0).map(([k, n]) => `${S.LEAD_STAGE_LABELS[k]} : ${n}`).join(', ') || 'aucun';
    const objections = s.leads.topObjections.map(o => `"${o.label}" (${o.count})`).join(', ') || 'aucune';

    const promptSystem = `Tu aides l'équipe Mini Lead Center à améliorer ${businessConfig.agentName}, son agent IA commercial (recontacte les leads des publicités et les aide à commander).
Leads par étape : ${stages}.
Objections les plus fréquentes : ${objections}.
Conversations récentes :
${recent.join('\n\n---\n\n')}

Donne 3 à 4 constats ULTRA COURTS et actionnables pour l'équipe : objection mal traitée, question récurrente absente de la base de connaissances, étape où les leads décrochent, réponse de ${businessConfig.agentName} à corriger. Pas d'introduction.
Formate STRICTEMENT en HTML ainsi :
<div class="ai-tip"><span class="tip-icon">💡</span><div class="tip-text"><b>Titre court :</b> constat et action.</div></div>`;

    const response = await axios.post('https://api.openai.com/v1/chat/completions', {
        model: "gpt-4o-mini",
        messages: [{ role: "system", content: promptSystem }],
        max_tokens: 400,
        temperature: 0.4
    }, {
        headers: { 'Authorization': `Bearer ${getOpenAIKey()}`, 'Content-Type': 'application/json' },
        timeout: 45000
    });

    if (response.data.usage) trackUsage(response.data.usage, 'gpt-4o-mini');
    return response.data.choices[0].message.content;
}

app.get('/api/ai/recommendations', async (req, res) => {
    try {
        const recommendationsText = await generateAiCoachReport();
        res.json({ recommendations: recommendationsText });
    } catch (e) {
        logger.error(`[RAPPORT IA] Erreur génération : ${e.message}`);
        res.status(500).json({ error: "Le rapport n'a pas pu être généré pour le moment (clé OpenAI absente ou service indisponible)." });
    }
});

// --- SETTINGS / SECRETS (OpenAI, Telegram) — configurables depuis le dashboard ---
function maskSecret(s) {
    if (!s) return '';
    const str = String(s);
    if (str.length <= 8) return '••••';
    return str.slice(0, 4) + '••••' + str.slice(-4);
}
app.get('/api/settings', (req, res) => {
    const openaiKey = getOpenAIKey();
    res.json({
        // Jamais de secret en clair : on renvoie un masque + des drapeaux de présence
        openaiKeyMask: maskSecret(openaiKey),
        hasOpenaiKey: !!openaiKey,
        openaiSource: runtimeSettings.openaiApiKey ? 'dashboard' : (process.env.OPENAI_API_KEY ? 'env' : 'none'),
        telegramTokenMask: maskSecret(runtimeSettings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN),
        hasTelegramToken: !!(runtimeSettings.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN),
        telegramChatId: runtimeSettings.telegramChatId || process.env.TELEGRAM_CHAT_ID || '',
        telegramSource: runtimeSettings.telegramBotToken ? 'dashboard' : (process.env.TELEGRAM_BOT_TOKEN ? 'env' : 'none')
    });
});
app.post('/api/settings', async (req, res) => {
    try {
        const { openaiApiKey, telegramBotToken, telegramChatId } = req.body;
        let telegramChanged = false;
        // On ne remplace que si une vraie valeur est fournie (champ laissé vide = on garde l'existant)
        if (typeof openaiApiKey === 'string' && openaiApiKey.trim()) runtimeSettings.openaiApiKey = openaiApiKey.trim();
        if (typeof telegramBotToken === 'string' && telegramBotToken.trim()) { runtimeSettings.telegramBotToken = telegramBotToken.trim(); telegramChanged = true; }
        if (typeof telegramChatId === 'string' && telegramChatId.trim()) { runtimeSettings.telegramChatId = telegramChatId.trim(); telegramChanged = true; }
        saveSettings();

        let telegramOk = null;
        if (telegramChanged && !LOCAL_MODE) {
            logger.info('🔐 Reconfiguration Telegram à chaud demandée depuis le dashboard...');
            telegramOk = await telegram.reconfigure(runtimeSettings.telegramBotToken, runtimeSettings.telegramChatId);
        }
        res.json({ success: true, telegramReconnected: telegramOk });
    } catch (e) {
        logger.error("🔥 Erreur /api/settings: %O", e);
        res.status(500).json({ error: e.message });
    }
});
// Efface une surcharge pour revenir au .env
app.post('/api/settings/reset', async (req, res) => {
    const { target } = req.body; // 'openai' | 'telegram'
    if (target === 'openai') runtimeSettings.openaiApiKey = '';
    if (target === 'telegram') { runtimeSettings.telegramBotToken = ''; runtimeSettings.telegramChatId = ''; }
    saveSettings();
    if (target === 'telegram' && !LOCAL_MODE) await telegram.reconfigure(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID);
    res.json({ success: true });
});
// Teste la validité de la clé OpenAI active
app.post('/api/settings/test-openai', async (req, res) => {
    try {
        const r = await axios.get('https://api.openai.com/v1/models', {
            headers: { Authorization: `Bearer ${getOpenAIKey()}` }, timeout: 12000
        });
        res.json({ valid: true, models: (r.data?.data?.length || 0) });
    } catch (e) {
        res.json({ valid: false, error: e.response?.status === 401 ? 'Clé invalide' : (e.message) });
    }
});

// --- RESET DATA : remise à zéro des SEULES données opérationnelles (aucune touche aux secrets ni à la config) ---
app.post('/api/reset-data', async (req, res) => {
    try {
        logger.warn('🧨 [RESET DATA] Effacement des données opérationnelles...');
        leadCenterStore.reset();
        relanceStore.reset();
        broadcastRelances();
        ['leads', 'requests', 'cases', 'waitlist'].forEach(broadcastLeadCenter);
        crmData = {}; saveCRM(); io.emit('init_crm', crmData);
        chatHistory = {}; saveHistory(); io.emit('init_history', chatHistory);
        tvHistory = []; saveTVHistory(); io.emit('init_tv', tvHistory);
        logger.warn('🧨 [RESET DATA] Terminé (prospects, demandes, cas, liste d\'attente, contacts, conversations, flux effacés).');
        res.json({ success: true });
    } catch (e) {
        logger.error('🔥 Erreur /api/reset-data: %O', e);
        res.status(500).json({ error: e.message });
    }
});

// --- RESET API : suppression des SEULS secrets configurés (OpenAI + Telegram) — retour au .env ---
app.post('/api/reset-api', async (req, res) => {
    try {
        logger.warn('🔑 [RESET API] Suppression des clés OpenAI & Telegram du dashboard...');
        runtimeSettings = { openaiApiKey: '', telegramBotToken: '', telegramChatId: '' };
        try { if (fs.existsSync(SETTINGS_FILE)) fs.unlinkSync(SETTINGS_FILE); } catch (e) { logger.warn(`[RESET API] settings.json: ${e.message}`); }
        // Telegram : on coupe la surcharge dashboard et on retombe sur le .env (ou rien si .env vide)
        if (!LOCAL_MODE) await telegram.reconfigure(process.env.TELEGRAM_BOT_TOKEN, process.env.TELEGRAM_CHAT_ID);
        broadcastSystemState();
        logger.warn('🔑 [RESET API] Terminé. Retour aux identifiants du .env.');
        res.json({ success: true });
    } catch (e) {
        logger.error('🔥 Erreur /api/reset-api: %O', e);
        res.status(500).json({ error: e.message });
    }
});

// --- CHANGEMENT DU CODE D'ACCÈS depuis « Réglages avancés » (session ouverte obligatoire) ---
// Le code actuel est exigé ; le changement est immédiat et ferme toutes les sessions, y compris celle en cours.
app.post('/api/access/code', async (req, res) => {
    try {
        const { current, next, confirm } = req.body || {};
        const record = readAccessCode();
        if (!record) return res.status(503).json({ error: "Aucun code d'accès n'est défini (commande : npm run code)." });
        if (!(await verifyAccessCode(String(current || ''), record))) {
            logger.warn(`🔐 [ACCÈS] Changement de code refusé (code actuel incorrect) depuis ${req.ip || '?'}.`);
            return res.status(401).json({ error: 'Le code actuel est incorrect.' });
        }
        if (typeof next !== 'string' || next.length < 8) return res.status(400).json({ error: 'Le nouveau code doit contenir au moins 8 caractères.' });
        if (next !== confirm) return res.status(400).json({ error: 'La confirmation ne correspond pas au nouveau code.' });
        if (next === current) return res.status(400).json({ error: "Le nouveau code est identique à l'ancien." });
        await saveAccessCode(ACCESS_FILE, next);
        logger.warn('🔑 [ACCÈS] Code d\'accès changé depuis le tableau de bord : toutes les sessions sont fermées.');
        res.json({ success: true });
    } catch (e) {
        logger.error('🔥 Erreur /api/access/code: %O', e);
        res.status(500).json({ error: e.message });
    }
});

// --- RÉGLAGES AVANCÉS (IA + timings) ---
app.get('/api/appconfig', (req, res) => res.json(appConfig));
app.post('/api/appconfig', (req, res) => {
    try {
        const numeric = { aiTemperature: [0, 1.5], aiMaxTokens: [300, 8000], historyLimit: [6, 50], collectorDelaySec: [0, 60], maxWaitSec: [1, 120], notifCooldownMin: [0, 240], maxRepliesPerContactPerDay: [5, 500], teamTakeoverMin: [0, 120] };
        const b = req.body || {};
        if (typeof b.aiModel === 'string' && b.aiModel.trim()) appConfig.aiModel = b.aiModel.trim();
        if (typeof b.simulateTyping === 'boolean') appConfig.simulateTyping = b.simulateTyping;
        if (['low', 'medium', 'high'].includes(b.reasoningEffort)) appConfig.reasoningEffort = b.reasoningEffort;
        Object.entries(numeric).forEach(([k, [min, max]]) => {
            if (b[k] !== undefined && b[k] !== '') {
                const v = parseFloat(b[k]);
                if (!isNaN(v)) appConfig[k] = Math.min(max, Math.max(min, v));
            }
        });
        if (['off', 'mock'].includes(b.accountsMode) && b.accountsMode !== appConfig.accountsMode) {
            appConfig.accountsMode = b.accountsMode;
            initAccounts();
            broadcastSystemState();
        }
        saveAppConfig();
        io.emit('appconfig_update', appConfig);
        logger.info(`⚙️ Réglages avancés mis à jour (modèle ${appConfig.aiModel}, temp ${appConfig.aiTemperature}, effort ${appConfig.reasoningEffort})`);
        res.json({ success: true, appConfig, accountsMode: accounts.mode });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- CONFIG Mini Lead Center (marque, agent, villes ouvertes, liens, numéro WhatsApp) ---
function isHttpUrl(s) { return /^https?:\/\/[^\s]+$/i.test(String(s || '').trim()); }
app.get('/api/config', (req, res) => res.json({ ...businessConfig, entryLinks: buildEntryLinks(businessConfig.whatsappNumber) }));
app.post('/api/config', (req, res) => {
    try {
        const b = req.body || {};
        if (typeof b.brandName === 'string' && b.brandName.trim()) businessConfig.brandName = b.brandName.trim().slice(0, 40);
        if (typeof b.agentName === 'string' && b.agentName.trim()) businessConfig.agentName = b.agentName.trim().slice(0, 40);
        if (b.openCities !== undefined) {
            const list = Array.isArray(b.openCities) ? b.openCities : String(b.openCities).split(',');
            businessConfig.openCities = [...new Set(list.map(c => String(c).trim()).filter(Boolean))].slice(0, 50);
        }
        if (b.links && typeof b.links === 'object') {
            for (const k of ['betaPro', 'express']) {
                if (b.links[k] !== undefined) {
                    if (b.links[k] && !isHttpUrl(b.links[k])) return res.status(400).json({ error: `Lien invalide (${k}) : il doit commencer par http(s)://` });
                    businessConfig.links[k] = String(b.links[k] || '').trim();
                }
            }
        }
        if (b.whatsappNumber !== undefined) businessConfig.whatsappNumber = String(b.whatsappNumber).replace(/[^\d+]/g, '').slice(0, 20);
        if (b.incidentNote !== undefined) businessConfig.incidentNote = String(b.incidentNote || '').trim().slice(0, 500);
        if (b.servicesProOnly !== undefined || b.servicesOpen !== undefined) {
            const proOnly = b.servicesProOnly !== undefined ? b.servicesProOnly : businessConfig.servicesProOnly;
            const open = b.servicesOpen !== undefined ? b.servicesOpen : businessConfig.servicesOpen;
            if (!S.setServices({ proOnly, open })) return res.status(400).json({ error: 'Il faut au moins un service.' });
            businessConfig.servicesProOnly = [...S.SERVICES_PRO_ONLY];
            businessConfig.servicesOpen = [...S.SERVICES_OPEN];
        }
        saveBusinessConfig();
        io.emit('config_update', businessConfig);
        broadcastSystemState();
        logger.info(`🏷️ Config mise à jour : ${businessConfig.brandName} / ${businessConfig.agentName} / villes ${businessConfig.openCities.join(', ')}`);
        res.json({ success: true, config: { ...businessConfig, entryLinks: buildEntryLinks(businessConfig.whatsappNumber) } });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Liens wa.me pré-remplis (réf PRO / EXPRESS / APP-CLIENT / APP-PRO) à poser sur les sites et dans l'app
app.get('/api/entry-links', (req, res) => {
    const links = buildEntryLinks(businessConfig.whatsappNumber);
    if (!links) return res.status(400).json({ error: "Renseignez d'abord le numéro WhatsApp de Thomas dans la configuration." });
    res.json(links);
});

// --- INCIDENT EN COURS (annoncé par l'équipe, relayé par Thomas si utile) ---
app.get('/api/incident', (req, res) => res.json({ note: businessConfig.incidentNote || '' }));
app.post('/api/incident', (req, res) => {
    setIncidentNote(req.body?.note);
    telegram.sendSettingsAlert('incident', businessConfig.incidentNote);
    logger.warn(`📢 Incident ${businessConfig.incidentNote ? `annoncé : ${businessConfig.incidentNote}` : 'terminé'} (dashboard)`);
    res.json({ success: true, note: businessConfig.incidentNote });
});

// --- BASE DE CONNAISSANCES (seule source de vérité de Thomas) ---
app.get('/api/knowledge', (req, res) => {
    let updatedAt = null;
    try { updatedAt = fs.existsSync(KNOWLEDGE_FILE) ? fs.statSync(KNOWLEDGE_FILE).mtimeMs : null; } catch (e) { }
    res.json({ content: knowledgeBase, chars: knowledgeBase.length, updatedAt });
});
app.post('/api/knowledge', (req, res) => {
    try {
        const content = req.body?.content;
        if (typeof content !== 'string' || !content.trim()) return res.status(400).json({ error: 'Contenu manquant' });
        if (content.length > 60000) return res.status(400).json({ error: 'Base trop longue (60 000 caractères maximum).' });
        fs.mkdirSync(path.dirname(KNOWLEDGE_FILE), { recursive: true });
        fs.writeFileSync(KNOWLEDGE_FILE, content, 'utf8');
        loadBrainFiles();
        logger.info('📚 Base de connaissances mise à jour via le dashboard.');
        res.json({ success: true, chars: knowledgeBase.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- EXEMPLES DE TON (conversations de référence injectées dans le prompt) ---
// Placeholders remplacés automatiquement : {{lien_beta_pro}}, {{lien_express}}, {{villes}}, {{agent}}
app.get('/api/examples', (req, res) => res.json({ content: examplesText, chars: examplesText.length }));
app.post('/api/examples', (req, res) => {
    try {
        const content = req.body?.content;
        if (typeof content !== 'string') return res.status(400).json({ error: 'Contenu manquant' });
        if (content.length > 20000) return res.status(400).json({ error: 'Trop long (20 000 caractères maximum).' });
        fs.writeFileSync(EXAMPLES_FILE, content, 'utf8');
        loadBrainFiles();
        logger.info('🎭 Exemples de ton mis à jour via le dashboard.');
        res.json({ success: true, chars: examplesText.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- PERSONNALITÉ DE THOMAS (prompt d'identité) ---
app.post('/api/prompt', (req, res) => {
    try {
        const { prompt } = req.body;
        if (!prompt || !String(prompt).trim()) return res.status(400).json({ error: "Prompt manquant" });
        fs.writeFileSync(PROMPT_FILE, prompt, 'utf8');
        loadBrainFiles();
        logger.info("📝 Personnalité de Thomas mise à jour via le dashboard.");
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- SIMULATEUR : teste Thomas sans WhatsApp, sans rien enregistrer ni envoyer ---
// body : { message, history: [{ from: 'client'|'me', text }], contact: { profile, memo, source, leadStage, objections }, phone, images }
app.post('/api/simulate', async (req, res) => {
    try {
        const { message, history = [], contact = {}, phone = '', images = [] } = req.body || {};
        if (!message || !String(message).trim()) return res.status(400).json({ error: 'Message manquant' });
        if (!getOpenAIKey()) return res.status(400).json({ error: "Aucune clé OpenAI configurée (onglet « Telegram & Coûts » ou fichier .env)." });
        const account = accounts.lookup(phone);
        const { result, contact: nextContact } = await simulateTurn(brain, {
            message: String(message), history: Array.isArray(history) ? history : [], contact, images,
            account, accountsMode: accounts.mode,
            config: businessConfig, persona: personaText, knowledge: knowledgeBase, examples: examplesText,
            incidentNote: businessConfig.incidentNote,
            relances: true, // à blanc : on montre ce qui serait prévu, rien n'est programmé
            escalade: true  // à blanc : aucun ticket envoyé
        });
        if (!result.ok) return res.status(502).json({ error: result.error });
        // Diagnostic de style : ce qui sonnerait « robot » dans cette réponse
        const hist = Array.isArray(history) ? history : [];
        const previous = [];
        for (let i = hist.length - 1; i >= 0 && hist[i].from === 'me'; i--) previous.unshift(String(hist[i].text || ''));
        const style = styleReport(result.messages || [], { previous, midConversation: hist.some(m => m.from === 'me') });
        res.json({ result, contact: nextContact, accountFound: !!account, style });
    } catch (e) {
        logger.error("🔥 Erreur simulateur: %O", e);
        res.status(500).json({ error: e.message });
    }
});

// --- MODE LOCAL : conversation « réelle » sans WhatsApp ---
// Le message est traité exactement comme un message WhatsApp (historique, fiche, données Mini Lead Center enregistrées),
// mais la réponse de Thomas n'est envoyée nulle part : elle apparaît seulement dans la console et le dashboard.
app.post('/api/local/message', async (req, res) => {
    if (!LOCAL_MODE) return res.status(403).json({ error: 'Disponible uniquement en mode local (npm run local).' });
    let digits = String(req.body?.phone || '').replace(/\D/g, '');
    if (/^0\d{9}$/.test(digits)) digits = `33${digits.slice(1)}`; // 06 12 34 56 78 → 33612345678 (format WhatsApp)
    const text = String(req.body?.text || '').trim();
    if (digits.length < 6 || !text) return res.status(400).json({ error: 'Numéro (au moins 6 chiffres) et texte requis.' });
    if (!getOpenAIKey()) return res.status(400).json({ error: "Aucune clé OpenAI configurée (onglet « Telegram & Coûts » ou fichier .env)." });
    const jid = `${digits}@s.whatsapp.net`;
    if (processingLocks.has(jid)) return res.status(409).json({ error: 'Thomas répond déjà à ce contact, patientez.' });

    processingLocks.add(jid);
    try {
        const ts = Date.now();
        pushHistory(jid, { from: 'client', text, time: new Date().toLocaleTimeString(), timestamp: ts, id: `local_${ts}` });
        noteIncoming(jid, text);
        if (!crmData[jid]) updateTicket(jid, { status: 'open', priority: 'normal', lastRawJid: jid, firstSeenAt: ts });
        const entryRef = detectEntryRef(text);
        if (entryRef && !crmData[jid].source) updateTicket(jid, { source: entryRef });
        if (aiStopped || crmData[jid].aiEnabled === false) {
            return res.json({ jid, reply: '', skipped: 'Thomas est coupé (globalement ou pour ce contact).' });
        }

        const result = await askThomas(jid, text, [], { turnStart: ts });
        if (!result.ok) return res.status(502).json({ error: result.error });
        let bubbles = recordThomasResult(jid, result, { refTs: ts });
        bubbles = withAnnouncement(bubbles, await escalate(jid, result));
        bubbles.forEach((text, i) => {
            const t = Date.now() + i;
            pushHistory(jid, { from: 'me', by: 'thomas', text, ...(i === 0 ? { analyse: result.analyse } : {}), time: new Date().toLocaleTimeString(), timestamp: t, id: `local_ai_${t}` });
        });
        res.json({ jid, reply: bubbles.join('\n\n'), bubbles, result });
    } catch (e) {
        logger.error("🔥 Erreur /api/local/message: %O", e);
        res.status(500).json({ error: e.message });
    } finally {
        processingLocks.delete(jid);
    }
});

// --- DONNÉES Mini Lead Center : leads, demandes, cas, liste d'attente ---
app.get('/api/leads', (req, res) => res.json(leadCenterStore.listLeads()));
app.post('/api/leads/:jid/stage', (req, res) => {
    const { stage } = req.body || {};
    const lead = leadCenterStore.setLeadStage(req.params.jid, stage, 'equipe (dashboard)');
    if (!lead) return res.status(400).json({ error: 'Prospect introuvable ou étape invalide' });
    broadcastLeadCenter('leads');
    agentTalk(`✅ ${lead.prenom || lead.phone || lead.jid.split('@')[0]} — étape posée par l'équipe : ${S.LEAD_STAGE_LABELS[stage]}.`);
    res.json({ success: true, lead });
});
app.delete('/api/leads/:jid', (req, res) => {
    if (!leadCenterStore.removeLead(req.params.jid)) return res.status(404).json({ error: 'Prospect introuvable' });
    broadcastLeadCenter('leads');
    res.json({ success: true });
});

app.get('/api/requests', (req, res) => res.json(leadCenterStore.listRequests()));
app.delete('/api/requests/:id', (req, res) => {
    if (!leadCenterStore.removeFrom('requests', req.params.id)) return res.status(404).json({ error: 'Demande introuvable' });
    broadcastLeadCenter('requests');
    res.json({ success: true });
});

app.get('/api/cases', (req, res) => res.json(leadCenterStore.listCases()));
app.post('/api/cases/:id/status', (req, res) => {
    const c = leadCenterStore.setCaseStatus(req.params.id, req.body?.status);
    if (!c) return res.status(400).json({ error: 'Cas introuvable ou statut invalide (ouvert | clos)' });
    broadcastLeadCenter('cases');
    res.json({ success: true, case: c });
});
app.delete('/api/cases/:id', (req, res) => {
    if (!leadCenterStore.removeFrom('cases', req.params.id)) return res.status(404).json({ error: 'Cas introuvable' });
    broadcastLeadCenter('cases');
    res.json({ success: true });
});

app.get('/api/waitlist', (req, res) => res.json(leadcenterPayload('waitlist')));
app.delete('/api/waitlist/:id', (req, res) => {
    if (!leadCenterStore.removeFrom('waitlist', req.params.id)) return res.status(404).json({ error: 'Entrée introuvable' });
    broadcastLeadCenter('waitlist');
    res.json({ success: true });
});

// Référentiels (pour les listes déroulantes du dashboard)
app.get('/api/meta', (req, res) => res.json({
    services: S.SERVICES, servicesProOnly: S.SERVICES_PRO_ONLY, roles: S.ROLES,
    leadStages: [...S.LEAD_STAGES, S.LEAD_STAGE_LOST], leadStageLabels: S.LEAD_STAGE_LABELS,
    teamStages: S.LEAD_STAGES_TEAM, caseCategories: S.CASE_CATEGORIES, zones: S.ZONES,
    localMode: LOCAL_MODE, accountsMode: accounts.mode
}));


// --- API TELEGRAM (Status & Test) ---
app.get('/api/telegram/status', (req, res) => {
    try {
        const status = telegram.getStatus();
        res.json(status);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


app.post('/api/telegram/test', (req, res) => {
    try {
        telegram.sendTestMessage();
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- API SLEEP MODE ---
app.get('/api/sleep', (req, res) => {
    res.json(sleepConfig);
});

app.post('/api/sleep', (req, res) => {
    try {
        const { enabled, start, end } = req.body;
        sleepConfig = { enabled, start, end };
        saveSleepConfig();
        broadcastSystemState();
        logger.info(`💤 Sleep Mode mis à jour: ${enabled} (${start}h - ${end}h)`);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


// --- API DÉCONNEXION ---
// Déconnexion WhatsApp + régénération d'un nouveau QR (bouton « Déconnecter / Réafficher QR »)
app.post('/api/logout', async (req, res) => {
    if (LOCAL_MODE) return res.status(400).json({ error: 'Indisponible en mode local : WhatsApp est désactivé.' });
    if (usesApi()) return res.status(400).json({ error: "Avec l'API officielle il n'y a pas de QR code." });
    try {
        logger.warn("🔄 [RELINK] Déconnexion + nouveau QR demandés depuis le dashboard...");

        await whatsapp.relink(); // ferme la session, l'efface, puis propose un nouveau QR
        res.json({ success: true });
    } catch (e) {
        logger.error("Erreur logout/relink: %O", e);
        res.status(500).json({ error: e.message });
    }
});

const FormData = require('form-data'); // Nécessaire pour l'upload de fichiers (Whisper)


// --- FONCTION WHISPER (LES OREILLES) ---
async function transcribeAudio(audioBuffer, mime = '') {
    try {
        const form = new FormData();
        const type = String(mime).split(';')[0] || 'audio/ogg';
        const extension = /mpeg|mp3/.test(type) ? 'mp3' : /mp4|m4a|aac/.test(type) ? 'm4a' : 'ogg';
        form.append('file', audioBuffer, { filename: `audio.${extension}`, contentType: type });
        form.append('model', 'whisper-1');

        logger.info("🎤 Envoi de l'audio à Whisper...");

        const response = await axios.post('https://api.openai.com/v1/audio/transcriptions', form, {
            headers: {
                ...form.getHeaders(),
                'Authorization': `Bearer ${getOpenAIKey()}`
            },
            timeout: 60000
        });

        logger.info(`🗣️ Vocal transcrit (${String(response.data.text || '').length} caractères).`);
        return response.data.text;
    } catch (e) {
        logger.error("⚠️ Erreur Whisper: %O", e.response?.data || e.message);
        return null; // Échec silencieux, on ignorera le message
    }
}


// Vide le journal d'activité de l'agent (« Activité de l'agent »)
app.post('/api/feed/clear', (req, res) => {
    tvHistory = [];
    saveTVHistory();
    io.emit('init_tv', tvHistory); // tous les dashboards se vident
    logger.info('🧹 Journal d\'activité de l\'agent effacé.');
    res.json({ success: true });
});

// --- STATS OVERVIEW ---
function parisDay(ts) {
    return new Date(ts).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
}
function firstSeen(jid) {
    const c = crmData[jid];
    if (c && c.firstSeenAt) return c.firstSeenAt;
    const first = (chatHistory[jid] || []).find(m => m.timestamp);
    return first ? first.timestamp : null;
}

app.get('/api/stats', (req, res) => {
    const today = parisDay(Date.now());
    const jids = new Set([...Object.keys(chatHistory), ...Object.keys(crmData)]);

    let todayMessages = 0;
    let lastMessageTime = null;
    const activeToday = new Set();
    for (const [jid, msgs] of Object.entries(chatHistory)) {
        for (const m of msgs) {
            if (!m.timestamp) continue;
            if (parisDay(m.timestamp) === today) {
                todayMessages++;
                if (m.from === 'client') activeToday.add(jid);
            }
            if (!lastMessageTime || m.timestamp > lastMessageTime) lastMessageTime = m.timestamp;
        }
    }

    const roles = Object.fromEntries(S.ROLES.map(r => [r, 0]));
    for (const jid of jids) {
        const r = crmData[jid]?.profile?.role || 'inconnu';
        roles[r] = (roles[r] || 0) + 1;
    }

    const leads = leadCenterStore.listLeads();
    const requests = leadCenterStore.listRequests();
    const last7days = [];
    for (let i = 6; i >= 0; i--) {
        const d = new Date(); d.setDate(d.getDate() - i);
        const day = parisDay(d.getTime());
        let msgs = 0;
        for (const list of Object.values(chatHistory)) for (const m of list) if (m.timestamp && parisDay(m.timestamp) === day) msgs++;
        last7days.push({
            date: d.toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', timeZone: 'Europe/Paris' }),
            newContacts: [...jids].filter(j => { const t = firstSeen(j); return t && parisDay(t) === day; }).length,
            messages: msgs,
            leads: leads.filter(l => l.createdAt && parisDay(l.createdAt) === day).length,
            requests: requests.filter(r => r.createdAt && parisDay(r.createdAt) === day).length
        });
    }

    res.json({
        totalContacts: jids.size,
        newContactsToday: [...jids].filter(j => { const t = firstSeen(j); return t && parisDay(t) === today; }).length,
        activeToday: activeToday.size,
        todayMessages,
        lastMessageTime,
        roles,
        last7days,
        leadcenter: leadCenterStore.stats(),
        aiDisabledCount: Object.values(crmData).filter(c => c.aiEnabled === false).length,
        uptimeSeconds: Math.floor(process.uptime()),
        apiUsage,
        systemState: getSystemState()
    });
});

app.get('/api/crm', (req, res) => res.json(crmData));
app.post('/api/crm/update', (req, res) => {
    const { jid, updates } = req.body;
    updateTicket(jid, updates);
    res.json({ success: true });
});
// Supprime les fiches et conversations non closes (les fiches "closed" sont conservées)
app.post('/api/crm/clear', (req, res) => {
    const before = Object.keys(crmData).length;
    Object.keys(crmData).forEach(jid => {
        if (crmData[jid].status !== 'closed') {
            delete crmData[jid];
            if (chatHistory[jid]) {
                delete chatHistory[jid];
                io.emit('conversation_deleted', jid);
            }
        }
    });
    const after = Object.keys(crmData).length;
    const deleted = before - after;
    if (deleted > 0) { saveCRM(); saveHistory(); }
    io.emit('init_crm', crmData);
    logger.info(`🗑️ [CRM] ${deleted} fiches non closes (et leurs historiques) supprimées (${after} conservées)`);
    res.json({ success: true, deleted, remaining: after });
});

// Supprime TOUT ce qui concerne un contact : fiche, conversation et données Mini Lead Center (demande d'effacement).
app.delete('/api/crm/:jid', (req, res) => {
    const jid = req.params.jid;
    const hadData = leadCenterStore.removeContact(jid);
    relanceStore.remove(jid);
    if (!crmData[jid] && !chatHistory[jid] && !hadData) {
        return res.status(404).json({ error: 'Contact non trouvé' });
    }
    if (crmData[jid]) { delete crmData[jid]; saveCRM(); }
    if (chatHistory[jid]) {
        delete chatHistory[jid];
        saveHistory();
        io.emit('conversation_deleted', jid);
    }
    ['leads', 'requests', 'cases', 'waitlist'].forEach(broadcastLeadCenter);
    io.emit('init_crm', crmData);
    logger.info(`🗑️ [CRM] Contact supprimé entièrement : ${jid}`);
    res.json({ success: true });
});

// --- ANALYSE DES CONVERSATIONS (pistes d'amélioration de Thomas) ---
app.get('/api/analysis', (req, res) => {
    const suggestions = [];
    const short = jid => jid.split('@')[0];
    const DAY = 86400000;

    // 1. Conversations reprises à la main
    const manualJids = Object.entries(crmData).filter(([, d]) => d.aiEnabled === false).map(([jid]) => jid);
    if (manualJids.length > 0) {
        suggestions.push({
            type: 'intervention', severity: 'high', icon: '🛑',
            title: `${manualJids.length} conversation(s) en mode manuel`,
            detail: `Thomas a été coupé pour : ${manualJids.slice(0, 3).map(short).join(', ')}${manualJids.length > 3 ? '...' : ''}.`,
            suggestion: `Relire ces conversations pour repérer ce que Thomas ne savait pas faire, puis compléter la base de connaissances.`
        });
    }

    // 2. Leads qui décrochent en cours de commande
    const stuck = leadCenterStore.listLeads().filter(l => ['lien_envoye', 'app_installee', 'compte_cree'].includes(l.stage) && Date.now() - (l.updatedAt || 0) > 3 * DAY);
    if (stuck.length > 0) {
        const byStage = {};
        stuck.forEach(l => { byStage[l.stage] = (byStage[l.stage] || 0) + 1; });
        suggestions.push({
            type: 'stalled', severity: 'medium', icon: '🧰',
            title: `${stuck.length} lead(s) bloqué(s) depuis plus de 3 jours`,
            detail: `Répartition : ${Object.entries(byStage).map(([s, n]) => `${S.LEAD_STAGE_LABELS[s]} (${n})`).join(', ')}.`,
            suggestion: `Regarder où ils s'arrêtent (lecture du lien, panier, paiement) et enrichir la base sur ce point. Thomas ne relance personne : ce sont eux qui doivent revenir.`
        });
    }

    // 3. Personnes qui répètent leur message (signe d'incompréhension)
    const frustrated = [];
    for (const [jid, history] of Object.entries(chatHistory)) {
        const clientMsgs = history.filter(m => m.from === 'client');
        let repeats = 0;
        for (let i = 1; i < clientMsgs.length; i++) {
            const prev = (clientMsgs[i - 1].text || '').toLowerCase().trim();
            const curr = (clientMsgs[i].text || '').toLowerCase().trim();
            if (prev.length > 5 && curr.length > 5 && (prev === curr || (prev.length > 10 && curr.startsWith(prev.substring(0, Math.floor(prev.length * 0.6)))))) repeats++;
        }
        if (repeats >= 2) frustrated.push(jid);
    }
    if (frustrated.length > 0) {
        suggestions.push({
            type: 'frustration', severity: 'high', icon: '😤',
            title: `${frustrated.length} personne(s) ont répété leur message`,
            detail: `Signe que la réponse ne convenait pas : ${frustrated.slice(0, 3).map(short).join(', ')}.`,
            suggestion: `Relire ces échanges dans la console et corriger la base de connaissances ou la personnalité.`
        });
    }

    // 4. Informations que Thomas n'avait pas (manques de la base de connaissances)
    const gapPattern = /(je n'ai pas (cette|l'|d')information|je ne (connais|sais) pas|je n'ai pas accès)/i;
    const gaps = [];
    for (const [jid, history] of Object.entries(chatHistory)) {
        history.forEach((m, i) => {
            if (m.from === 'me' && gapPattern.test(m.text || '')) {
                const question = [...history.slice(0, i)].reverse().find(x => x.from === 'client');
                if (question) gaps.push(String(question.text || '').slice(0, 120));
            }
        });
    }
    if (gaps.length > 0) {
        suggestions.push({
            type: 'knowledge', severity: 'medium', icon: '📚',
            title: `${gaps.length} question(s) sans réponse dans la base de connaissances`,
            detail: `Exemples : ${gaps.slice(-3).map(g => `« ${g} »`).join(' ; ')}`,
            suggestion: `Ajouter ces informations dans « Base de connaissances » si elles sont confirmées par l'équipe.`
        });
    }

    // 5. Objections, villes demandées, problèmes fréquents
    const st = leadCenterStore.stats();
    if (st.leads.topObjections.length > 0) {
        suggestions.push({
            type: 'objections', severity: 'info', icon: '🗣️',
            title: `Objections les plus fréquentes des leads`,
            detail: st.leads.topObjections.map(o => `« ${o.label} » (${o.count})`).join(', '),
            suggestion: `Vérifier que la base de connaissances donne à Thomas une réponse honnête et précise à chacune.`
        });
    }
    if (st.waitlist.topCities.length > 0) {
        suggestions.push({
            type: 'cities', severity: 'info', icon: '🗺️',
            title: `Villes les plus demandées hors zone`,
            detail: st.waitlist.topCities.map(c => `${c.ville} (${c.total} : ${c.clients} client(s), ${c.prestataires} prestataire(s))`).join(', '),
            suggestion: `Piste pour les prochaines ouvertures de villes.`
        });
    }
    const topCases = Object.entries(st.cases.byCategory).sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (topCases.length > 0) {
        suggestions.push({
            type: 'cases', severity: 'medium', icon: '🛠️',
            title: `${st.cases.open} problème(s) ouvert(s) signalé(s) à Thomas`,
            detail: topCases.map(([c, n]) => `${c.replace(/_/g, ' ')} (${n})`).join(', '),
            suggestion: `Ces problèmes ne remontent à personne automatiquement : les traiter depuis l'onglet « Cas support ».`
        });
    }

    // 6. Conversations restées sans suite après la réponse de Thomas
    const ghosted = Object.entries(chatHistory).filter(([jid, h]) => {
        const last = h[h.length - 1];
        return last && last.from === 'me' && last.timestamp && Date.now() - last.timestamp > DAY
            && h.filter(m => m.from === 'client').length >= 3 && crmData[jid]?.status !== 'closed';
    });
    if (ghosted.length > 0) {
        suggestions.push({
            type: 'ghosted', severity: 'low', icon: '👻',
            title: `${ghosted.length} personne(s) n'ont pas répondu au dernier message de Thomas (> 24 h)`,
            detail: `Le dernier message était peut-être trop long, ou la prochaine étape pas assez claire.`,
            suggestion: `Relire quelques-unes de ces fins de conversation.`
        });
    }

    res.json({ suggestions, analyzedAt: new Date().toISOString(), conversationsAnalyzed: Object.keys(chatHistory).length });
});

// --- SOCKET.IO (CONSOLIDATED) ---
io.on('connection', (socket) => {
    // État initial envoyé au dashboard / à la console
    socket.emit('system_state', getSystemState());
    socket.emit('config_update', businessConfig);
    socket.emit('appconfig_update', appConfig);
    socket.emit('init_crm', crmData);
    socket.emit('init_history', chatHistory);
    socket.emit('init_tv', tvHistory);
    socket.emit('status', currentStatus);
    socket.emit('relances_update', relancePayload());
    if (currentQR) socket.emit('qr_code', currentQR);
    ['leads', 'requests', 'cases', 'waitlist'].forEach(name => socket.emit(`${name}_update`, leadcenterPayload(name)));

    // Interrupteurs : kill switch et mode sommeil
    socket.on('toggle_setting', (data) => {
        logger.info(`🎛️ Toggle Setting demandé: ${data.setting} = ${data.value}`);
        switch (data.setting) {
            case 'aiStopped':
                aiStopped = !!data.value;
                saveKillSwitchConfig();
                break;
            case 'escaladeEnabled':
                appConfig.escaladeEnabled = !!data.value;
                saveAppConfig();
                break;
            case 'relancesEnabled':
                appConfig.relancesEnabled = !!data.value;
                saveAppConfig();
                break;
            case 'isSleeping':
                sleepConfig.enabled = !!data.value;
                saveSleepConfig();
                break;
            default:
                logger.warn(`🎛️ Réglage inconnu ignoré : ${data.setting}`);
                return;
        }
        telegram.sendSettingsAlert(data.setting, data.value);
        broadcastSystemState();
    });

    // Réponse manuelle d'un membre de l'équipe depuis la console. Thomas n'est PAS coupé : il laisse
    // l'équipe gérer pendant la fenêtre de reprise, puis reprend si la personne attend une réponse.
    // (Pour couper Thomas durablement sur ce contact : bouton « STOP THOMAS ».)
    socket.on('manual_reply', async (data) => {
        try {
            const { jid, text } = data;
            if (!text || !String(text).trim()) return;
            if (LOCAL_MODE || !sock || currentStatus !== 'CONNECTED') {
                socket.emit('manual_reply_error', { jid, error: 'WhatsApp non connecté (mode local ou déconnecté).' });
                return;
            }
            const targetJid = crmData[jid]?.lastRawJid || jid;
            markOutgoing(text);
            const sentMsg = await sock.sendMessage(targetJid, { text: text });
            const msgId = sentMsg?.key?.id || `manual_${Date.now()}`;
            if (sentMsg?.key?.id) processedMsgIds.add(msgId);
            const myMsg = { from: 'me', by: 'operateur', text: text, time: new Date().toLocaleTimeString(), timestamp: Date.now(), id: msgId };
            if (!chatHistory[jid]) chatHistory[jid] = [];
            chatHistory[jid].push(myMsg);
            saveHistory();
            cancelRelances(jid, "l'équipe a écrit");
            io.emit('new_message', { jid, ...myMsg });
        } catch (e) {
            logger.error("🔥 Erreur manual_reply: %O", e);
            socket.emit('manual_reply_error', { jid: data?.jid, error: e.name === 'CloudError' ? e.message : 'envoi impossible.' });
        }
    });

    socket.on('toggle_ai', (data) => {
        try {
            const { jid, active } = data;
            updateTicket(jid, { aiEnabled: active });
        } catch (e) {
            logger.error("🔥 Erreur toggle_ai: %O", e);
        }
    });

    socket.on('check_ai_status', (jid) => {
        if (crmData[jid]) {
            socket.emit('ai_status', { jid, active: crmData[jid].aiEnabled });
        }
    });

    socket.on('delete_conversation', (jid) => {
        const cleanJid = normalizeJid(jid);
        logger.info(`🗑️ Suppression de la conversation demandée pour ${cleanJid}`);
        relanceStore.remove(cleanJid);
        broadcastRelances();
        if (chatHistory[cleanJid]) {
            delete chatHistory[cleanJid];
            saveHistory();
            io.emit('conversation_deleted', cleanJid);
        }
    });

    // Relance : Thomas reprend la conversation à partir du dernier message de la personne
    socket.on('relaunch_ai', async (jid) => {
        try {
            const cleanJid = normalizeJid(jid);
            logger.info(`♻️ [RELANCE] Thomas reprend la conversation ${cleanJid}`);
            updateTicket(cleanJid, { aiEnabled: true });
            socket.emit('ai_status', { jid: cleanJid, active: true });
            await hearVoices(cleanJid);

            const history = chatHistory[cleanJid] || [];
            const lastClient = [...history].reverse().find(m => m.from === 'client');
            if (!lastClient) {
                logger.info(`♻️ [RELANCE] Aucun message de la personne à reprendre pour ${cleanJid}.`);
                return;
            }
            const result = await askThomas(cleanJid, lastClient.text, [], {
                turnStart: lastClient.timestamp,
                supervisorNote: "L'équipe te redonne la main sur cette conversation. Reprends naturellement à partir du dernier message de la personne, sans répéter ce qui a déjà été dit."
            });
            if (!result.ok) {
                logger.error(`♻️ [RELANCE] Thomas n'a pas pu répondre : ${result.error}`);
                return;
            }
            let bubbles = recordThomasResult(cleanJid, result, { refTs: lastClient.timestamp });
            bubbles = withAnnouncement(bubbles, await escalate(cleanJid, result));
            if (bubbles.length) {
                const sent = await deliverBubbles(cleanJid, crmData[cleanJid]?.lastRawJid || cleanJid, bubbles, { analyse: result.analyse });
                if (sent > 0) markHandled(cleanJid, lastClient.timestamp);
            } else {
                logger.info(`♻️ [RELANCE] Thomas a choisi de ne rien ajouter.`);
                markHandled(cleanJid, lastClient.timestamp);
            }
        } catch (e) {
            logger.error("🔥 Erreur relaunch_ai: %O", e);
        }
    });
}); // Fin de io.on('connection')

// --- LIAISON WHATSAPP ---
// Cycle de vie (QR, reconnexion, session fermée, sommeil) : whatsapp/connection.js
// Lecture des messages (éphémères, numéros masqués, dates) : whatsapp/messages.js
const WA_VERSION_FILE = './data/wa_version.json';
let sessionEpoch = 0; // change quand la session est effacée : plus rien ne doit réécrire l'ancienne

// Une version périmée de WhatsApp Web est refusée (erreur 405) : on mémorise la dernière qui a été obtenue
async function whatsAppVersion() {
    let latest = null;
    try {
        const res = await Promise.race([fetchLatestBaileysVersion(), delay(10000)]);
        if (res?.isLatest && res.version) latest = res.version;
    } catch (e) { logger.warn(`🌐 [LIFECYCLE] Version en ligne indisponible : ${e.message}`); }
    if (latest) safeWriteJSON(WA_VERSION_FILE, latest);
    const version = pickVersion({ latest, saved: readJSONFile(WA_VERSION_FILE, null), bundled: DEFAULT_CONNECTION_CONFIG?.version });
    logger.info(`🌐 [LIFECYCLE] Version WhatsApp : ${version ? version.join('.') : 'celle de la bibliothèque'}${latest ? ' (à jour)' : ' (secours)'}`);
    return version;
}

async function openWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const version = await whatsAppVersion();
    const epoch = sessionEpoch;
    const next = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        browser: ["Mini Lead Center", "Chrome", "121.0.0.0"], // Signature du client WhatsApp Web
        syncFullHistory: false,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000, // Baileys coupe lui-même une connexion muette, la reconnexion suit
        // WhatsApp redemande parfois un de NOS messages : on le redonne, sinon rien (jamais un message vide)
        getMessage: async (key) => findOwnMessage(key.id)
    });
    next.ev.on('creds.update', () => { if (epoch === sessionEpoch) return saveCreds(); });
    next.ev.on('messages.upsert', handleUpsert);
    return next;
}

function findOwnMessage(id) {
    for (const history of Object.values(chatHistory)) {
        const found = history.find(m => m.id === id && m.from === 'me');
        if (found?.text) return { conversation: found.text };
    }
    return undefined;
}

function clearSession() {
    sessionEpoch++;
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    logger.info('🗑️ Session WhatsApp effacée.');
}

// --- VOCAUX ---
// La transcription est payante : elle n'a lieu que si Thomas va répondre. Sinon le vocal reste en mémoire
// (50 au plus) et sera écouté si Thomas reprend la conversation.
const unheardVoices = new Map(); // id du message → message brut
const hearing = new Set();       // contacts dont les vocaux sont en cours d'écoute

async function voiceText(msg) {
    try {
        const transcription = await transcribeAudio(await downloadMedia(msg), msg.cloudMedia?.mime);
        if (transcription) return `[MESSAGE VOCAL TRANSCRIT, transcription parfois approximative] : "${transcription}"`;
    } catch (err) { logger.error("❌ Err Audio: %O", err); }
    return "[MESSAGE VOCAL INAUDIBLE]";
}

function keepUnheard(msg) {
    unheardVoices.set(msg.key.id, msg);
    if (unheardVoices.size > 50) unheardVoices.delete(unheardVoices.keys().next().value);
}

async function hearVoices(jid) {
    const waiting = (chatHistory[jid] || []).filter(m => unheardVoices.has(m.id));
    if (!waiting.length || hearing.has(jid)) return;
    hearing.add(jid);
    try {
        for (const entry of waiting) {
            const msg = unheardVoices.get(entry.id);
            unheardVoices.delete(entry.id);
            const heard = await voiceText(msg);
            entry.text = entry.text.replace(VOICE_UNHEARD, () => heard);
        }
        saveHistory();
    } finally {
        hearing.delete(jid);
    }
}

// Raison pour laquelle Thomas ne répondra pas à ce message (null : il va répondre)
function silentReason(jid, { stale = false } = {}) {
    if (stale) return 'ancien';
    if (sleepConfig.enabled && isSleepWindowNow()) return 'sommeil';
    if (aiStopped) return 'kill switch';
    if (crmData[jid]?.aiEnabled === false) return 'coupé pour ce contact';
    if (isTeamActive(chatHistory[jid] || [], { takeoverMs: (appConfig.teamTakeoverMin ?? 0) * 60000 })) return 'équipe';
    const quota = dailyReplies[jid];
    if (quota && quota.day === parisDay(Date.now()) && quota.count >= (appConfig.maxRepliesPerContactPerDay || 60)) return 'quota';
    return null;
}

// Quel contact ? Le vrai numéro quand WhatsApp le donne, même si le message arrive sous un identifiant masqué
async function resolveContact(key, quotedId) {
    const identity = await identify(key, {
        own: [sock?.user?.id, sock?.user?.lid],
        lookupPhone: lid => sock?.signalRepository?.lidMapping?.getPNForLID(lid)
    });
    // Identifiant masqué sans numéro : la citation d'un message désigne la conversation d'origine
    const fallback = quotedId && identity.lid && !identity.pn
        ? Object.keys(chatHistory).find(j => chatHistory[j].some(m => m.id === quotedId))
        : null;
    const { jid, learned } = conversationKey(identity, { aliases: jidAliases, exists: j => !!(chatHistory[j] || crmData[j]), fallback });
    if (learned.length) {
        for (const alias of learned) jidAliases[alias] = jid;
        saveAliases();
        logger.info(`🔗 [ALIAS] ${learned.join(', ')} → ${jid}`);
    }
    return { jid, phone: identity.pn ? phoneFromJid(identity.pn) : '' };
}

const staleNoticed = new Map(); // un seul avis par contact et par heure
function noticeStale(jid) {
    const now = Date.now();
    if (now - (staleNoticed.get(jid) || 0) < 3600000) return;
    staleNoticed.set(jid, now);
    agentTalk(`🕰️ Message ancien de ${contactPhone(jid) || 'un numéro masqué'} (reçu après une coupure) : Thomas n'y répond pas, à reprendre à la main.`);
}

// --- GESTION DES MESSAGES (UPSERT) ---
// « notify » : message en direct ; « append » : reçu après une coupure, ou envoyé par nous depuis un autre appareil
async function handleUpsert({ messages, type }) {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
        logger.info(`📩 [TRACE] Nouveau message détecté (ID: ${msg.key.id})`);
        try { await handleMessage(msg); }
        catch (err) { logger.error(`🔥 [ERREUR JID: ${msg.key.remoteJid}]: %O`, err); }
    }
}

async function handleMessage(msg) {
    if (!msg.message) return;
    if (processedMsgIds.has(msg.key.id)) {
        logger.info(`⏩ [TRACE] Message ${msg.key.id} déjà traité, on ignore.`);
        return;
    }
    processedMsgIds.add(msg.key.id);
    if (processedMsgIds.size > MAX_PROCESSED_CACHE) processedMsgIds.delete(processedMsgIds.values().next().value);

    const rawJid = msg.key.remoteJid;
    if (!rawJid || rawJid.includes('status@broadcast')) return;
    // Thomas ne répond qu'en conversation privée : groupes, chaînes et listes de diffusion ignorés
    if (/@(g\.us|newsletter|broadcast)$/.test(rawJid)) return;

    const fromMe = !!msg.key.fromMe;
    const content = readContent(msg.message);
    if (!content.text && !content.image && !content.audio) return; // réactions, autocollants, messages système

    // Message sortant : soit c'est Thomas (déjà enregistré par deliverMessage), soit l'équipe
    // qui écrit depuis le téléphone ou WhatsApp Web (à distinguer, sinon Thomas croit l'avoir dit lui-même)
    if (fromMe && isOwnOutgoing(content.text)) return;

    const { jid: remoteJid, phone } = await resolveContact(msg.key, content.quotedId);
    if (chatHistory[remoteJid]?.some(m => m.id && m.id === msg.key.id)) return; // déjà connu (resynchronisation)
    const { at, stale } = messageTime(msg);
    logger.info(`👤 [TRACE] De: ${remoteJid} (fromMe: ${fromMe})`);

    // Les médias ne sont téléchargés (et les vocaux transcrits, ce qui est payant) que si Thomas va répondre
    const answering = !fromMe && !silentReason(remoteJid, { stale });
    let text = content.text;
    let imageBase64 = null;
    if (content.image) {
        if (answering) {
            try { imageBase64 = (await downloadMedia(msg)).toString('base64'); }
            catch (err) { logger.error("❌ Err IMG: %O", err); }
        }
        if (!text) text = "[IMAGE ENVOYÉE]";
    }
    if (content.audio) {
        if (!answering && !fromMe) keepUnheard(msg);
        const voice = answering ? await voiceText(msg) : VOICE_UNHEARD;
        text = text ? `${text}\n${voice}` : voice;
    }
    // Message cité (« répondre » à un message précédent) : Thomas reçoit le contexte
    if (!fromMe && content.quotedText) text = `[En réponse au message « ${content.quotedText.slice(0, 200)} »]\n${text}`;

    const msgData = {
        from: fromMe ? 'me' : 'client',
        ...(fromMe ? { by: 'operateur' } : {}),
        text,
        hasImage: content.image,
        time: new Date(at).toLocaleTimeString(),
        timestamp: at,
        id: msg.key.id // Stockage de l'ID pour les citations et les renvois
    };
    if (!chatHistory[remoteJid]) chatHistory[remoteJid] = [];
    insertByTime(chatHistory[remoteJid], msgData);
    if (chatHistory[remoteJid].length > MAX_HISTORY_PER_JID) chatHistory[remoteJid].shift();
    saveHistory();
    io.emit('new_message', { jid: remoteJid, ...msgData });

    // La fiche retient l'adresse exacte pour répondre, et le vrai numéro d'un identifiant masqué
    const sheet = { lastRawJid: rawJid, ...(phone && /@(lid|bsuid)$/.test(remoteJid) ? { phone } : {}) };
    if (!crmData[remoteJid]) {
        updateTicket(remoteJid, { status: 'open', priority: 'normal', firstSeenAt: Date.now(), ...sheet });
    } else if (Object.entries(sheet).some(([k, v]) => crmData[remoteJid][k] !== v)) {
        updateTicket(remoteJid, sheet);
    }

    // --- RÉFÉRENCE D'ARRIVÉE (lien wa.me pré-rempli : réf PRO / EXPRESS / APP-CLIENT / APP-PRO) ---
    if (!fromMe && !crmData[remoteJid]?.source) {
        const entryRef = detectEntryRef(text);
        if (entryRef) {
            updateTicket(remoteJid, { source: entryRef });
            logger.info(`🔖 [ENTRÉE] ${remoteJid} arrive via la référence ${entryRef}`);
        }
    }

    if (fromMe) { cancelRelances(remoteJid, "l'équipe a écrit"); return; } // pas de réponse de Thomas à nos propres messages
    noteIncoming(remoteJid, text);

    // Reçu après une longue coupure : Thomas ne répond pas comme si le message venait d'arriver
    if (stale) {
        markHandled(remoteJid, at);
        noticeStale(remoteJid);
        return;
    }
    if (sleepConfig.enabled && isSleepWindowNow()) return;
    // --- KILL SWITCH (STOP TOTAL) ---
    if (aiStopped) {
        logger.debug(`🛑 [KILL SWITCH] Message ignoré pour ${remoteJid}`);
        return;
    }
    if (crmData[remoteJid]?.aiEnabled === false) return;

    // --- L'ÉQUIPE A LA MAIN : Thomas ne parle pas en même temps qu'elle ---
    // (message laissé non lu pour l'équipe ; si personne ne répond, Thomas reprend à la fin
    // de la fenêtre de reprise, via la vérification « toujours répondre »)
    if (isTeamActive(chatHistory[remoteJid] || [], { takeoverMs: (appConfig.teamTakeoverMin ?? 0) * 60000 })) {
        logger.info(`🤝 [ÉQUIPE] ${remoteJid} : un membre de l'équipe a écrit récemment, Thomas lui laisse la main.`);
        return;
    }

    try {
        if (currentStatus === 'CONNECTED' && sock) await sock.readMessages([msg.key]);
    } catch (e) { logger.warn(`⚠️ [TRACE] Erreur read/presence pour ${rawJid}: ${e.message}`); }

    // --- FIX RACE CONDITION: LOCKING & PENDING QUEUE ---
    if (processingLocks.has(remoteJid)) {
        logger.info(`🔒 [LOCK] ${remoteJid} est en cours de traitement. Message mis en attente.`);
        if (!pendingQueue[remoteJid]) pendingQueue[remoteJid] = [];
        pendingQueue[remoteJid].push({ text, image: imageBase64, ts: msgData.timestamp });
        return;
    }

    if (!messageBuffers[remoteJid]) {
        // turnStart : horodatage du 1er message du tour (ces messages partent dans "text", pas dans l'historique)
        messageBuffers[remoteJid] = { timer: null, texts: [], images: [], firstMessageTime: Date.now(), turnStart: msgData.timestamp };
    }
    const buffer = messageBuffers[remoteJid];
    buffer.turnStart = Math.min(buffer.turnStart, msgData.timestamp);
    if (text && !buffer.texts.includes(text)) buffer.texts.push(text);
    if (imageBase64) buffer.images.push(imageBase64);

    const timeWaited = Date.now() - buffer.firstMessageTime;
    if (buffer.timer) clearTimeout(buffer.timer);
    const nextDelay = (timeWaited >= MAX_WAIT_MS()) ? 500 : COLLECTOR_DELAY_MS();
    buffer.timer = setTimeout(() => performAiProcessing(remoteJid, rawJid), nextDelay);
}

// --- DÉMARRAGE DE LA LIAISON (jamais en mode local : aucun message ne doit partir) ---
whatsapp = createConnection({
    connect: openWhatsApp,
    clearSession,
    toQrImage: (qr) => qrcode.toDataURL(qr),
    isSleepTime: () => !!sleepConfig.enabled && isSleepWindowNow(),
    logger,
    onSocket: (s) => { if (!usesApi()) sock = s; },
    onStatus: (value) => { if (!usesApi()) { currentStatus = value; io.emit('status', value); } },
    onQr: (url) => { currentQR = url; io.emit('qr_code', url); },
    onAlert: (kind, detail) => {
        if (kind === 'SLEEP') return telegram.sendSleepAlert(true, sleepConfig.start, sleepConfig.end);
        if (kind === 'WAKE') return telegram.sendSleepAlert(false, null, sleepConfig.end);
        telegram.sendConnectionAlert(kind, detail);
    }
});

// --- API OFFICIELLE (Meta) : réception par webhook, envoi par l'API. Voir whatsapp/service.js ---
const cloudClient = createCloudClient({ getConfig: () => waConfig.get(), baseUrl: process.env.WHATSAPP_GRAPH_URL });

function downloadMedia(msg) {
    return msg.cloudMedia ? cloudClient.download(msg.cloudMedia.id).then(file => file.buffer) : downloadMediaWithTimeout(msg, 'buffer');
}

const followAlias = (jid) => {
    const seen = new Set();
    while (jidAliases[jid] && !seen.has(jid)) { seen.add(jid); jid = jidAliases[jid]; }
    return jid;
};
// La conversation rangée sous une adresse WhatsApp (les deux peuvent différer)
const conversationOf = (jid) => (chatHistory[jid] ? jid : Object.keys(crmData).find(k => crmData[k].lastRawJid === jid) || followAlias(jid));

function findStoredMessage(id) {
    for (const [jid, history] of Object.entries(chatHistory)) {
        const entry = history.find(m => m.id === id);
        if (entry) return { jid, entry };
    }
    return null;
}

// Meta signale après coup qu'un message n'est pas arrivé
function noteDeliveryFailure({ id, jid, error }) {
    const found = findStoredMessage(id);
    const target = found?.jid || conversationOf(jid);
    const who = contactPhone(target) || 'un numéro masqué';
    logger.error(`❌ [ENVOI] Message non remis à ${target} : ${error}`);
    if (found && !found.entry.failed) {
        found.entry.failed = error;
        saveHistory();
        io.emit('message_failed', { jid: target, id, error });
    }
    agentTalk(`⚠️ Un message à ${who} n'a pas été remis : ${error}`);
    if (shouldSendNotification('wa_delivery', target)) telegram.sendConnectionAlert('SERVER_ERROR', `Message WhatsApp non remis à ${who} : ${error}`);
}

// Même personne sous un autre visage (numéro masqué, changement de numéro) : même conversation
function linkIdentity({ phone, userId, previousPhone, previousUserId, changed = false }) {
    const fresh = [phoneJid(phone), userJid(userId)].filter(Boolean);
    const older = [phoneJid(previousPhone), userJid(previousUserId)].filter(Boolean);
    const target = [...older, ...fresh].map(followAlias).find(j => chatHistory[j] || crmData[j]);
    if (!target) return;
    const added = fresh.filter(id => id !== target && !chatHistory[id] && !crmData[id] && jidAliases[id] !== target);
    if (!added.length) return;
    for (const id of added) jidAliases[id] = target;
    saveAliases();
    logger.info(`🔗 [ALIAS] ${added.join(', ')} → ${target}`);
    if (changed) agentTalk(`📱 ${contactPhone(target) || 'Un contact'} a changé de numéro WhatsApp : la suite arrive dans la même conversation.`);
}

cloud = createCloudService({
    config: waConfig, client: cloudClient, dir: WHATSAPP_DIR, logger,
    isActive: () => !LOCAL_MODE && usesApi(),
    onSocket: (s) => { sock = s; },
    onStatus: (value) => { currentStatus = value; io.emit('status', value); },
    onAlert: (kind, detail) => telegram.sendConnectionAlert(kind, detail),
    onMessage: handleMessage,
    onDeliveryFailure: noteDeliveryFailure,
    onIdentity: linkIdentity,
    lastClientAt: (jid) => lastClientTs(chatHistory[conversationOf(jid)] || []),
    findText: (id) => findStoredMessage(id)?.entry.text || '',
    // --- Premier message (modèle) envoyé par l'équipe ---
    blockedReason: (jid, phone) => {
        if (relanceStore.isOptedOut(conversationOf(jid))) return 'a demandé à ne plus être contactée sur WhatsApp';
        return telephony.store.isExcluded(phone) ? 'est sur la liste « ne plus contacter »' : '';
    },
    lastTemplateAt: (jid, name) => [...(chatHistory[conversationOf(jid)] || [])].reverse().find(m => m.template === name)?.timestamp || 0,
    onTemplateSent: noteTemplateSent,
    onSends: () => io.emit('wa_sends_update')
});

// Le modèle apparaît dans la console comme un message de Thomas : s'il y a une réponse, il enchaîne
function noteTemplateSent({ jid, userJid: hidden, id, name, text }) {
    const conversation = conversationOf(jid);
    const t = Date.now();
    if (id) processedMsgIds.add(id);
    if (!crmData[conversation]) updateTicket(conversation, { status: 'open', priority: 'normal', firstSeenAt: t, source: 'MODELE' });
    updateTicket(conversation, { lastRawJid: jid, optIn: { at: t, by: 'equipe' } });
    if (hidden && hidden !== conversation && !jidAliases[hidden]) { jidAliases[hidden] = conversation; saveAliases(); }
    pushHistory(conversation, { from: 'me', by: 'thomas', template: name, text, time: new Date(t).toLocaleTimeString(), timestamp: t, id: id || `modele_${t}` });
    cancelRelances(conversation, "l'équipe a écrit");
    agentTalk(`📨 Premier message envoyé à ${contactPhone(conversation) || 'ce numéro'} (modèle « ${name} »). ${businessConfig.agentName} répondra s'il y a une réponse.`);
}

// Changement de méthode depuis VuePro : jamais les deux liaisons à la fois
async function applyWhatsAppMode(changedMode) {
    if (LOCAL_MODE) return;
    if (changedMode) {
        if (usesApi()) {
            whatsapp.stop(); // plus aucune connexion à WhatsApp Web
            sock = null;
        } else {
            cloud.stop();
            sock = null;
            currentStatus = 'INITIALIZING';
            io.emit('status', currentStatus);
            whatsapp.start('Passage au QR code');
        }
        broadcastSystemState();
    }
    if (usesApi()) await cloud.start();
}

cloud.registerWebhook(telephonyHooks); // public, signé par Meta : avant la page de connexion
cloud.registerAdmin(app, { localMode: LOCAL_MODE, applyMode: applyWhatsAppMode });

if (!LOCAL_MODE) {
    if (usesApi()) cloud.start();
    else whatsapp.start('Premier Lancement');
    // API : contrôle périodique. QR : sommeil, réveil, et filet de reconnexion
    setInterval(() => (usesApi() ? cloud.tick() : whatsapp.tick()), 60000);
} else {
    currentStatus = 'LOCAL';
    logger.info('🧪 [LOCAL] WhatsApp désactivé : aucun message ne sera reçu ni envoyé.');
}

// --- RAPPORT JOURNALIER (Telegram) ---
function buildDailyStats() {
    const today = parisDay(Date.now());
    const jids = new Set([...Object.keys(chatHistory), ...Object.keys(crmData)]);
    const newContacts = [...jids].filter(j => { const t = firstSeen(j); return t && parisDay(t) === today; }).length;
    const activeContacts = Object.values(chatHistory).filter(h => h.some(m => m.from === 'client' && m.timestamp && parisDay(m.timestamp) === today)).length;
    return {
        date: today,
        newContacts,
        activeContacts,
        manualInterventions: Object.values(crmData).filter(c => c.aiEnabled === false).length,
        leadcenter: leadCenterStore.stats(),
        stageLabels: S.LEAD_STAGE_LABELS
    };
}
function sendDailyReport() {
    telegram.sendDailyReport(buildDailyStats());
}
// Résumé de l'entonnoir prestataires (commande /leads)
function buildLeadsSummary() {
    const s = leadCenterStore.stats();
    const recent = leadCenterStore.listLeads().slice(0, 5).map(l =>
        `• ${l.prenom || l.phone || l.jid.split('@')[0]} — ${(l.services || []).join(', ') || 'métier ?'}${l.ville ? `, ${l.ville}` : ''} : <b>${S.LEAD_STAGE_LABELS[l.stage] || l.stage}</b>`
    );
    return { byStage: s.leads.byStage, total: s.leads.total, stageLabels: S.LEAD_STAGE_LABELS, recent };
}

// Rapport à 23h00 (heure de Paris, indépendante du fuseau du serveur), une seule fois par jour
let lastDailyReportDay = null;
setInterval(() => {
    if (LOCAL_MODE) return;
    const now = new Date();
    const fmtParis = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    const [hP, mP] = fmtParis.split(':').map(Number);
    const today = parisDay(now.getTime());
    if (hP === 23 && mP < 5 && lastDailyReportDay !== today) {
        lastDailyReportDay = today;
        logger.info("📊 [CRON] Génération du rapport journalier...");
        sendDailyReport();
    }
}, 20000); // vérification toutes les 20 s

const PORT = process.env.PORT || 3000;
server.listen(PORT, HOST, () => {
    logger.info(`🚀 Serveur ${businessConfig.brandName} — ${businessConfig.agentName} démarré sur http://localhost:${PORT}`);
    logger.info(isLoopback(HOST)
        ? `🔒 Dashboard accessible uniquement depuis cette machine (${HOST}).`
        : `🌐 Dashboard ouvert sur le réseau (${HOST}:${PORT}).`);
    if (access.isConfigured()) logger.info('🔐 Connexion obligatoire (code + captcha).');
    else logger.warn("⚠️ Aucun code d'accès : personne ne peut se connecter. Lancez « npm run code ».");
    if (LOCAL_MODE) logger.info('🧪 MODE LOCAL : WhatsApp et Telegram désactivés.');
    else if (usesApi()) logger.info('📡 WhatsApp : API officielle de Meta (QR code éteint).');
    else logger.info(`📂 WhatsApp : QR code. Dossier Auth: ${AUTH_DIR}`);
    if (getOpenAIKey()) logger.info(`🔑 Clé OpenAI configurée — modèle ${appConfig.aiModel}.`);
    else logger.warn("⚠️ Aucune clé OpenAI : Thomas ne peut pas répondre. Renseignez OPENAI_API_KEY dans le fichier .env (ou dans le dashboard, onglet « Telegram & Coûts »).");
});

// --- HELPER MEDIA AVEC TIMEOUT ---
async function downloadMediaWithTimeout(msg, type) {
    return new Promise(async (resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timeout média')), 20000);
        try {
            // Utilisation d'un logger vide pour éviter les logs internes de Baileys dans la console
            const silentLogger = { info: () => { }, error: () => { }, warn: () => { }, debug: () => { }, trace: () => { } };
            const buffer = await downloadMediaMessage(msg, type, {}, { logger: silentLogger });
            clearTimeout(timeout);
            resolve(buffer);
        } catch (e) {
            clearTimeout(timeout);
            reject(e);
        }
    });
}

// Messages que le serveur est en train d'envoyer (Thomas ou console) : WhatsApp nous les renvoie
// comme « messages sortants », il ne faut ni les dupliquer ni les prendre pour une réponse de l'équipe.
const pendingOutgoing = new Map(); // texte → expiration
function markOutgoing(text) {
    const now = Date.now();
    for (const [k, exp] of pendingOutgoing) if (exp < now) pendingOutgoing.delete(k);
    pendingOutgoing.set(String(text).trim(), now + 120000);
}
function isOwnOutgoing(text) {
    const k = String(text || '').trim();
    const exp = pendingOutgoing.get(k);
    if (exp && exp > Date.now()) { pendingOutgoing.delete(k); return true; }
    return false;
}

// Ajoute un message à l'historique d'un contact, le sauvegarde et le diffuse en temps réel.
function pushHistory(jid, msgData) {
    if (!chatHistory[jid]) chatHistory[jid] = [];
    chatHistory[jid].push(msgData);
    if (chatHistory[jid].length > MAX_HISTORY_PER_JID) chatHistory[jid].shift();
    saveHistory();
    io.emit('new_message', { jid, ...msgData });
}

// --- ENVOI D'UN MESSAGE DE THOMAS (frappe simulée + historique + temps réel) ---
// minTyping : durée minimale de frappe (plus courte pour les bulles qui suivent la première)
async function deliverMessage(jid, targetJid, text, { analyse = '', simulateTyping = true, minTyping = 2000, extra = {} } = {}) {
    if (!text || !String(text).trim()) return false;
    if (LOCAL_MODE || currentStatus !== 'CONNECTED' || !sock) {
        logger.error(`❌ [ENVOI] Impossible d'envoyer à ${targetJid} : WhatsApp non connecté (Status: ${currentStatus})`);
        return false;
    }
    if (simulateTyping && appConfig.simulateTyping !== false) {
        try { await sock.sendPresenceUpdate('composing', targetJid); } catch (e) { /* présence facultative */ }
        const typingSpeed = 25 + (Math.random() * 15); // Entre 25ms et 40ms par caractère
        const typingDelay = Math.min(Math.max(text.length * typingSpeed, minTyping), 8000);
        logger.info(`⏳ [HUMAN] Écriture simulée (${Math.round(typingDelay)}ms) pour ${jid}`);
        await delay(typingDelay);
    }
    try {
        markOutgoing(text);
        const sentMsg = await sock.sendMessage(targetJid, { text });
        if (sentMsg?.key?.id) processedMsgIds.add(sentMsg.key.id);
        const msgData = {
            from: 'me',
            by: 'thomas',
            text,
            time: new Date().toLocaleTimeString(),
            timestamp: Date.now(),
            id: sentMsg?.key?.id || `ai_${Date.now()}`
        };
        if (analyse) msgData.analyse = analyse; // raisonnement de Thomas, visible dans la console (jamais envoyé)
        Object.assign(msgData, extra);
        pushHistory(jid, msgData);
        logger.info(`✅ [ENVOI] Message de Thomas envoyé à ${targetJid}`);
        delete sendFailures[jid];
        return true;
    } catch (sendErr) {
        logger.error(`❌ [ENVOI] Échec de l'envoi à ${targetJid}: ${sendErr.message}`);
        if (sendErr.name === 'CloudError') giveUpIfHopeless(jid, sendErr);
        return false;
    }
}

// API : refus définitif (ou 3 échecs de suite) → on arrête là et l'équipe est prévenue. Un problème de compte
// coupe la liaison : le message sera repris quand elle reviendra.
const sendFailures = {};
function giveUpIfHopeless(jid, error) {
    if (ACCOUNT_CODES.has(error.code)) return;
    const turnTs = lastClientTs(chatHistory[jid] || []);
    if (sendFailures[jid]?.ts !== turnTs) sendFailures[jid] = { ts: turnTs, n: 0 };
    const retry = error.network || RETRY_CODES.has(error.code);
    if (retry && ++sendFailures[jid].n < 3) return;
    delete sendFailures[jid];
    markHandled(jid, turnTs);
    const who = contactPhone(jid) || 'un numéro masqué';
    agentTalk(`⚠️ ${who} n'a pas reçu la réponse de Thomas : ${error.message} À reprendre à la main.`);
    if (shouldSendNotification('wa_delivery', jid)) telegram.sendConnectionAlert('SERVER_ERROR', `Réponse WhatsApp non envoyée à ${who} : ${error.message}`);
}

// Envoie les bulles d'une réponse l'une après l'autre, comme un humain sur WhatsApp :
// « en train d'écrire… », la bulle, une courte pause, puis la suivante.
async function deliverBubbles(jid, targetJid, bubbles, { analyse = '' } = {}) {
    let sent = 0;
    for (const [i, text] of bubbles.entries()) {
        if (i > 0) await delay(600 + Math.random() * 900);
        const ok = await deliverMessage(jid, targetJid, text, { analyse: i === 0 ? analyse : '', minTyping: i === 0 ? 2000 : 1200 });
        if (!ok) break;
        sent++;
    }
    return sent;
}

// --- QUOTA QUOTIDIEN PAR CONTACT (protection contre les abus et l'explosion des coûts) ---
const dailyReplies = {}; // { jid: { day, count, warned } }
function countDailyReply(jid) {
    const day = parisDay(Date.now());
    if (!dailyReplies[jid] || dailyReplies[jid].day !== day) dailyReplies[jid] = { day, count: 0, warned: false };
    dailyReplies[jid].count++;
    return dailyReplies[jid];
}

// --- SUIVI DES TOURS (pour que Thomas réponde toujours, sans jamais répondre deux fois) ---
// lastHandledTs : horodatage du dernier message de la personne traité (réponse envoyée ou silence voulu)
function markHandled(jid, ts) {
    const c = crmData[jid];
    if (!c || !ts || (c.lastHandledTs || 0) >= ts) return;
    c.lastHandledTs = ts;
    saveCRM();
}
const turnFailures = {}; // { jid: { ts, n } } : échecs successifs sur un même tour

// --- TRAITEMENT D'UN TOUR DE CONVERSATION (après regroupement des messages) ---
const silenceTracker = {};
async function performAiProcessing(remoteJid, rawJid) {
    logger.info(`⏳ [TRACE] Fin du délai de collecte pour ${remoteJid}. Thomas réfléchit...`);

    processingLocks.add(remoteJid);
    const buffer = messageBuffers[remoteJid];
    if (!buffer) {
        logger.warn(`⚠️ [TRACE] Buffer vide pour ${remoteJid} lors du traitement. (Déjà consommé ?)`);
        processingLocks.delete(remoteJid);
        return;
    }

    try {
        const fullText = buffer.texts.join("\n\n");
        const imagesToSend = buffer.images;
        const turnStart = buffer.turnStart;
        delete messageBuffers[remoteJid]; // CONSUME BUFFER
        const turnEndTs = lastClientTs(chatHistory[remoteJid] || []); // dernier message de la personne couvert par ce tour

        // 0. PROTECTION DES COÛTS : nombre maximum de réponses par contact et par jour
        const quota = countDailyReply(remoteJid);
        const maxDaily = appConfig.maxRepliesPerContactPerDay || 60;
        if (quota.count > maxDaily) {
            if (!quota.warned) {
                quota.warned = true;
                logger.warn(`⛔ [QUOTA] ${remoteJid} a dépassé ${maxDaily} réponses aujourd'hui : Thomas ne lui répond plus jusqu'à demain.`);
                agentTalk(`⛔ ${remoteJid.split('@')[0]} a dépassé ${maxDaily} réponses aujourd'hui. Thomas ne lui répond plus jusqu'à demain (protection des coûts). Reprenez à la main si besoin.`);
            }
            markHandled(remoteJid, turnEndTs);
            return; // le bloc finally déverrouille le contact
        }

        // 1. SIMULER LA LECTURE (proportionnel au texte reçu)
        const readingDelay = Math.min(Math.max(fullText.length * 15, 1500), 7000) + (Math.random() * 1000);
        await delay(readingDelay);

        try {
            if (currentStatus === 'CONNECTED' && sock) await sock.sendPresenceUpdate('composing', rawJid);
        } catch (e) { logger.warn(`⚠️ [TRACE] PresenceUpdate échoué pour ${rawJid}: ${e.message}`); }

        // 2. THOMAS RÉFLÉCHIT
        const result = await askThomas(remoteJid, fullText, imagesToSend, { turnStart });

        let bubbles = [];
        let analyse = '';
        if (result.ok) {
            delete turnFailures[remoteJid];
            bubbles = recordThomasResult(remoteJid, result, { refTs: turnEndTs });
            bubbles = withAnnouncement(bubbles, await escalate(remoteJid, result));
            analyse = result.analyse;
            // Anti-boucle de silence : jamais deux silences de suite face à quelqu'un qui écrit
            if (!bubbles.length) {
                silenceTracker[remoteJid] = (silenceTracker[remoteJid] || 0) + 1;
                if (silenceTracker[remoteJid] >= 2) {
                    logger.warn(`⚠️ [ANTI-SILENCE] 2 silences consécutifs pour ${remoteJid} : réponse forcée.`);
                    bubbles = ["Je vous lis 🙂 Dites-moi ce dont vous avez besoin."];
                    silenceTracker[remoteJid] = 0;
                } else {
                    logger.info(`🔇 [SILENCE] Thomas n'ajoute rien pour ${remoteJid}.`);
                    markHandled(remoteJid, turnEndTs); // silence voulu : ce message ne sera pas relancé
                }
            } else {
                silenceTracker[remoteJid] = 0;
            }
        } else {
            logger.error(`🔥 [THOMAS] Pas de réponse exploitable pour ${remoteJid} : ${result.error}`);
            if (shouldSendNotification('ai_error', remoteJid)) {
                telegram.sendConnectionAlert('SERVER_ERROR', `Thomas n'a pas pu répondre (${result.error})`);
            }
            // 1er échec : rien n'est envoyé, nouvel essai automatique ~1 min plus tard (filet « toujours répondre »).
            // 2e échec sur le même message : message d'excuse honnête, et on n'insiste plus.
            const f = turnFailures[remoteJid] && turnFailures[remoteJid].ts === turnEndTs ? turnFailures[remoteJid] : { ts: turnEndTs, n: 0 };
            f.n++;
            turnFailures[remoteJid] = f;
            if (f.n >= 2) {
                const fb = fallbackMessage(remoteJid);
                if (fb) bubbles = [fb];
                markHandled(remoteJid, turnEndTs);
                delete turnFailures[remoteJid];
            } else {
                logger.warn(`🔁 [REPRISE] Nouvel essai automatique pour ${remoteJid} dans environ une minute.`);
            }
        }

        // 3. ENVOI (bulle par bulle) — le tour n'est « traité » que si la réponse est vraiment partie
        if (bubbles.length) {
            const sent = await deliverBubbles(remoteJid, rawJid, bubbles, { analyse });
            if (sent > 0) markHandled(remoteJid, turnEndTs);
        }
    } catch (e) {
        logger.error(`🔥 Err Buffer ${remoteJid}: %O`, e);
        if (shouldSendNotification('ai_error', remoteJid)) {
            telegram.sendConnectionAlert('SERVER_ERROR', `Traitement d'un message impossible : ${e.message}`);
        }
    } finally {
        // UNLOCK & PROCESS PENDING
        processingLocks.delete(remoteJid);

        if (pendingQueue[remoteJid] && pendingQueue[remoteJid].length > 0) {
            logger.info(`🔄 [REPLAY] Traitement des messages en attente pour ${remoteJid}...`);
            const pending = pendingQueue[remoteJid];
            delete pendingQueue[remoteJid];

            if (!messageBuffers[remoteJid]) {
                messageBuffers[remoteJid] = {
                    timer: null,
                    texts: pending.map(p => p.text).filter(Boolean),
                    images: pending.map(p => p.image).filter(Boolean),
                    firstMessageTime: Date.now(),
                    turnStart: Math.min(...pending.map(p => p.ts || Date.now()))
                };
                messageBuffers[remoteJid].timer = setTimeout(() => performAiProcessing(remoteJid, rawJid), 500);
            }
        }
    }
}

// =========================================================================
// --- FILET « TOUJOURS RÉPONDRE » ---
// Toutes les 30 s : tout message de la personne resté sans réponse est repris par Thomas
// (fin de la fenêtre de l'équipe, panne OpenAI passagère, coupure WhatsApp, redémarrage du serveur).
// Les silences voulus (« ok merci ») sont marqués comme traités et ne sont jamais relancés.
// =========================================================================
function isSleepWindowNow() {
    const h = new Date().getHours();
    const s = sleepConfig.start, e = sleepConfig.end;
    return s > e ? (h >= s || h < e) : (h >= s && h < e);
}
setInterval(async () => {
    if (LOCAL_MODE || aiStopped || currentStatus !== 'CONNECTED' || !sock) return;
    if (sleepConfig.enabled && isSleepWindowNow()) return;
    const takeoverMs = (appConfig.teamTakeoverMin ?? 0) * 60000;
    for (const [jid, history] of Object.entries(chatHistory)) {
        const crm = crmData[jid];
        if (!crm || crm.aiEnabled === false) continue;
        if (processingLocks.has(jid) || messageBuffers[jid] || (pendingQueue[jid] && pendingQueue[jid].length)) continue;
        if (hearing.has(jid)) continue;
        let turn = analyzeTurn(history, { lastHandledTs: crm.lastHandledTs || 0, takeoverMs });
        if (turn.status === 'stale') { markHandled(jid, turn.lastClientTs); continue; } // trop ancien (> 12 h)
        if (turn.status !== 'answer') continue;
        if (turn.ids.some(id => unheardVoices.has(id))) {
            await hearVoices(jid);
            if (processingLocks.has(jid) || messageBuffers[jid]) continue; // un nouveau message est arrivé entre-temps
            turn = analyzeTurn(history, { lastHandledTs: crm.lastHandledTs || 0, takeoverMs });
            if (turn.status !== 'answer') continue;
        }

        const rawJid = crm.lastRawJid || jid;
        logger.info(`🔁 [REPRISE] ${jid} attend une réponse (${turn.texts.length} message(s) en attente) : Thomas reprend la conversation.`);
        // Lu, puis « en train d'écrire… » comme d'habitude
        try { if (turn.ids.length) await sock.readMessages(turn.ids.map(id => ({ remoteJid: rawJid, id, fromMe: false }))); } catch (e) { /* facultatif */ }
        messageBuffers[jid] = { timer: null, texts: turn.texts, images: [], firstMessageTime: Date.now(), turnStart: turn.turnStart };
        performAiProcessing(jid, rawJid);
    }
}, 30000);
