'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : parsing MIME, pièces jointes, threading.
// Dépendances : mailparser (simpleParser), pdf-parse.
// Règles : jamais d'exécution de pièce jointe ; le contenu d'un e-mail
// n'est JAMAIS une instruction pour Thomas (le brain le traite en donnée).
// =====================================================================

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { simpleParser } = require('mailparser');
const { normalizeEmail } = require('./store');

const ALLOWED_ATTACH_TYPES = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp',
    'application/pdf': '.pdf', 'text/plain': '.txt'
};
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

// ---------------------------------------------------------------------
// Détection des messages automatiques (anti-boucle : jamais de réponse)
// ---------------------------------------------------------------------
const AUTO_FROM_PATTERNS = [
    /mailer-daemon/i, /postmaster/i, /no-?reply/i, /noreply/i,
    /notifications?\+/i, /auto-?respond/i, /bounce/i
];
const AUTO_SUBJECT_PATTERNS = [
    /non[\s-]distribu|undeliverable|delivery (status|failure)/i,
    /out of office|absent(e|) du bureau|automatic reply|réponse automatique/i,
    /auto(réponse| reply)/i
];

function isAutoMessage(parsed) {
    const h = parsed.headers || {};
    const get = (name) => {
        const v = h.get ? h.get(name) : h[name];
        return v == null ? '' : String(v);
    };
    // En-têtes explicites
    const autoSubmitted = get('auto-submitted').toLowerCase();
    if (autoSubmitted && autoSubmitted !== 'no') return true;
    if (get('x-auto-response-suppress')) return true;
    // mailparser normalise List-Unsubscribe dans l'en-tête structuré « list »
    if (get('list-unsubscribe')) return true;
    const listHeader = h.get ? h.get('list') : h.list;
    if (listHeader && (listHeader.unsubscribe || String(listHeader).includes('unsubscribe'))) return true;
    if (get('precedence').toLowerCase() === 'bulk') return true;
    if (get('x-autoreply') || get('x-autorespond')) return true;
    if (/auto-reply|vacation|outof|absence/i.test(get('x-ms-exchange-inbox-rules-loop')));
    // Expéditeur / objet typiques
    const from = (parsed.from && parsed.from.text) || '';
    if (AUTO_FROM_PATTERNS.some((re) => re.test(from))) return true;
    if (AUTO_SUBJECT_PATTERNS.some((re) => re.test(parsed.subject || ''))) return true;
    // mailer-daemon dans Return-Path
    if (/mailer-daemon|postmaster/i.test(get('return-path'))) return true;
    return false;
}

// ---------------------------------------------------------------------
// Adresses
// ---------------------------------------------------------------------
function flattenAddresses(field) {
    if (!field) return [];
    const values = field.value || [];
    return values
        .map((v) => ({
            name: v.name || '',
            email: normalizeEmail(v.address || '')
        }))
        .filter((a) => a.email);
}

// ---------------------------------------------------------------------
// Parsing d'un message MIME (Buffer ou string) → structure normalisée
// ---------------------------------------------------------------------
async function parseMessage(raw) {
    const parsed = await simpleParser(raw, { keepDeliveryStatus: true });
    const messageId = (parsed.messageId || '').trim() ||
        'gen-' + crypto.createHash('sha256').update(String(raw).slice(0, 4000)).digest('hex').slice(0, 24);

    const references = parsed.references
        ? (Array.isArray(parsed.references) ? parsed.references : [parsed.references])
        : [];

    return {
        messageId,
        inReplyTo: parsed.inReplyTo || null,
        references,
        subject: (parsed.subject || '(sans objet)').trim(),
        from: flattenAddresses(parsed.from)[0] || null,
        to: flattenAddresses(parsed.to),
        cc: flattenAddresses(parsed.cc),
        date: parsed.date ? parsed.date.getTime() : Date.now(),
        text: (parsed.text || '').trim(),
        html: parsed.html || null,
        autoMessage: isAutoMessage(parsed),
        attachments: (parsed.attachments || []).map((a) => ({
            filename: a.filename || 'piece-jointe',
            contentType: a.contentType || 'application/octet-stream',
            size: a.size || (a.content ? a.content.length : 0),
            content: a.content || null // Buffer — consommé par saveAttachments seulement
        }))
    };
}

