'use strict';
// Couche de données d'EMAILING IA : fichiers JSON dans data/emailing/,
// écriture atomique, même philosophie que telephony/store.js.
// Collections : config (comptes IMAP/SMTP), conversations (fils de discussion),
// campagnes, modèles, file d'attente (réponses en validation + relances),
// exclusions e-mail, coûts, activité, diagnostics.
const fs = require('fs');
const path = require('path');
const { makeId } = require('../telephony/util');

const MAX_CONVERSATIONS = 1000;
const MAX_MESSAGES_PER_CONV = 200;
const MAX_COST_ENTRIES = 5000;

const DEFAULT_TARIFFS = {
    currency: 'EUR',
    llmInPerMillion: 0.15,     // modèle de raisonnement (même que Thomas)
    llmOutPerMillion: 0.60,
    visionPerImage: 0.002      // ordre de grandeur analyse d'image
};

const DEFAULT_CONFIG = {
    engine: { enabled: false, emergencyStop: false, mode: 'validation' }, // auto | validation | observation
    accounts: [],
    // Règles de réponse automatique par nature de demande
    rules: {
        autoForSimple: true,        // demandes simples → réponse directe en mode automatique
        sensitiveToValidation: true // litiges, finances, réclamations → toujours validation
    },
    limits: { maxPerHour: 20, maxPerDay: 100, budgetPerDay: 0, budgetPerMonth: 0 },
    attachments: { maxMB: 10, retentionDays: 30 },
    newProspectAction: 'notify', // 'notify' | 'draft' | 'send' — arrivée d'un prospect Google Sheets
    tariffs: { ...DEFAULT_TARIFFS },
    notifications: {
        new_important: true, new_prospect: true, reply_received: true, interested: true,
        callback_requested: true, validation_needed: true, urgent: true, manual_needed: true,
        campaign_started: true, campaign_done: true, send_failed: true, conn_error: true,
        budget_warning: true, budget_exceeded: true
    },
    updatedAt: 0
};

