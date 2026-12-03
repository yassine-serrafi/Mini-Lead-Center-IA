'use strict';
// Fournisseurs téléphoniques : Twilio et Telnyx.
// - testConnection : vérifie les identifiants contre l'API réelle du fournisseur
// - makeCall : déclenche un appel sortant
// - validateSignature : authenticité des webhooks entrants
// - buildAnswer : réponse au webhook d'appel entrant (TwiML / actions Telnyx)
// Les messages des flux audio (Media Streams) sont normalisés pour le moteur vocal.
const crypto = require('crypto');
const axios = require('axios');

// ============ TWILIO ============
const twilio = {
    name: 'twilio',

    async testConnection(cfg, http = axios) {
        if (!cfg.accountSid || !cfg.authToken) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}.json`, {
                auth: { username: cfg.accountSid, password: cfg.authToken }, timeout: 15000
            });
            return { ok: true, detail: `Compte « ${res.data?.friendly_name || cfg.accountSid} » (${res.data?.status || 'actif'})` };
        } catch (e) {
            return { ok: false, error: e?.response?.data?.message || e.message };
        }
    },

    // Liste les numéros du compte pour vérifier que le numéro configuré y figure bien
    async fetchNumbers(cfg, http = axios) {
        if (!cfg.accountSid || !cfg.authToken) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/IncomingPhoneNumbers.json?PageSize=100`, {
                auth: { username: cfg.accountSid, password: cfg.authToken }, timeout: 15000
            });
            const numbers = (res.data?.incoming_phone_numbers || []).map(n => n.phone_number);
            return { ok: true, numbers };
        } catch (e) {
            return { ok: false, error: e?.response?.data?.message || e.message };
        }
    },

    async makeCall(cfg, { to, webhookUrl, statusUrl, timeoutSec = 30 }, http = axios) {
        const params = new URLSearchParams({
            To: to, From: cfg.phoneNumber,
            Url: webhookUrl, Method: 'POST',
            Timeout: String(timeoutSec)
        });
        if (statusUrl) {
            params.set('StatusCallback', statusUrl);
            params.set('StatusCallbackMethod', 'POST');
            for (const event of ['initiated', 'ringing', 'answered', 'completed']) {
                params.append('StatusCallbackEvent', event);
            }
        }
        const res = await http.post(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Calls.json`,
            params.toString(), {
            auth: { username: cfg.accountSid, password: cfg.authToken },
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000
        });
        return { ok: true, callId: res.data?.sid, raw: res.data };
    },

    // X-Twilio-Signature : HMAC-SHA1(url + paramètres triés), base64
    validateSignature(cfg, { url, params, signature }) {
        if (!cfg.authToken || !signature) return false;
        let data = url;
        for (const k of Object.keys(params || {}).sort()) data += k + params[k];
        const expected = crypto.createHmac('sha1', cfg.authToken).update(data).digest('base64');
        try { return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature))); }
        catch { return false; }
    },

    // TwiML : connecte l'appel au flux audio bidirectionnel.
    // Twilio refuse les paramètres (« ?a=b ») dans l'adresse d'un <Stream> : ils passent dans le chemin.
    buildAnswer({ streamUrl }) {
        const url = new URL(streamUrl);
        const parts = ['token', 'provider', 'call'].map((k) => encodeURIComponent(url.searchParams.get(k) || '-'));
        const clean = `${url.origin}${url.pathname}/${parts.join('/')}`;
        return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${clean}" /></Connect></Response>`;
    },
    answerContentType: 'text/xml',

    // Normalise un message Media Stream entrant
    parseStreamMessage(msg) {
        if (msg.event === 'start') {
            return { type: 'start', streamId: msg.start?.streamSid, callId: msg.start?.callSid, from: msg.start?.customParameters?.from || '', to: msg.start?.customParameters?.to || '' };
        }
        if (msg.event === 'media' && msg.media?.payload) return { type: 'audio', payload: Buffer.from(msg.media.payload, 'base64'), ts: Number(msg.media.timestamp || 0) };
        if (msg.event === 'mark') return { type: 'mark', name: msg.mark?.name };
        if (msg.event === 'stop') return { type: 'stop', callId: msg.stop?.callSid };
        if (msg.event === 'connected') return { type: 'connected' };
        return { type: 'other', raw: msg };
    },
    buildAudioMessage(streamId, payloadB64) {
        return JSON.stringify({ event: 'media', streamSid: streamId, media: { payload: payloadB64 } });
    },
    buildMarkMessage(streamId, name) {
        return JSON.stringify({ event: 'mark', streamSid: streamId, mark: { name } });
    },
    buildClearMessage(streamId) {
        return JSON.stringify({ event: 'clear', streamSid: streamId });
    },
    // Lecture du statut final d'un appel (webhook StatusCallback)
    parseStatus(params) {
        return {
            callId: params.CallSid, status: params.CallStatus, // queued ringing in-progress completed busy failed no-answer canceled
            durationSec: Number(params.CallDuration || 0), from: params.From || '', to: params.To || ''
        };
    }
};

