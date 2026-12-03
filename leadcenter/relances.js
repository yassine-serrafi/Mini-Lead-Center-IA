// Relances automatiques.
// Thomas décide au moment où il répond s'il faudra revenir vers la personne, et écrit le texte tout de suite :
// l'envoi plus tard ne coûte aucun appel à l'IA. Tout nouveau message (personne ou équipe) annule la relance.
// Deux relances au maximum sans réponse. Conservées dans data/relances.json (survivent aux redémarrages).
const fs = require('fs');

const HOUR = 3600000;
const LIMITS = { minDelayH: 1, maxDelayH: 168, minGapH: 24, maxPer14Days: 4, maxLateH: 48, maxText: 400 };
const DEFAULT_WINDOW = { startHour: 9, endHour: 20, sunday: false };

// Fuseau d'après l'indicatif du numéro (les villes ouvertes sont en France : Paris par défaut)
const TIMEZONES = {
    262: 'Indian/Reunion', 590: 'America/Guadeloupe', 594: 'America/Cayenne', 596: 'America/Martinique',
    212: 'Africa/Casablanca', 213: 'Africa/Algiers', 216: 'Africa/Tunis', 32: 'Europe/Brussels', 41: 'Europe/Zurich', 33: 'Europe/Paris'
};
function timezoneFor(phone) {
    const d = String(phone || '').replace(/\D/g, '');
    return TIMEZONES[d.slice(0, 3)] || TIMEZONES[d.slice(0, 2)] || 'Europe/Paris';
}

function isAllowedTime(ts, tz, window = DEFAULT_WINDOW) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ts));
    const get = type => parts.find(p => p.type === type).value;
    if (!window.sunday && get('weekday') === 'Sun') return false;
    const hour = Number(get('hour'));
    return hour >= window.startHour && hour < window.endHour;
}

// Premier moment convenable à partir de `ts` (au quart d'heure près)
function nextAllowedTime(ts, tz, window = DEFAULT_WINDOW) {
    if (isAllowedTime(ts, tz, window)) return ts;
    const quarter = HOUR / 4;
    let t = Math.ceil(ts / quarter) * quarter;
    for (let i = 0; i < 4 * 24 * 8; i++, t += quarter) if (isAllowedTime(t, tz, window)) return t;
    return ts;
}