const CONV_STATUS = ['nouveau', 'en_cours', 'validation', 'en_attente', 'terminee'];
const CAMPAIGN_STATUS = ['brouillon', 'programmee', 'active', 'pause', 'terminee', 'arretee', 'archivee'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const normalizeEmail = (s) => String(s || '').trim().toLowerCase();
const isEmail = (s) => EMAIL_RE.test(normalizeEmail(s));

function createEmailStore({ dataDir, logger = console }) {
    const dir = path.join(dataDir, 'emailing');
    fs.mkdirSync(dir, { recursive: true });
    const FILES = {
        config: path.join(dir, 'config.json'),
        conversations: path.join(dir, 'conversations.json'),
        campaigns: path.join(dir, 'campaigns.json'),
        templates: path.join(dir, 'templates.json'),
        queue: path.join(dir, 'queue.json'),
        exclusions: path.join(dir, 'exclusions.json'),
        costs: path.join(dir, 'costs.json'),
        activity: path.join(dir, 'activity.json'),
        diagnostics: path.join(dir, 'diagnostics.json')
    };
    const ATTACH_DIR = path.join(dir, 'attachments');
    fs.mkdirSync(ATTACH_DIR, { recursive: true });

    function read(file, fallback) {
        try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback; }
        catch (e) { logger.error(`[EMAILING] Lecture ${path.basename(file)} : ${e.message}`); return fallback; }
    }
    function write(file, data) {
        const tmp = `${file}.tmp`;
        try { fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, file); }
        catch (e) { logger.error(`[EMAILING] Écriture ${path.basename(file)} : ${e.message}`); }
    }
    const deepMerge = (base, over) => {
        const out = { ...base };
        for (const [k, v] of Object.entries(over || {})) {
            if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) out[k] = deepMerge(base[k], v);
            else if (v !== undefined) out[k] = v;
        }
        return out;
    };

    let config = deepMerge(DEFAULT_CONFIG, read(FILES.config, {}));
    let conversations = read(FILES.conversations, null) || [];
    let campaigns = read(FILES.campaigns, null) || [];
    let templates = read(FILES.templates, null) || [];
    let queue = read(FILES.queue, null) || { pendingReplies: [], followups: [] };
    let exclusions = read(FILES.exclusions, null) || [];
    let costs = read(FILES.costs, null) || { entries: [] };
    let activity = read(FILES.activity, null) || [];
    let diagnostics = read(FILES.diagnostics, null) || { runs: [], lastByTest: {} };

    // ---------- Activité ----------
    function logActivity(kind, text, meta = {}) {
        activity.unshift({ id: makeId('ac'), at: Date.now(), kind, text, meta });
        if (activity.length > 300) activity = activity.slice(0, 300);
        write(FILES.activity, activity);
    }

    // ---------- Configuration ----------
    const getConfig = () => config;
    function publicConfig() {
        const mask = (s) => (s ? `${String(s).slice(0, 3)}…${String(s).slice(-2)}` : '');
        return {
            ...config,
            accounts: config.accounts.map(a => ({
                ...a,
                imap: { ...a.imap, pass: mask(a.imap?.pass), hasPass: !!a.imap?.pass },
                smtp: { ...a.smtp, pass: mask(a.smtp?.pass), hasPass: !!a.smtp?.pass },
                oauth: a.oauth ? { ...a.oauth, refreshToken: mask(a.oauth.refreshToken), hasRefreshToken: !!a.oauth.refreshToken } : undefined
            }))
        };
    }
    function saveConfig(patch) {
        const cleaned = JSON.parse(JSON.stringify(patch || {}));
        // Comptes : les mots de passe vides ne sont jamais écrasés
        if (Array.isArray(cleaned.accounts)) {
            cleaned.accounts = cleaned.accounts.map(a => {
                const existing = config.accounts.find(x => x.id === a.id);
                for (const proto of ['imap', 'smtp']) {
                    if (a[proto] && a[proto].pass === '') {
                        a[proto].pass = existing?.[proto]?.pass || '';
                        if (!a[proto].pass) delete a[proto].pass;
                    }
                }
                if (a.oauth && a.oauth.refreshToken === '') a.oauth.refreshToken = existing?.oauth?.refreshToken || '';
                return a;
            });
        }
        config = deepMerge(config, cleaned);
        config.updatedAt = Date.now();
        write(FILES.config, config);
        return publicConfig();
    }
    const getAccount = (id) => config.accounts.find(a => a.id === id) || null;

    // ---------- Conversations (fils de discussion réels via Message-ID) ----------
    function findConversationByMessageId(messageId) {
        if (!messageId) return null;
        return conversations.find(c => c.messageIds.includes(messageId)) || null;
    }
    function findConversationByEmail(email, accountId = null) {
        const e = normalizeEmail(email);
        return conversations.find(c => c.email === e && (!accountId || c.accountId === accountId)) || null;
    }
    function createConversation(entry) {
        const conv = {
            id: makeId('cv'), accountId: entry.accountId || '', email: normalizeEmail(entry.email),
            name: entry.name || '', phone: entry.phone || '', contactId: entry.contactId || null,
            subject: String(entry.subject || '(sans objet)').slice(0, 300),
            type: entry.type || 'inconnu', intent: entry.intent || '', priority: entry.priority || 'normale',
            status: 'nouveau', summary: '', nextAction: '',
            messages: [], messageIds: [], // dédup fiable (persistant, survit aux redémarrages)
            createdAt: Date.now(), updatedAt: Date.now(), lastInboundAt: null, lastOutboundAt: null
        };
        conversations.unshift(conv);
        if (conversations.length > MAX_CONVERSATIONS) conversations = conversations.slice(0, MAX_CONVERSATIONS);
        write(FILES.conversations, conversations);
        return conv;
    }
    function getConversation(id) { return conversations.find(c => c.id === id) || null; }
    function updateConversation(id, patch) {
        const c = getConversation(id); if (!c) return null;
        Object.assign(c, patch, { updatedAt: Date.now() });
        write(FILES.conversations, conversations);
        return c;
    }
    // Ajout d'un message : renvoie null si ce Message-ID est déjà traité (anti-double)
    function addMessage(convId, msg) {
        const c = getConversation(convId); if (!c) return null;
        if (msg.messageId && c.messageIds.includes(msg.messageId)) return null;
        const m = {
            id: makeId('ms'), messageId: msg.messageId || '',
            direction: msg.direction || 'entrant',
            from: msg.from || '', to: msg.to || '', subject: String(msg.subject || '').slice(0, 300),
            text: String(msg.text || '').slice(0, 20000),
            attachments: (msg.attachments || []).slice(0, 10),
            analysis: msg.analysis || null,
            at: msg.at || Date.now()
        };
        if (m.messageId) c.messageIds.push(m.messageId);
        if (c.messageIds.length > MAX_MESSAGES_PER_CONV) c.messageIds = c.messageIds.slice(-MAX_MESSAGES_PER_CONV);
        c.messages.push(m);
        if (c.messages.length > MAX_MESSAGES_PER_CONV) c.messages = c.messages.slice(-MAX_MESSAGES_PER_CONV);
        if (m.direction === 'entrant') c.lastInboundAt = m.at; else c.lastOutboundAt = m.at;
        c.updatedAt = Date.now();
        write(FILES.conversations, conversations);
        return m;
    }
    function listConversations({ status = '', type = '', accountId = '', q = '', limit = 200 } = {}) {
        let out = conversations;
        if (status) out = out.filter(c => c.status === status);
        if (type) out = out.filter(c => c.type === type);
        if (accountId) out = out.filter(c => c.accountId === accountId);
        if (q) { const s = q.toLowerCase(); out = out.filter(c => `${c.email} ${c.name} ${c.subject} ${c.summary}`.toLowerCase().includes(s)); }
        return out.slice(0, Math.min(500, limit));
    }

    // ---------- File d'attente : réponses en validation + relances ----------
    function addPendingReply(entry) {
        const p = {
            id: makeId('pr'), convId: entry.convId, accountId: entry.accountId || '',
            to: entry.to, subject: entry.subject, body: entry.body,
            intent: entry.intent || '', createdAt: Date.now(), status: 'en_attente'
        };
        queue.pendingReplies.unshift(p);
        write(FILES.queue, queue);
        return p;
    }
    function getPendingReply(id) { return queue.pendingReplies.find(p => p.id === id) || null; }
    function setPendingReplyStatus(id, status, patch = {}) {
        const p = getPendingReply(id); if (!p) return null;
        Object.assign(p, patch, { status, decidedAt: Date.now() });
        write(FILES.queue, queue);
        return p;
    }
    const listPendingReplies = () => queue.pendingReplies.filter(p => p.status === 'en_attente');

    function addFollowup(entry) {
        const f = {
            id: makeId('fu'), email: normalizeEmail(entry.email), contactId: entry.contactId || null,
            convId: entry.convId || null, accountId: entry.accountId || '',
            kind: entry.kind || 'sans_reponse', reason: String(entry.reason || '').slice(0, 300),
            instructions: String(entry.instructions || '').slice(0, 500),
            at: entry.at || Date.now() + 3 * 86400000, status: 'programme',
            attempts: 0, maxAttempts: entry.maxAttempts || 2, createdAt: Date.now()
        };
        queue.followups.push(f);
        write(FILES.queue, queue);
        return f;
    }
    function getFollowup(id) { return queue.followups.find(f => f.id === id) || null; }
    function setFollowup(id, patch) {
        const f = getFollowup(id); if (!f) return null;
        Object.assign(f, patch);
        write(FILES.queue, queue);
        return f;
    }
    function dueFollowups(now = Date.now()) { return queue.followups.filter(f => f.status === 'programme' && f.at <= now); }
    // Toute réponse reçue suspend les relances de cette adresse
    function suspendFollowupsFor(email) {
        const e = normalizeEmail(email);
        let n = 0;
        for (const f of queue.followups) if (f.email === e && f.status === 'programme') { f.status = 'suspendu'; n++; }
        if (n) write(FILES.queue, queue);
        return n;
    }
    function cancelFollowupsFor(email) {
        const e = normalizeEmail(email);
        let n = 0;
        for (const f of queue.followups) if (f.email === e && ['programme', 'suspendu'].includes(f.status)) { f.status = 'annule'; n++; }
        if (n) write(FILES.queue, queue);
        return n;
    }
    const listFollowups = () => queue.followups.slice().sort((a, b) => a.at - b.at).slice(0, 300);

    // ---------- Exclusions e-mail (désabonnements, « ne plus contacter ») ----------
    const isExcluded = (email) => exclusions.some(x => x.email === normalizeEmail(email));
    function addExclusion(email, reason = '', source = 'manuel') {
        const e = normalizeEmail(email);
        if (!isEmail(e) || isExcluded(e)) return null;
        exclusions.unshift({ email: e, reason: String(reason).slice(0, 200), source, at: Date.now() });
        write(FILES.exclusions, exclusions);
        cancelFollowupsFor(e);
        logActivity('exclusion', `${e} ajouté aux exclusions e-mail (${reason || source}).`);
        return e;
    }
    function removeExclusion(email) {
        const e = normalizeEmail(email);
        const before = exclusions.length;
        exclusions = exclusions.filter(x => x.email !== e);
        if (exclusions.length !== before) { write(FILES.exclusions, exclusions); return true; }
        return false;
    }
    const listExclusions = () => exclusions;

    // ---------- Modèles ----------
    function listTemplates() { return templates; }
    function saveTemplate(entry) {
        if (entry.id) {
            const t = templates.find(x => x.id === entry.id);
            if (t) { Object.assign(t, { name: entry.name, subject: entry.subject, body: entry.body, kind: entry.kind, updatedAt: Date.now() }); write(FILES.templates, templates); return t; }
        }
        const t = { id: makeId('tp'), name: String(entry.name || 'Modèle').slice(0, 80), kind: entry.kind || 'libre', subject: String(entry.subject || '').slice(0, 300), body: String(entry.body || '').slice(0, 8000), createdAt: Date.now(), updatedAt: Date.now() };
        templates.push(t); write(FILES.templates, templates);
        return t;
    }
    function deleteTemplate(id) {
        const before = templates.length;
        templates = templates.filter(t => t.id !== id);
        if (templates.length !== before) { write(FILES.templates, templates); return true; }
        return false;
    }

    // ---------- Campagnes ----------
    function createCampaign(patch) {
        const c = {
            id: makeId('ec'), name: String(patch.name || 'Nouvelle campagne').slice(0, 80),
            description: String(patch.description || '').slice(0, 500),
            listIds: Array.isArray(patch.listIds) ? patch.listIds : [],
            accountId: patch.accountId || '',
            objective: String(patch.objective || '').slice(0, 1000),
            instructions: String(patch.instructions || '').slice(0, 2000),
            context: String(patch.context || '').slice(0, 1000),
            language: patch.language || 'fr', tone: patch.tone || 'professionnel',
            subjectMode: patch.subjectMode === 'fixed' ? 'fixed' : 'generated',
            fixedSubject: String(patch.fixedSubject || '').slice(0, 200),
            templateId: patch.templateId || '',
            startAt: patch.startAt || null, timezone: patch.timezone || 'Europe/Paris',
            days: Array.isArray(patch.days) && patch.days.length ? patch.days : [1, 2, 3, 4, 5],
            windowStart: Number.isFinite(+patch.windowStart) ? +patch.windowStart : 9,
            windowEnd: Number.isFinite(+patch.windowEnd) ? +patch.windowEnd : 18,
            maxPerHour: Math.max(1, Math.min(100, +patch.maxPerHour || 10)),
            maxPerDay: Math.max(1, Math.min(500, +patch.maxPerDay || 50)),
            maxFollowups: Math.max(0, Math.min(5, +patch.maxFollowups ?? 2)),
            followupDelayDays: Math.max(1, Math.min(30, +patch.followupDelayDays || 3)),
            budget: Math.max(0, +patch.budget || 0),
            status: 'brouillon',
            contacts: {}, // contactId -> { status, sentAt, messageId, followups, cost }
            createdAt: Date.now(), updatedAt: Date.now(), startedAt: null, endedAt: null
        };
        campaigns.push(c);
        write(FILES.campaigns, campaigns);
        logActivity('campagne', `Campagne e-mail « ${c.name} » créée (brouillon).`);
        return c;
    }
    const getCampaign = (id) => campaigns.find(c => c.id === id) || null;
    const listCampaigns = () => campaigns;
    function updateCampaign(id, patch) {
        const c = getCampaign(id); if (!c) return null;
        if (['active', 'pause'].includes(c.status)) {
            const allowed = ['maxPerHour', 'maxPerDay', 'budget', 'windowStart', 'windowEnd', 'days', 'followupDelayDays', 'maxFollowups'];
            for (const k of Object.keys(patch)) if (!allowed.includes(k)) delete patch[k];
        }
        const fields = ['name', 'description', 'listIds', 'accountId', 'objective', 'instructions', 'context', 'language', 'tone', 'subjectMode', 'fixedSubject', 'templateId', 'startAt', 'timezone', 'days', 'windowStart', 'windowEnd', 'maxPerHour', 'maxPerDay', 'maxFollowups', 'followupDelayDays', 'budget'];
        for (const f of fields) if (patch[f] !== undefined) c[f] = patch[f];
        c.updatedAt = Date.now();
        write(FILES.campaigns, campaigns);
        return c;
    }
    function setCampaignStatus(id, status, patch = {}) {
        const c = getCampaign(id); if (!c || !CAMPAIGN_STATUS.includes(status)) return null;
        Object.assign(c, patch, { status, updatedAt: Date.now() });
        write(FILES.campaigns, campaigns);
        return c;
    }
    function duplicateCampaign(id) {
        const src = getCampaign(id); if (!src) return null;
        return createCampaign({ ...src, name: `${src.name} (copie)`, contacts: undefined });
    }
    function setCampaignContact(id, contactId, patch) {
        const c = getCampaign(id); if (!c) return null;
        const cur = c.contacts[contactId] || { status: 'en_attente', followups: 0, cost: 0 };
        c.contacts[contactId] = { ...cur, ...patch, updatedAt: Date.now() };
        write(FILES.campaigns, campaigns);
        return c.contacts[contactId];
    }
    const campaignContacts = (id) => getCampaign(id)?.contacts || {};

    // ---------- Coûts ----------
    function addCost({ kind, refId = null, detail = '', amount = 0, tokensIn = 0, tokensOut = 0, estimated = true, at = null }) {
        const entry = { id: makeId('co'), at: at || Date.now(), kind, refId, detail: String(detail).slice(0, 200), amount: Math.round(amount * 100000) / 100000, tokensIn, tokensOut, estimated };
        costs.entries.push(entry);
        if (costs.entries.length > MAX_COST_ENTRIES) costs.entries = costs.entries.slice(-MAX_COST_ENTRIES);
        write(FILES.costs, costs);
        return entry;
    }
    const costEntries = () => costs.entries;

    // ---------- Diagnostics ----------
    function saveDiagnosticResults(results, { runId = null, trigger = 'manuel' } = {}) {
        const at = Date.now();
        const id = runId || makeId('dg');
        for (const r of results) diagnostics.lastByTest[r.id] = { ...r, at, runId: id };
        diagnostics.runs.unshift({ id, at, trigger, results });
        if (diagnostics.runs.length > 50) diagnostics.runs = diagnostics.runs.slice(0, 50);
        write(FILES.diagnostics, diagnostics);
        return id;
    }
    const getDiagnostics = () => ({ lastByTest: diagnostics.lastByTest, runs: diagnostics.runs.slice(0, 20) });

    // ---------- Purge des pièces jointes selon la conservation ----------
    function attachmentPath(name) { return path.join(ATTACH_DIR, path.basename(name)); }
    function cleanupAttachments() {
        const days = config.attachments.retentionDays;
        if (days <= 0) return 0;
        const cutoff = Date.now() - days * 86400000;
        let removed = 0;
        try {
            for (const f of fs.readdirSync(ATTACH_DIR)) {
                const p = path.join(ATTACH_DIR, f);
                if (fs.statSync(p).mtimeMs < cutoff) { try { fs.unlinkSync(p); removed++; } catch { /* verrouillé */ } }
            }
        } catch { /* dossier illisible */ }
        return removed;
    }

    function flush() {
        write(FILES.config, config); write(FILES.conversations, conversations); write(FILES.campaigns, campaigns);
        write(FILES.templates, templates); write(FILES.queue, queue); write(FILES.exclusions, exclusions);
        write(FILES.costs, costs); write(FILES.activity, activity); write(FILES.diagnostics, diagnostics);
    }

    return {
        FILES, ATTACH_DIR, DEFAULT_TARIFFS, CONV_STATUS, CAMPAIGN_STATUS,
        logActivity, getActivity: (limit = 60) => activity.slice(0, limit),
        getConfig, publicConfig, saveConfig, getAccount,
        findConversationByMessageId, findConversationByEmail, createConversation, getConversation,
        updateConversation, addMessage, listConversations,
        addPendingReply, getPendingReply, setPendingReplyStatus, listPendingReplies,
        addFollowup, getFollowup, setFollowup, dueFollowups, suspendFollowupsFor, cancelFollowupsFor, listFollowups,
        isExcluded, addExclusion, removeExclusion, listExclusions,
        listTemplates, saveTemplate, deleteTemplate,
        createCampaign, getCampaign, listCampaigns, updateCampaign, setCampaignStatus, duplicateCampaign,
        setCampaignContact, campaignContacts,
        addCost, costEntries, saveDiagnosticResults, getDiagnostics,
        attachmentPath, cleanupAttachments, flush
    };
}

module.exports = { createEmailStore, DEFAULT_CONFIG, DEFAULT_TARIFFS, normalizeEmail, isEmail };
