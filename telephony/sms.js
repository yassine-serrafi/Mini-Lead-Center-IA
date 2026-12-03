'use strict';
// SMS de la ligne Twilio : envoi par l'équipe, suivi de remise, réception, modèles.
// Aucune IA : Thomas ne lit ni n'écrit aucun SMS.
// Données : data/telephony/sms.json (contenu des messages, accès réservé au serveur).
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { makeId, normalizePhone } = require('./util');
const T = require('../public/sms-text');

const MAX_MESSAGES = 5000;
const DAY = 86400000;
const DEMO_URL = /^https?:\/\/demo\.twilio\.com\//i; // réponse d'exemple posée par Twilio sur un numéro neuf

const DEFAULT_TEMPLATES = [
    { id: 'prospect-facebook', name: 'Prospect Facebook', kind: 'suivi', body: "Bonjour {prenom}, ici Mini Lead Center. Suite à votre inscription sur Facebook, il reste une étape pour terminer. Répondez à ce SMS." },
    { id: 'suivi-appel', name: 'Suivi après appel', kind: 'suivi', body: 'Bonjour {prenom}, ici Mini Lead Center. Merci pour notre échange. Notre support vous contactera par e-mail. Bonne journée.' },
    { id: 'essai-appel', name: "Essai d'appel", kind: 'suivi', body: 'Bonjour {prenom}, Mini Lead Center a essayé de vous joindre par téléphone. Nous vous rappellerons. Bonne journée.' },
    { id: 'prestataire', name: 'Lien de commande', kind: 'suivi', body: 'Bonjour {prenom}, ici Mini Lead Center. Voici le lien pour finaliser votre commande. Une question ? Répondez simplement à ce SMS.' }
];

// Codes d'erreur Twilio les plus courants, en clair
const MEANINGS = {
    20003: 'Twilio refuse les identifiants (Account SID ou Auth Token).',
    20429: 'Trop de demandes à la suite : réessayez dans un instant.',
    21211: 'Numéro de destinataire invalide.',
    21408: 'Ce pays n\'est pas autorisé : activez-le dans Twilio → Messaging → Settings → Geo permissions.',
    21606: 'Cet expéditeur ne peut pas envoyer de SMS vers ce destinataire.',
    21608: 'Compte Twilio d\'essai : seuls les numéros vérifiés sont autorisés.',
    21610: 'La personne a répondu STOP : Twilio bloque les envois.',
    21612: 'Twilio ne peut pas envoyer de cet expéditeur vers ce destinataire.',
    21614: 'Ce numéro n\'est pas un mobile (il ne peut pas recevoir de SMS).',
    21617: 'Message trop long (1600 caractères au plus).',
    30003: 'Téléphone injoignable (éteint ou hors réseau).',
    30004: 'Bloqué par le destinataire ou son opérateur.',
    30005: 'Numéro inconnu ou plus attribué.',
    30006: 'Ligne fixe ou opérateur injoignable.',
    30007: 'Filtré par l\'opérateur (message jugé indésirable).',
    30008: 'Refusé par l\'opérateur, sans précision.',
    30034: 'Numéro américain non enregistré « A2P 10DLC » : obligatoire pour écrire aux États-Unis.',
    30038: 'Code de vérification bloqué par Twilio : ses numéros ne peuvent pas en recevoir.',
    30039: 'SMS automatique bloqué par Twilio (boucle de messages).'
};
const STATUS_LABELS = {
    en_cours: 'Envoi…', incertain: 'À vérifier', accepted: 'En file', scheduled: 'En file', queued: 'En file', sending: 'Envoi…',
    sent: 'Envoyé', delivered: 'Remis', undelivered: 'Non remis', failed: 'Échec', canceled: 'Annulé', received: 'Reçu'
};
const RANK = { en_cours: 0, incertain: 0, accepted: 1, scheduled: 1, queued: 1, sending: 2, sent: 3, canceled: 4, delivered: 4, undelivered: 4, failed: 4 };

