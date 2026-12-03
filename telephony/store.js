'use strict';
// Couche de données de la téléphonie IA : fichiers JSON dans data/telephony/,
// écriture atomique (fichier temporaire + renommage), même philosophie que leadcenter/store.js.
// Collections : config, listes de contacts, campagnes, historique d'appels,
// liste d'exclusion globale et journal des coûts.
const fs = require('fs');
const path = require('path');
const { makeId } = require('./util');

const MAX_CALLS = 2000;        // historique conservé (les plus anciens sont purgés)
const MAX_COST_ENTRIES = 5000;

const DEFAULT_TARIFFS = {
    currency: 'EUR',
    phoneRentalPerMonth: 1.00,      // location du numéro (ordre de grandeur Twilio/Telnyx FR)
    inboundPerMin: 0.010,           // appel entrant / minute
    outboundPerMin: 0.015,          // appel sortant / minute
    deepgramPerMin: 0.0043,         // reconnaissance vocale / minute (Nova-3 pay-as-you-go)
    inworldSttPerHour: 0.15,        // STT-1 à la demande ($/heure — 0,10 sur forfait payant)
    inworldPerMillionChars: 15,     // TTS-2 Flash à la demande ($)
    llmInPerMillion: 2.00,          // gpt-4.1, le modèle de Thomas
    llmOutPerMillion: 8.00,
    smsPerSegment: 0.075            // SMS vers la France (0,0798 $ chez Twilio en 11/2026)
};

const DEFAULT_CONFIG = {
    engine: { enabled: false, emergencyStop: false, inboundEnabled: false, outboundEnabled: false },
    provider: {
        active: '', // 'twilio' | 'telnyx'
        twilio: { accountSid: '', authToken: '', phoneNumber: '' },
        telnyx: { apiKey: '', connectionId: '', phoneNumber: '' }
    },
    webhookSecret: makeId('wh') + makeId(''),
    publicBaseUrl: '', // URL publique (HTTPS) vue par les fournisseurs pour webhooks et flux audio
    voice: {
        inworldApiKey: '', model: 'inworld-tts-2-flash', voiceId: '', language: 'fr-FR',
        speakingRate: 1.0, temperature: null
    },
    // Fournisseur d'écoute : 'inworld' (STT-1, défaut) ou 'deepgram' (Nova-3, alternatif désactivé).
    // stt.inworldApiKey vide = réutiliser voice.inworldApiKey (même clé pour oreilles et voix).
    stt: {
        provider: 'inworld',
        inworldApiKey: '', inworldModel: 'inworld/inworld-stt-1',
        deepgramApiKey: '', model: 'nova-3', language: 'fr'
    },
    llm: { model: '', maxTokens: 260 }, // model vide = même modèle que Thomas
    limits: {
        maxCallDurationMin: 10, maxConcurrentCalls: 2, maxCallsPerDay: 100,
        availabilityDays: [1, 2, 3, 4, 5, 6], availabilityStart: 9, availabilityEnd: 19,
        budgetPerCall: 0, budgetPerDay: 0, budgetPerMonth: 0 // 0 = pas de plafond
    },
    tariffs: { ...DEFAULT_TARIFFS },
    sms: { senderName: '', maxPerDay: 100 }, // nom affiché à la place du numéro, vide par défaut
    notifications: {
        inbound_call: true, outbound_done: true, missed: true, interested: true,
        manual_needed: true, callback_requested: true, campaign_started: true,
        campaign_paused: true, campaign_done: true, campaign_report: false,
        error: true, provider_down: true, budget_warning: true, budget_exceeded: true, sms_inbound: true, voicemail: true
    },
    recording: {
        enabled: true,             // enregistrement actif par défaut (interrupteur on/off dans Configuration)
        retentionDays: 30,         // suppression automatique au-delà (0 = conservation illimitée)
        browserTests: false,       // enregistrer aussi les tests vocaux navigateur
        informCaller: false,       // annonce d'enregistrement à l'interlocuteur (désactivée par défaut — voir note légale)
        maxMinutes: 15,            // durée maximale conservée par appel
        transcriptsKept: true
    },
    updatedAt: 0
};

