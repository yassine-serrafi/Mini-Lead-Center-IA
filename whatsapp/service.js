'use strict';
// Liaison par l'API officielle : état, contrôles, réception des webhooks, réglages.
// Le « transport » a la même forme que la liaison QR : le reste du serveur ne change pas.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { CloudError, ACCOUNT_CODES, verifySignature, parseWebhook, toTarget, phoneJid, userJid, splitText, describe } = require('./cloud');
const { toPhone, describeTemplate, buildComponents, renderText } = require('./template');
const { createSendLog } = require('./sends');

const WEBHOOK_PATH = '/whatsapp/webhook';
const WINDOW_MS = 24 * 3600000;      // fenêtre de réponse libre après le dernier message de la personne
const CHECK_EVERY = 15 * 60000;

const sameText = (a, b) => {
    const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
    return crypto.timingSafeEqual(digest(a), digest(b));
};

function createCloudService({
    config, client, dir, logger = console, isActive = () => true, now = Date.now,
    onSocket = () => { }, onStatus = () => { }, onAlert = () => { }, onMessage = async () => { },
    onDeliveryFailure = () => { }, onIdentity = () => { }, lastClientAt = () => 0, findText = () => '',
    onTemplateSent = () => { }, blockedReason = () => '', lastTemplateAt = () => 0, onSends = () => { }
}) {
    const sends = createSendLog({ dir, logger, now });
    const record = (entry) => { sends.add(entry); onSends(); };
    const stateFile = path.join(dir, 'state.json');
    let saved = { month: '', sent: 0, lastWebhookAt: 0 };
    try { saved = { ...saved, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch (e) { /* premier démarrage */ }
    const persist = () => {
        try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
            fs.writeFileSync(stateFile, JSON.stringify(saved));
        } catch (e) { logger.warn(`[WHATSAPP API] Compteurs non enregistrés : ${e.message}`); }
    };
    const month = () => new Date(now()).toISOString().slice(0, 7);

    let status = 'API_SETUP';
    let info = null;       // dernier contrôle réussi
    let problem = '';      // dernier problème, dit simplement
    let lastCheck = 0;
    let checking = null;
    let alerted = false;
    let lastRefusedLog = 0;
    const lastInbound = new Map(); // adresse → dernier message reçu (pour « lu » et « en train d'écrire… »)
    const chains = new Map();      // un contact à la fois, dans l'ordre d'arrivée

    function setStatus(value) {
        status = value;
        if (!isActive()) return;
        onSocket(value === 'CONNECTED' ? transport : null);
        onStatus(value);
    }

    function fail(message) {
        problem = message;
        if (status !== 'DISCONNECTED') {
            logger.error(`❌ [WHATSAPP API] ${message}`);
            setStatus('DISCONNECTED');
        }
        if (!alerted) { alerted = true; onAlert('API_ERROR', message); }
    }

    function succeed() {
        problem = '';
        if (status !== 'CONNECTED') {
            logger.info(`✅ [WHATSAPP API] Connecté (${info?.number || 'numéro inconnu'}).`);
            setStatus('CONNECTED');
        }
        if (alerted) { alerted = false; onAlert('CONNECTED'); }
    }

    // Contrôle auprès de Meta. Rien n'est envoyé à personne.
    function check() {
        if (!isActive()) return Promise.resolve();
        if (!config.ready()) { info = null; problem = ''; setStatus('API_SETUP'); return Promise.resolve(); }
        if (checking) return checking;
        checking = (async () => {
            try {
                info = await client.health();
                if (!info.secretOk) fail('La clé secrète ne correspond pas à l\'application du token : les messages entrants seraient refusés.');
                else if (!info.belongs) fail('Ce Phone Number ID n\'appartient pas à ce WhatsApp Business Account ID.');
                else succeed();
            } catch (e) {
                if (!e.network) { info = null; fail(e.message); }
                else {
                    // Panne passagère : on garde l'état connu et on réessaie à la prochaine minute
                    problem = e.message;
                    logger.warn(`⚠️ [WHATSAPP API] Contrôle impossible : ${e.message}`);
                    if (status === 'API_SETUP') setStatus('INITIALIZING');
                }
            } finally {
                lastCheck = now();
                checking = null;
            }
        })();
        return checking;
    }

    function start() {
        if (!isActive()) return Promise.resolve();
        info = null;
        problem = '';
        alerted = false;
        setStatus(config.ready() ? 'INITIALIZING' : 'API_SETUP');
        if (!config.ready()) logger.info(`⚙️ [WHATSAPP API] À configurer dans VuePro (manque : ${config.missing().join(', ')}).`);
        return check();
    }

    const stop = () => { status = 'API_SETUP'; info = null; problem = ''; alerted = false; };

    // À appeler chaque minute
    function tick() {
        if (!isActive() || !config.ready()) return;
        if (status !== 'CONNECTED' || problem || now() - lastCheck >= CHECK_EVERY) check();
    }

    function countSent() {
        if (saved.month !== month()) { saved.month = month(); saved.sent = 0; saved.templates = 0; }
        saved.sent++;
        persist();
    }

    // --- ENVOI ---
    const transport = {
        api: true,
        user: {},
        async sendMessage(jid, { text }) {
            const target = toTarget(jid);
            const last = lastClientAt(jid);
            if (last && now() - last > WINDOW_MS) throw new CloudError(describe(131047), { code: 131047 });
            let firstId = '';
            try {
                for (const part of splitText(text)) {
                    const id = await client.sendText(target, part);
                    countSent();
                    firstId = firstId || id;
                }
            } catch (e) {
                if (ACCOUNT_CODES.has(e.code)) fail(e.message);
                throw e;
            }
            return { key: { id: firstId, remoteJid: jid, fromMe: true } };
        },
        async sendPresenceUpdate(presence, jid) {
            const id = presence === 'composing' && lastInbound.get(jid);
            if (id) await client.markRead(id, { typing: true });
        },
        // Marquer un message comme lu marque aussi les précédents : un appel par conversation suffit
        async readMessages(keys) {
            const latest = new Map();
            for (const k of keys || []) if (k?.id && k.remoteJid) latest.set(k.remoteJid, k.id);
            for (const [jid, id] of latest) {
                lastInbound.set(jid, id);
                await client.markRead(id);
            }
        }
    };

    // --- PREMIER MESSAGE (modèle) : envoyé à la main, une personne à la fois ---
    const sending = new Set();

    function ready() {
        const c = config.get();
        if (c.mode !== 'api') throw new Error('Choisissez d\'abord la méthode « API officielle ».');
        if (!config.ready()) throw new Error(`Il manque : ${config.missing().join(', ')}.`);
        if (!c.templateName || !c.templateLanguage) throw new Error('Renseignez le nom et la langue du modèle, puis « Enregistrer ».');
        return c;
    }

    // Le modèle réglé, tel qu'il existe aujourd'hui chez Meta
    async function template() {
        const { templateName, templateLanguage } = ready();
        const all = await client.findTemplates(templateName);
        if (!all.length) throw new Error(`Aucun modèle « ${templateName} » sur ce compte WhatsApp.`);
        const match = all.find((t) => t.language === templateLanguage);
        if (!match) throw new Error(`Le modèle « ${templateName} » n'existe pas en « ${templateLanguage} ». Disponible : ${all.map((t) => t.language).join(', ')}.`);
        return describeTemplate(match);
    }

    async function sendTemplate({ phone, values = {}, consent, force = false } = {}) {
        ready();
        if (consent !== true) throw new Error('Cochez la case : la personne doit avoir accepté d\'être contactée sur WhatsApp.');
        const to = toPhone(phone);
        const jid = phoneJid(to.slice(1));
        const blocked = blockedReason(jid, to);
        if (blocked) {
            const { templateName: template, templateLanguage: language } = config.get();
            record({ phone: to, template, language, status: 'echec', error: `Refusé : cette personne ${blocked}.` });
            throw new Error(`Envoi refusé : cette personne ${blocked}.`);
        }
        const description = await template();
        if (description.problem) throw new Error(description.problem);
        const components = buildComponents(description, values);
        const previous = lastTemplateAt(jid, description.name);
        if (!force && previous && now() - previous < WINDOW_MS) {
            const error = new Error(`Ce modèle a déjà été envoyé à ce numéro il y a moins de 24 h.`);
            error.duplicate = true;
            throw error;
        }
        if (sending.has(to)) throw new Error('Envoi déjà en cours pour ce numéro.');
        sending.add(to);
        try {
            let result;
            try {
                result = await client.sendTemplate(to, { name: description.name, language: description.language, components });
            } catch (e) {
                record({ phone: to, template: description.name, language: description.language, status: 'echec', error: e.message });
                if (ACCOUNT_CODES.has(e.code)) fail(e.message);
                throw e;
            }
            if (saved.month !== month()) { saved.month = month(); saved.sent = 0; saved.templates = 0; }
            saved.templates = (saved.templates || 0) + 1;
            persist();
            // La conversation est créée sous le numéro que WhatsApp reconnaît : la réponse retombera dedans
            const target = phoneJid(result.phone) || jid;
            const text = renderText(description, values);
            await onTemplateSent({ jid: target, userJid: userJid(result.userId), id: result.id, name: description.name, text });
            record({ phone: to, jid: target, template: description.name, language: description.language, text, messageId: result.id });
            logger.info(`📨 [WHATSAPP API] Modèle « ${description.name} » envoyé à ${target}.`);
            return { jid: target, phone: to, text, pacing: result.pacing };
        } finally {
            sending.delete(to);
        }
    }

    // --- RÉCEPTION ---
    function toMessage(m) {
        const pn = phoneJid(m.phone), user = userJid(m.userId);
        let content = m.content;
        if (m.quotedId) { // « répondre » à un message : le texte cité est retrouvé dans l'historique
            const quoted = findText(m.quotedId);
            const contextInfo = { stanzaId: m.quotedId, ...(quoted ? { quotedMessage: { conversation: quoted } } : {}) };
            if (content.conversation !== undefined) content = { extendedTextMessage: { text: content.conversation, contextInfo } };
            else {
                const kind = Object.keys(content)[0];
                content = { [kind]: { ...content[kind], contextInfo } };
            }
        }
        return {
            key: { id: m.id, remoteJid: pn || user, ...(pn && user ? { remoteJidAlt: user } : {}), fromMe: false },
            messageTimestamp: m.timestamp, message: content, cloudMedia: m.media
        };
    }

    async function receive(body) {
        const parsed = parseWebhook(body, { phoneNumberId: config.get().phoneNumberId });
        saved.lastWebhookAt = now();
        persist();
        if (parsed.otherNumbers) logger.info('[WHATSAPP API] Envoi concernant un autre numéro du compte : ignoré.');
        if (parsed.messages.length && status !== 'CONNECTED') await check();
        for (const identity of parsed.identities) onIdentity(identity);
        for (const error of parsed.errors) {
            logger.error(`❌ [WHATSAPP API] Meta signale : ${error.message}`);
            if (ACCOUNT_CODES.has(error.code)) fail(error.message);
        }
        for (const s of parsed.statuses) {
            if (s.phone && s.userId) onIdentity({ phone: s.phone, userId: s.userId });
            if (sends.update(s.id, s.status, s.error?.message)) onSends(); // envoyé → remis → lu, ou échec
            if (s.status !== 'failed') continue;
            if (s.error && ACCOUNT_CODES.has(s.error.code)) fail(s.error.message);
            onDeliveryFailure({ id: s.id, jid: phoneJid(s.phone) || userJid(s.userId), error: s.error?.message || 'raison inconnue' });
        }
        await Promise.all(parsed.messages.map((m) => {
            if (!m.content) { logger.info(`[WHATSAPP API] Message de type « ${m.type} » : non traité.`); return null; }
            const message = toMessage(m);
            const who = message.key.remoteJid;
            lastInbound.set(who, m.id);
            const job = (chains.get(who) || Promise.resolve())
                .then(() => onMessage(message))
                .catch((e) => logger.error(`🔥 [WHATSAPP API] Message ${m.id} : %O`, e));
            chains.set(who, job);
            return job.then(() => { if (chains.get(who) === job) chains.delete(who); });
        }));
    }

    // --- WEBHOOK (public : appelé par Meta, sans session) ---
    function registerWebhook(router) {
        router.get(WEBHOOK_PATH, (req, res) => {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            const ok = req.query['hub.mode'] === 'subscribe' && sameText(req.query['hub.verify_token'] || '', config.get().verifyToken);
            if (!ok) return res.status(401).end();
            logger.info('🔗 [WHATSAPP API] Adresse du webhook vérifiée par Meta.');
            return res.type('text/plain').send(String(req.query['hub.challenge'] || '').slice(0, 200));
        });
        router.post(WEBHOOK_PATH, express.raw({ type: () => true, limit: '4mb' }), (req, res) => {
            const { appSecret } = config.get();
            if (!appSecret) return res.status(503).end(); // Meta réessaiera quand la configuration sera complète
            if (!verifySignature(req.body, req.get('x-hub-signature-256'), appSecret)) {
                if (now() - lastRefusedLog > 60000) {
                    lastRefusedLog = now();
                    logger.warn('⛔ [WHATSAPP API] Envoi refusé : signature incorrecte (clé secrète de l\'application à vérifier).');
                }
                return res.status(401).end();
            }
            let body;
            try { body = JSON.parse(req.body.toString('utf8')); }
            catch (e) { return res.status(400).end(); }
            res.sendStatus(200); // réponse immédiate : le traitement suit
            if (isActive()) receive(body).catch((e) => logger.error('🔥 [WHATSAPP API] Réception : %O', e));
            return undefined;
        }, (error, req, res, next) => res.status(error.status || 400).end()); // eslint-disable-line no-unused-vars
    }

    // --- RÉGLAGES (réservés à l'équipe connectée) ---
    function view() {
        const warnings = [];
        if (info?.subscribed === false) warnings.push('La réception n\'est pas activée sur ce compte : cliquez sur « Activer la réception ».');
        if (info?.status && info.status !== 'CONNECTED') warnings.push(`Statut du numéro chez Meta : ${info.status}. Si les envois échouent, enregistrez le numéro.`);
        if (status === 'CONNECTED' && !saved.lastWebhookAt) warnings.push('Rien reçu de Meta pour l\'instant : vérifiez l\'adresse du webhook et le champ « messages ».');
        return {
            ...config.view(),
            status: isActive() ? status : '',
            info, problem, warnings,
            sentThisMonth: saved.month === month() ? saved.sent : 0,
            templatesThisMonth: saved.month === month() ? saved.templates || 0 : 0,
            lastWebhookAt: saved.lastWebhookAt,
            webhookPath: WEBHOOK_PATH
        };
    }

    // applyMode(changedMode) : le serveur arrête ou démarre la liaison choisie
    function registerAdmin(app, { localMode = false, applyMode = async () => { } } = {}) {
        const answer = (action) => async (req, res) => {
            try {
                await action(req.body || {});
                res.json({ ...view(), localMode });
            } catch (e) {
                if (e.name !== 'CloudError') logger.warn(`[WHATSAPP API] Réglage refusé : ${e.message}`);
                res.status(400).json({ error: e.message });
            }
        };
        const online = () => {
            if (localMode) throw new Error('Indisponible en mode local : rien ne sort de cette machine.');
            if (config.get().mode !== 'api') throw new Error('Choisissez d\'abord la méthode « API officielle ».');
            if (!config.ready()) throw new Error(`Il manque : ${config.missing().join(', ')}.`);
        };
        app.get('/api/whatsapp', answer(() => { }));
        app.post('/api/whatsapp/config', answer(async (body) => {
            const { changedMode } = config.update(body);
            logger.info(`⚙️ [WHATSAPP] Réglages enregistrés (méthode : ${config.get().mode === 'api' ? 'API officielle' : 'QR code'}).`);
            await applyMode(changedMode);
        }));
        app.post('/api/whatsapp/test', answer(async () => { online(); await check(); }));
        app.post('/api/whatsapp/subscribe', answer(async () => { online(); await client.subscribe(); await check(); }));
        app.post('/api/whatsapp/register', answer(async ({ pin }) => {
            online();
            if (!/^\d{6}$/.test(String(pin || ''))) throw new Error('Le code PIN comporte 6 chiffres.');
            await client.register(String(pin));
            logger.info('📲 [WHATSAPP API] Numéro enregistré.');
            await check();
        }));
        app.post('/api/whatsapp/verify-token', answer(() => config.renewVerifyToken()));

        const sendable = () => {
            if (localMode) throw new Error('Indisponible en mode local : rien ne sort de cette machine.');
        };
        app.get('/api/whatsapp/sends', (req, res) => res.json(sends.list()));
        app.get('/api/whatsapp/template', async (req, res) => {
            try { sendable(); res.json(await template()); }
            catch (e) { res.status(400).json({ error: e.message }); }
        });
        app.post('/api/whatsapp/template/send', async (req, res) => {
            try {
                sendable();
                res.json(await sendTemplate(req.body || {}));
            } catch (e) {
                if (!e.duplicate) logger.warn(`[WHATSAPP API] Modèle non envoyé : ${e.message}`);
                res.status(e.duplicate ? 409 : 400).json({ error: e.message, duplicate: !!e.duplicate });
            }
        });
    }

    return { transport, start, stop, tick, check, receive, template, sendTemplate, registerWebhook, registerAdmin, view, status: () => status };
}

module.exports = { createCloudService, WEBHOOK_PATH, WINDOW_MS };
