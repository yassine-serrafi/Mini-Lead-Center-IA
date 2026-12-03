// Un tour de conversation "à blanc" : rien n'est enregistré, rien n'est envoyé.
// Utilisé par le simulateur du dashboard et par les scénarios de test.
// L'état du contact simulé (fiche, mémo, étape du lead) est renvoyé pour enchaîner les tours.
const { formatContactSheet, updateContact, nextLeadStage } = require('./contact');
const { detectEntryRef } = require('./entry');
const { formatAccountBlock } = require('../leadcenter/accounts');
const { mergeCase, noteDeclaredValidation } = require('../leadcenter/store');
const { declaredStage } = require('../leadcenter/actions');
const { notificationKind, markSent, announcement } = require('../leadcenter/escalade');
const S = require('./schema');

async function simulateTurn(brain, {
    message, history = [], contact = {}, images = [],
    account = null, accountsMode = 'off',
    config = {}, persona = '', knowledge = '', examples = '', incidentNote = '', relances = false, escalade = false, now = new Date()
}) {
    const entryRef = detectEntryRef(message);
    const sim = { ...contact };
    if (!sim.source && entryRef) sim.source = entryRef;
    const lead = sim.leadStage
        ? { stage: sim.leadStage, objections: (sim.objections || []).map(text => ({ text })) }
        : null;

    const result = await brain.think({
        text: message, history, images, config, persona, knowledge, examples, incidentNote, relances, escalade, now,
        transmis: (sim.cases || []).some(c => c.escalade && c.escalade.notifiedAt),
        contactSheet: formatContactSheet(sim, { lead, cases: sim.cases || [], isFirstMessage: history.length === 0 }),
        accountBlock: formatAccountBlock(account, accountsMode)
    });
    if (!result.ok) return { result, contact: sim };

    const next = updateContact(sim, result, { entryRef });
    let notification = null; // ticket que le serveur enverrait à ce tour (null : rien de nouveau)
    if (result.cas_support) {
        next.cases = (sim.cases || []).map(c => ({ ...c, ...(c.escalade ? { escalade: { ...c.escalade } } : {}) }));
        const { entry } = mergeCase(next.cases, 'simulation', { cas: result.cas_support, nextNumber: () => `SUP-SIM-${next.cases.filter(c => c.escalade).length + 1}` });
        const kind = result.cas_support.remontee ? notificationKind(entry) : null;
        if (kind) {
            markSent(entry, Date.now(), { simulated: true }); // à blanc : on fait comme si l'envoi réussissait
            notification = { kind, numero: entry.escalade.numero, priorite: entry.escalade.priorite, annonce: announcement(result.cas_support.annonce) };
        }
    }
    if (next.profile.dossier === 'declare_valide' && next.cases) noteDeclaredValidation(next.cases, 'simulation');
    if (result.lead || sim.leadStage || next.profile.role === 'futur_prestataire' || S.DOSSIER_PENDING.includes(next.profile.dossier)) {
        next.leadStage = nextLeadStage(sim.leadStage, declaredStage(result, next.profile) || (sim.leadStage ? null : 'decouverte'));
        next.objections = [...(sim.objections || [])];
        const obj = result.lead && result.lead.objection;
        if (obj && !next.objections.includes(obj)) next.objections.push(obj);
    }
    return { result, contact: next, notification };
}

module.exports = { simulateTurn };
