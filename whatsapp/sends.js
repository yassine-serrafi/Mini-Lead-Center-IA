'use strict';
// Journal des premiers messages (modèles) : envoyé ou non, puis remis et lu quand Meta le confirme.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KEPT = 1000;
const FROM_META = { sent: 'envoye', delivered: 'remis', read: 'lu', failed: 'echec' };
const RANK = { envoye: 1, remis: 2, lu: 3 }; // un statut ne recule jamais

function createSendLog({ dir, logger = console, now = Date.now }) {
    const file = path.join(dir, 'sends.json');
    let entries = [];
    try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') logger.warn(`[WHATSAPP] Journal des envois illisible : ${e.message}`); }
    if (!Array.isArray(entries)) entries = [];

    function persist() {
        try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(`${file}.tmp`, JSON.stringify(entries), { mode: 0o600 });
            fs.renameSync(`${file}.tmp`, file);
        } catch (e) { logger.warn(`[WHATSAPP] Journal des envois non enregistré : ${e.message}`); }
    }

    function add({ phone, jid = '', template = '', language = '', text = '', messageId = '', status = 'envoye', error = '' }) {
        const entry = { id: crypto.randomUUID(), at: now(), phone, jid, template, language, text, messageId, status, error };
        entries.push(entry);
        if (entries.length > KEPT) entries = entries.slice(-KEPT);
        persist();
        return entry;
    }

    // Accusé de Meta pour un message envoyé : true si le journal a changé
    function update(messageId, metaStatus, error = '') {
        const status = FROM_META[metaStatus];
        const entry = messageId && status ? entries.find((e) => e.messageId === messageId) : null;
        if (!entry || entry.status === 'echec') return false;
        const rank = RANK[entry.status] || 0;
        if (status === 'echec' ? rank >= RANK.remis : RANK[status] <= rank) return false;
        entry.status = status;
        entry.error = status === 'echec' ? error : '';
        persist();
        return true;
    }

    // Les plus récents d'abord, avec les totaux
    function list(limit = 200) {
        const count = (...statuses) => entries.filter((e) => statuses.includes(e.status)).length;
        return {
            items: entries.slice(-limit).reverse(),
            counts: { sent: count('envoye', 'remis', 'lu'), delivered: count('remis', 'lu'), read: count('lu'), failed: count('echec') }
        };
    }

    return { add, update, list };
}

module.exports = { createSendLog };