const explain = (code, fallback = '') => MEANINGS[Number(code)] || (code ? `Erreur Twilio ${code}${fallback ? ` : ${fallback}` : ''}` : fallback);
const tail = (phone) => `…${String(phone || '').slice(-4)}`;
const parisDay = (ts) => new Date(ts).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
const refuse = (error, status = 400, extra = {}) => ({ error, status, ...extra });

// Un numéro étranger sans indicatif serait lu comme un autre pays : on l'exige
function destination(raw) {
    const s = String(raw || '').replace(/[\s.\-()]/g, '');
    if (!/^(\+|00|0)/.test(s)) return null;
    return normalizePhone(s, 'FR')?.replace(/^\+330(\d{9})$/, '+33$1') || null; // « +33 (0)6… »
}

function createSms({ dataDir, store, logger = console, notify = () => { }, localMode = false, http = axios, now = () => Date.now(), apiUrl = process.env.TWILIO_API_URL || '' }) {
    const API = (apiUrl || 'https://api.twilio.com').replace(/\/+$/, '');
    const dir = path.join(dataDir, 'telephony');
    const file = path.join(dir, 'sms.json');
    let data = { messages: [], templates: null, lastSyncAt: 0 };
    try { if (fs.existsSync(file)) data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; }
    catch (e) {
        logger.error(`[SMS] Lecture sms.json : ${e.message}`);
        try { fs.copyFileSync(file, `${file}.illisible-${now()}`); } catch { /* rien à sauver */ }
    }
    let onChange = () => { };
    const inFlight = new Set();
    let cache = null;      // compte et numéro Twilio (30 s)
    let syncing = null;

    function save() {
        data.messages.sort((a, b) => a.createdAt - b.createdAt);
        if (data.messages.length > MAX_MESSAGES) data.messages = data.messages.slice(-MAX_MESSAGES);
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
            fs.renameSync(`${file}.tmp`, file);
        } catch (e) { logger.error(`[SMS] Écriture sms.json : ${e.message}`); }
    }
    const changed = () => { save(); onChange(); };

    // ---------- Réglages ----------
    const config = () => store.getConfig();
    const creds = () => config().provider.twilio;
    const configured = () => { const c = creds(); return !!(c.accountSid && c.authToken && c.phoneNumber); };
    const settings = () => ({ senderName: '', maxPerDay: 100, ...(config().sms || {}) });
    const publicBase = () => String(config().publicBaseUrl || '').replace(/\/+$/, '');
    const inboundUrl = () => (/^https:\/\//i.test(publicBase()) ? `${publicBase()}/telephony/hooks/twilio-sms/${config().webhookSecret}` : '');
    const statusUrl = () => (/^https:\/\//i.test(publicBase()) ? `${publicBase()}/telephony/hooks/twilio-sms-status/${config().webhookSecret}` : '');
    const accountPath = () => `/2010-04-01/Accounts/${encodeURIComponent(creds().accountSid)}`;

    function saveSettings({ senderName, maxPerDay } = {}) {
        const patch = {};
        if (senderName !== undefined) {
            const name = String(senderName).trim();
            if (name && !T.validSenderName(name)) return refuse('Nom d\'expéditeur : 2 à 11 lettres, chiffres ou espaces, avec au moins une lettre.');
            patch.senderName = name;
        }
        if (maxPerDay !== undefined) {
            const n = Math.round(Number(maxPerDay));
            if (!(n >= 1 && n <= 1000)) return refuse('Limite quotidienne : entre 1 et 1000.');
            patch.maxPerDay = n;
        }
        store.saveConfig({ sms: patch });
        return { ok: true, settings: settings() };
    }

    // ---------- Twilio ----------
    async function twilio(method, uri, params) {
        const c = creds();
        const options = { method, url: `${API}${uri}`, auth: { username: c.accountSid, password: c.authToken }, timeout: 20000 };
        if (params) { options.data = new URLSearchParams(params).toString(); options.headers = { 'Content-Type': 'application/x-www-form-urlencoded' }; }
        return (await http.request(options)).data;
    }
    const reason = (e) => explain(e?.response?.data?.code, e?.response?.data?.message || e.message);

    async function findNumber() {
        const r = await twilio('GET', `${accountPath()}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(creds().phoneNumber)}`);
        return (r?.incoming_phone_numbers || []).find((n) => n.phone_number === creds().phoneNumber) || null;
    }
    function receptionOf(number) {
        if (!number) return { reception: 'introuvable' };
        if (number.sms_application_sid) return { reception: 'autre', other: 'une application TwiML' };
        if (inboundUrl() && number.sms_url === inboundUrl()) return { reception: 'active' };
        if (!number.sms_url || DEMO_URL.test(number.sms_url)) return { reception: 'inactive' };
        let host = 'une autre adresse';
        try { host = new URL(number.sms_url).host; } catch { /* adresse illisible */ }
        return { reception: 'autre', other: host };
    }
    async function remoteState() {
        if (cache && now() - cache.at < 30000) return cache.value;
        const [account, balance, number] = await Promise.all([
            twilio('GET', `${accountPath()}.json`),
            twilio('GET', `${accountPath()}/Balance.json`).catch(() => null),
            findNumber()
        ]);
        const value = {
            trial: account?.type === 'Trial',
            balance: balance?.balance != null ? Number(balance.balance) : null,
            currency: balance?.currency || '',
            smsCapable: number ? !!number.capabilities?.sms : false,
            ...receptionOf(number)
        };
        cache = { at: now(), value };
        return value;
    }

    const sentToday = () => data.messages.filter((m) => m.direction === 'out' && m.sid && parisDay(m.createdAt) === parisDay(now())).length;

    async function state() {
        const s = settings();
        const base = {
            configured: configured(), number: creds().phoneNumber || '', senderName: s.senderName, maxPerDay: s.maxPerDay,
            sentToday: sentToday(), emergencyStop: !!config().engine.emergencyStop, localMode: localMode && !apiUrl,
            publicUrlOk: !!inboundUrl(), lastSyncAt: data.lastSyncAt, reception: 'inconnue'
        };
        if (!base.configured) return base;
        try { return { ...base, ...(await remoteState()) }; }
        catch (e) { return { ...base, error: reason(e) }; }
    }

    // Branche le numéro sur VuePro (à la demande de l'équipe seulement)
    async function enableReception({ replace = false } = {}) {
        if (!configured()) return refuse('Twilio n\'est pas configuré (Config. téléphonique).');
        if (!inboundUrl()) return refuse('Renseignez l\'URL publique en HTTPS (Config. téléphonique).');
        try {
            const number = await findNumber();
            if (!number) return refuse('Ce numéro n\'est pas dans votre compte Twilio.');
            if (!number.capabilities?.sms) return refuse('Ce numéro ne gère pas les SMS.');
            const current = receptionOf(number);
            if (current.reception === 'autre' && !replace) return refuse(`Les SMS de ce numéro partent aujourd'hui vers ${current.other}. Confirmez pour les diriger vers VuePro.`, 409, { needsConfirm: true });
            await twilio('POST', `${accountPath()}/IncomingPhoneNumbers/${encodeURIComponent(number.sid)}.json`,
                { SmsUrl: inboundUrl(), SmsMethod: 'POST', ...(number.sms_application_sid ? { SmsApplicationSid: '' } : {}) });
            cache = null;
            store.logActivity('config', 'Réception des SMS activée sur le numéro Twilio.');
            return { ok: true };
        } catch (e) { return refuse(reason(e), 502); }
    }

    // ---------- Lecture ----------
    const contactName = (phone) => store.findContactByPhone(phone)?.name || '';
    const nameOf = (phone) => contactName(phone) || data.messages.findLast((m) => m.phone === phone && m.name)?.name || '';
    const hasInbound = (phone) => data.messages.some((m) => m.direction === 'in' && m.phone === phone);
    const view = (m) => ({
        ...m, name: m.name || nameOf(m.phone), statusLabel: STATUS_LABELS[m.status] || m.status,
        errorText: m.errorText || (m.errorCode ? explain(m.errorCode) : '')
    });

    function threads() {
        const map = new Map();
        for (const m of data.messages) {
            const t = map.get(m.phone) || { phone: m.phone, name: '', count: 0, received: 0, unread: 0 };
            t.count++;
            if (m.direction === 'in') { t.received++; if (!m.readAt) t.unread++; }
            if (m.name) t.name = m.name;
            t.last = m.body.slice(0, 120); t.lastAt = m.createdAt; t.lastDirection = m.direction;
            map.set(m.phone, t);
        }
        return [...map.values()]
            .map((t) => ({ ...t, name: t.name || contactName(t.phone), excluded: store.isExcluded(t.phone) }))
            .sort((a, b) => b.lastAt - a.lastAt);
    }
    const thread = (phone) => ({
        phone, name: nameOf(phone),
        excluded: store.isExcluded(phone), canReply: /^\+\d{7,15}$/.test(phone),
        messages: data.messages.filter((m) => m.phone === phone).slice(-300).map(view)
    });
    const sent = (limit = 200) => data.messages.filter((m) => m.direction === 'out').slice(-limit).reverse().map(view);
    const unread = () => data.messages.filter((m) => m.direction === 'in' && !m.readAt).length;
    function markRead(phone) {
        let n = 0;
        for (const m of data.messages) if (m.phone === phone && m.direction === 'in' && !m.readAt) { m.readAt = now(); n++; }
        if (n) changed();
        return { ok: true, read: n };
    }

    // ---------- Envoi ----------
    async function send({ to, body, sender = 'number', kind = 'suivi', consent = false, confirmDuplicate = false, name = '' } = {}) {
        if (!configured()) return refuse('Twilio n\'est pas configuré (Config. téléphonique).');
        if (config().engine.emergencyStop) return refuse('Arrêt d\'urgence actif : aucun envoi.', 403);
        if (localMode && !apiUrl) return refuse('Mode local : aucun envoi réel.', 403);
        const phone = destination(to);
        if (!phone) return refuse('Numéro invalide. Écrivez-le avec l\'indicatif, par exemple +33 6 12 34 56 78.');
        if (phone === creds().phoneNumber) return refuse('C\'est le numéro de votre propre ligne.');
        const text = String(body || '').replace(/\r\n/g, '\n').trim();
        if (!text) return refuse('Écrivez le message.');
        if (text.length > T.MAX_LENGTH) return refuse(`Message trop long : ${T.MAX_LENGTH} caractères au plus.`);
        const left = T.leftoverVariable(text);
        if (left) return refuse(`Il reste « ${left} » à remplacer dans le message.`);
        if (store.isExcluded(phone)) return refuse('Ce numéro est sur la liste « ne plus contacter ».', 403);
        // Répondre à quelqu'un qui a écrit ne demande pas de case à cocher
        if (!hasInbound(phone) && consent !== true) return refuse('Cochez la case : la personne a accepté de recevoir ce SMS.');

        const country = T.countryOfNumber(phone);
        let from = creds().phoneNumber;
        if (sender === 'name') {
            from = settings().senderName;
            if (!T.validSenderName(from)) return refuse('Enregistrez d\'abord un nom d\'expéditeur.');
            if (country === 'US') return refuse('Le nom d\'expéditeur n\'existe pas aux États-Unis et au Canada : choisissez votre numéro.');
        }
        const type = kind === 'commercial' ? 'commercial' : 'suivi';
        if (type === 'commercial' && country === 'FR') {
            const when = T.marketingBlocked(now());
            if (when) return refuse(`En France, un SMS commercial est interdit ${when}.`, 403);
            if (!T.hasLink(text)) return refuse('Un SMS commercial doit contenir un lien de désinscription (https://…).');
        }
        if (sentToday() >= settings().maxPerDay) return refuse(`Limite de ${settings().maxPerDay} SMS par jour atteinte.`, 429);

        const key = `${phone}|${text}`;
        if (inFlight.has(key)) return refuse('Cet envoi est déjà en cours.', 429);
        const same = data.messages.some((m) => m.direction === 'out' && m.phone === phone && m.body === text && !['failed', 'undelivered'].includes(m.status) && now() - m.createdAt < DAY);
        if (same && !confirmDuplicate) return refuse('Ce même message a déjà été envoyé à ce numéro il y a moins de 24 h.', 409, { duplicate: true });

        inFlight.add(key);
        const message = {
            id: makeId('sm'), sid: '', direction: 'out', phone, from, to: phone, body: text, kind: type, sender: sender === 'name' ? 'name' : 'number',
            name: String(name || '').trim().slice(0, 80), status: 'en_cours', errorCode: 0, segments: T.measure(text).segments,
            price: null, createdAt: now(), updatedAt: now()
        };
        data.messages.push(message);
        save(); // écrit avant l'appel : un arrêt au mauvais moment laisse une trace
        try {
            const r = await twilio('POST', `${accountPath()}/Messages.json`,
                { To: phone, From: from, Body: text, ...(statusUrl() ? { StatusCallback: statusUrl() } : {}) });
            message.sid = r.sid;
            message.segments = Number(r.num_segments) || message.segments;
            applyStatus(message, r.status || 'queued', r.error_code);
            cache = null;
            store.addCost({ kind: 'sms', refId: message.id, detail: `SMS (${message.segments} segment(s))`, amount: message.segments * (config().tariffs.smsPerSegment || 0), estimated: true });
            logger.info(`[SMS] Envoyé vers ${tail(phone)} (${message.segments} segment(s)).`);
            changed();
            return { ok: true, message: view(message) };
        } catch (e) {
            const refused = !!e?.response;
            message.status = refused ? 'failed' : 'incertain';
            message.errorCode = Number(e?.response?.data?.code) || 0;
            message.errorText = refused ? reason(e) : 'Twilio n\'a pas répondu : cliquez sur « Synchroniser » avant de renvoyer.';
            message.updatedAt = now();
            logger.warn(`[SMS] Envoi vers ${tail(phone)} : ${message.errorText}`);
            changed();
            return refuse(message.errorText, refused ? 400 : 502);
        } finally { inFlight.delete(key); }
    }

    // ---------- Suivi et réception ----------
    function applyStatus(message, status, errorCode) {
        if (RANK[status] === undefined || RANK[message.status] === 4 || RANK[status] < RANK[message.status]) return false;
        message.status = status;
        if (Number(errorCode)) { message.errorCode = Number(errorCode); message.errorText = explain(errorCode); }
        else if (status !== 'incertain') message.errorText = '';
        message.updatedAt = now();
        return true;
    }

    function statusUpdate(params = {}) {
        const sid = params.MessageSid || params.SmsSid;
        const message = sid && data.messages.find((m) => m.sid === sid);
        if (!message) return false;
        if (!applyStatus(message, params.MessageStatus || params.SmsStatus, params.ErrorCode)) return false;
        changed();
        return true;
    }

    // STOP : plus aucun envoi (ni appel). START ne lève que ce qu'un STOP avait posé.
    function applyKeyword(message) {
        const word = T.keyword(message.body);
        if (word === 'stop') store.addExclusion(message.phone, 'A répondu STOP par SMS', 'sms-stop');
        if (word === 'start' && store.listExclusions().some((x) => x.phone === message.phone && x.source === 'sms-stop')) store.removeExclusion(message.phone);
        return word;
    }
    function alert(message, word) {
        if (config().notifications.sms_inbound === false) return;
        // Le texte du SMS reste dans VuePro : il peut contenir un code ou une donnée personnelle
        notify('sms_inbound', { phone: message.phone, name: contactName(message.phone), stop: word === 'stop' });
    }

    function receive(params = {}) {
        const sid = params.MessageSid || params.SmsSid;
        const phone = String(params.From || '');
        if (!sid || !phone || phone.startsWith('whatsapp:') || data.messages.some((m) => m.sid === sid)) return null;
        const message = {
            id: makeId('sm'), sid, direction: 'in', phone, from: phone, to: String(params.To || ''),
            body: String(params.Body || '').slice(0, T.MAX_LENGTH), media: Number(params.NumMedia || 0),
            status: 'received', segments: Number(params.NumSegments || 1), createdAt: now(), updatedAt: now(), readAt: 0
        };
        data.messages.push(message);
        const word = applyKeyword(message);
        changed();
        logger.info(`[SMS] Reçu de ${tail(phone)}.`);
        alert(message, word);
        return message;
    }

    // Relit le journal de Twilio : SMS reçus avant l'activation ou pendant une coupure, statuts et prix
    async function sync({ force = false } = {}) {
        if (!configured()) return refuse('Twilio n\'est pas configuré (Config. téléphonique).');
        if (syncing) return syncing;
        if (!force && now() - data.lastSyncAt < 60000) return { ok: true, added: 0, skipped: true };
        syncing = (async () => {
            const number = creds().phoneNumber;
            const senderName = settings().senderName;
            const fresh = [];
            let added = 0, uri = `${accountPath()}/Messages.json?PageSize=100`;
            try {
                for (let page = 0; uri && page < 5; page++) {
                    const r = await twilio('GET', uri);
                    for (const m of r.messages || []) {
                        if (String(m.from).startsWith('whatsapp:') || String(m.to).startsWith('whatsapp:')) continue;
                        const at = Date.parse(m.date_sent || m.date_created) || now();
                        const price = m.price != null && m.price !== '' ? Math.abs(Number(m.price)) : null;
                        let known = data.messages.find((x) => x.sid === m.sid);
                        if (m.direction === 'inbound') {
                            if (known && Number(m.error_code) && !known.errorCode) { known.errorCode = Number(m.error_code); known.errorText = explain(m.error_code); }
                            if (known || m.to !== number) continue;
                            const message = {
                                id: makeId('sm'), sid: m.sid, direction: 'in', phone: m.from, from: m.from, to: m.to,
                                body: String(m.body || '').slice(0, T.MAX_LENGTH), media: Number(m.num_media || 0), status: 'received',
                                segments: Number(m.num_segments || 1), price, priceUnit: m.price_unit || '', createdAt: at, updatedAt: now(),
                                errorCode: Number(m.error_code) || 0, errorText: Number(m.error_code) ? explain(m.error_code) : '',
                                readAt: now() - at > 2 * DAY ? at : 0
                            };
                            data.messages.push(message); fresh.push(message); added++;
                            continue;
                        }
                        // Envoi sans réponse de Twilio : on le retrouve par destinataire et texte
                        if (!known) {
                            known = data.messages.find((x) => !x.sid && ['incertain', 'en_cours'].includes(x.status) && x.phone === m.to && x.body === m.body && Math.abs(x.createdAt - at) < 10 * 60000);
                            if (known) known.sid = m.sid;
                        }
                        if (!known) {
                            if (m.from !== number && !(senderName && m.from === senderName)) continue;
                            known = {
                                id: makeId('sm'), sid: m.sid, direction: 'out', phone: m.to, from: m.from, to: m.to,
                                body: String(m.body || '').slice(0, T.MAX_LENGTH), kind: 'suivi', sender: m.from === number ? 'number' : 'name',
                                name: '', status: 'queued', errorCode: 0, segments: Number(m.num_segments || 1), price: null, createdAt: at, updatedAt: now()
                            };
                            data.messages.push(known); added++;
                        }
                        applyStatus(known, m.status, m.error_code);
                        if (price !== null) { known.price = price; known.priceUnit = m.price_unit || ''; }
                        known.segments = Number(m.num_segments) || known.segments;
                    }
                    uri = typeof r.next_page_uri === 'string' && r.next_page_uri.startsWith('/') ? r.next_page_uri : '';
                }
                // Dans l'ordre d'arrivée : un START après un STOP doit l'emporter
                for (const message of fresh.sort((a, b) => a.createdAt - b.createdAt)) {
                    const word = applyKeyword(message);
                    if (now() - message.createdAt < 3600000) alert(message, word);
                }
                data.lastSyncAt = now();
                changed();
                return { ok: true, added };
            } catch (e) {
                save();
                return refuse(reason(e), 502);
            } finally { syncing = null; }
        })();
        return syncing;
    }

    // ---------- Modèles ----------
    const templates = () => data.templates || DEFAULT_TEMPLATES;
    function saveTemplate({ id, name, body, kind } = {}) {
        const label = String(name || '').trim().slice(0, 40);
        const text = String(body || '').replace(/\r\n/g, '\n').trim();
        if (!label || !text) return refuse('Donnez un nom et un texte au modèle.');
        if (text.length > T.MAX_LENGTH) return refuse(`Modèle trop long : ${T.MAX_LENGTH} caractères au plus.`);
        const list = templates().map((t) => ({ ...t }));
        let item = id && list.find((t) => t.id === id);
        if (!item) {
            if (list.length >= 50) return refuse('50 modèles au plus.');
            item = { id: makeId('tp') };
            list.push(item);
        }
        Object.assign(item, { name: label, body: text, kind: kind === 'commercial' ? 'commercial' : 'suivi' });
        data.templates = list;
        changed();
        return { ok: true, template: item };
    }
    function deleteTemplate(id) {
        const list = templates();
        if (!list.some((t) => t.id === id)) return refuse('Modèle introuvable.', 404);
        data.templates = list.filter((t) => t.id !== id);
        changed();
        return { ok: true };
    }

    // ---------- Routes (espace équipe, session obligatoire) ----------
    function register(app) {
        const run = (handler) => async (req, res) => {
            try {
                const result = await handler(req);
                if (result?.error && result.status) return res.status(result.status).json(result);
                res.json(result);
            } catch (e) {
                logger.error(`[SMS] API ${req.path} : ${e.message}`);
                res.status(500).json({ error: 'Erreur interne' });
            }
        };
        const base = '/api/telephony/sms';
        app.get(`${base}/state`, run(() => state()));
        app.get(`${base}/threads`, run(() => ({ items: threads() })));
        app.get(`${base}/thread`, run((req) => thread(String(req.query.phone || ''))));
        app.get(`${base}/sent`, run(() => ({ items: sent() })));
        app.get(`${base}/unread`, run(() => ({ unread: unread() })));
        app.post(`${base}/read`, run((req) => markRead(String(req.body?.phone || ''))));
        app.post(`${base}/send`, run((req) => send(req.body || {})));
        app.post(`${base}/sync`, run((req) => sync({ force: !!req.body?.force })));
        app.post(`${base}/reception`, run((req) => enableReception({ replace: !!req.body?.replace })));
        app.post(`${base}/settings`, run((req) => saveSettings(req.body || {})));
        app.get(`${base}/templates`, run(() => ({ items: templates() })));
        app.post(`${base}/templates`, run((req) => saveTemplate(req.body || {})));
        app.delete(`${base}/templates/:id`, run((req) => deleteTemplate(req.params.id)));
    }

    return {
        state, send, receive, statusUpdate, sync, enableReception, saveSettings,
        threads, thread, sent, unread, markRead, templates, saveTemplate, deleteTemplate,
        register, setOnChange: (fn) => { onChange = fn; }
    };
}

module.exports = { createSms, destination, DEFAULT_TEMPLATES, STATUS_LABELS };
