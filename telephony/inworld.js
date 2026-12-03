'use strict';
// Client Inworld (synthèse vocale) : liste des voix réellement disponibles, test de
// connexion, synthèse ponctuelle (échantillons) et synthèse en flux (conversations).
// API : POST /tts/v1/voice (JSON, audio base64) et POST /tts/v1/voice:stream (NDJSON).
// Authentification : Basic <clé Base64 du portail>. Aucune clé n'est jamais journalisée.
const axios = require('axios');

const BASE = 'https://api.inworld.ai';

// La clé « Basic (Base64) » du portail Inworld est DÉJÀ encodée : l'encoder une seconde fois la rend
// inconnue d'Inworld (401). Seule la forme brute « identifiant:secret » doit être encodée.
function authHeader(apiKey) {
    const key = String(apiKey).trim().replace(/^Basic\s+/i, '');
    return { Authorization: `Basic ${key.includes(':') ? Buffer.from(key).toString('base64') : key}` };
}

function errText(e) {
    const d = e?.response?.data;
    if (Buffer.isBuffer(d)) { try { return JSON.parse(d.toString('utf8')).error || d.toString('utf8').slice(0, 200); } catch { return `HTTP ${e.response?.status}`; } }
    return d?.error?.message || d?.error || d?.message || e.message || 'Erreur inconnue';
}

function createInworld({ getKey, logger = console, http = axios }) {

    // Liste des voix réellement disponibles sur le compte
    async function listVoices() {
        const key = getKey();
        if (!key) return { ok: false, error: 'non_configure' };
        try {
            const res = await http.get(`${BASE}/tts/v1/voices`, { headers: authHeader(key), timeout: 20000, params: { languageCode: 'fr-FR' } });
            const voices = (res.data?.voices || res.data || []).map(v => ({
                voiceId: v.voiceId || v.id || v.name,
                name: v.displayName || v.name || v.voiceId,
                gender: String(v.gender || '').toLowerCase(),
                languages: v.languages || v.languageCodes || [],
                description: v.description || ''
            })).filter(v => v.voiceId);
            return { ok: true, voices };
        } catch (e) {
            logger.warn(`[TELEPHONY] Inworld voix : ${errText(e)}`);
            return { ok: false, error: errText(e) };
        }
    }

    // Test de connexion : la liste des voix suffit (aucune consommation de caractères)
    async function testConnection() {
        const r = await listVoices();
        return r.ok ? { ok: true, detail: `${r.voices.length} voix disponibles` } : r;
    }

    // Synthèse ponctuelle — pour les échantillons dans l'interface.
    // Renvoie { ok, audio (Buffer), encoding, chars }
    async function synthesize({ text, voiceId, model, speakingRate, temperature, encoding = 'MP3', sampleRate = 24000 }) {
        const key = getKey();
        if (!key) return { ok: false, error: 'non_configure' };
        const audioConfig = { audioEncoding: encoding, sampleRateHertz: sampleRate };
        if (speakingRate && speakingRate !== 1) audioConfig.speakingRate = speakingRate;
        const body = { text: String(text).slice(0, 2000), voiceId, modelId: model, audioConfig };
        if (temperature != null) body.temperature = temperature;
        try {
            const res = await http.post(`${BASE}/tts/v1/voice`, body, { headers: { ...authHeader(key), 'Content-Type': 'application/json' }, timeout: 30000 });
            const b64 = res.data?.audioContent;
            if (!b64) return { ok: false, error: 'Réponse Inworld sans audio.' };
            return { ok: true, audio: Buffer.from(b64, 'base64'), encoding, chars: body.text.length };
        } catch (e) {
            logger.warn(`[TELEPHONY] Inworld synthèse : ${errText(e)}`);
            return { ok: false, error: errText(e) };
        }
    }

    // Synthèse en flux (NDJSON : une ligne JSON par fragment, audio base64 dans result.audioContent).
    // onAudio(Buffer) est appelé pour chaque fragment ; renvoyé à la fin : { ok, chars }.
    // signal : AbortSignal pour couper la synthèse en cas d'interruption de l'interlocuteur.
    async function synthesizeStream({ text, voiceId, model, speakingRate, temperature, encoding = 'MULAW', sampleRate = 8000, onAudio, signal }) {
        const key = getKey();
        if (!key) return { ok: false, error: 'non_configure' };
        const audioConfig = { audioEncoding: encoding, sampleRateHertz: sampleRate };
        if (speakingRate && speakingRate !== 1) audioConfig.speakingRate = speakingRate;
        const body = { text: String(text).slice(0, 2000), voiceId, modelId: model, audioConfig };
        if (temperature != null) body.temperature = temperature;
        try {
            const res = await http.post(`${BASE}/tts/v1/voice:stream`, body, {
                headers: { ...authHeader(key), 'Content-Type': 'application/json' },
                responseType: 'stream', timeout: 60000, signal
            });
            let rest = '';
            let done = false;
            await new Promise((resolve, reject) => {
                res.data.on('data', (chunk) => {
                    rest += chunk.toString('utf8');
                    let idx;
                    while ((idx = rest.indexOf('\n')) >= 0) {
                        const line = rest.slice(0, idx).trim(); rest = rest.slice(idx + 1);
                        if (!line) continue;
                        try {
                            const obj = JSON.parse(line);
                            const b64 = obj?.result?.audioContent;
                            if (b64 && onAudio) onAudio(Buffer.from(b64, 'base64'));
                        } catch { /* fragment incomplet : ignoré */ }
                    }
                });
                res.data.on('end', () => { done = true; resolve(); });
                res.data.on('error', reject);
            });
            return { ok: done, chars: body.text.length };
        } catch (e) {
            if (axios.isCancel?.(e) || e.code === 'ERR_CANCELED' || e.name === 'CanceledError') return { ok: false, cancelled: true, chars: 0 };
            logger.warn(`[TELEPHONY] Inworld flux : ${errText(e)}`);
            return { ok: false, error: errText(e) };
        }
    }

    return { listVoices, testConnection, synthesize, synthesizeStream };
}

module.exports = { createInworld };
