// Mémoire durable d'un contact : fiche (profil), mémo de conversation, source d'arrivée.
// Règle d'or : une information connue n'est jamais écrasée par "inconnu" ou une valeur vide.
const S = require('./schema');
const { ENTRY_REFS } = require('./entry');

const UNKNOWN = 'inconnu';

function isKnown(v) {
    if (v === undefined || v === null) return false;
    if (typeof v === 'string') return v.trim() !== '' && v.trim().toLowerCase() !== UNKNOWN;
    if (Array.isArray(v)) return v.length > 0;
    return true;
}

function cleanText(v, max = 80) {
    return String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Fusionne le profil renvoyé par le modèle avec le profil connu.
function mergeProfile(prev = {}, next = {}) {
    const out = { ...prev };
    const enumFields = {
        role: S.ROLES,
        a_un_compte: S.ACCOUNT_STATES,
        statut: S.STATUTS,
        telephone_type: S.PHONE_TYPES,
        dossier: S.DOSSIER_STATES
    };
    for (const [field, allowed] of Object.entries(enumFields)) {
        const v = next[field];
        if (isKnown(v) && allowed.includes(v)) out[field] = v;
    }
    for (const field of ['prenom', 'ville', 'langue']) {
        if (isKnown(next[field])) out[field] = cleanText(next[field], field === 'langue' ? 10 : 60);
    }
    if (Array.isArray(next.services)) {
        const merged = new Set(Array.isArray(prev.services) ? prev.services : []);
        next.services.map(S.canonicalService).filter(Boolean).forEach(s => merged.add(s));
        out.services = [...merged];
    }
    return out;
}

// Étape de l'entonnoir du lead : on n'avance que vers l'avant,
// sauf "pas_interesse" (toujours possible) et la reprise après un "pas_interesse".
function nextLeadStage(prev, next) {
    if (!next) return prev || null;
    if (next === S.LEAD_STAGE_LOST) return next;
    if (!S.LEAD_STAGES.includes(next)) return prev || null;
    if (!prev || prev === S.LEAD_STAGE_LOST) return next;
    return S.LEAD_STAGES.indexOf(next) > S.LEAD_STAGES.indexOf(prev) ? next : prev;
}

// Construit la nouvelle fiche CRM à partir de l'ancienne et du résultat de Thomas.
function updateContact(prev = {}, result = {}, { entryRef = null } = {}) {
    const next = { ...prev };
    next.profile = mergeProfile(prev.profile || {}, result.profil || {});
    // Date à laquelle la personne a déclaré avoir envoyé son dossier (sert à situer le délai)
    const dossier = next.profile.dossier;
    if (dossier === 'en_preparation') delete next.dossierSentAt;
    else if (S.DOSSIER_PENDING.includes(dossier) && !next.dossierSentAt) next.dossierSentAt = Date.now();
    if (isKnown(result.memo)) next.memo = String(result.memo).trim().slice(0, 1500);
    if (entryRef && !prev.source) next.source = entryRef;
    if (next.profile.prenom && !prev.name) next.name = next.profile.prenom;
    next.lastSeenAt = Date.now();
    return next;
}

function phoneFromJid(jid) {
    if (String(jid || '').endsWith('@lid')) return ''; // identifiant masqué par WhatsApp : ce n'est pas un numéro
    const user = String(jid || '').split('@')[0].split(':')[0];
    return /^\d{6,15}$/.test(user) ? `+${user}` : '';
}

function relativeDay(ts, now = Date.now()) {
    if (!ts) return null;
    const days = Math.floor((now - ts) / 86400000);
    if (days <= 0) return "aujourd'hui";
    if (days === 1) return 'hier';
    return `il y a ${days} jours`;
}

// Bloc [FICHE CONTACT] injecté dans le prompt.
function formatContactSheet(contact = {}, { lead = null, cases = [], isFirstMessage = false, now = Date.now() } = {}) {
    const p = contact.profile || {};
    const lines = [];
    if (isFirstMessage) lines.push('- Premier message de cette personne : aucun échange avant.');
    if (contact.source && ENTRY_REFS[contact.source]) {
        lines.push(`- Arrivée : ${ENTRY_REFS[contact.source].label} (indice, pas une certitude).`);
    }
    const first = relativeDay(contact.firstSeenAt, now);
    if (first && !isFirstMessage) lines.push(`- Premier contact : ${first}.`);
    lines.push(`- Rôle : ${p.role || UNKNOWN} | Compte Mini Lead Center : ${p.a_un_compte || UNKNOWN}`);
    const details = [];
    if (p.prenom) details.push(`Prénom : ${p.prenom}`);
    if (p.ville) details.push(`Ville : ${p.ville}`);
    if (p.services && p.services.length) details.push(`Services : ${p.services.join(', ')}`);
    if (p.statut && p.statut !== UNKNOWN) details.push(`Statut : ${p.statut}`);
    if (p.telephone_type && p.telephone_type !== UNKNOWN) details.push(`Téléphone : ${p.telephone_type}`);
    if (p.langue) details.push(`Langue : ${p.langue}`);
    if (details.length) lines.push(`- ${details.join(' | ')}`);
    if (lead && lead.stage) {
        const obj = (lead.objections || []).slice(-3).map(o => `"${o.text}"`).join(', ');
        lines.push(`- Étape du lead : ${S.LEAD_STAGE_LABELS[lead.stage] || lead.stage}${obj ? ` | Objections déjà exprimées : ${obj}` : ''}`);
    }
    if (p.dossier && S.DOSSIER_LABELS[p.dossier]) {
        const since = S.DOSSIER_PENDING.includes(p.dossier) ? relativeDay(contact.dossierSentAt, now) : null;
        lines.push(`- Commande (déclarée par la personne, non vérifiée) : ${S.DOSSIER_LABELS[p.dossier]}${since ? ` ; mentionnée pour la première fois ${since}` : ''}`);
    }
    lines.push(`- Mémo : ${contact.memo ? contact.memo : '(vide)'}`);
    if (cases.length) {
        const sent = cases.some(c => c.escalade && c.escalade.notifiedAt);
        lines.push('', sent ? '[CAS SUPPORT DÉJÀ NOTÉS pour ce contact]' : '[CAS SUPPORT DÉJÀ NOTÉS pour ce contact — notés localement, RIEN n\'a été transmis à l\'équipe]');
        for (const c of cases.slice(0, 5)) {
            const e = c.escalade;
            const state = e && e.notifiedAt ? ` | TRANSMIS à l'équipe support (${e.numero}) ${relativeDay(e.notifiedAt, now)}, en attente de traitement` : (sent ? ' | non transmis' : '');
            lines.push(`- cas_id ${c.id} | ${c.categorie} | gravité ${c.gravite || 'normale'} | noté ${relativeDay(c.createdAt, now) || ''} | ${c.resume}${state}`);
        }
    }
    return lines.join('\n');
}

module.exports = { mergeProfile, nextLeadStage, updateContact, formatContactSheet, phoneFromJid, isKnown, UNKNOWN };
