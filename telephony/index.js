'use strict';
// Assemblage du module Téléphonie IA — Thomas.
// Le module expose :
//   - publicRouter : webhooks des fournisseurs (Twilio/Telnyx) — à monter AVANT l'accès par session
//   - attach(app, server, io) : routes API (session), WebSocket Media Streams, tests vocaux navigateur
// Thomas reste l'unique cerveau : même clé OpenAI, mêmes connaissances, mémoire partagée entre canaux.
const express = require('express');
const WebSocket = require('ws');
const axios = require('axios');

const { createStore } = require('./store');
const { createInworld } = require('./inworld');
const { createDeepgram } = require('./deepgram');
const { createInworldStt } = require('./stt-inworld');
const { createVoiceBrain } = require('./voice-brain');
const { createEngine } = require('./engine');
const { createCampaigns } = require('./campaigns');
const { createNotify } = require('./notify');
const { createDiagnostics } = require('./diagnostics');
const { createSms } = require('./sms');
const { createVoicemail } = require('./voicemail');
const { registerTelephonyRoutes } = require('./routes');
const providers = require('./providers');
const costs = require('./costs');

function createTelephony({
    dataDir, logger = console, telegram,
    getOpenAIKey, getAppConfig, getBusinessConfig, getPersona, getKnowledge,
    trackUsage = null, localMode = false,
    shared = { context: async () => '', note: () => { } } // mémoire partagée avec les autres canaux
}) {
    // ---------- Briques ----------
    const store = createStore({ dataDir, logger });
    const cfg = () => store.getConfig();

    const inworld = createInworld({ getKey: () => cfg().voice.inworldApiKey, logger });
    const deepgram = createDeepgram({ getKey: () => cfg().stt.deepgramApiKey, getOptions: () => cfg().stt, logger });
    // Écoute Inworld STT-1 : clé dédiée ou, à défaut, la même clé que la voix Inworld
    const sttInworld = createInworldStt({ getKey: () => cfg().stt.inworldApiKey || cfg().voice.inworldApiKey, getOptions: () => cfg().stt, logger });
    const voiceBrain = createVoiceBrain({
        getOpenAIKey, getBusinessConfig, getPersona, getKnowledge,
        // modèle et longueur des répliques propres au téléphone (VuePro), sinon ceux de Thomas
        getAppConfig: () => ({ ...(getAppConfig() || {}), telephonyLlm: store.getConfig().llm }),
        getExamples: () => '', // les exemples de ton sont pensés pour WhatsApp écrit, pas pour la parole
        trackUsage, logger
    });

    // Liaison tardive : notify a besoin d'engine et de campaigns, qui ont besoin de notify.
    let engineRef = null, campaignsRef = null;
    const notifier = createNotify({ telegram, store, getEngine: () => engineRef, getCampaigns: () => campaignsRef, costs, logger });
    const engine = createEngine({
        store, inworld, deepgram, sttInworld, voiceBrain, providers,
        notify: (t, d) => notifier.notify(t, d),
        notifyNow: (t, d) => notifier.notifyNow(t, d),
        shared,
        getPublicUrl: () => String(cfg().publicBaseUrl || '').replace(/\/+$/, ''),
        logger
    });
    const campaigns = createCampaigns({ store, engine, notify: (t, d) => notifier.notify(t, d), logger });
    engineRef = engine; campaignsRef = campaigns;
    const diagnostics = createDiagnostics({
        store, engine, inworld, deepgram, sttInworld, voiceBrain, providers, notifier, telegram,
        getPublicUrl: () => String(cfg().publicBaseUrl || '').replace(/\/+$/, ''),
        getKnowledge, shared, logger
    });

    const sms = createSms({ dataDir, store, logger, localMode, notify: (t, d) => notifier.notify(t, d) });

    const voicemail = createVoicemail({ store, logger, notify: (t, d) => notifier.notify(t, d) });

    // ---------- Webhooks publics (avant la couche session) ----------
    const publicRouter = express.Router();

    const twilioBody = express.urlencoded({ extended: false, limit: '64kb' });
    const telnyxRaw = express.raw({ type: 'application/json', limit: '256kb' });

    function checkSecret(req, res) {
        if (req.params.secret !== cfg().webhookSecret) { res.status(403).json({ error: 'inconnu' }); return false; }
        return true;
    }
    function publicUrl(req) {
        const base = String(cfg().publicBaseUrl || '').replace(/\/+$/, '');
        return base ? base + req.originalUrl : `${req.protocol}://${req.get('host')}${req.originalUrl}`;
    }
    function streamUrlFor(provider, callId) {
        const base = String(cfg().publicBaseUrl || '').replace(/\/+$/, '');
        return `${base.replace(/^http/, 'ws')}/telephony/ws/media?token=${encodeURIComponent(cfg().webhookSecret)}&provider=${provider}&call=${callId}`;
    }

    // Twilio — webhook vocal : renvoie le TwiML qui branche le flux audio
    publicRouter.post('/telephony/hooks/twilio/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        const p = providers.twilio;
        const c = cfg();
        const from = req.body.From || '', callSid = req.body.CallSid || '';
        const isOutbound = !!req.query.call;
        if (!isOutbound) {
            // Hors de France : répondeur en anglais, même quand Thomas est coupé
            if (voicemail.takes(from)) {
                const base = publicUrl(req).slice(0, -req.originalUrl.length);
                return res.type('text/xml').send(voicemail.answer({ from, callSid, base }));
            }
            // Appel entrant
            if (!c.engine.enabled || !c.engine.inboundEnabled || c.engine.emergencyStop) {
                store.createCall({ direction: 'entrant', phone: from, provider: 'twilio', source: 'telephone' });
                const rec = store.listCalls({ limit: 1 })[0];
                store.updateCall(rec.id, { status: 'sans_reponse', endedAt: Date.now(), hangupCause: 'telephonie_desactivee' });
                if (c.notifications.missed) notifier.notify('missed', { phone: from, name: '' });
                res.type('text/xml');
                return res.send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say language="fr-FR" voice="Polly.Mathieu">Le service téléphonique est momentanément indisponible. Merci de réessayer plus tard.</Say><Hangup/></Response>`);
            }
            const call = store.createCall({ direction: 'entrant', phone: from, provider: 'twilio', source: 'telephone' });
            store.updateCall(call.id, { providerCallId: callSid, status: 'en_sonnerie' });
            res.type('text/xml');
            return res.send(p.buildAnswer({ streamUrl: streamUrlFor('twilio', call.id) }));
        }
        res.type('text/xml');
        return res.send(p.buildAnswer({ streamUrl: streamUrlFor('twilio', req.query.call) }));
    });

    // Twilio — rappels de statut (décroché, occupé, sans réponse, terminé)
    publicRouter.post('/telephony/hooks/twilio-status/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        const st = providers.twilio.parseStatus(req.body || {});
        const message = st.callId && store.listCalls({ limit: 500 }).find((c) => c.voicemail && c.providerCallId === st.callId);
        if (!message) engine.handleProviderStatus('twilio', st);
        else if (/completed|busy|no-answer|failed|canceled/i.test(st.status)) voicemail.ended(message, st);
        res.json({ ok: true });
    });

    // Répondeur : fin du message dans l'appel, puis annonce que l'audio est prêt
    publicRouter.post('/telephony/hooks/twilio-voicemail/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        res.type('text/xml').send(voicemail.goodbye());
    });
    publicRouter.post('/telephony/hooks/twilio-voicemail-ready/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        res.status(204).end(); // Twilio n'attend pas le rapatriement
        voicemail.ready(String(req.query.call || ''), req.body).catch((e) => logger.error(`[REPONDEUR] ${e.message}`));
    });

    // Vérification commune : secret dans l'adresse et signature de Twilio
    function signedTwilio(req, res) {
        if (!checkSecret(req, res)) return false;
        if (providers.twilio.validateSignature(cfg().provider.twilio, { url: publicUrl(req), params: req.body, signature: req.headers['x-twilio-signature'] })) return true;
        logger.warn('[TELEPHONY] Webhook Twilio : signature invalide.');
        res.status(403).json({ error: 'signature invalide' });
        return false;
    }
    publicRouter.post('/telephony/hooks/twilio-sms/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        sms.receive(req.body);
        res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>'); // aucune réponse automatique
    });
    publicRouter.post('/telephony/hooks/twilio-sms-status/:secret', twilioBody, (req, res) => {
        if (!signedTwilio(req, res)) return;
        sms.statusUpdate(req.body);
        res.status(204).end();
    });

    // Telnyx — événements d'appel (JSON signé Ed25519)
    publicRouter.post('/telephony/hooks/telnyx/:secret', telnyxRaw, async (req, res) => {
        if (!checkSecret(req, res)) return;
        const c = cfg();
        const rawBody = req.body?.toString('utf8') || '';
        let body; try { body = JSON.parse(rawBody); } catch { return res.status(400).json({ error: 'json invalide' }); }
        if (c.provider.telnyx.publicKey && !providers.telnyx.validateSignature(c.provider.telnyx, {
            rawBody, signature: req.headers['telnyx-signature-ed25519'], timestamp: req.headers['telnyx-timestamp']
        })) {
            logger.warn('[TELEPHONY] Webhook Telnyx : signature invalide.');
            return res.status(403).json({ error: 'signature invalide' });
        }
        const st = providers.telnyx.parseStatus(body);
        try {
            if (st.eventType === 'call.initiated' || st.eventType === 'call.answered') {
                const isOutbound = !!req.query.call;
                if (st.eventType === 'call.initiated') {
                    if (!isOutbound) {
                        if (!c.engine.enabled || !c.engine.inboundEnabled || c.engine.emergencyStop) {
                            await axios.post(`https://api.telnyx.com/v2/calls/${encodeURIComponent(st.callId)}/actions/reject`, {},
                                { headers: { Authorization: `Bearer ${c.provider.telnyx.apiKey}` }, timeout: 10000 }).catch(() => { });
                            const call = store.createCall({ direction: 'entrant', phone: st.from, provider: 'telnyx', source: 'telephone' });
                            store.updateCall(call.id, { status: 'sans_reponse', endedAt: Date.now(), hangupCause: 'telephonie_desactivee' });
                            if (c.notifications.missed) notifier.notify('missed', { phone: st.from, name: '' });
                            return res.json({ ok: true });
                        }
                        const call = store.createCall({ direction: 'entrant', phone: st.from, provider: 'telnyx', source: 'telephone' });
                        store.updateCall(call.id, { providerCallId: st.callId, status: 'en_sonnerie' });
                        await providers.telnyx.answerCall(c.provider.telnyx, st.callId);
                        await providers.telnyx.startStreaming(c.provider.telnyx, st.callId, streamUrlFor('telnyx', call.id));
                        return res.json({ ok: true });
                    }
                    await providers.telnyx.answerCall(c.provider.telnyx, st.callId);
                    return res.json({ ok: true });
                }
                if (st.eventType === 'call.answered' && isOutbound) {
                    await providers.telnyx.startStreaming(c.provider.telnyx, st.callId, streamUrlFor('telnyx', req.query.call));
                    engine.handleProviderStatus('telnyx', st);
                    return res.json({ ok: true });
                }
            }
            engine.handleProviderStatus('telnyx', st);
        } catch (e) {
            logger.error(`[TELEPHONY] Webhook Telnyx : ${e.message}`);
        }
        res.json({ ok: true });
    });

    // ---------- Attachement au serveur (après la couche session) ----------
    const wss = new WebSocket.Server({ noServer: true });
    wss.on('connection', (ws, req, params) => engine.handleMediaStream(ws, params));

    function attach(app, server, io) {
        registerTelephonyRoutes(app, { store, engine, campaigns, inworld, deepgram, sttInworld, notifier, diagnostics, logger });
        sms.register(app);
        voicemail.register(app);
        voicemail.setOnChange(() => io.emit('voicemail_update'));
        sms.setOnChange(() => io.emit('sms_update'));

        // Nettoyage des enregistrements selon la durée de conservation (au démarrage puis 1×/jour)
        try { store.cleanupRecordings(); } catch { /* non bloquant */ }
        const cleanupTimer = setInterval(() => { try { store.cleanupRecordings(); } catch { /* non bloquant */ } }, 24 * 3600000);
        cleanupTimer.unref?.();

        // WebSocket des flux téléphoniques (Twilio/Telnyx Media Streams).
        // Socket.io ignore ces chemins (son propre préfixe est /socket.io/).
        server.on('upgrade', (req, socket, head) => {
            let url;
            try { url = new URL(req.url, 'http://localhost'); } catch { return; }
            // Telnyx passe les paramètres après « ? », Twilio dans le chemin (il refuse « ? »)
            const match = url.pathname.match(/^\/telephony\/ws\/media(?:\/([^/]+)\/([^/]+)\/([^/]+))?$/);
            if (!match) return; // pas pour nous : socket.io gère le reste
            const read = (value, name) => {
                if (value === undefined) return url.searchParams.get(name);
                try { return value === '-' ? null : decodeURIComponent(value); } catch { return null; }
            };
            const params = { token: read(match[1], 'token'), provider: read(match[2], 'provider'), callId: read(match[3], 'call') };
            wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, params));
        });

        // Test vocal depuis le navigateur : audio PCM 16 kHz en binaire sur la session socket.io
        // existante (déjà protégée par la session équipe).
        io.on('connection', (socket) => {
            let testSession = null;
            const emit = (event, data) => {
                if (event === 'audio') socket.emit('tel:test:audio', data);
                else if (event === 'interrupt') socket.emit('tel:test:interrupt');
                else if (event === 'transcript') socket.emit('tel:test:transcript', data);
                else if (event === 'live') socket.emit('tel:test:live', data);
                else if (event === 'end') socket.emit('tel:test:end', data);
                else if (event === 'error') socket.emit('tel:test:error', data);
            };
            socket.on('tel:test:start', async (opts, ack) => {
                try {
                    if (testSession) engine.stopBrowserSession(testSession.sessionId);
                    const r = await engine.startBrowserSession({ emit, ...(opts || {}) });
                    if (r.error) { ack?.({ error: r.error }); return; }
                    testSession = r;
                    ack?.({ ok: true, sessionId: r.sessionId, callId: r.callId });
                } catch (e) { ack?.({ error: e.message }); }
            });
            socket.on('tel:test:audio', (buf) => {
                if (testSession) engine.browserAudio(testSession.sessionId, Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
            });
            socket.on('tel:test:stop', (ack) => {
                if (testSession) { engine.stopBrowserSession(testSession.sessionId); testSession = null; }
                ack?.({ ok: true });
            });
            socket.on('disconnect', () => {
                if (testSession) { engine.stopBrowserSession(testSession.sessionId); testSession = null; }
                if (diagStt) { try { diagStt.h.close(); } catch { /* fermé */ } diagStt = null; }
            });

            // ---------- Diagnostic : ping temps réel ----------
            socket.on('tel:diag:ping', (ack) => ack?.({ t: Date.now() }));

            // ---------- Diagnostic : reconnaissance micro (Deepgram seul) ----------
            let diagStt = null;
            socket.on('tel:diag:stt:start', (ack) => {
                try {
                    if (diagStt) { try { diagStt.h.close(); } catch { /* fermé */ } diagStt = null; }
                    const c = cfg();
                    // Fournisseur d'écoute actif : Inworld STT-1 (défaut) ou Deepgram (si réactivé)
                    const useDeepgram = c.stt.provider === 'deepgram';
                    if (useDeepgram && !c.stt.deepgramApiKey) { ack?.({ error: 'Deepgram est sélectionné mais sa clé API est manquante (Voix & écoute).' }); return; }
                    if (!useDeepgram && !(c.stt.inworldApiKey || c.voice.inworldApiKey)) { ack?.({ error: 'Inworld STT-1 nécessite une clé API Inworld (Voix & écoute).' }); return; }
                    const sttClient = useDeepgram ? deepgram : sttInworld;
                    const sttModel = useDeepgram ? c.stt.model : (c.stt.inworldModel || 'inworld/inworld-stt-1');
                    const transcripts = [];
                    let opened = false, lastError = '';
                    const h = sttClient.openStream({ model: sttModel, language: c.stt.language, encoding: 'linear16', sampleRate: 16000 }, {
                        onOpen: () => { opened = true; socket.emit('tel:diag:stt:open'); },
                        onTranscript: ({ text, final }) => {
                            if (!text) return;
                            if (final) transcripts.push(text);
                            socket.emit('tel:diag:stt:live', { text, interim: !final });
                        },
                        onError: (e) => { lastError = e?.message || String(e); socket.emit('tel:diag:stt:error', { error: lastError }); },
                        onClose: () => { }
                    });
                    diagStt = { h, transcripts, isOpen: () => opened, getError: () => lastError };
                    ack?.({ ok: true });
                } catch (e) { ack?.({ error: e.message }); }
            });
            socket.on('tel:diag:stt:audio', (buf) => {
                if (diagStt) diagStt.h.send(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
            });
            socket.on('tel:diag:stt:stop', (ack) => {
                if (!diagStt) { ack?.({ error: 'aucun flux en cours' }); return; }
                const d = diagStt; diagStt = null;
                try { d.h.finish(); } catch { /* fermé */ }
                setTimeout(() => {
                    try { d.h.close(); } catch { /* fermé */ }
                    ack?.({ ok: true, transcripts: d.transcripts, opened: d.isOpen(), error: d.getError() || undefined });
                }, 700);
            });
        });

        campaigns.start();
        logger.info('[TELEPHONY] Module Téléphonie IA attaché (routes, flux audio, campagnes).');
    }

    return { attach, publicRouter, store, engine, campaigns, notifier, inworld, deepgram, voiceBrain, sms, voicemail };
}

module.exports = { createTelephony };