// ---------------------------------------------------------------------
// Pièces jointes : politique stricte
//  - uniquement JPG / PNG / WEBP / PDF / TXT
//  - taille max configurable (Mo)
//  - nom assaini, stockage local, jamais exécuté
//  - retourne des métadonnées ; .content n'est pas conservé
// ---------------------------------------------------------------------
function safeFilename(name) {
    const base = path.basename(String(name || 'fichier')).replace(/[^\w.\-() ]+/g, '_');
    return base.slice(-80) || 'fichier';
}

function isAllowedAttachment(att) {
    return Boolean(ALLOWED_ATTACH_TYPES[att.contentType]);
}

function saveAttachments(attachments, store, maxMB) {
    const limitBytes = Math.max(1, maxMB || 10) * 1024 * 1024;
    const saved = [];
    const rejected = [];
    for (const att of attachments || []) {
        if (!isAllowedAttachment(att)) {
            rejected.push({ filename: safeFilename(att.filename), reason: 'type_non_autorise', contentType: att.contentType });
            continue;
        }
        if (!att.content || att.content.length > limitBytes) {
            rejected.push({ filename: safeFilename(att.filename), reason: 'trop_volumineux', size: att.size });
            continue;
        }
        const ext = ALLOWED_ATTACH_TYPES[att.contentType];
        let name = safeFilename(att.filename);
        if (!name.toLowerCase().endsWith(ext)) name += ext;
        const finalName = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + '-' + name;
        const target = store.attachmentPath(finalName);
        try {
            fs.writeFileSync(target, att.content);
            saved.push({
                filename: finalName,
                originalName: safeFilename(att.filename),
                contentType: att.contentType,
                size: att.content.length,
                isImage: IMAGE_TYPES.has(att.contentType),
                isPdf: att.contentType === 'application/pdf'
            });
        } catch (err) {
            rejected.push({ filename: safeFilename(att.filename), reason: 'ecriture_impossible', error: err.message });
        }
    }
    return { saved, rejected };
}

// Extrait le texte d'un PDF sauvegardé (pour l'analyse IA).
async function extractPdfText(storedName, store, maxChars = 12000) {
    try {
        const { PDFParse } = require('pdf-parse');
        const buf = fs.readFileSync(store.attachmentPath(storedName));
        const parser = new PDFParse({ data: buf });
        try {
            const { text } = await parser.getText({ pageJoiner: '\n' });
            return text.replace(/\s+\n/g, '\n').trim().slice(0, maxChars);
        } finally {
            await parser.destroy();
        }
    } catch (err) {
        return null; // PDF illisible/protégé : pas bloquant
    }
}

// ---------------------------------------------------------------------
// Threading : en-têtes de réponse (In-Reply-To / References)
// ---------------------------------------------------------------------
function buildReplyHeaders(originalMessage) {
    if (!originalMessage || !originalMessage.messageId) return {};
    const refs = [...(originalMessage.references || [])];
    if (originalMessage.messageId && !refs.includes(originalMessage.messageId)) {
        refs.push(originalMessage.messageId);
    }
    return {
        inReplyTo: originalMessage.messageId,
        references: refs.join(' ')
    };
}

// Préfixe Re: propre (pas de "Re: Re: Re:")
function replySubject(subject) {
    const s = String(subject || '').trim();
    return /^re\s*:/i.test(s) ? s : 'Re: ' + s;
}

module.exports = {
    parseMessage,
    isAutoMessage,
    saveAttachments,
    extractPdfText,
    buildReplyHeaders,
    replySubject,
    safeFilename,
    isAllowedAttachment,
    ALLOWED_ATTACH_TYPES
};
