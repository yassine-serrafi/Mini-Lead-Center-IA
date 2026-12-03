// Applique le résultat structuré d'un tour de Thomas aux données Mini Lead Center.
// Renvoie la liste des collections modifiées et un journal lisible (pour le flux d'activité du dashboard).
const S = require('../brain/schema');
const { nextLeadStage } = require('../brain/contact');

// Étape à enregistrer : celle proposée par Thomas, ou « dossier envoyé » dès que la personne le déclare.
function declaredStage(result, profile = {}) {
    const proposed = result.lead ? result.lead.etape : null;
    if (proposed === S.LEAD_STAGE_LOST || !S.DOSSIER_PENDING.includes(profile.dossier)) return proposed;
    return nextLeadStage(proposed, 'dossier_envoye');
}

function applyResult(store, { jid, phone = '', result, contact = {}, now = Date.now() }) {
    const changed = new Set();
    const events = [];
    const profile = contact.profile || {};
    const who = profile.prenom || (phone ? phone : jid.split('@')[0]);

    // 1. Entonnoir des leads
    // Fiche créée dès qu'un nouveau lead se manifeste ; ensuite elle suit le contact.
    const existingLead = store.getLead(jid);
    if (result.lead || existingLead || profile.role === 'futur_prestataire' || S.DOSSIER_PENDING.includes(profile.dossier)) {
        const before = existingLead ? existingLead.stage : null;
        const lead = store.upsertLead(jid, {
            phone, profile, source: contact.source || null,
            stage: declaredStage(result, profile),
            objection: result.lead ? result.lead.objection : '',
            now
        });
        changed.add('leads');
        if (lead.stage !== before) {
            events.push(`🧰 ${who} — lead : ${S.LEAD_STAGE_LABELS[lead.stage] || lead.stage}${lead.ville ? ` (${lead.ville})` : ''}.`);
        }
    }

    // 2. Client orienté vers Express / l'application
    if (result.demande_client) {
        const d = { ...result.demande_client };
        if (!d.ville && profile.ville) d.ville = profile.ville;
        const { created } = store.addRequest(jid, { phone, demande: d, now });
        changed.add('requests');
        if (created) events.push(`🏠 ${who} — demande${d.service ? ` ${d.service}` : ''}${d.ville ? ` à ${d.ville}` : ''} → ${d.canal === 'app' ? 'espace client' : 'lien de commande'}${d.zone === 'hors_zone' ? ' (hors zone)' : ''}.`);
    }

    // 3. Problème rencontré
    let caseId = null;
    if (result.cas_support) {
        const { created, entry } = store.addCase(jid, { phone, cas: result.cas_support, now });
        changed.add('cases');
        caseId = entry.id;
        if (created) events.push(`${entry.categorie === 'securite' ? '🆘' : '🛠️'} ${who} — ${entry.categorie.replace(/_/g, ' ')} : ${entry.resume}`);
    }

    if (profile.dossier === 'declare_valide' && store.markDeclaredValidation(jid, now)) changed.add('cases');

    // 4. Ville pas encore ouverte
    if (result.liste_attente) {
        const a = { ...result.liste_attente };
        if (!a.service && profile.services && profile.services.length) a.service = profile.services[0];
        const { created } = store.addWaitlist(jid, { phone, attente: a, now });
        changed.add('waitlist');
        if (created) events.push(`🗺️ ${who} — ${a.role} à ${a.ville} : ville pas encore ouverte.`);
    }

    return { changed: [...changed], events, caseId };
}

module.exports = { applyResult, declaredStage };
