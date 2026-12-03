'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : connexions IMAP (imapflow) & SMTP (nodemailer).
// Chaque compte : { id, label, email, imap:{host,port,secure,user,pass},
//   smtp:{host,port,secure,user,pass}, oauth?:{refreshToken,...} }
// Règles : timeouts courts, aucun secret journalisé, OAuth via refresh token
// si présent, sinon mot de passe applicatif.
// =====================================================================

const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');

const CONNECT_TIMEOUT = 15000;

function authFor(account, channel) {
    const creds = account[channel] || {};
    if (account.oauth && account.oauth.refreshToken && creds.user) {
        return {
            user: creds.user,
            accessToken: account.oauth.accessToken || undefined,
            refreshToken: account.oauth.refreshToken,
            clientId: account.oauth.clientId || undefined,
            clientSecret: account.oauth.clientSecret || undefined,
            expires: account.oauth.expires || undefined
        };
    }
    return { user: creds.user, pass: creds.pass };
}

function imapClient(account) {
    const imap = account.imap || {};
    const client = new ImapFlow({
        host: imap.host,
        port: Number(imap.port) || 993,
        secure: imap.secure !== false,
        auth: authFor(account, 'imap'),
        logger: false,
        socketTimeout: CONNECT_TIMEOUT,
        greetingTimeout: CONNECT_TIMEOUT
    });
    // Une coupure hors commande en cours est émise en « error » : sans écouteur, elle arrêterait
    // tout le serveur. Les commandes en cours échouent normalement et l'appelant gère l'erreur.
    client.on('error', () => { });
    return client;
}

function smtpTransport(account) {
    const smtp = account.smtp || {};
    return nodemailer.createTransport({
        host: smtp.host,
        port: Number(smtp.port) || 465,
        secure: smtp.secure !== false,
        auth: authFor(account, 'smtp'),
        connectionTimeout: CONNECT_TIMEOUT,
        greetingTimeout: CONNECT_TIMEOUT,
        socketTimeout: CONNECT_TIMEOUT + 5000
    });
}

// Test IMAP : connexion + sélection INBOX, puis déconnexion propre.
async function testImap(account) {
    const client = imapClient(account);
    try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
            const status = await client.status('INBOX', { messages: true, unseen: true });
            return { ok: true, mailbox: 'INBOX', messages: status.messages, unseen: status.unseen };
        } finally {
            lock.release();
        }
    } finally {
        try { await client.logout(); } catch { /* déjà fermé */ }
    }
}

// Test SMTP : verify() seulement (aucun message envoyé).
async function testSmtp(account) {
    const transport = smtpTransport(account);
    try {
        await transport.verify();
        return { ok: true };
    } finally {
        transport.close();
    }
}

// Envoi réel — uniquement appelé par l'engine (auto validé / validation
// confirmée / campagne démarrée) ou par le diagnostic payant vers soi-même.
async function sendMail(account, { to, subject, text, html, inReplyTo, references, attachments }) {
    const transport = smtpTransport(account);
    try {
        const info = await transport.sendMail({
            from: (account.label ? `"${account.label.replace(/"/g, '')}" ` : '') + `<${account.email}>`,
            to,
            subject,
            text,
            html: html || undefined,
            inReplyTo: inReplyTo || undefined,
            references: references || undefined,
            attachments: attachments || undefined
        });
        return { ok: true, messageId: info.messageId || null };
    } finally {
        transport.close();
    }
}

// Récupère les messages non vus de l'INBOX (sans les marquer comme lus).
// Retourne [{ uid, raw }] — le marquage \Seen est décidé par l'appelant.
async function fetchUnseen(account, { limit = 30 } = {}) {
    const client = imapClient(account);
    const out = [];
    await client.connect();
    try {
        const lock = await client.getMailboxLock('INBOX');
        try {
            // { uid: true } : de vrais UID (sinon des numéros de séquence, lus ensuite à tort comme des UID)
            const uids = await client.search({ seen: false }, { uid: true });
            const batch = (uids || []).slice(-limit);
            for (const uid of batch) {
                const msg = await client.fetchOne(uid, { source: true }, { uid: true });
                if (msg && msg.source) out.push({ uid, raw: msg.source });
            }
        } finally {
            lock.release();
        }
    } finally {
        try { await client.logout(); } catch { /* déjà fermé */ }
    }
    return out;
}

// Marque un UID comme lu (après traitement réussi).
async function markSeen(account, uid) {
    const client = imapClient(account);
    await client.connect();
    try {
        const lock = await client.getMailboxLock('INBOX');
        try { await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true }); }
        finally { lock.release(); }
    } finally {
        try { await client.logout(); } catch { /* déjà fermé */ }
    }
}

module.exports = { testImap, testSmtp, sendMail, fetchUnseen, markSeen, imapClient, smtpTransport };