// ============ TELNYX ============
const telnyx = {
    name: 'telnyx',

    async testConnection(cfg, http = axios) {
        if (!cfg.apiKey) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get('https://api.telnyx.com/v2/balance', {
                headers: { Authorization: `Bearer ${cfg.apiKey}` }, timeout: 15000
            });
            const b = res.data?.data;
            return { ok: true, detail: b ? `Solde : ${b.balance} ${b.currency}` : 'Connexion réussie' };
        } catch (e) {
            return { ok: false, error: e?.response?.data?.errors?.[0]?.detail || e.message };
        }
    },

    // Liste les numéros du compte pour vérifier que le numéro configuré y figure bien
    async fetchNumbers(cfg, http = axios) {
        if (!cfg.apiKey) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get('https://api.telnyx.com/v2/phone_numbers?page[size]=100', {
                headers: { Authorization: `Bearer ${cfg.apiKey}` }, timeout: 15000
            });
            const numbers = (res.data?.data || []).map(n => n.phone_number);
            return { ok: true, numbers };
        } catch (e) {
            return { ok: false, error: e?.response?.data?.errors?.[0]?.detail || e.message };
        }
    },

    async makeCall(cfg, { to, webhookUrl }, http = axios) {
        const res = await http.post('https://api.telnyx.com/v2/calls', {
            connection_id: cfg.connectionId, to, from: cfg.phoneNumber,
            webhook_url: webhookUrl, webhook_url_method: 'POST',
            answering_machine_detection: 'detect'
        }, { headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' }, timeout: 20000 });
        return { ok: true, callId: res.data?.data?.call_control_id, raw: res.data?.data };
    },

    // Signature Ed25519 : telnyx-signature-ed25519 + telnyx-timestamp, clé publique du portail
    validateSignature(cfg, { rawBody, signature, timestamp, publicKey }) {
        const key = publicKey || cfg.publicKey;
        if (!key || !signature || !timestamp) return false;
        try {
            const payload = Buffer.from(`${timestamp}|${rawBody}`);
            const sig = Buffer.from(String(signature), 'base64');
            const pub = crypto.createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
            return crypto.verify(null, payload, pub, sig);
        } catch { return false; }
    },

    // Telnyx répond 200 ; l'audio se branche via l'API (answer + streaming_start) — voir actions ci-dessous
    buildAnswer() { return { status: 'ok' }; },
    answerContentType: 'application/json',

    async answerCall(cfg, callControlId, http = axios) {
        await http.post(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/answer`, {},
            { headers: { Authorization: `Bearer ${cfg.apiKey}` }, timeout: 15000 });
    },
    async startStreaming(cfg, callControlId, streamUrl, http = axios) {
        await http.post(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/streaming_start`, {
            stream_url: streamUrl, stream_track: 'inbound_track',
            stream_bidirectional_mode: 'rtp', stream_bidirectional_codec: 'PCMU'
        }, { headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' }, timeout: 15000 });
    },
    async hangup(cfg, callControlId, http = axios) {
        await http.post(`https://api.telnyx.com/v2/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {},
            { headers: { Authorization: `Bearer ${cfg.apiKey}` }, timeout: 15000 }).catch(() => { });
    },

    parseStreamMessage(msg) {
        if (msg.event === 'start') {
            return { type: 'start', streamId: msg.stream_id || msg.start?.stream_id, callId: msg.start?.call_control_id, from: '', to: '' };
        }
        if (msg.event === 'media' && (msg.media?.payload || msg.payload)) {
            return { type: 'audio', payload: Buffer.from(msg.media?.payload || msg.payload, 'base64') };
        }
        if (msg.event === 'stop') return { type: 'stop' };
        if (msg.event === 'connected') return { type: 'connected' };
        return { type: 'other', raw: msg };
    },
    buildAudioMessage(streamId, payloadB64) {
        return JSON.stringify({ event: 'media', stream_id: streamId, media: { payload: payloadB64 } });
    },
    buildMarkMessage() { return null; }, // Telnyx ne renvoie pas de mark : on suit localement
    buildClearMessage(streamId) {
        return JSON.stringify({ event: 'clear', stream_id: streamId });
    },
    // Événements webhook Telnyx (JSON)
    parseStatus(body) {
        const d = body?.data;
        return {
            callId: d?.call_control_id, eventType: d?.event_type, // call.initiated call.answered call.hangup call.streaming.started …
            from: d?.payload?.from || '', to: d?.payload?.to || '',
            durationSec: Math.round((d?.payload?.call_duration_secs || 0)),
            hangupCause: d?.payload?.hangup_cause || ''
        };
    }
};

const PROVIDERS = { twilio, telnyx };
function getProvider(name) { return PROVIDERS[name] || null; }

// Raccrochage Twilio (TwiML Hangup — pour l'arrêt d'urgence côté API)
async function hangupTwilio(cfg, callSid, http = axios) {
    await http.post(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Calls/${encodeURIComponent(callSid)}.json`,
        new URLSearchParams({ Status: 'completed' }).toString(), {
        auth: { username: cfg.accountSid, password: cfg.authToken },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000
    }).catch(() => { });
}

// twilio et telnyx sont aussi exportés directement : les webhooks les appellent ainsi
module.exports = { PROVIDERS, getProvider, hangupTwilio, twilio, telnyx };
