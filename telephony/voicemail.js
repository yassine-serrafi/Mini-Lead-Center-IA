'use strict';
// Répondeur de la ligne Twilio : un appel venu de hors de France entend une annonce en anglais
// et laisse un message. Aucune IA : Thomas ne décroche pas et rien n'est transcrit.
// L'audio est rapatrié sur le serveur (durée de conservation des enregistrements), puis
// effacé chez Twilio pour qu'il n'en reste pas une seconde copie sans limite.
const axios = require('axios');

// France métropolitaine (+33) et outre-mer : Réunion et Mayotte, Saint-Pierre-et-Miquelon,
// Guadeloupe et Antilles, Guyane, Martinique
const FRENCH = /^\+(33|262|508|590|594|596)\d{5,}$/;
const DEFAULT_GREETING = 'Hello, you have reached Mini Lead Center LLC, please leave a message after the tone.';
const VOICE = 'Polly.Matthew-Neural'; // voix d'homme, comme Thomas
const RECORDING_SID = /^RE[0-9a-f]{32}$/i;

const isFrench = (phone) => FRENCH.test(String(phone || ''));
const xml = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
const say = (text) => `<Say voice="${VOICE}" language="en-US">${xml(text)}</Say>`;
const twiml = (body) => `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
const wavSampleRate = (wav) => (wav.length > 28 && wav.toString('ascii', 0, 4) === 'RIFF' ? wav.readUInt32LE(24) : 8000);

function createVoicemail({ store, logger = console, notify = () => { }, http = axios, apiUrl = process.env.TWILIO_API_URL || '', wait = (ms) => new Promise((r) => setTimeout(r, ms)), later = (fn, ms) => setTimeout(fn, ms).unref?.() }) {
    const API = (apiUrl || 'https://api.twilio.com').replace(/\/+$/, '');
    const cfg = () => store.getConfig();
    const settings = () => ({ foreignEnabled: true, greeting: DEFAULT_GREETING, maxSeconds: 120, ...(cfg().voicemail || {}) });
    const busy = new Set();
    let onChange = () => { };

    // Numéro masqué ou inconnu : il n'est pas reconnu français, donc répondeur
    const takes = (from) => settings().foreignEnabled && !isFrench(from);

    // Réponse au webhook d'appel entrant ; base = adresse publique du serveur
    function answer({ from, callSid, base }) {
        const call = store.createCall({ direction: 'entrant', phone: from, provider: 'twilio', source: 'telephone' });
        store.updateCall(call.id, { voicemail: true, providerCallId: callSid, status: 'messagerie' });
        const s = settings();
        const hook = (name) => xml(`${base}/telephony/hooks/${name}/${cfg().webhookSecret}?call=${call.id}`);
        onChange();
        return twiml(say(s.greeting)
            + `<Record action="${hook('twilio-voicemail')}" method="POST" maxLength="${s.maxSeconds}" timeout="8" finishOnKey="#" playBeep="true"`
            + ` recordingStatusCallback="${hook('twilio-voicemail-ready')}" recordingStatusCallbackMethod="POST" recordingStatusCallbackEvent="completed" />`
            + say('Goodbye.') + '<Hangup/>');
    }
    // Après le message (obligatoire : sans « action », Twilio relirait l'annonce en boucle)
    const goodbye = () => twiml(`${say('Thank you. Goodbye.')}<Hangup/>`);

    // ---------- Audio chez Twilio ----------
    function recording(sid, suffix) {
        const c = cfg().provider.twilio;
        return { url: `${API}/2010-04-01/Accounts/${encodeURIComponent(c.accountSid)}/Recordings/${sid}.${suffix}`, auth: { username: c.accountSid, password: c.authToken } };
    }
    async function removeRemote(sid) {
        try { await http.request({ method: 'DELETE', ...recording(sid, 'json'), timeout: 20000 }); }
        catch (e) { logger.warn(`[REPONDEUR] Copie chez Twilio non effacée : ${e.message}`); }
    }
    async function download(sid) {
        for (let attempt = 1; ; attempt++) {
            try {
                const r = await http.request({ method: 'GET', ...recording(sid, 'wav'), responseType: 'arraybuffer', timeout: 30000, maxContentLength: 25 * 1048576 });
                return Buffer.from(r.data);
            } catch (e) {
                if (attempt >= 3) throw e;
                await wait(2000 * attempt);
            }
        }
    }

    async function keep(call, sid, seconds) {
        busy.add(call.id);
        try {
            const wav = await download(sid);
            if (!store.saveRecording(call.id, wav, { durationSec: seconds, sampleRate: wavSampleRate(wav) })) throw new Error('écriture impossible');
            store.updateCall(call.id, { status: 'message_vocal', durationSec: seconds, heardAt: 0, twilioRecordingSid: '', errors: [] });
            await removeRemote(sid);
            return true;
        } catch (e) {
            // La copie de Twilio est gardée : le bouton « Récupérer » réessaie
            logger.error(`[REPONDEUR] Message non rapatrié : ${e.message}`);
            store.updateCall(call.id, { status: 'message_vocal', durationSec: seconds, heardAt: 0, twilioRecordingSid: sid, errors: ['Message resté chez Twilio : récupération en échec.'] });
            return false;
        } finally { busy.delete(call.id); onChange(); }
    }

    // Twilio annonce que le message est prêt
    async function ready(callId, params = {}) {
        const call = store.getCall(callId);
        if (!call?.voicemail || call.recordingFile || call.twilioRecordingSid || busy.has(callId)) return false;
        const sid = String(params.RecordingSid || '');
        if ((params.RecordingStatus && params.RecordingStatus !== 'completed') || !RECORDING_SID.test(sid)) return false;
        if (params.CallSid && call.providerCallId && params.CallSid !== call.providerCallId) return false;
        const seconds = Number(params.RecordingDuration || 0);
        if (seconds < 1) { // raccroché au bip
            store.updateCall(callId, { status: 'sans_message' });
            await removeRemote(sid);
            onChange();
            return false;
        }
        const kept = await keep(call, sid, seconds);
        if (cfg().notifications.voicemail !== false) notify(kept ? 'voicemail' : 'voicemail_failed', { phone: call.phone, name: call.name, durationSec: seconds });
        return kept;
    }

    async function retry(callId) {
        const call = store.getCall(callId);
        if (!call?.voicemail || !call.twilioRecordingSid) return { error: 'Rien à récupérer pour cet appel.', status: 404 };
        if (busy.has(callId)) return { error: 'Récupération déjà en cours.', status: 429 };
        return (await keep(call, call.twilioRecordingSid, call.durationSec)) ? { ok: true } : { error: 'Twilio ne rend pas encore ce message.', status: 502 };
    }

    // Statut final de l'appel : l'état du répondeur n'est pas écrasé par « terminé »
    function ended(call, { durationSec = 0 } = {}) {
        if (call.endedAt) return;
        const minutes = durationSec / 60;
        const amount = Math.round(minutes * (cfg().tariffs.inboundPerMin || 0) * 100000) / 100000;
        store.updateCall(call.id, {
            endedAt: Date.now(), status: call.status === 'messagerie' ? 'sans_message' : call.status,
            cost: { telephony: amount, stt: 0, llm: 0, tts: 0, total: amount, estimated: true }
        });
        if (amount) store.addCost({ kind: 'telephony', refId: call.id, detail: 'Répondeur (appel entrant)', amount, estimated: true });
        later(() => {
            if (store.getCall(call.id)?.status === 'sans_message' && cfg().notifications.missed) notify('missed', { phone: call.phone, name: call.name });
        }, 90000);
        onChange();
    }

    // ---------- Espace équipe ----------
    const messages = () => store.listCalls({ limit: 2000 })
        .filter((c) => c.voicemail && (c.recordingFile || c.twilioRecordingSid || c.status === 'message_vocal'))
        .slice(0, 200)
        .map((c) => ({
            id: c.id, phone: c.phone, name: c.name, at: c.startedAt, durationSec: c.durationSec, heard: !!c.heardAt,
            audio: !!c.recordingFile, pending: !!c.twilioRecordingSid
        }));
    const unread = () => messages().filter((m) => !m.heard).length;
    function heard(callId) {
        const call = store.getCall(callId);
        if (!call?.voicemail) return { error: 'Message introuvable.', status: 404 };
        if (!call.heardAt) { store.updateCall(callId, { heardAt: Date.now() }); onChange(); }
        return { ok: true };
    }
    function saveSettings({ foreignEnabled, greeting, maxSeconds } = {}) {
        const patch = {};
        if (foreignEnabled !== undefined) patch.foreignEnabled = !!foreignEnabled;
        if (greeting !== undefined) {
            const text = String(greeting).trim();
            if (text.length > 500) return { error: 'Annonce trop longue : 500 caractères au plus.' };
            patch.greeting = text || DEFAULT_GREETING;
        }
        if (maxSeconds !== undefined) {
            const n = Math.round(Number(maxSeconds));
            if (!(n >= 15 && n <= 300)) return { error: 'Durée du message : entre 15 et 300 secondes.' };
            patch.maxSeconds = n;
        }
        store.saveConfig({ voicemail: patch });
        return { ok: true, settings: settings() };
    }
    const state = () => ({ settings: settings(), items: messages(), retentionDays: cfg().recording.retentionDays });

    function register(app) {
        const run = (handler) => async (req, res) => {
            try {
                const result = await handler(req);
                if (result?.error) return res.status(result.status || 400).json({ error: result.error });
                res.json(result);
            } catch (e) {
                logger.error(`[REPONDEUR] API ${req.path} : ${e.message}`);
                res.status(500).json({ error: 'Erreur interne' });
            }
        };
        const base = '/api/telephony/voicemail';
        app.get(base, run(() => state()));
        app.get(`${base}/unread`, run(() => ({ unread: unread() })));
        app.post(`${base}/settings`, run((req) => saveSettings(req.body || {})));
        app.post(`${base}/:id/heard`, run((req) => heard(req.params.id)));
        app.post(`${base}/:id/fetch`, run((req) => retry(req.params.id)));
    }

    return { takes, answer, goodbye, ready, retry, ended, messages, unread, heard, saveSettings, settings, state, register, setOnChange: (fn) => { onChange = fn; } };
}

module.exports = { createVoicemail, isFrench, DEFAULT_GREETING };
