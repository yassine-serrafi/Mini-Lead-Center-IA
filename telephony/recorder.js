'use strict';
// Enregistrement audio natif des appels : décodage G.711 μ-law, mixage des deux
// interlocuteurs sur une ligne de temps commune, écriture WAV (PCM 16 bits mono).
// Aucune dépendance externe : tout est calculé ici.

// ---------- G.711 μ-law → PCM 16 bits (table précalculée) ----------
const MULAW_TABLE = (() => {
    // Décodage G.711 μ-law (algorithme de référence, BIAS = 0x84)
    const BIAS = 0x84;
    const t = new Int16Array(256);
    for (let i = 0; i < 256; i++) {
        const u = ~i & 0xFF;
        const sign = u & 0x80;
        const exp = (u >> 4) & 0x07;
        const man = u & 0x0F;
        const sample = ((man << 3) + BIAS) << exp;
        t[i] = sign ? (BIAS - sample) : (sample - BIAS);
    }
    return t;
})();

function mulawDecode(buf) {
    const out = new Int16Array(buf.length);
    for (let i = 0; i < buf.length; i++) out[i] = MULAW_TABLE[buf[i]];
    return out;
}

// Buffer Node (PCM 16 bits LE) → Int16Array
function pcmFromBuffer(buf) {
    const n = Math.floor(buf.length / 2);
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2);
    return out;
}

// ---------- Enregistreur de session ----------
// Les deux pistes (Thomas / personne) sont déposées sur une ligne de temps
// commune (position en échantillons depuis le début de l'enregistrement).
// Le mixage (somme avec écrêtage) est calculé à l'écriture du fichier.
function createRecorder({ sampleRate = 8000, startedAt = Date.now(), maxMinutes = 15 } = {}) {
    const chunks = [];           // { off: position en échantillons, data: Int16Array }
    let endSample = 0;
    const maxSamples = sampleRate * 60 * maxMinutes;
    let truncated = false;

    function add(int16, atMs = null) {
        if (!int16 || !int16.length) return;
        const off = Math.max(0, Math.round((((atMs ?? Date.now()) - startedAt) / 1000) * sampleRate));
        if (off >= maxSamples) { truncated = true; return; }
        let data = int16;
        if (off + data.length > maxSamples) { data = data.slice(0, maxSamples - off); truncated = true; }
        chunks.push({ off, data });
        if (off + data.length > endSample) endSample = off + data.length;
    }

    function durationSec() { return endSample / sampleRate; }

    // Mixe et produit le WAV complet (en-tête RIFF + PCM 16 LE mono)
    function toWav() {
        const mixed = new Int16Array(endSample);
        for (const { off, data } of chunks) {
            for (let i = 0; i < data.length; i++) {
                const s = mixed[off + i] + data[i]; // écrêtage doux
                mixed[off + i] = s > 32767 ? 32767 : s < -32768 ? -32768 : s;
            }
        }
        const dataSize = mixed.length * 2;
        const wav = Buffer.alloc(44 + dataSize);
        wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataSize, 4); wav.write('WAVE', 8);
        wav.write('fmt ', 12); wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);                    // PCM
        wav.writeUInt16LE(1, 22);                    // mono
        wav.writeUInt32LE(sampleRate, 24);
        wav.writeUInt32LE(sampleRate * 2, 28);       // octets/s
        wav.writeUInt16LE(2, 32);                    // bloc
        wav.writeUInt16LE(16, 34);                   // bits
        wav.write('data', 36); wav.writeUInt32LE(dataSize, 40);
        for (let i = 0; i < mixed.length; i++) wav.writeInt16LE(mixed[i], 44 + i * 2);
        return wav;
    }

    return { add, durationSec, toWav, sampleRate, get truncated() { return truncated; }, get samples() { return endSample; } };
}

module.exports = { createRecorder, mulawDecode, pcmFromBuffer };