const CAMPAIGN_STATUS = ['brouillon', 'programmee', 'active', 'pause', 'terminee', 'arretee', 'archivee'];
const CONTACT_CALL_STATUS = [
    'en_attente', 'programme', 'en_cours', 'termine', 'sans_reponse', 'occupe', 'repondeur',
    'numero_invalide', 'echec', 'interesse', 'non_interesse', 'a_rappeler',
    'inscription_en_cours', 'inscription_finalisee', 'ne_plus_contacter', 'intervention_manuelle'
];

function createStore({ dataDir, logger = console }) {
    const dir = path.join(dataDir, 'telephony');
    fs.mkdirSync(dir, { recursive: true });
    const FILES = {
        config: path.join(dir, 'config.json'),
        lists: path.join(dir, 'lists.json'),
        campaigns: path.join(dir, 'campaigns.json'),
        calls: path.join(dir, 'calls.json'),
        exclusions: path.join(dir, 'exclusions.json'),
        costs: path.join(dir, 'costs.json'),
        activity: path.join(dir, 'activity.json'),
        diagnostics: path.join(dir, 'diagnostics.json')
    };
    const RECORDINGS_DIR = path.join(dir, 'recordings');
    fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

    function read(file, fallback) {
        try { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback; }
        catch (e) { logger.error(`[TELEPHONY] Lecture ${path.basename(file)} : ${e.message}`); return fallback; }
    }
    function write(file, data) {
        const tmp = `${file}.tmp`;
        try {
            fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
            fs.renameSync(tmp, file);
        } catch (e) { logger.error(`[TELEPHONY] Écriture ${path.basename(file)} : ${e.message}`); }
    }
    const deepMerge = (base, over) => {
        const out = { ...base };
        for (const [k, v] of Object.entries(over || {})) {
            if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
                out[k] = deepMerge(base[k], v);
            } else if (v !== undefined) out[k] = v;
        }
        return out;
    };

    // ---------- Chargement ----------
    let config = deepMerge(DEFAULT_CONFIG, read(FILES.config, {}));
    let listsData = read(FILES.lists, null) || { lists: [], contacts: [] };
    let campaignsData = read(FILES.campaigns, null) || { campaigns: [] };
    let calls = read(FILES.calls, null) || [];
    let exclusions = read(FILES.exclusions, null) || [];
    let costs = read(FILES.costs, null) || { entries: [] };
    let activity = read(FILES.activity, null) || [];
    let diagnostics = read(FILES.diagnostics, null) || { runs: [], lastByTest: {} };

    // ---------- Journal d'activité (tableau de bord) ----------
    function logActivity(kind, text, meta = {}) {
        activity.unshift({ id: makeId('ac'), at: Date.now(), kind, text, meta });
        if (activity.length > 300) activity = activity.slice(0, 300);
        write(FILES.activity, activity);
    }

    // ---------- Configuration ----------
    function getConfig() { return config; }
    // Vue publique : les secrets sont masqués (jamais renvoyés au frontend)
    function publicConfig() {
        const mask = (s) => (s ? `${String(s).slice(0, 4)}…${String(s).slice(-3)}` : '');
        return {
            ...config,
            provider: {
                active: config.provider.active,
                twilio: { ...config.provider.twilio, authToken: mask(config.provider.twilio.authToken), hasAuthToken: !!config.provider.twilio.authToken },
                telnyx: { ...config.provider.telnyx, apiKey: mask(config.provider.telnyx.apiKey), hasApiKey: !!config.provider.telnyx.apiKey }
            },
            voice: { ...config.voice, inworldApiKey: mask(config.voice.inworldApiKey), hasInworldKey: !!config.voice.inworldApiKey },
            stt: {
                ...config.stt,
                inworldApiKey: mask(config.stt.inworldApiKey), hasInworldSttKey: !!(config.stt.inworldApiKey || config.voice.inworldApiKey),
                deepgramApiKey: mask(config.stt.deepgramApiKey), hasDeepgramKey: !!config.stt.deepgramApiKey
            }
        };
    }
    function saveConfig(patch) {
        // Les champs secrets vides ne sont jamais écrasés : vide = « ne pas changer »
        const cleaned = JSON.parse(JSON.stringify(patch || {}));
        for (const [grp, fields] of [['provider.twilio', ['authToken']], ['provider.telnyx', ['apiKey']], ['voice', ['inworldApiKey']], ['stt', ['deepgramApiKey', 'inworldApiKey']]]) {
            const [a, b] = grp.split('.');
            const target = b ? cleaned[a]?.[b] : cleaned[a];
            if (!target) continue;
            for (const f of fields) if (target[f] === '') delete target[f];
        }
        config = deepMerge(config, cleaned);
        config.updatedAt = Date.now();
        write(FILES.config, config);
        return publicConfig();
    }

    // ---------- Listes de contacts ----------
    function listLists({ includeArchived = false } = {}) {
        return listsData.lists
            .filter(l => includeArchived || !l.archived)
            .map(l => ({ ...l, contactCount: listsData.contacts.filter(c => c.listId === l.id).length }));
    }
    function getList(id) { return listsData.lists.find(l => l.id === id) || null; }
    function createList({ name, description = '' }) {
        const l = { id: makeId('ls'), name: String(name || 'Sans nom').slice(0, 80), description: String(description || '').slice(0, 300), archived: false, createdAt: Date.now(), updatedAt: Date.now() };
        listsData.lists.push(l); write(FILES.lists, listsData);
        logActivity('liste', `Liste « ${l.name} » créée.`);
        return l;
    }
    function updateList(id, patch) {
        const l = getList(id); if (!l) return null;
        if (patch.name !== undefined) l.name = String(patch.name).slice(0, 80);
        if (patch.description !== undefined) l.description = String(patch.description).slice(0, 300);
        if (patch.archived !== undefined) l.archived = !!patch.archived;
        l.updatedAt = Date.now(); write(FILES.lists, listsData);
        return l;
    }
    function deleteList(id) {
        const before = listsData.lists.length;
        listsData.lists = listsData.lists.filter(l => l.id !== id);
        listsData.contacts = listsData.contacts.filter(c => c.listId !== id);
        write(FILES.lists, listsData);
        return listsData.lists.length < before;
    }
    function duplicateList(id) {
        const src = getList(id); if (!src) return null;
        const copy = createList({ name: `${src.name} (copie)`, description: src.description });
        const clones = listsData.contacts.filter(c => c.listId === id).map(c => ({ ...c, id: makeId('ct'), listId: copy.id, createdAt: Date.now() }));
        listsData.contacts.push(...clones); write(FILES.lists, listsData);
        return { list: copy, count: clones.length };
    }
    function mergeLists(ids, name) {
        const targets = ids.filter(id => getList(id));
        if (targets.length < 2) return null;
        const merged = createList({ name: name || `Fusion (${targets.length} listes)` });
        for (const c of listsData.contacts) if (targets.includes(c.listId)) c.listId = merged.id;
        listsData.lists = listsData.lists.filter(l => !targets.includes(l.id));
        write(FILES.lists, listsData);
        return merged;
    }

    function listContacts({ listId = null, query = '', status = '' } = {}) {
        let out = listId ? listsData.contacts.filter(c => c.listId === listId) : [...listsData.contacts];
        if (status) out = out.filter(c => c.status === status);
        const q = String(query || '').toLowerCase().trim();
        if (q) out = out.filter(c => [c.name, c.phone, c.email, c.city, c.job, c.company, c.notes].join(' ').toLowerCase().includes(q));
        return out;
    }
    function findContactByPhone(phone) {
        return listsData.contacts.find(c => c.phone === phone) || null;
    }
    // Recherche par e-mail (utilisée par le module e-mailing — même base partagée)
    function findContactByEmail(email) {
        const e = String(email || '').trim().toLowerCase();
        if (!e) return null;
        return listsData.contacts.find(c => String(c.email || '').trim().toLowerCase() === e) || null;
    }
    function addContacts(listId, contacts) {
        if (!getList(listId)) return { error: 'Liste introuvable.' };
        const existing = new Set(listsData.contacts.map(c => c.phone));
        const added = [], dupBase = [];
        for (const c of contacts) {
            if (existing.has(c.phone)) { dupBase.push(c.phone); continue; }
            existing.add(c.phone);
            added.push({ ...c, id: c.id || makeId('ct'), listId, updatedAt: Date.now() });
        }
        listsData.contacts.push(...added);
        write(FILES.lists, listsData);
        if (added.length) logActivity('liste', `${added.length} contact(s) ajouté(s) à « ${getList(listId)?.name} ».`);
        return { added: added.length, duplicatesInBase: dupBase.length };
    }
    function updateContact(id, patch) {
        const c = listsData.contacts.find(x => x.id === id); if (!c) return null;
        const editable = ['name', 'email', 'city', 'country', 'job', 'company', 'type', 'source', 'notes', 'status'];
        for (const f of editable) if (patch[f] !== undefined) c[f] = String(patch[f]).slice(0, 500);
        if (patch.consent !== undefined) { c.consent = patch.consent === null ? null : !!patch.consent; c.consentAt = Date.now(); c.consentSource = 'manuel'; }
        if (patch.listId && getList(patch.listId)) c.listId = patch.listId;
        c.updatedAt = Date.now(); write(FILES.lists, listsData);
        return c;
    }
    function moveContacts(ids, targetListId) {
        if (!getList(targetListId)) return { error: 'Liste cible introuvable.' };
        let moved = 0;
        for (const c of listsData.contacts) if (ids.includes(c.id)) { c.listId = targetListId; c.updatedAt = Date.now(); moved++; }
        write(FILES.lists, listsData);
        return { moved };
    }
    function deleteContacts(ids) {
        const before = listsData.contacts.length;
        listsData.contacts = listsData.contacts.filter(c => !ids.includes(c.id));
        write(FILES.lists, listsData);
        return before - listsData.contacts.length;
    }

    // ---------- Exclusions globales (ne plus contacter) ----------
    function isExcluded(phone) { return exclusions.some(e => e.phone === phone); }
    function listExclusions() { return exclusions; }
    function addExclusion(phone, reason = '', source = 'manuel') {
        if (!phone || isExcluded(phone)) return false;
        exclusions.unshift({ phone, reason: String(reason).slice(0, 200), at: Date.now(), source });
        write(FILES.exclusions, exclusions);
        logActivity('exclusion', `${phone} ajouté à la liste d'exclusion (${reason || 'sans motif'}).`);
        // Marque le contact partout et sort-le des campagnes en cours
        for (const c of listsData.contacts) if (c.phone === phone) { c.status = 'ne_plus_contacter'; c.updatedAt = Date.now(); }
        write(FILES.lists, listsData);
        return true;
    }
    function removeExclusion(phone) {
        const before = exclusions.length;
        exclusions = exclusions.filter(e => e.phone !== phone);
        write(FILES.exclusions, exclusions);
        return exclusions.length < before;
    }

    // ---------- Campagnes ----------
    function listCampaigns({ includeArchived = false } = {}) {
        return campaignsData.campaigns.filter(c => includeArchived || c.status !== 'archivee');
    }
    function getCampaign(id) { return campaignsData.campaigns.find(c => c.id === id) || null; }
    function createCampaign(patch) {
        const c = {
            id: makeId('cp'), name: String(patch.name || 'Nouvelle campagne').slice(0, 80),
            description: String(patch.description || '').slice(0, 500),
            listIds: Array.isArray(patch.listIds) ? patch.listIds.filter(id => getList(id)) : [],
            objective: String(patch.objective || '').slice(0, 1000),
            instructions: String(patch.instructions || '').slice(0, 2000),
            context: String(patch.context || '').slice(0, 1000),
            extra: String(patch.extra || '').slice(0, 1000),
            voiceId: patch.voiceId || '', language: patch.language || '',
            startAt: patch.startAt || null, timezone: patch.timezone || 'Europe/Paris',
            days: Array.isArray(patch.days) && patch.days.length ? patch.days : [1, 2, 3, 4, 5],
            windowStart: Number.isFinite(+patch.windowStart) ? +patch.windowStart : 9,
            windowEnd: Number.isFinite(+patch.windowEnd) ? +patch.windowEnd : 19,
            maxPerDay: Math.max(1, Math.min(500, +patch.maxPerDay || 30)),
            maxConcurrent: Math.max(1, Math.min(10, +patch.maxConcurrent || 1)),
            maxAttempts: Math.max(1, Math.min(5, +patch.maxAttempts || 2)),
            retryDelayMin: Math.max(30, Math.min(10080, +patch.retryDelayMin || 1440)),
            maxCallDurationMin: Math.max(1, Math.min(30, +patch.maxCallDurationMin || 8)),
            budget: Math.max(0, +patch.budget || 0), // 0 = illimité
            stopOnBudget: patch.stopOnBudget !== false,
            recording: patch.recording === true || patch.recording === false ? patch.recording : null, // null = suivre la config globale
            status: 'brouillon',
            contacts: {}, // contactId -> suivi
            createdAt: Date.now(), updatedAt: Date.now(), startedAt: null, endedAt: null
        };
        campaignsData.campaigns.push(c);
        write(FILES.campaigns, campaignsData);
        logActivity('campagne', `Campagne « ${c.name} » créée (brouillon).`);
        return c;
    }
    function updateCampaign(id, patch) {
        const c = getCampaign(id); if (!c) return null;
        if (['active', 'pause'].includes(c.status)) {
            // En cours : seuls les paramètres de cadence et le budget sont modifiables à chaud
            const allowed = ['maxPerDay', 'maxConcurrent', 'retryDelayMin', 'budget', 'windowStart', 'windowEnd', 'days', 'maxAttempts'];
            for (const k of Object.keys(patch)) if (!allowed.includes(k)) delete patch[k];
        }
        const fields = ['name', 'description', 'listIds', 'objective', 'instructions', 'context', 'extra', 'voiceId', 'language', 'startAt', 'timezone', 'days', 'windowStart', 'windowEnd', 'maxPerDay', 'maxConcurrent', 'maxAttempts', 'retryDelayMin', 'maxCallDurationMin', 'budget', 'stopOnBudget', 'recording'];
        for (const f of fields) if (patch[f] !== undefined) c[f] = patch[f];
        if (patch.recording !== undefined) c.recording = patch.recording === true || patch.recording === false ? patch.recording : null;
        if (Array.isArray(c.listIds)) c.listIds = c.listIds.filter(id => getList(id));
        c.updatedAt = Date.now();
        write(FILES.campaigns, campaignsData);
        return c;
    }
    function setCampaignStatus(id, status) {
        const c = getCampaign(id); if (!c || !CAMPAIGN_STATUS.includes(status)) return null;
        c.status = status; c.updatedAt = Date.now();
        if (status === 'active' && !c.startedAt) c.startedAt = Date.now();
        if (['terminee', 'arretee'].includes(status)) c.endedAt = Date.now();
        write(FILES.campaigns, campaignsData);
        return c;
    }
    function duplicateCampaign(id) {
        const src = getCampaign(id); if (!src) return null;
        const copy = createCampaign({ ...src, name: `${src.name} (copie)` });
        logActivity('campagne', `Campagne « ${src.name} » dupliquée.`);
        return copy;
    }
    function setCampaignContact(id, contactId, patch) {
        const c = getCampaign(id); if (!c) return null;
        const cur = c.contacts[contactId] || { status: 'en_attente', attempts: 0, cost: 0 };
        c.contacts[contactId] = { ...cur, ...patch, updatedAt: Date.now() };
        write(FILES.campaigns, campaignsData);
        return c.contacts[contactId];
    }
    function campaignContacts(id) {
        const c = getCampaign(id); if (!c) return [];
        return Object.entries(c.contacts).map(([contactId, s]) => ({ contactId, ...s, contact: listsData.contacts.find(x => x.id === contactId) || null }));
    }

    // ---------- Appels ----------
    function createCall(entry) {
        const call = {
            id: makeId('ca'), direction: entry.direction || 'sortant',
            phone: entry.phone || '', name: entry.name || '', interlocutorType: entry.interlocutorType || 'inconnu',
            provider: entry.provider || config.provider.active || '',
            campaignId: entry.campaignId || null, contactId: entry.contactId || null,
            objective: entry.objective || '',
            startedAt: Date.now(), answeredAt: null, endedAt: null, durationSec: 0,
            status: 'en_cours', hangupCause: '',
            transcript: [], summary: '', facts: [], result: '', nextAction: '',
            cost: { telephony: 0, stt: 0, llm: 0, tts: 0, total: 0, estimated: true },
            errors: [], recordingFile: '', recordingMeta: null, source: entry.source || 'interface'
        };
        calls.unshift(call);
        if (calls.length > MAX_CALLS) calls = calls.slice(0, MAX_CALLS);
        write(FILES.calls, calls);
        return call;
    }
    function updateCall(id, patch) {
        const c = calls.find(x => x.id === id); if (!c) return null;
        Object.assign(c, patch);
        write(FILES.calls, calls);
        return c;
    }
    function appendTranscript(id, who, text) {
        const c = calls.find(x => x.id === id); if (!c || !config.recording.transcriptsKept) return;
        c.transcript.push({ who, text: String(text).slice(0, 2000), ts: Date.now() });
        if (c.transcript.length > 200) c.transcript = c.transcript.slice(-200);
    }
    function getCall(id) { return calls.find(c => c.id === id) || null; }
    function deleteCall(id) {
        const before = calls.length;
        const target = calls.find(c => c.id === id);
        calls = calls.filter(c => c.id !== id);
        if (calls.length !== before) {
            if (target?.recordingFile) deleteRecording(id);
            write(FILES.calls, calls); return true;
        }
        return false;
    }

    // ---------- Enregistrements audio (WAV sur disque, jamais dans public/) ----------
    function recordingPath(id) { return path.join(RECORDINGS_DIR, `${id}.wav`); }

    function saveRecording(id, wavBuffer, { durationSec = 0, sampleRate = 8000 } = {}) {
        const tmp = `${recordingPath(id)}.tmp`;
        try {
            fs.writeFileSync(tmp, wavBuffer);
            fs.renameSync(tmp, recordingPath(id));
        } catch (e) { logger.error(`[TELEPHONY] Enregistrement ${id} : ${e.message}`); return null; }
        const meta = {
            bytes: wavBuffer.length, durationSec: Math.round(durationSec * 10) / 10,
            sampleRate, format: 'wav', createdAt: Date.now()
        };
        updateCall(id, { recordingFile: `${id}.wav`, recordingMeta: meta });
        logActivity('appel', `Enregistrement de l'appel conservé (${Math.round(durationSec)} s, ${Math.round(wavBuffer.length / 1024)} ko).`);
        return meta;
    }
    function getRecordingPath(id) {
        const c = getCall(id);
        if (!c?.recordingFile) return null;
        const p = recordingPath(id);
        return fs.existsSync(p) ? p : null;
    }
    function deleteRecording(id) {
        const p = recordingPath(id);
        let removed = false;
        if (fs.existsSync(p)) { try { fs.unlinkSync(p); removed = true; } catch (e) { logger.warn(`[TELEPHONY] Suppression enregistrement : ${e.message}`); } }
        const c = getCall(id);
        if (c?.recordingFile) updateCall(id, { recordingFile: '', recordingMeta: null });
        return removed;
    }
    function deleteRecordings(ids) { let n = 0; for (const id of ids) if (deleteRecording(id)) n++; return n; }
    function listRecordings() {
        return calls.filter(c => c.recordingFile)
            .map(({ transcript, ...c }) => ({ ...c, transcriptTurns: (transcript || []).length }));
    }
    function recordingsStats() {
        let count = 0, bytes = 0;
        for (const c of calls) if (c.recordingMeta) { count++; bytes += c.recordingMeta.bytes || 0; }
        // Fichiers orphelins éventuels (appel purgé de l'historique)
        let orphans = 0;
        try {
            for (const f of fs.readdirSync(RECORDINGS_DIR)) {
                if (!f.endsWith('.wav')) continue;
                const id = f.replace(/\.wav$/, '');
                if (!getCall(id)) { orphans++; bytes += fs.statSync(path.join(RECORDINGS_DIR, f)).size; }
            }
        } catch { /* dossier illisible */ }
        return { count, orphans, bytes, dir: RECORDINGS_DIR };
    }
    // Suppression automatique au-delà de la durée de conservation (+ orphelins)
    function cleanupRecordings() {
        const days = config.recording.retentionDays;
        const cutoff = days > 0 ? Date.now() - days * 86400000 : null;
        let removed = 0;
        for (const c of [...calls]) {
            if (c.recordingFile && cutoff && (c.recordingMeta?.createdAt || c.endedAt || c.startedAt) < cutoff) {
                if (deleteRecording(c.id)) removed++;
            }
        }
        try {
            for (const f of fs.readdirSync(RECORDINGS_DIR)) {
                if (!f.endsWith('.wav')) continue;
                const p = path.join(RECORDINGS_DIR, f);
                const id = f.replace(/\.wav$/, '');
                const orphan = !getCall(id);
                const tooOld = cutoff && fs.statSync(p).mtimeMs < cutoff;
                if (orphan || tooOld) { try { fs.unlinkSync(p); removed++; } catch { /* fichier verrouillé */ } }
            }
        } catch { /* dossier illisible */ }
        if (removed) logActivity('config', `${removed} enregistrement(s) supprimé(s) (conservation ${days > 0 ? `${days} j` : 'illimitée'}).`);
        return removed;
    }

    // ---------- Diagnostics : derniers résultats + historique ----------
    function saveDiagnosticResults(results, { runId = null, trigger = 'manuel' } = {}) {
        const at = Date.now();
        const id = runId || makeId('dg');
        for (const r of results) diagnostics.lastByTest[r.id] = { ...r, at, runId: id };
        diagnostics.runs.unshift({ id, at, trigger, results });
        if (diagnostics.runs.length > 50) diagnostics.runs = diagnostics.runs.slice(0, 50);
        write(FILES.diagnostics, diagnostics);
        return id;
    }
    function getDiagnostics() {
        return { lastByTest: diagnostics.lastByTest, runs: diagnostics.runs.slice(0, 20) };
    }
    function listCalls({ direction = '', campaignId = '', phone = '', status = '', limit = 200 } = {}) {
        let out = calls;
        if (direction) out = out.filter(c => c.direction === direction);
        if (campaignId) out = out.filter(c => c.campaignId === campaignId);
        if (status) out = out.filter(c => c.status === status);
        if (phone) out = out.filter(c => c.phone.includes(phone.replace(/\D/g, '').slice(-8)));
        return out.slice(0, Math.min(500, limit));
    }
    function callsForPhone(phone) { return calls.filter(c => c.phone === phone).slice(0, 50); }
    function activeCalls() { return calls.filter(c => c.status === 'en_cours' || c.status === 'en_sonnerie'); }

    // ---------- Coûts (journal) ----------
    function addCost({ kind, refId = null, detail = '', amount = 0, estimated = true, at = null }) {
        const entry = { id: makeId('co'), at: at || Date.now(), kind, refId, detail: String(detail).slice(0, 200), amount: Math.round(amount * 100000) / 100000, estimated };
        costs.entries.push(entry);
        if (costs.entries.length > MAX_COST_ENTRIES) costs.entries = costs.entries.slice(-MAX_COST_ENTRIES);
        write(FILES.costs, costs);
        return entry;
    }
    function costEntries() { return costs.entries; }

    // ---------- Persistance globale ----------
    function flush() {
        write(FILES.config, config); write(FILES.lists, listsData); write(FILES.campaigns, campaignsData);
        write(FILES.calls, calls); write(FILES.exclusions, exclusions); write(FILES.costs, costs);
        write(FILES.activity, activity);
    }

    return {
        FILES, DEFAULT_TARIFFS, CAMPAIGN_STATUS, CONTACT_CALL_STATUS,
        logActivity, getActivity: (limit = 60) => activity.slice(0, limit),
        getConfig, publicConfig, saveConfig,
        listLists, getList, createList, updateList, deleteList, duplicateList, mergeLists,
        listContacts, findContactByPhone, findContactByEmail, addContacts, updateContact, moveContacts, deleteContacts,
        isExcluded, listExclusions, addExclusion, removeExclusion,
        listCampaigns, getCampaign, createCampaign, updateCampaign, setCampaignStatus, duplicateCampaign,
        setCampaignContact, campaignContacts,
        createCall, updateCall, appendTranscript, getCall, deleteCall, listCalls, callsForPhone, activeCalls,
        addCost, costEntries, flush,
        RECORDINGS_DIR, saveRecording, getRecordingPath, deleteRecording, deleteRecordings,
        listRecordings, recordingsStats, cleanupRecordings,
        saveDiagnosticResults, getDiagnostics
    };
}

module.exports = { createStore, DEFAULT_TARIFFS, DEFAULT_CONFIG, CAMPAIGN_STATUS, CONTACT_CALL_STATUS };
