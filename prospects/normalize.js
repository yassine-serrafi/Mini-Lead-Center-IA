// Lecture d'une ligne de feuille : correspondance des colonnes, nettoyage, dates et clés anti-doublon.
// Module « Prospects » : indépendant de Thomas, aucun appel à une IA.
const crypto = require('crypto');

const STATUSES = {
    a_contacter: 'À contacter', contacte: 'Contacté', interesse: 'Intéressé',
    a_relancer: 'À relancer', converti: 'Converti', non_interesse: 'Non intéressé'
};
const PROFILES = { client: 'Client', prestataire: 'Professionnel', inconnu: 'Non précisé' };
const FIELDS = [
    ['name', 'Nom complet'], ['firstName', 'Prénom'], ['lastName', 'Nom de famille'], ['phone', 'Téléphone'],
    ['email', 'E-mail'], ['city', 'Ville'], ['job', 'Produit / besoin'], ['profile', 'Profil (client ou professionnel)'],
    ['date', 'Date de réception'], ['campaign', 'Campagne'], ['source', 'Source'], ['form', 'Formulaire'],
    ['externalId', 'Identifiant du prospect']
];

const MAX = 200;
const clean = (v, max = MAX) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const fold = (v) => clean(v, 500).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const slug = (v) => fold(v).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const sha = (v) => crypto.createHash('sha1').update(v).digest('hex');

// Noms de colonnes reconnus (exports Facebook Lead Ads et tableaux saisis en français)
const EXACT = {
    externalId: ['id', 'lead_id', 'id_lead', 'identifiant', 'identifiant_lead', 'identifiant_du_prospect'],
    date: ['created_time', 'date', 'date_de_creation', 'date_creation', 'created_at', 'horodateur', 'timestamp', 'date_de_reception', 'date_d_inscription'],
    name: ['full_name', 'nom_complet', 'nom_et_prenom', 'nom_prenom', 'name'],
    firstName: ['first_name', 'prenom'],
    lastName: ['last_name', 'nom', 'nom_de_famille'],
    phone: ['phone_number', 'phone', 'telephone', 'tel', 'numero', 'numero_de_telephone', 'mobile', 'portable'],
    email: ['email', 'e_mail', 'mail', 'adresse_e_mail', 'adresse_email', 'adresse_mail', 'courriel'],
    city: ['city', 'ville', 'commune', 'localite'],
    job: ['metier', 'profession', 'service', 'job_title', 'activite', 'specialite', 'services', 'produit', 'besoin'],
    profile: ['profil', 'type', 'type_de_prospect', 'categorie', 'vous_etes'],
    campaign: ['campaign_name', 'campagne', 'nom_de_la_campagne'],
    source: ['source', 'origine', 'provenance'],
    form: ['form_name', 'formulaire', 'nom_du_formulaire']
};
const CONTAINS = {
    phone: ['telephone', 'phone', 'portable'], email: ['mail', 'courriel'], city: ['ville', 'commune'],
    job: ['metier', 'profession', 'specialite', 'activite', 'produit', 'besoin'], profile: ['profil', 'vous_etes', 'type_de_prospect'],
    campaign: ['campagne']
};
const TECHNICAL = /(^|_)(ad|adset|campaign|form)_id$|^is_organic$/;

// En-têtes uniques et non vides (deux colonnes de même nom restent distinctes)
function headerList(row = []) {
    const seen = {};
    return row.map((h, i) => {
        const base = clean(h, 120) || `Colonne ${i + 1}`;
        seen[base] = (seen[base] || 0) + 1;
        return seen[base] > 1 ? `${base} (${seen[base]})` : base;
    });
}

function suggestMapping(headers) {
    const mapping = {};
    const used = new Set();
    const slugs = headers.map(slug);
    const take = (field, test) => {
        if (mapping[field]) return;
        const i = slugs.findIndex((s, k) => !used.has(k) && !TECHNICAL.test(s) && test(s));
        if (i >= 0) { mapping[field] = headers[i]; used.add(i); }
    };
    for (const [field, names] of Object.entries(EXACT)) for (const n of names) take(field, s => s === n);
    for (const [field, parts] of Object.entries(CONTAINS)) for (const p of parts) take(field, s => s.includes(p));
    // « Nom » seul, sans colonne prénom, désigne la personne entière
    if (!mapping.name && mapping.lastName && !mapping.firstName) { mapping.name = mapping.lastName; delete mapping.lastName; }
    return mapping;
}

function normalizePhone(value) {
    const s = clean(value).replace(/^p:\s*/i, '');
    if (!s) return '';
    let d = s.replace(/\D/g, '');
    let out = '';
    if (s.startsWith('+') || s.startsWith('00')) {
        if (s.startsWith('00')) d = d.slice(2);
        if (/^330\d{9}$/.test(d)) d = `33${d.slice(3)}`; // +33 (0)6…
        out = d.length >= 8 ? `+${d}` : '';
    } else if (/^0[1-9]\d{8}$/.test(d)) out = `+33${d.slice(1)}`;
    else if (/^33[1-9]\d{8}$/.test(d)) out = `+${d}`;
    else if (/^[67]\d{8}$/.test(d)) out = `+33${d}`; // zéro initial perdu par le tableur
    else out = d.length >= 8 ? d : '';
    return /^\+?(?:33)?(\d)\1{7,}$/.test(out) ? '' : out; // numéros factices (000…, 111…)
}

