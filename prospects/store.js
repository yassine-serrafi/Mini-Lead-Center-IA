// Base locale des prospects : dédoublonnage, statuts, notes, historique, recherche et statistiques.
// La feuille Google n'écrit jamais dans les statuts, les notes ni l'historique saisis par vous.
const fs = require('fs');
const { STATUSES, PROFILES, fold } = require('./normalize');

const DAY = 86400000;
const TZ = 'Europe/Paris';
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const dayKey = (ts) => dayFmt.format(new Date(ts)); // AAAA-MM-JJ, heure de Paris
// Décalage en jours calendaires (midi UTC : insensible aux changements d'heure)
const shiftDay = (key, n) => dayKey(Date.parse(`${key}T12:00:00Z`) + n * DAY);
const mondayOf = (key) => shiftDay(key, -((new Date(`${key}T12:00:00Z`).getUTCDay() + 6) % 7));

const FILTERS = {
    all: 'Tous les prospects', today: "Reçus aujourd'hui", yesterday: 'Reçus hier', week: 'Reçus cette semaine', month: 'Reçus ce mois-ci',
    new: 'À contacter', contacted: 'Contactés', interested: 'Intéressés', followup: 'À relancer', converted: 'Convertis', lost: 'Non intéressés',
    clients: 'Prospects clients', providers: 'Prospects professionnels'
};
const STATUS_FILTER = { new: 'a_contacter', contacted: 'contacte', interested: 'interesse', followup: 'a_relancer', converted: 'converti', lost: 'non_interesse' };

const idOf = (num) => `LEAD-${String(num).padStart(4, '0')}`;
// Plus récent d'abord ; les anciens sans date vont à la fin
const bySort = (a, b) => (b.receivedAt || 0) - (a.receivedAt || 0) || b.num - a.num;

function matchesFilter(p, filter, now = Date.now()) {
    if (STATUS_FILTER[filter]) return p.status === STATUS_FILTER[filter];
    if (filter === 'clients') return p.profile === 'client';
    if (filter === 'providers') return p.profile === 'prestataire';
    if (filter === 'all') return true;
    if (!p.receivedAt) return false;
    const key = dayKey(p.receivedAt), today = dayKey(now);
    if (filter === 'today') return key === today;
    if (filter === 'yesterday') return key === shiftDay(today, -1);
    if (filter === 'week') return key >= mondayOf(today) && key <= today;
    if (filter === 'month') return key.slice(0, 7) === today.slice(0, 7);
    return false;
}

// Recherche : nom, téléphone, e-mail, ville, métier, campagne ou identifiant
function matchesQuery(p, query) {
    const q = fold(query);
    if (!q) return true;
    const num = q.match(/^(?:lead[- ]?)?0*(\d{1,6})$/);
    if (num && p.num === Number(num[1])) return true;
    const digits = q.replace(/\D/g, '');
    if (digits.length >= 4 && !/[a-z@]/.test(q)) {
        const phone = String(p.phone || '').replace(/\D/g, '');
        if (phone.includes(digits) || (digits.startsWith('0') && phone.includes(`33${digits.slice(1)}`))) return true;
    }
    return fold([p.id, p.name, p.email, p.city, p.job, p.campaign, p.phone].join(' ')).includes(q);
}

