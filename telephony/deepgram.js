'use strict';
// Client Deepgram : test de connexion (REST) et flux de reconnaissance vocale en
// temps réel (WebSocket /v1/listen). Audio μ-law 8 kHz en téléphonie, PCM 16 kHz
// pour les tests navigateur. Événements : transcript (intermédiaire/final),
// speech_started (interruption), utterance_end.
const WebSocket = require('ws');
const axios = require('axios');

const REST = 'https://api.deepgram.com/v1';
const WSS = 'wss://api.deepgram.com/v1/listen';

function createDeepgram({ getKey, getOptions, logger = console, http = axios, wsImpl = WebSocket }) {

    async function testConnection() {
        const key = getKey();
        if (!key) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get(`${REST}/projects`, { headers: { Authorization: `Token ${key}` }, timeout: 15000 });
            const count = res.data?.projects?.length ?? 0;
            return { ok: true, detail: `${count} projet(s) accessibles` };
        } catch (e) {
            const msg = e?.response?.data?.err_msg || e.message;
            logger.warn(`[TELEPHONY] Deepgram test : ${msg}`);
            return { ok: false, error: msg };
        }
    }

    // Ouvre un flux temps réel.
    // opts : { encoding: 'mulaw'|'linear16', sampleRate, language, model, interim, endpointingMs }
    // handlers : { onOpen, onTranscript({text, final, speechFinal}), onSpeechStarted, onUtteranceEnd, onError, onClose }
    // Renvoie immédiatement un handle { send(Buffer), finish(), close(), isOpen() }.
    function openStream(opts = {}, handlers = {}) {
        const key = getKey();
        const o = getOptions ? getOptions() : {};
        const params = new URLSearchParams({
            model: opts.model || o.model || 'nova-3',
            language: opts.language || o.language || 'fr',
            encoding: opts.encoding || 'mulaw',
            sample_rate: String(opts.sampleRate || 8000),
            channels: '1',
            punctuate: 'true',
            smart_format: 'true',
            interim_results: String(opts.interim !== false),
            vad_events: 'true',
            endpointing: String(opts.endpointingMs ?? 300),
            utterance_end_ms: '1200'
        });
        const url = `${WSS}?${params.toString()}`;
        const ws = new wsImpl(url, { headers: { Authorization: `Token ${key}` } });
        let opened = false;
        const state = { secondsBilled: 0, openedAt: 0 };

        ws.on('open', () => { opened = true; state.openedAt = Date.now(); handlers.onOpen?.(); });
        ws.on('message', (raw) => {
            let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
            if (msg.type === 'Results') {
                const alt = msg.channel?.alternatives?.[0];
                const text = String(alt?.transcript || '').trim();
                if (!text) return;
                handlers.onTranscript?.({ text, final: !!msg.is_final, speechFinal: !!msg.speech_final, confidence: alt?.confidence ?? null });
            } else if (msg.type === 'SpeechStarted') handlers.onSpeechStarted?.();
            else if (msg.type === 'UtteranceEnd') handlers.onUtteranceEnd?.();
            else if (msg.type === 'Error') handlers.onError?.(new Error(msg.message || 'Erreur Deepgram'));
            else if (msg.type === 'Metadata') { /* connexion confirmée */ }
        });
        ws.on('error', (e) => handlers.onError?.(e));
        ws.on('close', () => {
            if (state.openedAt) state.secondsBilled = (Date.now() - state.openedAt) / 1000;
            handlers.onClose?.(state);
        });

        return {
            isOpen: () => opened && ws.readyState === wsImpl.OPEN,
            send(buf) { if (opened && ws.readyState === wsImpl.OPEN) ws.send(buf); },
            finish() { try { if (opened) ws.send(JSON.stringify({ type: 'CloseStream' })); } catch { /* déjà fermé */ } },
            close() { try { ws.terminate(); } catch { /* déjà fermé */ } },
            stats: state
        };
    }

    return { testConnection, openStream };
}

module.exports = { createDeepgram };
