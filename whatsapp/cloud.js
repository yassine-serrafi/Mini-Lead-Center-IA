'use strict';
// API officielle WhatsApp Cloud (Meta) : appels à l'API, signature des webhooks et lecture de ce que Meta envoie.
// Les erreurs ne transportent jamais la requête (elle contient le token).
const crypto = require('crypto');
const axios = require('axios');

const GRAPH_URL = 'https://graph.facebook.com';
const MEDIA_HOSTS = /(^|\.)(fbsbx\.com|facebook\.com|fbcdn\.net|whatsapp\.net|whatsapp\.com)$/i;
const MAX_MEDIA = 16 * 1024 * 1024;
const TEXT_LIMIT = 4096;

// Codes d'erreur de Meta, dits simplement
const MEANINGS = {
    10: 'Autorisation manquante sur le token (whatsapp_business_messaging et whatsapp_business_management).',
    100: 'Identifiant ou paramètre refusé par Meta : vérifiez le Phone Number ID et le WhatsApp Business Account ID.',
    190: 'Token d\'accès expiré ou invalide : générez un token permanent.',
    200: 'Le token n\'a pas accès à ce compte : attribuez le compte WhatsApp à l\'utilisateur système.',
    368: 'Compte restreint par Meta.',
    130403: 'Cette personne a bloqué le numéro.',
    130429: 'Débit maximal atteint : réessayez dans un instant.',
    130497: 'Envoi interdit vers ce pays.',
    131005: 'Accès refusé : vérifiez les autorisations du token.',
    131021: 'Un numéro ne peut pas s\'écrire à lui-même.',
    131026: 'Message impossible à remettre (pas de WhatsApp sur ce numéro, application trop ancienne ou conditions non acceptées).',
    131030: 'Numéro de test : ce destinataire n\'est pas dans la liste autorisée chez Meta.',
    131031: 'Compte WhatsApp restreint ou désactivé par Meta.',
    131042: 'Problème de paiement : vérifiez le moyen de paiement dans le compte Meta.',
    131047: 'Plus de 24 h depuis son dernier message : WhatsApp n\'autorise alors que les modèles approuvés.',
    131048: 'Numéro limité par Meta (signalements de spam).',
    131056: 'Trop de messages vers cette personne en peu de temps : réessayez dans un instant.',
    131062: 'Ce type de message ne peut pas être envoyé à un numéro masqué.',
    130472: 'Meta n\'a pas remis ce message (numéro dans une expérience de Meta).',
    131049: 'Meta n\'a pas remis ce message marketing (limite par personne) : réessayez plus tard.',
    131050: 'La personne a refusé les messages marketing de votre entreprise.',
    132000: 'Le nombre de variables envoyées ne correspond pas au modèle.',
    132001: 'Modèle introuvable dans cette langue, ou pas encore approuvé.',
    132005: 'Texte trop long une fois les variables remplies.',
    132007: 'Modèle refusé par les règles de Meta.',
    132012: 'Le format d\'une variable ne correspond pas au modèle.',
    132015: 'Modèle mis en pause par Meta (qualité).',
    132016: 'Modèle désactivé par Meta.',
    133005: 'Code PIN incorrect.',
    133010: 'Numéro pas encore enregistré sur l\'API : utilisez « Enregistrer le numéro ».',
    133016: 'Trop de tentatives d\'enregistrement : attendez 72 h.'
};
// Ces erreurs viennent du compte ou des identifiants : rien ne partira tant que l'équipe n'a pas agi
const ACCOUNT_CODES = new Set([10, 190, 200, 368, 131005, 131031, 131042, 133010]);

// Passager : un nouvel essai peut réussir
const RETRY_CODES = new Set([1, 2, 4, 80007, 130429, 131016, 131056, 131057, 133004]);

class CloudError extends Error {
    constructor(message, { code = 0, status = 0, network = false } = {}) {
        super(message);
        this.name = 'CloudError';
        this.code = code;
        this.httpStatus = status;
        this.network = network;
    }
}

const describe = (code, detail) => [MEANINGS[code] || 'Meta a refusé la demande.', detail ? `(Meta ${code} : ${String(detail).slice(0, 200)})` : `(code ${code})`].join(' ');

function toCloudError(error) {
    if (error instanceof CloudError) return error;
    const status = error.response?.status || 0;
    const meta = error.response?.data?.error;
    if (meta) return new CloudError(describe(meta.code, meta.error_data?.details || meta.message), { code: meta.code, status, network: status >= 500 });
    return new CloudError(status ? `Meta a répondu avec une erreur ${status}.` : `Meta injoignable (${error.code || 'réseau'}).`, { status, network: !status || status >= 500 });
}

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

// Chaque envoi de Meta est signé avec la clé secrète de l'application, sur les octets exacts reçus
function verifySignature(raw, header, appSecret) {
    if (!appSecret || !Buffer.isBuffer(raw) || !/^sha256=[a-f0-9]{64}$/i.test(String(header || ''))) return false;
    return crypto.timingSafeEqual(Buffer.from(header.slice(7), 'hex'), hmac(appSecret, raw));
}

