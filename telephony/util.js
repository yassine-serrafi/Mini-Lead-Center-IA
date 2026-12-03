'use strict';
// Utilitaires purs de la téléphonie : normalisation des numéros, lecture des fichiers
// d'import (CSV, Excel, texte, copier-coller), détection des colonnes et doublons.
// Aucune dépendance au réseau ni au reste du serveur : tout est testable isolément.

const COUNTRIES = {
    FR: { code: '33', name: 'France', mobile: /^\+33[67]/, minLocal: 9, trunk: '0' },
    BE: { code: '32', name: 'Belgique' },
    CH: { code: '41', name: 'Suisse' },
    LU: { code: '352', name: 'Luxembourg' },
    MA: { code: '212', name: 'Maroc' },
    DZ: { code: '213', name: 'Algérie' },
    TN: { code: '216', name: 'Tunisie' },
    SN: { code: '221', name: 'Sénégal' },
    CI: { code: '225', name: "Côte d'Ivoire" },
    CM: { code: '237', name: 'Cameroun' },
    US: { code: '1', name: 'États-Unis / Canada' }
};

function makeId(prefix) {
    return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

// Normalise un numéro vers le format international E.164 (+33…).
// country : code ISO du pays par défaut (FR si absent). Renvoie null si invalide.
function normalizePhone(raw, country = 'FR') {
    if (raw == null) return null;
    let s = String(raw).trim();
    if (!s) return null;
    // Enlève tout sauf chiffres et + initial ; accepte le préfixe 00
    s = s.replace(/[\s.\-()']/g, '');
    if (/^00\d+$/.test(s)) s = '+' + s.slice(2);
    if (!/^\+?\d+$/.test(s)) return null;

    const def = COUNTRIES[String(country).toUpperCase()] || COUNTRIES.FR;
    if (s.startsWith('+')) {
        return /^\+[1-9]\d{6,14}$/.test(s) ? s : null;
    }
    // Numéro local avec indicatif national (0 en France)
    if (def.trunk && s.startsWith(def.trunk) && s.length === def.minLocal + 1) {
        const e164 = `+${def.code}${s.slice(def.trunk.length)}`;
        return /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null;
    }
    // Déjà international sans le + (33…, 1…)
    if (s.startsWith(def.code) && s.length >= def.minLocal + def.code.length && s.length <= 15) {
        return `+${s}`;
    }
    // 9 chiffres sans indicatif (saisie française fréquente : 612345678)
    if (def.code === '33' && s.length === 9 && /^[1-9]/.test(s)) return `+33${s}`;
    if (s.length >= 10 && s.length <= 15 && /^[1-9]/.test(s)) return `+${s}`; // probablement international
    return null;
}

// Renvoie le code ISO probable du pays d'un numéro E.164
function countryOf(e164) {
    const s = String(e164 || '');
    for (const [iso, c] of Object.entries(COUNTRIES)) {
        if (s.startsWith(`+${c.code}`)) return iso;
    }
    return '';
}

// --- Décodage texte avec détection d'encodage (UTF-8, BOM, Latin-1) ---
function decodeBuffer(buf) {
    if (!Buffer.isBuffer(buf)) return String(buf ?? '');
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.slice(3).toString('utf8');
    if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.slice(2).toString('utf16le');
    const utf8 = buf.toString('utf8');
    // Caractère de remplacement → le fichier n'était pas en UTF-8 (probablement Latin-1 / Windows-1252)
    if (utf8.includes('�')) return buf.toString('latin1');
    return utf8;
}

// --- Analyse CSV/TSV : séparateur auto, champs entre guillemets ---
function detectDelimiter(line) {
    const counts = { ';': 0, ',': 0, '\t': 0, '|': 0 };
    let inQuotes = false;
    for (const ch of line) {
        if (ch === '"') inQuotes = !inQuotes;
        if (!inQuotes && counts[ch] !== undefined) counts[ch]++;
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return best[1] > 0 ? best[0] : null;
}

function parseDelimited(text) {
    const lines = String(text || '').split(/\r\n|\r|\n/).filter(l => l.trim() !== '');
    if (!lines.length) return { rows: [], delimiter: null };
    const delimiter = detectDelimiter(lines[0]) || detectDelimiter(lines.find(l => detectDelimiter(l)) || '') || ';';
    const rows = [];
    for (const line of lines) {
        const cells = [];
        let cur = '', inQuotes = false;
        for (let i = 0; i < line.length; i++) {
            const ch = line[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (line[i + 1] === '"') { cur += '"'; i++; }
                    else inQuotes = false;
                } else cur += ch;
            } else if (ch === '"') inQuotes = true;
            else if (ch === delimiter) { cells.push(cur.trim()); cur = ''; }
            else cur += ch;
        }
        cells.push(cur.trim());
        rows.push(cells);
    }
    return { rows, delimiter };
}

// Correspondances de colonnes reconnues (en-têtes fréquents, FR + EN)
const COLUMN_ALIASES = {
    name: ['nom', 'name', 'nom complet', 'fullname', 'full name', 'contact', 'nom et prenom', 'nom et prénom'],
    firstName: ['prenom', 'prénom', 'firstname', 'first name', 'prenom '],
    lastName: ['nom de famille', 'lastname', 'last name', 'nom '],
    phone: ['telephone', 'téléphone', 'tel', 'tél', 'phone', 'mobile', 'portable', 'numero', 'numéro', 'numero de telephone', 'gsm', 'phone number'],
    email: ['email', 'e-mail', 'mail', 'courriel', 'adresse mail', 'adresse e-mail'],
    city: ['ville', 'city', 'commune', 'localite', 'localité'],
    country: ['pays', 'country'],
    job: ['metier', 'métier', 'job', 'profession', 'service', 'activite', 'activité', 'specialite', 'spécialité'],
    company: ['entreprise', 'company', 'societe', 'société', 'siret', 'structure'],
    type: ['type', 'profil', 'profile', 'categorie', 'catégorie', 'segment'],
    source: ['source', 'origine', 'provenance', 'canal'],
    notes: ['notes', 'note', 'commentaire', 'commentaires', 'remarques', 'contexte', 'observations'],
    consent: ['consentement', 'consent', 'autorisation', 'optin', 'opt-in', 'opt_in', 'rgpd', 'autorisation de contact'],
    campaign: ['campagne', 'campaign']
};

const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

function mapColumns(headerRow) {
    const mapping = {}; // index -> champ
    const foldedAliases = Object.fromEntries(
        Object.entries(COLUMN_ALIASES).map(([k, list]) => [k, list.map(fold)])
    );
    headerRow.forEach((h, i) => {
        const f = fold(h);
        if (!f) return;
        for (const [field, aliases] of Object.entries(foldedAliases)) {
            if (aliases.includes(f) && !Object.values(mapping).includes(field)) { mapping[i] = field; return; }
        }
        for (const [field, aliases] of Object.entries(foldedAliases)) {
            if (aliases.some(a => f.includes(a)) && !Object.values(mapping).includes(field)) { mapping[i] = field; return; }
        }
    });
    return mapping;
}

// Devine si la première ligne est un en-tête : peu de numéros, des mots reconnus
function looksLikeHeader(row) {
    if (!row || !row.length) return false;
    const joined = row.map(fold).join(' ');
    const aliasHits = Object.values(COLUMN_ALIASES).flat().filter(a => joined.includes(fold(a))).length;
    const phoneHits = row.filter(c => /[+0-9][\d\s.\-()]{5,}/.test(c)).length;
    return aliasHits >= 1 && phoneHits === 0;
}

const CONSENT_YES = ['oui', 'yes', '1', 'true', 'ok', 'accepte', 'accepté', 'accord', 'valide', 'validé'];
const CONSENT_NO = ['non', 'no', '0', 'false', 'refuse', 'refusé', 'stop', 'ne pas contacter'];

// Transforme les lignes brutes en contacts normalisés.
// Renvoie { contacts, stats, headerDetected, mapping, sampleInvalid }
function rowsToContacts(rows, { country = 'FR', headerMapping = null, hasHeader = false } = {}) {
    const out = [];
    const stats = { total: 0, valid: 0, invalid: 0, duplicates: 0, noConsent: 0 };
    const seen = new Set();
    const sampleInvalid = [];
    const body = hasHeader ? rows.slice(1) : rows;

    for (const row of body) {
        stats.total++;
        let c = { name: '', firstName: '', lastName: '', phone: '', email: '', city: '', country: '', job: '', company: '', type: '', source: '', notes: '', consent: null };
        if (headerMapping && Object.keys(headerMapping).length) {
            for (const [idx, field] of Object.entries(headerMapping)) c[field] = String(row[Number(idx)] ?? '').trim();
        } else {
            // Sans en-tête : une seule colonne = numéro ; plusieurs = on cherche la colonne téléphone
            const phoneIdx = row.length === 1 ? 0 : row.findIndex(cell => /[+0-9][\d\s.\-()]{5,}/.test(cell));
            if (phoneIdx >= 0) c.phone = String(row[phoneIdx] || '').trim();
            if (row.length > 1 && phoneIdx > 0) c.name = String(row[0] || '').trim();
        }
        if (!c.phone && row.length === 1) c.phone = String(row[0] || '').trim();
        if (!c.name && (c.firstName || c.lastName)) c.name = [c.firstName, c.lastName].filter(Boolean).join(' ');
        delete c.firstName; delete c.lastName;

        const e164 = normalizePhone(c.phone, country);
        if (!e164) {
            stats.invalid++;
            if (sampleInvalid.length < 20) sampleInvalid.push(c.phone || row.join(' | '));
            continue;
        }
        if (seen.has(e164)) { stats.duplicates++; continue; }
        seen.add(e164);

        const consentRaw = fold(c.consent);
        const consent = CONSENT_YES.includes(consentRaw) ? true : CONSENT_NO.includes(consentRaw) ? false : null;
        if (consent === false) stats.noConsent++;

        out.push({
            id: makeId('ct'), phone: e164, phoneCountry: countryOf(e164),
            name: c.name, email: c.email, city: c.city, country: c.country || (countryOf(e164) === 'FR' ? 'France' : ''),
            job: c.job, company: c.company, type: c.type, source: c.source, notes: c.notes,
            consent, consentAt: consent ? Date.now() : null, consentSource: consent ? 'import' : '',
            status: 'actif', createdAt: Date.now()
        });
        stats.valid++;
    }
    return { contacts: out, stats, sampleInvalid };
}

// Analyse complète d'un texte importé (CSV, TXT, copier-coller)
function parseImportText(text, opts = {}) {
    const { rows, delimiter } = parseDelimited(text);
    if (!rows.length) return { contacts: [], stats: { total: 0, valid: 0, invalid: 0, duplicates: 0, noConsent: 0 }, sampleInvalid: [], hasHeader: false, mapping: {}, columns: [], delimiter };
    const hasHeader = rows[0].length > 1 ? looksLikeHeader(rows[0]) : false;
    const mapping = hasHeader ? mapColumns(rows[0]) : {};
    const result = rowsToContacts(rows, { ...opts, headerMapping: mapping, hasHeader });
    return { ...result, hasHeader, mapping, columns: hasHeader ? rows[0] : [], delimiter, rows };
}

module.exports = {
    COUNTRIES, COLUMN_ALIASES,
    makeId, normalizePhone, countryOf, decodeBuffer,
    detectDelimiter, parseDelimited, mapColumns, looksLikeHeader,
    rowsToContacts, parseImportText, fold
};
