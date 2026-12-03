'use strict';
// Client Inworld STT-1 : reconnaissance vocale en temps réel (WebSocket
// /stt/v1/transcribe:streamBidirectional, modèle inworld/inworld-stt-1).
// Protocole (doc officielle) :
//   1er message  : { transcribeConfig: { modelId, audioEncoding: 'LINEAR16',
//                    sampleRateHertz, numberOfChannels, language, ... } }
//   audio        : { audioChunk: { content: '<base64 PCM LINEAR16 mono>' } }
//   fin de tour  : { endTurn: {} } · fin de flux : { closeStream: {} }
//   réponses     : { result: { transcription: { transcript, isFinal } } },
//                  événements speechStarted / speechStopped,
//                  erreurs : { error: { code, message } }
// Le streaming n'accepte que du PCM LINEAR16 : l'audio téléphonique μ-law 8 kHz
// est décodé puis sur-échantillonné en 16 kHz (recommandé par Inworld).
// Authentification : Basic <clé Base64 du portail> — la MÊME clé que la voix Inworld
// peut être réutilisée (droits STT + TTS sur une clé Standard).
const WebSocket = require('ws');
const { mulawDecode, pcmFromBuffer } = require('./recorder');

const WSS = 'wss://api.inworld.ai/stt/v1/transcribe:streamBidirectional';
const MODEL = 'inworld/inworld-stt-1';
const TARGET_RATE = 16000;
// Inworld recommande des fragments de 100 ms à 1 s : on regroupe à ~100 ms
const CHUNK_BYTES = TARGET_RATE * 2 * 0.1; // 3200 octets = 100 ms de PCM 16 kHz

// Sur-échantillonnage linéaire entier (8 kHz → 16 kHz : facteur 2)
function upsample(int16, factor) {
    if (factor <= 1) return int16;
    const out = new Int16Array(int16.length * factor);
    for (let i = 0; i < int16.length; i++) {
        const next = i + 1 < int16.length ? int16[i + 1] : int16[i];
        for (let f = 0; f < factor; f++) {
            out[i * factor + f] = Math.round(int16[i] + ((next - int16[i]) * f) / factor);
        }
    }
    return out;
}

// Convertit un fragment audio entrant vers PCM LINEAR16 mono 16 kHz (Buffer LE)
function toPcm16k(buf, { encoding = 'mulaw', sampleRate = 8000 } = {}) {
    let int16;
    if (encoding === 'mulaw') int16 = mulawDecode(buf);
    else int16 = pcmFromBuffer(buf); // linear16 (PCM 16 bits LE)
    if (sampleRate !== TARGET_RATE) int16 = upsample(int16, Math.round(TARGET_RATE / sampleRate));
    return Buffer.from(int16.buffer, int16.byteOffset, int16.byteLength);
}

// La clé « Basic (Base64) » du portail Inworld est DÉJÀ encodée : l'encoder une seconde fois la rend
// inconnue d'Inworld (401). Seule la forme brute « identifiant:secret » doit être encodée.
function authHeader(apiKey) {
    const key = String(apiKey).trim().replace(/^Basic\s+/i, '');
    return { Authorization: `Basic ${key.includes(':') ? Buffer.from(key).toString('base64') : key}` };
}

