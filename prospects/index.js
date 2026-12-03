// Prospects Google Sheets : synchronisation, notifications Telegram et configuration.
// Totalement indépendant de Thomas (aucun import de brain/ ni leadcenter/), aucune IA, aucun message aux prospects.
const fs = require('fs');
const path = require('path');
const { createProspectStore } = require('./store');
const { createSheetsClient, parseCredentials, parseSpreadsheetUrl, friendlyError } = require('./google');
const { headerList, suggestMapping, readRow, clean, normalizePhone, FIELDS, STATUSES, PROFILES } = require('./normalize');
const { formatNotification, formatDigest } = require('./commands');

const BACKOFF_MIN = [1, 5, 15, 60, 180]; // puis toutes les 6 h
const MAX_ATTEMPTS = 12;
const DIGEST_LIMIT = 20; // au-delà (grosse arrivée d'un coup) : un seul message récapitulatif
const INTERVALS = [1, 2, 5, 10, 15, 30, 60];
const IDENTITY = ['name', 'firstName', 'lastName', 'phone', 'email', 'externalId'];

function createProspects({ dataDir, writeJSON, logger = console, http, localMode = false, telegram, onChange = () => {}, now = Date.now, wait = ms => new Promise(r => setTimeout(r, ms)) }) {
    const files = {
        data: path.join(dataDir, 'prospects.json'),
        config: path.join(dataDir, 'prospects_config.json'),
        log: path.join(dataDir, 'prospects_log.json'),
        key: path.join(dataDir, 'google_credentials.json')
    };
    let configBroken = '';
    function readJSON(file, fallback) {
        if (!fs.existsSync(file)) return fallback;
        try { return JSON.parse(fs.readFileSync(file, 'utf-8')); }
        catch (e) { logger.error(`[PROSPECTS] Lecture impossible de ${file} : ${e.message}`); if (file === files.config) configBroken = `Configuration illisible : ${file}`; return fallback; }
    }

    const config = { syncEnabled: true, intervalMinutes: 2, notificationsEnabled: true, sources: [], ...readJSON(files.config, {}) };
    let credentials = readJSON(files.key, null);
    let history = readJSON(files.log, []);
    const store = createProspectStore({ file: files.data, writeJSON, logger, now });
    const sheets = createSheetsClient({ http, now });
    let running = null;
    let sending = null;
    let lastRunAt = 0;
    let timers = [];

    const saveConfig = () => { if (!configBroken) writeJSON(files.config, config); };
    const broken = () => store.broken() || configBroken;
    const changed = () => { try { onChange(); } catch (e) { logger.error(`[PROSPECTS] ${e.message}`); } };
    const toFriendly = (e) => (e && (e.response || e.request || e.isAxiosError || e.code)) ? new Error(friendlyError(e, credentials?.client_email)) : e;
    const needKey = () => { if (!credentials) throw new Error('Importez d\'abord la clé du compte de service Google.'); };

    // ---------- Synchronisation ----------
    async function syncSource(src) {
        const rows = await sheets.values(credentials, src.spreadsheetId, src.tab);
        const headerIndex = (src.headerRow || 1) - 1;
        const headers = headerList(rows[headerIndex] || []);
        // Une colonne d'identité renommée fausserait le repérage des doublons : on s'arrête et on le dit
        const missing = IDENTITY.map(f => src.mapping[f]).filter(h => h && !headers.includes(h));
        if (missing.length) throw new Error(`Colonne introuvable : « ${missing.join(' », « ')} ». Ouvrez « Modifier » pour refaire la correspondance.`);

        const counts = { rows: 0, created: 0, updated: 0, skipped: 0 };
        rows.slice(headerIndex + 1).forEach((row, i) => {
            const parsed = readRow(headers, row, { mapping: src.mapping, defaults: src.defaults, timeZone: src.timeZone });
            if (parsed.empty) { if (row.some(c => clean(c))) counts.skipped++; return; }
            counts.rows++;
            const r = store.applyRow({
                sourceId: src.id, sourceName: src.name, tab: src.tab, rowNumber: headerIndex + 2 + i, version: src.version, parsed,
                initial: !src.initialDone, notify: !!src.initialDone && config.notificationsEnabled
            });
            if (r.type === 'created') counts.created++;
            else if (r.type === 'updated') counts.updated++;
        });
        store.commit();
        src.initialDone = true; // les prochaines lignes nouvelles déclencheront une notification
        return counts;
    }

    async function runSync(trigger, sourceId) {
        const startedAt = now();
        if (broken()) return { ok: false, error: broken(), results: [], created: 0, updated: 0 };
        if (!credentials) return { ok: false, error: 'Aucune clé Google importée.', results: [], created: 0, updated: 0 };
        const results = [];
        for (const src of config.sources.filter(s => s.enabled && (!sourceId || s.id === sourceId))) {
            try {
                const counts = await syncSource(src);
                Object.assign(src, { lastSyncAt: now(), lastOkAt: now(), lastError: '', lastCounts: counts });
                results.push({ id: src.id, name: src.name, ...counts });
            } catch (e) {
                const message = toFriendly(e).message;
                const repeated = src.lastError === message;
                Object.assign(src, { lastSyncAt: now(), lastError: message });
                results.push({ id: src.id, name: src.name, error: message, repeated });
                if (!repeated) logger.warn(`[PROSPECTS] ${src.name} : ${message}`);
            }
        }
        saveConfig();
        lastRunAt = now();
        const created = results.reduce((n, r) => n + (r.created || 0), 0);
        const updated = results.reduce((n, r) => n + (r.updated || 0), 0);
        const errors = results.filter(r => r.error);
        // L'historique ne garde que ce qui compte : les passages automatiques sans nouveauté n'y entrent pas
        if (trigger !== 'auto' || created || updated || errors.some(r => !r.repeated)) {
            history.unshift({ at: startedAt, trigger, created, updated, results: results.map(({ repeated, ...r }) => r), durationMs: now() - startedAt });
            history = history.slice(0, 100);
            writeJSON(files.log, history);
        }
        if (created) logger.info(`📇 [PROSPECTS] ${created} nouveau(x) prospect(s) (${trigger}).`);
        changed();
        processNotifications();
        return { ok: !errors.length, created, updated, results, error: errors[0]?.error || '' };
    }

    // Une seule synchronisation à la fois : une demande pendant un passage en reçoit le résultat
    function sync(trigger = 'auto', { sourceId = null } = {}) {
        if (!running) running = runSync(trigger, sourceId).finally(() => { running = null; });
        return running;
    }

    // ---------- Notifications ----------
    async function sendDue() {
        if (!config.notificationsEnabled || broken()) return;
        if (!localMode && !telegram.isReady()) return; // elles attendent, sans consommer d'essai
        const due = store.list().filter(p => p.notif?.state === 'en_attente' && (p.notif.nextAt || 0) <= now()).sort((a, b) => a.num - b.num);
        const batches = due.length > DIGEST_LIMIT ? [due] : due.map(p => [p]);
        for (const batch of batches) {
            if (!config.notificationsEnabled) break;
            batch.forEach(p => store.setNotif(p.id, { state: 'envoi' }));
            store.commit(); // marqué avant l'envoi : un redémarrage ne provoque pas de doublon
            let r;
            if (localMode) r = { ok: true, simulated: true };
            else {
                const message = batch.length > 1 ? formatDigest(batch) : formatNotification(batch[0]);
                try { r = await telegram.send(message.text, message.keyboard); }
                catch (e) { r = { ok: false, error: e.message }; }
            }
            for (const p of batch) {
                if (r.ok) store.setNotif(p.id, { state: r.simulated ? 'simule' : 'envoye', sentAt: now(), error: '' });
                else {
                    const attempts = (p.notif.attempts || 0) + 1;
                    const delay = r.retryAfter ? r.retryAfter * 1000 : (BACKOFF_MIN[attempts - 1] || 360) * 60000;
                    store.setNotif(p.id, { state: attempts >= MAX_ATTEMPTS ? 'echec' : 'en_attente', attempts, nextAt: now() + delay, error: r.error || 'Envoi refusé' });
                }
            }
            store.commit();
            changed();
            if (!r.ok) break; // Telegram en difficulté : reprise au prochain passage
            if (batches.length > 1 && !localMode) await wait(1100); // limite d'envoi de Telegram
        }
    }
    function processNotifications() {
        if (!sending) sending = sendDue().catch(e => logger.error(`[PROSPECTS] Notifications : ${e.message}`)).finally(() => { sending = null; });
        return sending;
    }

    function resend(ref) {
        const p = store.get(ref);
        if (!p) return { error: 'Prospect introuvable.' };
        if (!config.notificationsEnabled) return { error: 'Les notifications sont désactivées.' };
        store.setNotif(p.id, { state: 'en_attente', attempts: 0, nextAt: 0, error: '' });
        store.commit();
        processNotifications();
        changed();
        return { prospect: p };
    }

    // ---------- Configuration ----------
    function setSettings({ syncEnabled, intervalMinutes, notificationsEnabled } = {}) {
        if (typeof syncEnabled === 'boolean') config.syncEnabled = syncEnabled;
        if (INTERVALS.includes(Number(intervalMinutes))) config.intervalMinutes = Number(intervalMinutes);
        if (typeof notificationsEnabled === 'boolean') {
            config.notificationsEnabled = notificationsEnabled;
            if (!notificationsEnabled) { // rien ne partira en différé à la réactivation
                store.list().filter(p => p.notif?.state === 'en_attente').forEach(p => store.setNotif(p.id, { state: 'sans', reason: 'notifications désactivées' }));
                store.commit();
            }
        }
        saveConfig();
        changed();
    }

    function setKey(input) {
        const parsed = parseCredentials(input);
        writeJSON(files.key, parsed);
        credentials = parsed;
        sheets.forget();
        config.sources.forEach(s => { s.lastError = ''; });
        saveConfig();
        changed();
        return { email: parsed.client_email };
    }
    function removeKey() {
        if (fs.existsSync(files.key)) fs.unlinkSync(files.key);
        credentials = null;
        sheets.forget();
        changed();
    }

    // Lit une feuille avant de la connecter : onglets, en-têtes, correspondance proposée, aperçu
    async function inspect({ url, tab, headerRow = 1 } = {}) {
        needKey();
        const { spreadsheetId, gid } = parseSpreadsheetUrl(url);
        try {
            const d = await sheets.describe(credentials, spreadsheetId);
            const titles = d.tabs.map(t => t.title);
            const chosen = tab && titles.includes(tab) ? tab : (d.tabs.find(t => t.gid === gid)?.title || titles[0]);
            if (!chosen) throw new Error('Cette feuille ne contient aucun onglet.');
            const rows = await sheets.values(credentials, spreadsheetId, chosen);
            const h = Math.max(1, Math.min(20, Number(headerRow) || 1));
            const headers = headerList(rows[h - 1] || []);
            return {
                spreadsheetId, title: d.title, timeZone: d.timeZone, tabs: titles, tab: chosen, headerRow: h, headers,
                mapping: suggestMapping(headers), rowCount: Math.max(0, rows.length - h),
                sample: rows.slice(h, h + 3).map(r => headers.map((_, i) => clean(r[i], 60)))
            };
        } catch (e) { throw toFriendly(e); }
    }

    function checkMapping(mapping, headers) {
        const known = new Set(FIELDS.map(([f]) => f));
        const out = Object.fromEntries(Object.entries(mapping || {}).filter(([f, h]) => known.has(f) && headers.includes(h)));
        if (!IDENTITY.some(f => out[f])) throw new Error('Indiquez au moins la colonne du nom, du téléphone ou de l\'e-mail.');
        return out;
    }
    const cleanDefaults = (d = {}) => ({
        profile: ['client', 'prestataire'].includes(d.profile) ? d.profile : '',
        source: clean(d.source, 80), campaign: clean(d.campaign, 80)
    });

    async function addSource({ url, tab, headerRow, mapping, defaults, name } = {}) {
        if (broken()) throw new Error(broken());
        const info = await inspect({ url, tab, headerRow });
        if (tab && info.tab !== tab) throw new Error(`Onglet « ${tab} » introuvable.`);
        if (config.sources.some(s => s.spreadsheetId === info.spreadsheetId && s.tab === info.tab)) throw new Error('Cet onglet de cette feuille est déjà connecté.');
        const source = {
            id: `s${now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`,
            name: clean(name, 80) || `${info.title} · ${info.tab}`, spreadsheetId: info.spreadsheetId,
            url: `https://docs.google.com/spreadsheets/d/${info.spreadsheetId}/edit`, title: info.title, tab: info.tab,
            headerRow: info.headerRow, timeZone: info.timeZone, mapping: checkMapping(mapping || info.mapping, info.headers),
            defaults: cleanDefaults(defaults), enabled: true, version: 1, initialDone: false, createdAt: now(), lastSyncAt: 0, lastOkAt: 0, lastError: ''
        };
        config.sources.push(source);
        saveConfig();
        if (running) await running;
        const result = await sync('vuepro', { sourceId: source.id });
        return { source, result };
    }

    async function updateSource(id, patch = {}) {
        const src = config.sources.find(s => s.id === id);
        if (!src) throw new Error('Feuille introuvable.');
        const next = { ...src };
        if (patch.name !== undefined) next.name = clean(patch.name, 80) || src.name;
        if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
        if (patch.defaults) next.defaults = cleanDefaults(patch.defaults);
        if (patch.mapping || patch.tab || patch.headerRow) {
            const info = await inspect({ url: src.url, tab: patch.tab || src.tab, headerRow: patch.headerRow || src.headerRow });
            if (patch.tab && info.tab !== patch.tab) throw new Error(`Onglet « ${patch.tab} » introuvable.`);
            if (info.tab !== src.tab) next.initialDone = false; // autre onglet : son contenu actuel est de l'historique
            Object.assign(next, { tab: info.tab, headerRow: info.headerRow, timeZone: info.timeZone, mapping: checkMapping(patch.mapping || src.mapping, info.headers) });
        }
        if (JSON.stringify([next.mapping, next.defaults, next.headerRow, next.tab]) !== JSON.stringify([src.mapping, src.defaults, src.headerRow, src.tab])) {
            next.version = (src.version || 1) + 1; // les lignes déjà connues sont relues avec la nouvelle correspondance
            next.lastError = '';
        }
        if (running) await running;
        Object.assign(src, next);
        saveConfig();
        changed();
        return src;
    }

    function removeSource(id) {
        const before = config.sources.length;
        config.sources = config.sources.filter(s => s.id !== id);
        if (config.sources.length === before) return false;
        saveConfig();
        changed();
        return true; // les prospects déjà reçus sont conservés
    }

    // ---------- Lecture ----------
    function status() {
        const active = config.sources.filter(s => s.enabled);
        const failing = active.find(s => s.lastError);
        const all = store.list();
        return {
            hasKey: !!credentials,
            sources: config.sources.length,
            activeSources: active.length,
            lastSyncAt: Math.max(0, ...config.sources.map(s => s.lastSyncAt || 0)) || null,
            lastOkAt: Math.max(0, ...config.sources.map(s => s.lastOkAt || 0)) || null,
            error: broken() || (failing ? `${failing.name} : ${failing.lastError}` : ''),
            syncing: !!running,
            syncEnabled: config.syncEnabled,
            intervalMinutes: config.intervalMinutes,
            notificationsEnabled: config.notificationsEnabled,
            pendingNotifications: all.filter(p => p.notif?.state === 'en_attente').length,
            failedNotifications: all.filter(p => ['echec', 'incertain'].includes(p.notif?.state)).length,
            telegramReady: !!telegram.isReady(),
            localMode
        };
    }

    function overview() {
        return {
            status: status(),
            google: credentials ? { email: credentials.client_email, project: credentials.project_id } : null,
            sources: config.sources,
            stats: store.stats(),
            log: history.slice(0, 30),
            labels: { statuses: STATUSES, profiles: PROFILES, fields: FIELDS, intervals: INTERVALS }
        };
    }
    // Sans l'historique ni les colonnes libres : la liste reste légère
    const list = () => store.list().map(({ keys, history: _h, extra, notes, notif, ...p }) => ({ ...p, notes: notes.length, notif: notif?.state }));
    const item = (ref) => { const p = store.get(ref); if (!p) return null; const { keys, ...rest } = p; return rest; };

    function setStatus(ref, value, by) { const r = store.setStatus(ref, value, by); if (r.prospect) changed(); return r; }
    function addNote(ref, text, by) { const r = store.addNote(ref, text, by); if (r.prospect) changed(); return r; }

    // ---------- Planification ----------
    function tick() {
        const due = config.syncEnabled && credentials && config.sources.some(s => s.enabled) && now() - lastRunAt >= config.intervalMinutes * 60000 - 1000;
        if (due) sync('auto').catch(e => logger.error(`[PROSPECTS] ${e.message}`));
        processNotifications();
    }
    function start() {
        // Au démarrage, un premier passage rattrape ce qui est arrivé pendant l'arrêt
        timers = [setTimeout(tick, 5000), setInterval(tick, 15000)];
        timers.forEach(t => t.unref?.());
    }
    const stop = () => { timers.forEach(t => clearTimeout(t)); timers = []; };

    function findByPhone(phone) {
        const key = normalizePhone(phone).replace(/^\+/, '');
        if (!key) return null;
        return store.list().find(p => normalizePhone(p.phone).replace(/^\+/, '') === key) || null;
    }

    return {
        sync, processNotifications, resend, setSettings, setKey, removeKey, inspect, addSource, updateSource, removeSource,
        overview, status, list, item, findByPhone, setStatus, addNote, start, stop, tick,
        stats: () => store.stats(), filter: (name, query) => store.filter(name, query), get: (ref) => store.get(ref)
    };
}

module.exports = { createProspects, DIGEST_LIMIT, INTERVALS };
