'use strict';
// Captcha 100 % local : image SVG dessinée trait par trait (aucun texte dans le fichier),
// réponse gardée côté serveur, valable une seule fois pendant quelques minutes.
const crypto = require('crypto');

// Lettres et chiffres sans ambiguïté (pas de O/0, I/1/L, S/5, B/8, Z/2), sur une grille 4 x 6
const GLYPHS = {
    A: [[[0, 6], [2, 0], [4, 6]], [[0.8, 3.9], [3.2, 3.9]]],
    C: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]],
    E: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3, 3]]],
    F: [[[4, 0], [0, 0], [0, 6]], [[0, 3], [3, 3]]],
    H: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]],
    K: [[[0, 0], [0, 6]], [[4, 0], [0, 3.6]], [[1.4, 2.4], [4, 6]]],
    M: [[[0, 6], [0, 0], [2, 3.4], [4, 0], [4, 6]]],
    N: [[[0, 6], [0, 0], [4, 6], [4, 0]]],
    P: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]]],
    R: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]], [[2, 3], [4, 6]]],
    T: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]],
    U: [[[0, 0], [0, 5], [1, 6], [3, 6], [4, 5], [4, 0]]],
    V: [[[0, 0], [2, 6], [4, 0]]],
    W: [[[0, 0], [0.9, 6], [2, 2.4], [3.1, 6], [4, 0]]],
    X: [[[0, 0], [4, 6]], [[4, 0], [0, 6]]],
    Y: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]],
    3: [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [1.4, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
    4: [[[3, 6], [3, 0], [0, 4], [4, 4]]],
    6: [[[3.5, 0], [1.5, 0.8], [0, 3], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3], [1, 3], [0, 4]]],
    7: [[[0, 0], [4, 0], [1.4, 6]]],
    9: [[[4, 2], [3, 3], [1, 3], [0, 2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 3], [2.5, 5.2], [0.5, 6]]]
};
const ALPHABET = Object.keys(GLYPHS);
const LENGTH = 5;
const WIDTH = 280;
const HEIGHT = 90;
const TTL_MS = 3 * 60000;
const MAX_PENDING = 2000;
const INKS = ['#1e293b', '#1d4ed8', '#15803d', '#475569'];

const rnd = (min, max) => min + (crypto.randomInt(0, 10000) / 10000) * (max - min);
const any = (list) => list[crypto.randomInt(list.length)];
const n = (v) => v.toFixed(1);

function pickText() {
    return Array.from({ length: LENGTH }, () => any(ALPHABET)).join('');
}

// Place un caractère (taille, inclinaison, rotation) puis redécoupe chaque trait avec un léger tremblé
function glyphStrokes(char, index, wave) {
    const cell = (WIDTH - 24) / LENGTH;
    const cx = 12 + cell * (index + 0.5) + rnd(-4, 4);
    const cy = HEIGHT / 2 + rnd(-7, 7);
    const scale = rnd(6.6, 7.8);
    const angle = rnd(-0.3, 0.3);
    const shear = rnd(-0.2, 0.2);
    const place = ([x, y]) => {
        const dx = (x - 2) * scale + shear * (y - 3) * scale;
        const dy = (y - 3) * scale;
        const px = cx + dx * Math.cos(angle) - dy * Math.sin(angle);
        const py = cy + dx * Math.sin(angle) + dy * Math.cos(angle);
        return [px + Math.sin(py / 11 + wave) * 1.6, py + Math.sin(px / 17 + wave) * 2.4];
    };
    return GLYPHS[char].map((line) => {
        const points = [];
        for (let i = 0; i < line.length - 1; i++) {
            const [a, b] = [line[i], line[i + 1]];
            const parts = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.6));
            for (let k = 0; k < parts; k++) {
                const [x, y] = place([a[0] + (b[0] - a[0]) * k / parts, a[1] + (b[1] - a[1]) * k / parts]);
                points.push([x + rnd(-0.8, 0.8), y + rnd(-0.8, 0.8)]);
            }
        }
        points.push(place(line[line.length - 1]));
        const d = points.map(([x, y], i) => `${i ? 'L' : 'M'}${n(x)} ${n(y)}`).join('');
        return `<path d="${d}" stroke="${any(INKS)}" stroke-width="${n(rnd(3.1, 3.9))}"/>`;
    });
}

function draw(text) {
    const wave = rnd(0, 6);
    const strokes = [...text].flatMap((char, i) => glyphStrokes(char, i, wave));
    for (let i = 0; i < 5; i++) {
        strokes.push(`<path d="M${n(rnd(-10, 60))} ${n(rnd(5, 85))}C${n(rnd(60, 130))} ${n(rnd(-10, 100))} ${n(rnd(150, 220))} ${n(rnd(-10, 100))} ${n(rnd(225, 290))} ${n(rnd(5, 85))}" stroke="${any(INKS)}" stroke-width="${n(rnd(1.4, 2.4))}" stroke-opacity="${n(rnd(0.5, 0.75))}"/>`);
    }
    // Ordre mélangé : l'ordre des traits dans le fichier ne dit rien de l'ordre des caractères
    for (let i = strokes.length - 1; i > 0; i--) {
        const j = crypto.randomInt(i + 1);
        [strokes[i], strokes[j]] = [strokes[j], strokes[i]];
    }
    const dots = Array.from({ length: 70 }, () =>
        `<circle cx="${n(rnd(2, WIDTH - 2))}" cy="${n(rnd(2, HEIGHT - 2))}" r="${n(rnd(0.6, 1.6))}" fill="${any(INKS)}" fill-opacity="${n(rnd(0.15, 0.5))}"/>`).join('');
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`
        + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f2f6fd"/><stop offset="1" stop-color="#dde7f7"/></linearGradient></defs>'
        + `<rect width="${WIDTH}" height="${HEIGHT}" fill="url(#g)"/>${dots}`
        + `<g fill="none" stroke-linecap="round" stroke-linejoin="round">${strokes.join('')}</g></svg>`;
}

function createCaptcha({ now = Date.now, pick = pickText } = {}) {
    const pending = new Map();

    function create() {
        for (const [id, challenge] of pending) if (challenge.expiresAt < now()) pending.delete(id);
        while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value);
        const id = crypto.randomBytes(16).toString('hex');
        const text = pick();
        pending.set(id, { text, expiresAt: now() + TTL_MS });
        return { id, svg: draw(text) };
    }

    // Usage unique : le défi disparaît, que la réponse soit bonne ou non
    function check(id, answer) {
        const challenge = pending.get(id);
        pending.delete(id);
        if (!challenge || challenge.expiresAt < now()) return false;
        return String(answer || '').replace(/\s+/g, '').toUpperCase() === challenge.text;
    }

    return { create, check };
}

module.exports = { createCaptcha, TTL_MS, LENGTH };