function createInworldStt({ getKey, getOptions, logger = console, wsImpl = WebSocket }) {

    // Test de connexion GRATUIT : poignée de main + config acceptée, aucun audio.
    // L'authentification échoue pendant la poignée de main (401) → erreur immédiate.
    function testConnection() {
        const key = getKey();
        if (!key) return Promise.resolve({ ok: false, error: 'non_configure' });
        return new Promise((resolve) => {
            let settled = false;
            const done = (r) => { if (!settled) { settled = true; try { ws.close(); } catch { /* ok */ } resolve(r); } };
            const timer = setTimeout(() => done({ ok: true, detail: 'flux STT-1 accepté par Inworld (aucun audio envoyé)' }), 4000);
            let ws;
            try {
                ws = new wsImpl(WSS, { headers: authHeader(key), handshakeTimeout: 10000 });
            } catch (e) { clearTimeout(timer); return resolve({ ok: false, error: e.message }); }
            ws.on('open', () => {
                try {
                    ws.send(JSON.stringify({ transcribeConfig: buildConfig(getOptions?.() || {}) }));
                } catch (e) { clearTimeout(timer); done({ ok: false, error: e.message }); }
            });
            ws.on('message', (raw) => {
                let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
                if (msg.error) { clearTimeout(timer); done({ ok: false, error: msg.error.message || `Erreur Inworld (code ${msg.error.code ?? '?'})` }); }
                // Tout autre message (transcription, événement) prouve que le flux est accepté
                else { clearTimeout(timer); done({ ok: true, detail: 'flux STT-1 accepté par Inworld' }); }
            });
            ws.on('error', (e) => { clearTimeout(timer); done({ ok: false, error: e.message }); });
            ws.on('close', (code) => {
                if (!settled) {
                    clearTimeout(timer);
                    if (code === 1008 || code === 1003) done({ ok: false, error: `connexion refusée (code ${code}) : vérifiez la clé API` });
                    // Fermeture propre après ouverture sans erreur = flux accepté
                    else done({ ok: true, detail: 'flux STT-1 accepté par Inworld (aucun audio envoyé)' });
                }
            });
        });
    }

    function buildConfig(o) {
        const cfg = {
            modelId: o.inworldModel || MODEL,
            audioEncoding: 'LINEAR16',
            sampleRateHertz: TARGET_RATE,
            numberOfChannels: 1,
            // VAD serveur : détection des tours adaptée à la conversation téléphonique
            // Réglables sans toucher au code : config « stt » (fin de tour)
            endOfTurnConfidenceThreshold: o.eotThreshold ?? 0.5,
            inworldSttV1Config: { vadThreshold: 0.5, minEndOfTurnSilenceWhenConfident: o.minSilenceMs ?? 200, maxTurnSilence: o.maxSilenceMs ?? 600 }
        };
        if (o.language && o.language !== 'multi') cfg.language = String(o.language).slice(0, 2);
        // Mots à reconnaître en priorité : le nom de la marque est inventé, l'écoute le déforme sinon
        cfg.prompts = [...new Set(['Mini Lead Center', 'Thomas', 'arobase', 'gmail', 'hotmail', 'yahoo', 'outlook', 'tiret du bas', ...(Array.isArray(o.prompts) ? o.prompts : [])])].slice(0, 100);
        return cfg;
    }

    // Ouvre un flux temps réel — même interface que deepgram.openStream.
    // opts : { encoding: 'mulaw'|'linear16', sampleRate, language, model }
    // handlers : { onOpen, onTranscript({text, final, speechFinal}), onSpeechStarted, onUtteranceEnd, onError, onClose }
    function openStream(opts = {}, handlers = {}) {
        const key = getKey();
        const o = getOptions ? getOptions() : {};
        const conf = buildConfig({ ...o, language: opts.language || o.language, inworldModel: opts.model || o.inworldModel });
        const ws = new wsImpl(WSS, { headers: authHeader(key), handshakeTimeout: 10000 });
        let opened = false, configured = false;
        let pending = Buffer.alloc(0);
        const state = { secondsBilled: 0, openedAt: 0 };

        function sendJson(obj) { if (opened && ws.readyState === wsImpl.OPEN) ws.send(JSON.stringify(obj)); }
        function flushPending() {
            if (!pending.length || !configured) return;
            sendJson({ audioChunk: { content: pending.toString('base64') } });
            pending = Buffer.alloc(0);
        }

        ws.on('open', () => {
            opened = true; state.openedAt = Date.now();
            try {
                ws.send(JSON.stringify({ transcribeConfig: conf }));
                configured = true;
                handlers.onOpen?.();
            } catch (e) { handlers.onError?.(e); }
        });
        ws.on('message', (raw) => {
            let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
            // Enveloppe d'erreur
            if (msg.error) { handlers.onError?.(new Error(msg.error.message || `Erreur Inworld STT (code ${msg.error.code ?? '?'})`)); return; }
            const result = msg.result || msg;
            // Transcription (interim ou finale)
            const t = result.transcription;
            if (t && typeof t.transcript === 'string') {
                const text = t.transcript.trim();
                if (text) handlers.onTranscript?.({ text, final: !!t.isFinal, speechFinal: false });
                return;
            }
            // Événements d'activité vocale (formes défensives : enveloppe result ou directe)
            const type = result.speechStarted !== undefined || msg.speechStarted !== undefined || result.type === 'speechStarted' || msg.type === 'speechStarted' ? 'speechStarted'
                : result.speechStopped !== undefined || msg.speechStopped !== undefined || result.type === 'speechStopped' || msg.type === 'speechStopped' ? 'speechStopped' : null;
            if (type === 'speechStarted') handlers.onSpeechStarted?.();
            else if (type === 'speechStopped') handlers.onUtteranceEnd?.();
            // result.usage en fin de flux : comptabilisé via secondsBilled côté session
        });
        ws.on('error', (e) => handlers.onError?.(e));
        ws.on('close', () => {
            if (state.openedAt) state.secondsBilled = (Date.now() - state.openedAt) / 1000;
            handlers.onClose?.(state);
        });

        return {
            isOpen: () => opened && ws.readyState === wsImpl.OPEN,
            send(buf) {
                if (!opened || ws.readyState !== wsImpl.OPEN) return;
                try {
                    pending = Buffer.concat([pending, toPcm16k(buf, opts)]);
                    if (pending.length >= CHUNK_BYTES) flushPending();
                } catch (e) { handlers.onError?.(e); }
            },
            finish() {
                try { flushPending(); sendJson({ closeStream: {} }); } catch { /* déjà fermé */ }
            },
            endTurn() { try { flushPending(); sendJson({ endTurn: {} }); } catch { /* déjà fermé */ } },
            close() { try { ws.terminate(); } catch { /* déjà fermé */ } },
            stats: state
        };
    }

    return { testConnection, openStream, MODEL };
}

module.exports = { createInworldStt, toPcm16k, upsample, MODEL };