function createCloudClient({ getConfig, http = axios, baseUrl = GRAPH_URL, timeout = 20000 }) {
    const root = String(baseUrl || GRAPH_URL).replace(/\/+$/, '');

    async function request(options) {
        try {
            const res = await http.request({ timeout, ...options, headers: { Authorization: `Bearer ${getConfig().accessToken}`, ...options.headers } });
            return res.data;
        } catch (e) {
            throw toCloudError(e);
        }
    }
    const call = (method, path, { data, params } = {}) => request({ method, url: `${root}/${getConfig().graphVersion}/${path}`, data, params });
    const messages = (data) => call('post', `${getConfig().phoneNumberId}/messages`, { data: { messaging_product: 'whatsapp', ...data } });

    // target : { to: '+33…' } ou { recipient: 'FR.123…' } quand le numéro est masqué
    async function sendText(target, body) {
        const res = await messages({ recipient_type: 'individual', ...target, type: 'text', text: { preview_url: /https?:\/\//.test(body), body } });
        return res?.messages?.[0]?.id || '';
    }

    // « Lu », avec si besoin « en train d'écrire… » (visible 25 s au plus, ou jusqu'à la réponse)
    const markRead = (messageId, { typing = false } = {}) => messages({ status: 'read', message_id: messageId, ...(typing ? { typing_indicator: { type: 'text' } } : {}) });

    // Les modèles du compte qui portent ce nom (toutes langues), lus chez Meta
    async function findTemplates(name) {
        const found = [];
        let after = '';
        for (let page = 0; page < 5; page++) {
            const params = { fields: 'name,language,status,category,components,parameter_format', name, limit: 100, ...(after ? { after } : {}) };
            const res = await call('get', `${getConfig().businessAccountId}/message_templates`, { params });
            found.push(...(res?.data || []).filter((t) => t.name === name)); // le filtre de Meta peut être approximatif
            after = res?.paging?.next ? res?.paging?.cursors?.after : '';
            if (!after) break;
        }
        return found;
    }

    // Premier message : seul un modèle approuvé peut ouvrir une conversation
    async function sendTemplate(to, { name, language, components }) {
        const res = await messages({ recipient_type: 'individual', to, type: 'template', template: { name, language: { code: language }, ...(components?.length ? { components } : {}) } });
        const contact = res?.contacts?.[0] || {};
        return { id: res?.messages?.[0]?.id || '', pacing: res?.messages?.[0]?.message_status || '', phone: digits(contact.wa_id), userId: contact.user_id || '' };
    }

    async function download(mediaId) {
        const info = await call('get', encodeURIComponent(mediaId), { params: { phone_number_id: getConfig().phoneNumberId } });
        let link;
        try { link = new URL(info.url); } catch (e) { throw new CloudError('Meta n\'a pas donné d\'adresse pour ce fichier.'); }
        const trusted = (link.protocol === 'https:' && MEDIA_HOSTS.test(link.hostname)) || link.origin === new URL(root).origin;
        if (!trusted) throw new CloudError('Adresse de fichier inattendue : rien n\'a été téléchargé.'); // le token ne part jamais ailleurs
        if (Number(info.file_size) > MAX_MEDIA) throw new CloudError('Fichier trop lourd.');
        const data = await request({ method: 'get', url: link.href, responseType: 'arraybuffer', maxContentLength: MAX_MEDIA });
        return { buffer: Buffer.from(data), mime: info.mime_type || '' };
    }

    // Vérifie sans rien envoyer : numéro, rattachement au compte, abonnement aux messages, clé secrète
    async function health() {
        const { phoneNumberId, businessAccountId, appSecret, accessToken } = getConfig();
        const phone = await call('get', phoneNumberId, { params: { fields: 'display_phone_number,verified_name,quality_rating,status,code_verification_status,platform_type' } });
        const numbers = await call('get', `${businessAccountId}/phone_numbers`, { params: { fields: 'id', limit: 100 } });
        const belongs = (numbers?.data || []).some((n) => String(n.id) === String(phoneNumberId));

        let secretOk = true;
        try {
            await call('get', phoneNumberId, { params: { fields: 'id', appsecret_proof: hmac(appSecret, accessToken).toString('hex') } });
        } catch (e) {
            if (e.network) throw e;
            secretOk = false;
        }

        let subscribed = null; // null : impossible à savoir
        try {
            const apps = (await call('get', `${businessAccountId}/subscribed_apps`))?.data || [];
            subscribed = apps.length > 0;
        } catch (e) { /* le reste du contrôle suffit */ }

        return {
            number: phone?.display_phone_number || '', name: phone?.verified_name || '', quality: phone?.quality_rating || '',
            status: phone?.status || '', belongs, secretOk, subscribed
        };
    }

    const subscribe = () => call('post', `${getConfig().businessAccountId}/subscribed_apps`);
    const register = (pin) => call('post', `${getConfig().phoneNumberId}/register`, { data: { messaging_product: 'whatsapp', pin } });

    return { sendText, markRead, download, health, subscribe, register, findTemplates, sendTemplate };
}

// --- LECTURE DES WEBHOOKS ---

const digits = (value) => String(value || '').replace(/\D/g, '');

// Contenu au même format que la liaison QR : une seule façon de lire les messages ensuite
function toContent(m) {
    switch (m.type) {
        case 'text': return { conversation: m.text?.body || '' };
        case 'image': return { imageMessage: { caption: m.image?.caption || '' } };
        case 'audio': return { audioMessage: {} };
        case 'video': return { videoMessage: { caption: m.video?.caption || '' } };
        case 'document': return { documentMessage: { caption: m.document?.caption || '', fileName: m.document?.filename || '' } };
        case 'location': return { locationMessage: { degreesLatitude: Number(m.location?.latitude), degreesLongitude: Number(m.location?.longitude), name: m.location?.name, address: m.location?.address } };
        case 'button': return { conversation: m.button?.text || '' };
        case 'interactive': return { conversation: m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '' };
        default: return null; // réactions, autocollants, contacts, types inconnus
    }
}

const mediaOf = (m) => {
    const file = m.type === 'image' ? m.image : m.type === 'audio' ? m.audio : null;
    return file?.id ? { id: file.id, mime: file.mime_type || '' } : null;
};

// Tout ce que contient un envoi de Meta, pour notre numéro uniquement
function parseWebhook(body, { phoneNumberId = '' } = {}) {
    const out = { messages: [], statuses: [], identities: [], errors: [], otherNumbers: 0 };
    if (body?.object !== 'whatsapp_business_account') return out;
    for (const entry of body.entry || []) {
        for (const change of entry.changes || []) {
            if (change.field !== 'messages') continue;
            const value = change.value || {};
            if (phoneNumberId && value.metadata?.phone_number_id && value.metadata.phone_number_id !== phoneNumberId) { out.otherNumbers++; continue; }
            const contacts = value.contacts || [];
            for (const m of value.messages || []) {
                const contact = contacts.find((c) => c.user_id && c.user_id === m.from_user_id)
                    || contacts.find((c) => c.wa_id && c.wa_id === m.from) || (contacts.length === 1 ? contacts[0] : null);
                const phone = digits(m.from || contact?.wa_id);
                const userId = m.from_user_id || contact?.user_id || '';
                if (m.type === 'system') { // la personne a changé de numéro ou d'identifiant
                    const s = m.system || {};
                    out.identities.push({
                        changed: true,
                        phone: digits(s.wa_id), userId: s.user_id || m.from_user_id || '',
                        previousPhone: s.wa_id && digits(s.wa_id) !== digits(m.from) ? digits(m.from) : '', previousUserId: s.previous_user_id || ''
                    });
                    continue;
                }
                if (m.group_id || !m.id || (!phone && !userId)) continue; // conversations privées seulement
                out.messages.push({
                    id: m.id, phone, userId, type: m.type, timestamp: Number(m.timestamp) || 0,
                    content: toContent(m), media: mediaOf(m), quotedId: m.context?.id || ''
                });
            }
            for (const s of value.statuses || []) {
                const error = s.errors?.[0];
                out.statuses.push({
                    id: s.id, status: s.status, phone: digits(s.recipient_id), userId: s.recipient_user_id || '',
                    error: error ? { code: error.code, message: describe(error.code, error.error_data?.details || error.title) } : null
                });
            }
            for (const e of value.errors || []) out.errors.push({ code: e.code, message: describe(e.code, e.error_data?.details || e.title) });
        }
    }
    return out;
}

// --- ADRESSES ---
// Même forme que la liaison QR pour un numéro ; « @bsuid » quand WhatsApp ne donne que l'identifiant masqué
const phoneJid = (phone) => (phone ? `${phone}@s.whatsapp.net` : '');
const userJid = (userId) => (userId ? `${userId}@bsuid` : '');

function toTarget(jid) {
    const [user, domain] = String(jid || '').split('@');
    if (domain === 's.whatsapp.net' && /^\d{6,15}$/.test(user)) return { to: `+${user}` };
    if (domain === 'bsuid' && user) return { recipient: user };
    throw new CloudError('Conversation héritée de l\'ancienne liaison QR (numéro masqué) : l\'API ne peut pas lui écrire tant que la personne n\'a pas réécrit.');
}

// Messages très longs (saisie à la main) : découpés aux fins de ligne ou entre deux mots
function splitText(text, limit = TEXT_LIMIT) {
    const parts = [];
    let rest = String(text);
    while (rest.length > limit) {
        let cut = rest.lastIndexOf('\n', limit);
        if (cut < limit / 2) cut = rest.lastIndexOf(' ', limit);
        if (cut < limit / 2) cut = limit;
        parts.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
    }
    if (rest) parts.push(rest);
    return parts;
}

module.exports = { createCloudClient, CloudError, ACCOUNT_CODES, RETRY_CODES, verifySignature, parseWebhook, toTarget, phoneJid, userJid, splitText, describe };
