'use strict';
// Lecture d'un message WhatsApp brut : enveloppes (éphémère, document légendé…), contenu, date,
// et identité du contact (vrai numéro ou identifiant masqué « @lid »).

const WRAPPERS = ['deviceSentMessage', 'ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2',
    'viewOnceMessageV2Extension', 'documentWithCaptionMessage', 'editedMessage'];
const OLD_AFTER_MS = 2 * 60000;      // en deçà, un message est « du moment » : on garde l'heure d'arrivée
const STALE_AFTER_MS = 12 * 3600000; // au-delà, Thomas ne répond plus tout seul (même limite que brain/turns)
const VOICE_UNHEARD = '[MESSAGE VOCAL NON ÉCOUTÉ]';

function unwrap(message) {
    let content = message || null;
    for (let i = 0; i < 6 && content; i++) {
        const wrapper = WRAPPERS.find(k => content[k]?.message);
        if (!wrapper) break;
        content = content[wrapper].message;
    }
    return content;
}

function locationText(loc) {
    const lat = typeof loc.degreesLatitude === 'number' ? loc.degreesLatitude.toFixed(5) : '?';
    const lng = typeof loc.degreesLongitude === 'number' ? loc.degreesLongitude.toFixed(5) : '?';
    const place = [loc.name, loc.address].filter(Boolean).join(', ');
    return place
        ? `[📍 LOCALISATION PARTAGÉE — ${place} (GPS: ${lat}, ${lng})]`
        : `[📍 LOCALISATION GPS PARTAGÉE (GPS: ${lat}, ${lng}) — aucune adresse texte associée]`;
}

// Ce que contient le message. Le texte d'un vocal est ajouté ensuite (transcrit ou non).
// Documents et vidéos : Thomas ne les ouvre pas, mais il doit savoir qu'ils ont été envoyés.
function readContent(message) {
    const m = unwrap(message) || {};
    let text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || '';
    const doc = m.documentMessage;
    if (doc) text = [doc.caption, `[DOCUMENT ENVOYÉ${doc.fileName ? ` « ${doc.fileName} »` : ''}, non ouvert par Thomas]`].filter(Boolean).join('\n');
    const video = m.videoMessage || m.ptvMessage;
    if (video) text = [video.caption, '[VIDÉO ENVOYÉE, non visionnée par Thomas]'].filter(Boolean).join('\n');
    const loc = m.locationMessage || m.liveLocationMessage;
    if (loc) text = [text, locationText(loc)].filter(Boolean).join('\n');

    const context = m.extendedTextMessage?.contextInfo || m.imageMessage?.contextInfo || m.audioMessage?.contextInfo
        || m.videoMessage?.contextInfo || m.documentMessage?.contextInfo || null;
    const quoted = unwrap(context?.quotedMessage);
    return {
        text,
        image: !!m.imageMessage,
        audio: !!m.audioMessage,
        quotedId: context?.stanzaId || null,
        quotedText: quoted?.conversation || quoted?.extendedTextMessage?.text || quoted?.imageMessage?.caption || ''
    };
}

// Heure à enregistrer. Un message reçu après une coupure garde sa vraie date.
function messageTime(msg, now = Date.now()) {
    const raw = msg?.messageTimestamp;
    const seconds = raw && typeof raw === 'object' ? (typeof raw.toNumber === 'function' ? raw.toNumber() : raw.low) : Number(raw);
    const sent = seconds > 0 ? Math.min(seconds * 1000, now) : now;
    const age = now - sent;
    return { at: age > OLD_AFTER_MS ? sent : now, stale: age > STALE_AFTER_MS };
}

function insertByTime(history, entry) {
    let i = history.length;
    while (i > 0 && (history[i - 1].timestamp || 0) > entry.timestamp) i--;
    history.splice(i, 0, entry);
}

// --- IDENTITÉ ---
const userOf = jid => String(jid || '').split('@')[0].split(':')[0];
const domainOf = jid => String(jid || '').split('@')[1] || '';
// Retire le numéro d'appareil, sans jamais changer un « @lid » en faux numéro de téléphone
const cleanJid = jid => (userOf(jid) && domainOf(jid) ? `${userOf(jid)}@${domainOf(jid)}` : jid);
const isLid = jid => ['lid', 'bsuid'].includes(domainOf(jid)); // identifiant masqué (liaison QR, ou API)
const isPhone = jid => domainOf(jid) === 's.whatsapp.net';

// Les deux visages d'un contact : numéro (pn) et identifiant masqué (lid).
// own : identifiants du téléphone de Thomas, à ne jamais prendre pour ceux du contact.
async function identify(key, { own = [], lookupPhone } = {}) {
    const raw = cleanJid(key.remoteJid);
    const mine = new Set(own.filter(Boolean).map(userOf));
    const alt = key.remoteJidAlt && !mine.has(userOf(key.remoteJidAlt)) ? cleanJid(key.remoteJidAlt) : null;
    const lid = isLid(raw) ? raw : (alt && isLid(alt) ? alt : null);
    let pn = isPhone(raw) ? raw : (alt && isPhone(alt) ? alt : null);
    if (lid && !pn && lookupPhone) {
        try {
            const found = await lookupPhone(lid);
            if (found && !mine.has(userOf(found))) pn = cleanJid(found);
        } catch (e) { /* correspondance inconnue : on garde l'identifiant masqué */ }
    }
    return { raw, lid, pn };
}

// Sous quelle conversation ranger le message ? Celle qui existe déjà sous l'un des identifiants,
// sinon le vrai numéro, sinon l'identifiant masqué. « learned » : correspondances à retenir.
function conversationKey({ raw, lid, pn }, { aliases = {}, exists = () => false, fallback = null } = {}) {
    const follow = (jid) => {
        const seen = new Set();
        while (aliases[jid] && !seen.has(jid)) { seen.add(jid); jid = aliases[jid]; }
        return jid;
    };
    const ids = [pn, lid].filter(Boolean);
    if (!ids.length) ids.push(raw);
    const candidates = ids.map(follow);
    const jid = candidates.find(exists) || fallback || candidates[0];
    return { jid, learned: ids.filter(id => id !== jid && follow(id) !== jid && !exists(id)) };
}

module.exports = { unwrap, readContent, messageTime, insertByTime, cleanJid, identify, conversationKey, VOICE_UNHEARD, STALE_AFTER_MS };
