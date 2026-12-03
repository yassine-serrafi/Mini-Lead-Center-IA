'use strict';
// Réglages de la liaison WhatsApp. Par défaut : API officielle de Meta ; le QR code (WhatsApp Web) est éteint.
// Les secrets sont écrits dans data/whatsapp/config.json (lisible par le service seul) et jamais renvoyés en clair.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_VERSION = 'v26.0';
const MODES = ['api', 'qr'];
const newVerifyToken = () => crypto.randomBytes(24).toString('hex');
const mask = (s) => (!s ? '' : s.length <= 10 ? '••••' : `${s.slice(0, 4)}••••${s.slice(-4)}`);

// Champ par champ : ce qui est accepté, et le message si ça ne l'est pas
const RULES = {
    phoneNumberId: [/^\d{5,25}$/, 'Phone Number ID : uniquement des chiffres (ce n\'est pas le numéro de téléphone).'],
    businessAccountId: [/^\d{5,25}$/, 'WhatsApp Business Account ID : uniquement des chiffres.'],
    accessToken: [/^[A-Za-z0-9_.|-]{20,1000}$/, 'Token d\'accès : collez le token complet, sans espace.'],
    appSecret: [/^[A-Za-z0-9]{16,128}$/, 'Clé secrète de l\'application : collez-la en entier (Paramètres de l\'application → Général).'],
    graphVersion: [/^v\d{2}\.\d$/, 'Version de l\'API : forme v26.0.'],
    // Premier message : vides tant que l'équipe n'a pas de modèle approuvé
    templateName: [/^[a-z0-9_]{1,512}$/, 'Nom du modèle : tel que chez Meta (minuscules, chiffres et _).'],
    templateLanguage: [/^[a-z]{2,3}(_[A-Z]{2,4})?$/, 'Langue du modèle : le code exact chez Meta, par exemple fr ou fr_FR.']
};
const SECRETS = ['accessToken', 'appSecret'];
const REQUIRED = { phoneNumberId: 'Phone Number ID', businessAccountId: 'WhatsApp Business Account ID', accessToken: 'Token d\'accès', appSecret: 'Clé secrète de l\'application' };

function createWhatsAppConfig({ dir, logger = console }) {
    const file = path.join(dir, 'config.json');

    function write(value) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const tmp = `${file}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
        fs.renameSync(tmp, file);
    }

    function load() {
        const defaults = { mode: 'api', phoneNumberId: '', businessAccountId: '', accessToken: '', appSecret: '', verifyToken: newVerifyToken(), graphVersion: DEFAULT_VERSION, templateName: '', templateLanguage: '' };
        let saved = null;
        try {
            saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            if (e.code !== 'ENOENT') {
                logger.error(`🔥 [WHATSAPP] Réglages illisibles (${e.message}) : copie gardée en config.json.illisible.`);
                try { fs.renameSync(file, `${file}.illisible`); } catch (e2) { /* rien à garder */ }
            }
        }
        const merged = { ...defaults, ...(saved || {}) };
        if (!MODES.includes(merged.mode)) merged.mode = 'api';
        if (!merged.verifyToken) merged.verifyToken = defaults.verifyToken;
        if (!saved || saved.verifyToken !== merged.verifyToken) write(merged);
        return merged;
    }

    let config = load();

    const missing = () => Object.keys(REQUIRED).filter((k) => !config[k]).map((k) => REQUIRED[k]);

    // Un champ secret laissé vide garde sa valeur ; un identifiant vidé est effacé
    function update(input = {}) {
        const next = { ...config };
        if (input.mode !== undefined) {
            if (!MODES.includes(input.mode)) throw new Error('Méthode de connexion inconnue.');
            next.mode = input.mode;
        }
        for (const [key, [pattern, message]] of Object.entries(RULES)) {
            if (input[key] === undefined || input[key] === null) continue;
            let value = String(input[key]).trim();
            if (key === 'accessToken') value = value.replace(/^Bearer\s+/i, '');
            if (!value) {
                if (SECRETS.includes(key)) continue;
                next[key] = key === 'graphVersion' ? DEFAULT_VERSION : '';
                continue;
            }
            if (!pattern.test(value)) throw new Error(message);
            next[key] = value;
        }
        if (input.clearSecrets === true) { next.accessToken = ''; next.appSecret = ''; }
        const changedMode = next.mode !== config.mode;
        write(next);
        config = next;
        return { changedMode };
    }

    function renewVerifyToken() {
        const next = { ...config, verifyToken: newVerifyToken() };
        write(next);
        config = next;
    }

    // Ce que l'interface peut voir
    const view = () => ({
        mode: config.mode,
        phoneNumberId: config.phoneNumberId,
        businessAccountId: config.businessAccountId,
        graphVersion: config.graphVersion,
        templateName: config.templateName,
        templateLanguage: config.templateLanguage,
        verifyToken: config.verifyToken,
        hasAccessToken: !!config.accessToken,
        accessTokenMask: mask(config.accessToken),
        hasAppSecret: !!config.appSecret,
        missing: missing()
    });

    return { get: () => config, update, renewVerifyToken, view, missing, ready: () => !missing().length };
}

module.exports = { createWhatsAppConfig, DEFAULT_VERSION };