// La personne demande à ne plus être contactée (filet gratuit, en plus du jugement de Thomas)
const OPT_OUT = [
    /^\s*stop(\s+(svp|merci|s['’]il vous pla[iî]t))?[\s.!]*$/i,
    /\b(me|m['’]) ?(contactez|écrivez|relancez|envoyez)( [^.!?]{0,20})? plus\b(?!\s+(tard|tôt))/i,
    /\bne plus (me |m['’])(contacter|écrire|relancer|envoyer)/i,
    /\b(arrêtez|arrête|cessez) de (me (relancer|contacter|écrire|envoyer)|m['’](écrire|envoyer|contacter|harceler))/i,
    /\bje (ne )?veux plus (recevoir (de |vos )?messages|être (contacté|relancé))/i,
    /\blaissez[- ]moi tranquille\b/i,
    /\b(désabonnez|désinscrivez)[- ]moi\b/i
];
const isOptOut = text => OPT_OUT.some(re => re.test(String(text || '')));

// Ajoute à une liste les relances d'un tour. items : [{ delaiHeures, texte }]
function schedule(items, { now, tz, window }) {
    const out = [];
    for (const item of (items || []).slice(0, 2)) {
        let delay = Math.min(Math.max(Number(item.delaiHeures) || 24, LIMITS.minDelayH), LIMITS.maxDelayH);
        let at = now + delay * HOUR;
        if (out.length) at = Math.max(at, out[0].dueAt + LIMITS.minGapH * HOUR);
        out.push({ step: out.length + 1, texte: String(item.texte).slice(0, LIMITS.maxText), dueAt: nextAllowedTime(at, tz, window) });
    }
    return out;
}

// Au moment d'envoyer : tout est revérifié (gratuitement). Renvoie { action: 'send'|'wait'|'cancel', reason }
function decide(entry, { history = [], contact = null, lead = null, cases = [], previous = null, optedOut = false, now = Date.now(), tz = 'Europe/Paris', window = DEFAULT_WINDOW } = {}) {
    const cancel = reason => ({ action: 'cancel', reason });
    if (optedOut) return cancel('la personne ne souhaite plus être contactée');
    if (!contact) return cancel('contact supprimé');
    if (contact.status === 'closed') return cancel('conversation close');
    if (contact.aiEnabled === false) return cancel('Thomas est coupé pour ce contact');
    if (lead && lead.stage === 'pas_interesse') return cancel('pas intéressé');
    if (lead && (lead.stageHistory || []).some(h => h.at > entry.createdAt && String(h.by || '').startsWith('equipe'))) {
        return cancel("l'équipe a changé l'étape du dossier");
    }
    if ((entry.caseIds || []).length && entry.caseIds.every(id => !cases.some(c => c.id === id && c.status === 'ouvert'))) {
        return cancel('le problème est clos');
    }
    const after = history.filter(m => (m.timestamp || 0) > entry.refTs);
    if (after.some(m => m.from === 'client')) return cancel('la personne a répondu');
    if (after.some(m => m.by === 'operateur')) return cancel("l'équipe a écrit");
    const last = [...history].reverse().find(m => m.from !== 'system');
    if (!last || last.from === 'client') return cancel('la personne attend une réponse');
    if (entry.step > 1) {
        if (!previous || previous.status === 'annulee' || previous.status === 'echec') return cancel('première relance non envoyée');
        if (previous.status !== 'envoyee') return { action: 'wait', reason: 'première relance pas encore partie' };
        if (now - previous.sentAt < LIMITS.minGapH * HOUR) return { action: 'wait', reason: 'trop proche de la première' };
    }
    if (now - entry.dueAt > LIMITS.maxLateH * HOUR) return cancel('trop tard pour être utile');
    if (!isAllowedTime(now, tz, window)) return { action: 'wait', reason: 'hors des horaires' };
    return { action: 'send' };
}

function createRelanceStore({ file, writeJSON, logger = console }) {
    let state = { list: [], optOut: {} };
    if (fs.existsSync(file)) {
        try {
            const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
            if (raw && Array.isArray(raw.list)) state = { list: raw.list, optOut: raw.optOut || {} };
        } catch (e) { logger.error(`[RELANCES] Lecture impossible : ${e.message}`); }
    }
    // Interrompu pendant un envoi : considéré comme envoyé, jamais deux fois le même message
    state.list.forEach(r => { if (r.status === 'envoi') { r.status = 'envoyee'; r.sentAt = r.sentAt || Date.now(); } });
    const save = () => { state.list = state.list.slice(-500); writeJSON(file, state); };
    const pending = () => state.list.filter(r => r.status === 'prevue').sort((a, b) => a.dueAt - b.dueAt);

    function cancel(jid, reason) {
        const hit = state.list.filter(r => r.jid === jid && r.status === 'prevue');
        hit.forEach(r => { r.status = 'annulee'; r.reason = reason; });
        if (hit.length) save();
        return hit.length;
    }

    // Remplace le plan précédent. Renvoie les relances prévues (vide si refus, plafond ou rien d'utile).
    function plan(jid, items, { now = Date.now(), refTs = now, phone = '', window = DEFAULT_WINDOW, caseIds = [] } = {}) {
        cancel(jid, 'remplacée par un nouveau plan');
        if (state.optOut[jid]) return [];
        const recent = state.list.filter(r => r.jid === jid && r.status === 'envoyee' && now - r.sentAt < 14 * 24 * HOUR).length;
        const room = Math.max(0, LIMITS.maxPer14Days - recent);
        const tz = timezoneFor(phone);
        const entries = schedule(items, { now, tz, window }).slice(0, room).map(e => ({
            id: `R${now.toString(36)}${e.step}${Math.floor(Math.random() * 1296).toString(36)}`,
            jid, phone, tz, ...e, refTs, caseIds, createdAt: now, status: 'prevue'
        }));
        if (entries.length) { state.list.push(...entries); save(); }
        return entries;
    }

    function optOut(jid, now = Date.now()) {
        state.optOut[jid] = state.optOut[jid] || now;
        cancel(jid, 'la personne ne souhaite plus être contactée');
        save();
    }

    function update(id, changes) {
        const r = state.list.find(x => x.id === id);
        if (!r) return null;
        Object.assign(r, changes);
        save();
        return r;
    }

    return {
        plan, cancel, optOut, update, pending,
        isOptedOut: jid => !!state.optOut[jid],
        previousOf: entry => state.list.find(r => r.jid === entry.jid && r.createdAt === entry.createdAt && r.step === entry.step - 1) || null,
        recent: (n = 20) => state.list.filter(r => r.status !== 'prevue').slice(-n).reverse(),
        remove(jid) { state.list = state.list.filter(r => r.jid !== jid); save(); }, // le refus de contact est conservé
        reset() { state = { list: [], optOut: state.optOut }; save(); }
    };
}

module.exports = { createRelanceStore, decide, schedule, nextAllowedTime, isAllowedTime, timezoneFor, isOptOut, LIMITS, DEFAULT_WINDOW };
