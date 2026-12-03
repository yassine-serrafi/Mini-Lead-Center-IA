'use strict';
// Journaux lisibles et sans secret : le détail des erreurs est gardé, jamais l'objet complet
// (une erreur réseau transporte les en-têtes avec les clés).
const util = require('util');
const winston = require('winston');

const SECRETS = [
    /sk-[A-Za-z0-9_*-]{8,}/g,                // clés OpenAI
    /\d{6,12}:[A-Za-z0-9_-]{30,}/g,          // jetons de bot Telegram (aussi dans les adresses /bot123:ABC/)
    /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /\bEA[A-Za-z0-9]{30,}/g,                  // tokens de l'API Meta (WhatsApp)
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
];
const redact = (text) => SECRETS.reduce((out, pattern) => out.replace(pattern, '[secret]'), String(text));

function describeError(error) {
    const status = error.response?.status || error.response?.statusCode || error.output?.statusCode;
    const detail = error.response?.data?.error?.message || error.response?.body?.description;
    return [error.stack || error.message || error.name, status ? `(code ${status})` : '', typeof detail === 'string' ? detail : '']
        .filter(Boolean).join(' ');
}

function show(value) {
    if (value instanceof Error || value?.isAxiosError) return describeError(value);
    if (typeof value === 'string') return value;
    return util.inspect(value, { depth: 2, breakLength: Infinity, maxStringLength: 500, maxArrayLength: 20 });
}

// Remplace les repères %O, %s… par le contenu, puis retire les secrets
function formatMessage(message, args = []) {
    const rest = [...args];
    return redact(String(message).replace(/%[sdOoj]/g, (token) => (rest.length ? show(rest.shift()) : token)));
}

const safeFormat = winston.format((info) => {
    info.message = formatMessage(info.message, info[Symbol.for('splat')] || []);
    // Sans repère, winston recopie les champs de l'erreur dans l'entrée : on ne garde que le texte
    for (const key of Object.keys(info)) if (!['level', 'message', 'stack'].includes(key)) delete info[key];
    if (info.stack) info.stack = redact(info.stack);
    return info;
});

module.exports = { redact, formatMessage, safeFormat };
