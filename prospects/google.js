// Accès Google Sheets par compte de service, en LECTURE SEULE (portée « spreadsheets.readonly ») :
// ce programme ne peut techniquement rien modifier ni supprimer dans vos feuilles.
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly';
const TOKEN_URL = 'https://oauth2.googleapis.com/token'; // adresse fixe : jamais celle écrite dans le fichier importé
const API = 'https://sheets.googleapis.com/v4/spreadsheets';

// Ne garde de la clé que le nécessaire
function parseCredentials(input) {
    let c = input;
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch (e) { throw new Error('Ce fichier n\'est pas un JSON valide.'); } }
    if (!c || c.type !== 'service_account' || !c.client_email || !c.private_key) {
        throw new Error('Ce fichier n\'est pas une clé de compte de service Google (type « service_account » attendu).');
    }
    try { crypto.createPrivateKey(c.private_key); } catch (e) { throw new Error('La clé privée du fichier est illisible.'); }
    return { type: 'service_account', client_email: String(c.client_email), private_key: String(c.private_key), project_id: String(c.project_id || '') };
}

function parseSpreadsheetUrl(input) {
    const s = String(input || '').trim();
    const id = (s.match(/\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,})/) || s.match(/^([A-Za-z0-9_-]{25,})$/) || [])[1];
    if (!id) throw new Error('Adresse de feuille non reconnue. Collez l\'adresse complète (https://docs.google.com/spreadsheets/d/…).');
    const gid = (s.match(/[#?&]gid=(\d+)/) || [])[1];
    return { spreadsheetId: id, gid: gid === undefined ? null : Number(gid) };
}

function friendlyError(e, email = '') {
    const status = e?.response?.status;
    const data = e?.response?.data;
    const msg = String(data?.error?.message || data?.error_description || data?.error || e?.message || 'Erreur inconnue');
    if (/invalid_grant|invalid jwt|account not found/i.test(msg)) return 'Google refuse la clé : vérifiez qu\'elle n\'a pas été supprimée et que l\'heure du PC est exacte.';
    if (/has not been used|is disabled|accessnotconfigured/i.test(msg)) return 'L\'API Google Sheets n\'est pas activée dans votre projet Google Cloud.';
    if (status === 403) return `Accès refusé : partagez la feuille (en « Lecteur ») avec ${email || 'l\'adresse du compte de service'}.`;
    if (status === 404) return 'Feuille introuvable : vérifiez son adresse.';
    if (/unable to parse range/i.test(msg)) return 'Onglet introuvable : il a peut-être été renommé ou supprimé.';
    if (status === 429) return 'Google limite les requêtes pour le moment : nouvel essai à la prochaine synchronisation.';
    if (!status) return `Google Sheets injoignable (${msg}).`;
    return `Erreur Google ${status} : ${msg.slice(0, 200)}`;
}

function createSheetsClient({ http, now = Date.now }) {
    let cache = null; // jeton d'accès, gardé en mémoire seulement

    async function accessToken(creds) {
        if (cache && cache.email === creds.client_email && cache.exp > now() + 60000) return cache.token;
        const iat = Math.floor(now() / 1000);
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
        const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: creds.client_email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })}`;
        const signature = crypto.createSign('RSA-SHA256').update(body).sign(creds.private_key).toString('base64url');
        const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${body}.${signature}` });
        const r = await http.post(TOKEN_URL, form.toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 });
        cache = { email: creds.client_email, token: r.data.access_token, exp: now() + (r.data.expires_in || 3600) * 1000 };
        return cache.token;
    }

    async function get(creds, url) {
        const token = await accessToken(creds);
        const r = await http.get(url, { headers: { Authorization: `Bearer ${token}` }, timeout: 30000, maxContentLength: 20 * 1024 * 1024 });
        return r.data;
    }

    // Titre, fuseau et onglets
    async function describe(creds, spreadsheetId) {
        const d = await get(creds, `${API}/${encodeURIComponent(spreadsheetId)}?fields=properties(title,timeZone),sheets(properties(title,sheetId))`);
        return {
            title: d.properties?.title || 'Feuille sans titre',
            timeZone: d.properties?.timeZone || 'Europe/Paris',
            tabs: (d.sheets || []).map(s => ({ title: s.properties.title, gid: s.properties.sheetId }))
        };
    }

    async function values(creds, spreadsheetId, tab) {
        const range = `'${String(tab).replace(/'/g, "''")}'`;
        const d = await get(creds, `${API}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`);
        return d.values || [];
    }

    return { describe, values, forget: () => { cache = null; } };
}

module.exports = { createSheetsClient, parseCredentials, parseSpreadsheetUrl, friendlyError, SCOPE };
