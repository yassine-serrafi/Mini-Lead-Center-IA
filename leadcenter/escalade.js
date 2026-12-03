// Remontée au support : quand Thomas juge qu'un humain doit agir, le cas support devient un ticket SUP-0001
// et une notification Telegram part. Un problème = un ticket. Pas de nouvelle notification sans aggravation.
// Rien n'est annoncé à la personne tant que l'envoi n'est pas confirmé.

const PRIORITIES = ['normale', 'haute', 'urgente'];
const PRIORITY_LABELS = { normale: 'Normale', haute: 'Haute', urgente: 'Urgente' };
const PRIORITY_ICONS = { normale: '🟠', haute: '🔴', urgente: '🚨' };
const HOUR = 3600000;
// Délai minimal entre deux notifications « aggravation » à priorité égale
const AGGRAVATION_GAP = { normale: 6 * HOUR, haute: 2 * HOUR, urgente: HOUR / 4 };
const RETRY_MINUTES = [1, 5, 15, 30];

const rank = p => PRIORITIES.indexOf(p);
const ticketNumber = n => `SUP-${String(n).padStart(4, '0')}`;

// Reporte sur un cas ce que Thomas a décidé pour la remontée. La priorité ne redescend jamais.
function applyEscalation(entry, data = {}, nextNumber, now = Date.now()) {
    if (data.remontee !== true && !entry.escalade) return null;
    const esc = entry.escalade || { numero: nextNumber(), priorite: 'normale', createdAt: now, tries: 0 };
    let wanted = PRIORITIES.includes(data.priorite) ? data.priorite : (entry.gravite === 'haute' ? 'haute' : 'normale');
    if (entry.categorie === 'securite' && entry.gravite === 'haute') wanted = 'urgente';
    if (rank(wanted) > rank(esc.priorite)) esc.priorite = wanted;
    if (data.titre) esc.titre = data.titre;
    if (data.action) esc.action = data.action;
    if (data.aggravation === true && esc.notifiedAt) esc.aggravation = true;
    entry.escalade = esc;
    return esc;
}

// Faut-il (encore) prévenir l'équipe ? 'nouveau', 'aggravation' ou null
function notificationKind(entry, now = Date.now()) {
    const e = entry && entry.escalade;
    if (!e || entry.status !== 'ouvert') return null;
    if (!e.notifiedAt) return 'nouveau';
    if (rank(e.priorite) > rank(e.notifiedPriorite)) return 'aggravation';
    if (e.aggravation && now - e.notifiedAt >= AGGRAVATION_GAP[e.priorite]) return 'aggravation';
    return null;
}

// Après un échec : nouvel essai après 1, 5, 15 puis toutes les 30 minutes
function retryDue(entry, now = Date.now()) {
    const e = entry.escalade;
    if (!e || !e.lastTryAt) return true;
    const minutes = RETRY_MINUTES[Math.min((e.tries || 1) - 1, RETRY_MINUTES.length - 1)];
    return now - e.lastTryAt >= minutes * 60000;
}

function markSent(entry, now = Date.now(), { simulated = false } = {}) {
    Object.assign(entry.escalade, { notifiedAt: now, notifiedPriorite: entry.escalade.priorite, aggravation: false, tries: 0, lastTryAt: null, statut: simulated ? 'simule' : 'notifie' });
}
function markFailed(entry, now = Date.now()) {
    Object.assign(entry.escalade, { tries: (entry.escalade.tries || 0) + 1, lastTryAt: now, statut: 'echec' });
}