function normalizeEmail(value) {
    const s = clean(value).toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : '';
}

// ---------- Dates ----------
function offsetAt(t, timeZone) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(t / 1000) * 1000;
}
function zoned(y, mo, d, h, mi, s, timeZone) {
    if (y < 2000 || y > 2099 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    const utc = Date.UTC(y, mo - 1, d, h, mi, s);
    let offset = offsetAt(utc, timeZone);
    offset = offsetAt(utc - offset, timeZone);
    return utc - offset;
}
function parseDate(value, timeZone = 'Europe/Paris') {
    if (typeof value === 'number') { // date Google Sheets : jours depuis le 30/12/1899, heure locale de la feuille
        if (value < 36526 || value > 73050) return null;
        const d = new Date(Math.round((value - 25569) * 86400000));
        return zoned(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), timeZone);
    }
    const s = clean(value);
    if (!s) return null;
    if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/i.test(s)) { const t = Date.parse(s); return Number.isNaN(t) ? null : t; }
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) return zoned(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), timeZone);
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\D+(\d{1,2})[:h](\d{2})(?::(\d{2}))?)?/);
    if (!m) return null;
    let day = +m[1], month = +m[2];
    if (month > 12 && day <= 12) [day, month] = [month, day]; // format américain
    return zoned(+m[3], month, day, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), timeZone);
}

// ---------- Profil ----------
// Ordre : valeur explicite de la colonne, puis réglage de la feuille, puis « professionnel / particulier »,
// puis les noms disponibles (campagne d'abord, formulaire ensuite)
function profileOf(value, fallback, ...names) {
    const v = fold(value);
    // codes stables : « prestataire » = achat professionnel, « client » = achat personnel
    if (/prestat|artisan|lead pro|commercial/.test(v)) return 'prestataire';
    if (/\bclients?\b|besoin|perso|particulier/.test(v)) return 'client';
    if (fallback === 'client' || fallback === 'prestataire') return fallback;
    if (/professionnel|entreprise|entrepreneur|societe|^pro$/.test(v)) return 'prestataire';
    if (/particulier/.test(v)) return 'client';
    for (const name of names) {
        const c = fold(name);
        if (/prestataire|artisan|professionnel/.test(c)) return 'prestataire';
        if (/\bclients?\b/.test(c)) return 'client';
    }
    return 'inconnu';
}

// ---------- Ligne ----------
function readRow(headers, row, { mapping = {}, defaults = {}, timeZone = 'Europe/Paris' } = {}) {
    const at = (field) => { const i = mapping[field] ? headers.indexOf(mapping[field]) : -1; return i >= 0 ? row[i] : ''; };
    const text = (field) => clean(at(field));

    const name = text('name') || [text('firstName'), text('lastName')].filter(Boolean).join(' ');
    const rawPhone = text('phone').replace(/^p:\s*/i, '');
    const phoneKey = normalizePhone(at('phone'));
    const email = normalizeEmail(at('email')) || text('email');
    const externalId = text('externalId').replace(/^l:\s*/i, '');
    const campaign = text('campaign') || clean(defaults.campaign);
    const form = text('form');

    let source = text('source') || clean(defaults.source);
    if (!source) {
        const p = headers.findIndex(h => slug(h) === 'platform');
        const v = p >= 0 ? fold(row[p]) : '';
        source = v === 'fb' ? 'Facebook' : v === 'ig' ? 'Instagram' : '';
    }

    const record = {
        name, phone: phoneKey || rawPhone, email, city: text('city'), job: text('job'),
        profile: profileOf(at('profile'), defaults.profile, campaign, form),
        campaign, source, form, receivedAt: parseDate(at('date'), timeZone)
    };

    const mapped = new Set(Object.values(mapping));
    const extra = {};
    headers.forEach((h, i) => {
        const v = clean(row[i], 500);
        if (v && !mapped.has(h) && !TECHNICAL.test(slug(h)) && Object.keys(extra).length < 30) extra[h] = v;
    });

    // Empreinte de la ligne : indépendante de l'ordre des colonnes
    const pairs = headers.map((h, i) => [h, clean(row[i], 500)]).filter(([, v]) => v).sort((a, b) => a[0].localeCompare(b[0]));
    const rawHash = sha(JSON.stringify(pairs));

    const keys = [];
    if (externalId) keys.push(`ext:${externalId}`);
    if (phoneKey) keys.push(`tel:${phoneKey.replace('+', '')}`);
    if (normalizeEmail(email)) keys.push(`mail:${normalizeEmail(email)}`);
    if (!keys.length) keys.push(`row:${sha(fold([name, record.city, record.job, clean(at('date')), campaign].join('|')))}`);

    return { record, extra, rawHash, keys, externalId, empty: !name && !rawPhone && !email && !externalId };
}

module.exports = { STATUSES, PROFILES, FIELDS, clean, fold, slug, headerList, suggestMapping, normalizePhone, normalizeEmail, parseDate, profileOf, readRow };