function createProspectStore({ file, writeJSON, logger = console, now = Date.now }) {
    let state = { seq: 0, items: {}, seen: {} };
    let broken = '';
    const index = new Map(); // clé anti-doublon → identifiant

    if (fs.existsSync(file)) {
        try {
            const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
            if (!raw || typeof raw.items !== 'object') throw new Error('format inattendu');
            state = { seq: raw.seq || 0, items: raw.items, seen: raw.seen || {} };
        } catch (e) {
            // On ne réécrit jamais par-dessus un fichier illisible : les statuts et les notes seraient perdus
            broken = `Le fichier des prospects est illisible (${e.message}). Rien n'est modifié tant qu'il n'est pas réparé : ${file}`;
            logger.error(`[PROSPECTS] ${broken}`);
        }
    }
    Object.values(state.items).forEach(p => (p.keys || []).forEach(k => index.set(k, p.id)));
    // Interrompu pendant un envoi : on ne renvoie jamais tout seul (risque de doublon), vous pouvez le faire à la main
    Object.values(state.items).forEach(p => { if (p.notif?.state === 'envoi') p.notif = { ...p.notif, state: 'incertain' }; });

    const save = () => { if (!broken) writeJSON(file, state); };
    const list = () => Object.values(state.items).sort(bySort);
    const get = (ref) => {
        const s = String(ref || '').trim().toUpperCase();
        const n = s.match(/^(?:LEAD-?\s*)?0*(\d+)$/);
        return state.items[n ? idOf(Number(n[1])) : s] || null;
    };
    const log = (p, type, text, by) => { p.history.push({ at: now(), by, type, text }); if (p.history.length > 200) p.history.splice(1, p.history.length - 200); };

    const SHEET_FIELDS = ['name', 'phone', 'email', 'city', 'job', 'profile', 'campaign', 'source', 'form'];
    // Reporte les valeurs de la feuille sans jamais effacer une information connue
    function applyFields(p, record, extra) {
        const changed = [];
        for (const f of SHEET_FIELDS) {
            const v = record[f];
            if (!v || (f === 'profile' && v === 'inconnu')) continue;
            if (p[f] !== v) { p[f] = v; changed.push(f); }
        }
        if (record.receivedAt && !p.receivedAt) p.receivedAt = record.receivedAt;
        p.extra = { ...(p.extra || {}), ...extra };
        return changed;
    }
    const indexKeys = (p, keys) => {
        for (const k of keys) {
            if (!p.keys.includes(k)) p.keys.push(k);
            index.set(k, p.id);
        }
    };

    // Une ligne de feuille. N'écrit pas sur le disque : appeler commit() à la fin du lot.
    function applyRow({ sourceId, sourceName, tab, rowNumber, version = 1, parsed, initial, notify }) {
        const { record, extra, rawHash, keys } = parsed;
        const seen = state.seen[sourceId] || (state.seen[sourceId] = {});
        const known = seen[rawHash] && state.items[seen[rawHash].id];
        if (known && seen[rawHash].v === version) return { type: 'unchanged', prospect: known };

        const existing = known || state.items[keys.map(k => index.get(k)).find(Boolean)];
        if (existing) {
            const previousCampaign = existing.campaign;
            const changed = applyFields(existing, record, extra);
            indexKeys(existing, keys);
            seen[rawHash] = { id: existing.id, v: version };
            if (!changed.length) return { type: 'unchanged', prospect: existing };
            existing.updatedAt = now();
            const again = !known && changed.includes('campaign') && previousCampaign;
            log(existing, again ? 'doublon' : 'feuille', again
                ? `Nouvelle demande de la même personne (campagne « ${record.campaign} »), sans nouveau prospect`
                : `Informations mises à jour depuis « ${sourceName} »`, 'synchronisation');
            return { type: 'updated', prospect: existing };
        }
        // Une personne que vous avez déjà vue dans cette ligne mais dont la fiche a disparu : ignorée
        if (seen[rawHash]) return { type: 'unchanged', prospect: null };

        const t = now();
        const num = ++state.seq;
        const p = {
            id: idOf(num), num, name: '', phone: '', email: '', city: '', job: '', profile: 'inconnu',
            campaign: '', source: '', form: '', extra: {}, status: 'a_contacter', notes: [], history: [], keys: [],
            // Historique sans date : date inconnue (il ne doit pas compter comme « reçu aujourd'hui »)
            receivedAt: record.receivedAt && record.receivedAt <= t + 2 * DAY ? record.receivedAt : (initial ? null : t),
            createdAt: t, updatedAt: t,
            origin: { sourceId, sourceName, tab, row: rowNumber, initial: !!initial },
            notif: notify ? { state: 'en_attente', attempts: 0, nextAt: 0 } : { state: 'sans', reason: initial ? 'historique' : 'notifications désactivées' }
        };
        applyFields(p, { ...record, receivedAt: null }, extra);
        log(p, 'creation', `${initial ? 'Importé (historique)' : 'Reçu'} depuis « ${sourceName} »`, 'synchronisation');
        state.items[p.id] = p;
        indexKeys(p, keys);
        seen[rawHash] = { id: p.id, v: version };
        return { type: 'created', prospect: p };
    }

    function setStatus(ref, status, by) {
        const p = get(ref);
        if (!p) return { error: 'Prospect introuvable.' };
        if (!STATUSES[status]) return { error: 'Statut inconnu.' };
        if (broken) return { error: broken };
        if (p.status !== status) {
            log(p, 'statut', `Statut : ${STATUSES[p.status]} → ${STATUSES[status]}`, by);
            p.status = status;
            p.updatedAt = now();
            save();
        }
        return { prospect: p };
    }

    function addNote(ref, text, by) {
        const p = get(ref);
        const value = String(text || '').trim().slice(0, 2000);
        if (!p) return { error: 'Prospect introuvable.' };
        if (!value) return { error: 'La note est vide.' };
        if (broken) return { error: broken };
        p.notes.push({ at: now(), by, text: value });
        log(p, 'note', 'Note ajoutée', by);
        p.updatedAt = now();
        save();
        return { prospect: p };
    }

    function setNotif(id, patch) {
        const p = state.items[id];
        if (p) p.notif = { ...p.notif, ...patch };
    }

    // Prospects d'une liste, avec le nombre d'éléments
    const filter = (name, query = '') => list().filter(p => matchesFilter(p, name, now()) && matchesQuery(p, query));

    function stats() {
        const all = list();
        const t = now(), today = dayKey(t);
        const count = (name) => all.filter(p => matchesFilter(p, name, t)).length;
        const byStatus = Object.fromEntries(Object.keys(STATUSES).map(s => [s, all.filter(p => p.status === s).length]));
        const group = (field) => {
            const m = {};
            all.forEach(p => { const v = p[field] || 'Non renseigné'; const k = fold(v); (m[k] || (m[k] = { label: v, count: 0 })).count++; });
            return Object.values(m).sort((a, b) => b.count - a.count);
        };
        const evolution = [];
        const perDay = {};
        all.forEach(p => { if (p.receivedAt) { const k = dayKey(p.receivedAt); perDay[k] = (perDay[k] || 0) + 1; } });
        for (let i = 29; i >= 0; i--) { const k = shiftDay(today, -i); evolution.push({ day: k, count: perDay[k] || 0 }); }
        return {
            total: all.length,
            today: count('today'), yesterday: count('yesterday'), week: count('week'), month: count('month'),
            undated: all.filter(p => !p.receivedAt).length,
            byStatus,
            conversionRate: all.length ? Math.round((byStatus.converti / all.length) * 1000) / 10 : 0,
            byProfile: Object.fromEntries(Object.keys(PROFILES).map(k => [k, all.filter(p => p.profile === k).length])),
            byCity: group('city'), byJob: group('job'), bySource: group('source'), byCampaign: group('campaign'),
            evolution
        };
    }

    return { list, get, applyRow, commit: save, setStatus, addNote, setNotif, filter, stats, broken: () => broken };
}

module.exports = { createProspectStore, matchesFilter, matchesQuery, dayKey, idOf, FILTERS };