// Aucune donnée sensible dans une notification
function redact(text) {
    return String(text || '')
        .replace(/\b(mot de passe|mdp|password|code secret|code de vérification)(\s*(?:est|:|=|c['’]est)\s*)\S+/gi, '$1 [masqué]')
        .replace(/\b(mot de passe|mdp|password|code secret|code de vérification)\s+(?=\S*\d)\S+/gi, '$1 [masqué]')
        .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,}(?:\s?[A-Z0-9]{1,4})?/g, '[IBAN masqué]')
        .replace(/\b(?:\d[ -]?){13,19}\b/g, '[numéro masqué] ');
}

// Numéros de téléphone et e-mails cités dans un changement de compte
function hideContacts(text) {
    return String(text || '')
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+\w/g, '[e-mail non repris]')
        .replace(/(?:\+|00)?\d(?:[ .-]?\d){7,14}/g, '[numéro non repris]');
}

// Les durées et dates telles que la personne les a écrites, pour que l'équipe les voie sans réinterprétation
const WHEN = /(?:depuis|il y a|y a|ya|[çc]a fait)\s+(?:\d+|un|une|deux|trois|quatre|cinq|six|sept|huit|dix|quelques)?\s*(?:jours?|semaines?|mois|heures?)|\b\d+\s*(?:jours?|semaines?|mois)\b|\bavant[- ]hier\b|\b(?:depuis )?hier\b|\bce matin\b|\bla semaine derni[èe]re\b/gi;
function dateMentions(history = []) {
    const found = history.filter(m => m.from === 'client').slice(-20).flatMap(m => String(m.text || '').match(WHEN) || []);
    const unique = [...new Set(found.map(s => s.toLowerCase().trim()))];
    return unique.length > 1 ? unique.slice(-5) : [];
}

const html = s => redact(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim();

const ROLE_LABELS = { client: 'Client', futur_client: 'Prospect intéressé', prestataire: 'Lead', futur_prestataire: 'Nouveau lead', autre: 'Autre' };

function formatTicket(entry, contact = {}, { kind = 'nouveau', phone = '', dates = [] } = {}) {
    const e = entry.escalade;
    const p = contact.profile || {};
    const profil = [ROLE_LABELS[p.role] || 'Non précisé', p.statut && p.statut !== 'inconnu' ? p.statut : null].filter(Boolean).join(' ');
    const digits = String(phone || entry.phone || '').replace(/\D/g, '');
    const account = ['compte_connexion', 'suppression_compte'].includes(entry.categorie);
    const clean = text => html(account ? hideContacts(text) : text);
    return [
        `${PRIORITY_ICONS[e.priorite]} <b>Mini Lead Center — ${kind === 'aggravation' ? 'Situation aggravée' : 'Action support requise'}</b>`,
        '',
        `Ticket : <b>${e.numero}</b>`,
        `Priorité : <b>${PRIORITY_LABELS[e.priorite]}</b>`,
        `Interlocuteur : ${html(p.prenom || contact.name || 'Nom non communiqué')}`,
        `Profil : ${html(profil)}`,
        p.ville ? `Ville : ${html(p.ville)}` : null,
        p.services && p.services.length ? `Service : ${html(p.services.join(', '))}` : null,
        `Contact : ${digits ? `+${digits} (https://wa.me/${digits})` : 'numéro non disponible'}`,
        '',
        `Problème : ${clean(e.titre || entry.categorie.replace(/_/g, ' '))}`,
        '',
        `Résumé : ${clean(entry.resume)}`,
        entry.contradiction ? `⚠️ Informations contradictoires : ${clean(entry.contradiction)}` : null,
        dates.length ? `Dates écrites par la personne : ${dates.map(d => `« ${html(d)} »`).join(', ')}` : null,
        '',
        `Action nécessaire : ${clean(e.action || 'examiner la situation')}`,
        entry.categorie === 'compte_connexion' || entry.categorie === 'suppression_compte'
            ? "⚠️ Vérifiez l'identité de la personne avant toute modification du compte." : null,
        '',
        'Statut : En attente de traitement.'
    ].filter(l => l !== null).join('\n');
}

// Phrase ajoutée à la réponse, seulement après un envoi réussi
const FALLBACK_ANNOUNCEMENT = "J'ai signalé votre situation à notre équipe support.";
function announcement(text) {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    const promises = /rappel|recontact|reviendr|rapidement|bientôt|sous \d|dans (les |la )?(\d|journée|heure)|délai|vous répondr/i;
    const informal = /(^|[^\p{L}])(tu|toi|te|ton|ta|tes)(?![\p{L}])/iu;
    return t && t.length <= 220 && !promises.test(t) && !informal.test(t) ? t : FALLBACK_ANNOUNCEMENT;
}

module.exports = { PRIORITIES, hideContacts, dateMentions, applyEscalation, notificationKind, retryDue, markSent, markFailed, redact, formatTicket, announcement, ticketNumber, FALLBACK_ANNOUNCEMENT };
