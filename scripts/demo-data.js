// Jeu de démonstration Mini Lead Center : données 100 % fictives pour captures et découverte.
// Usage : node scripts/demo-data.js   (puis supprimer ou relancer à volonté)
'use strict';
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const writeJSON = (fp, obj) => { fs.mkdirSync(path.dirname(fp), { recursive: true }); fs.writeFileSync(fp, JSON.stringify(obj, null, 2)); };
const HOUR = 3600000, DAY = 24 * HOUR, NOW = Date.now();

// ---------- Prospects publicitaires (Facebook / Instagram) ----------
const campagnes = ['FB — Bureau réglable', 'IG — Bureau réglable 140 cm', 'FB — Promo novembre', 'IG — Story bureau assis-debout'];
const prospects = [
    ['Léa Martin', '+33601020301', 'lea.martin@exemple.fr', 'Lyon', '', 'client', 'FB — Bureau réglable', 'converti', 0.2],
    ['Karim Benali', '+33601020302', 'karim.benali@exemple.fr', 'Nice', '', 'client', 'IG — Bureau réglable 140 cm', 'interesse', 0.4],
    ['Sophie Lambert', '+33601020303', 'sophie.l@exemple.fr', 'Toulouse', '', 'client', 'FB — Bureau réglable', 'contacte', 1.1],
    ['Mehdi Cherif', '+33601020304', '', 'Marseille', '', 'client', 'IG — Story bureau assis-debout', 'a_relancer', 1.6],
    ['Julie Moreau', '+33601020305', 'julie.moreau@exemple.fr', 'Lyon', '', 'client', 'FB — Promo novembre', 'a_contacter', 2.2],
    ['Thomas Roche', '+33601020306', '', 'Nice', '', 'client', 'IG — Bureau réglable 140 cm', 'interesse', 3.1],
    ['Nadia Haddad', '+33601020307', 'nadia.h@exemple.fr', 'Toulouse', '', 'client', 'FB — Bureau réglable', 'contacte', 4.0],
    ['Pierre Fabre', '+33601020308', '', 'Lille', '', 'client', 'FB — Promo novembre', 'non_interesse', 5.3],
    ['Emma Petit', '+33601020309', 'emma.petit@exemple.fr', 'Nice', '', 'client', 'IG — Story bureau assis-debout', 'converti', 6.1],
    ['Lucas Girard', '+33601020310', '', 'Lyon', '', 'client', 'FB — Bureau réglable', 'a_contacter', 7.4],
];
const pState = { seq: 0, items: {}, seen: {} };
for (const [name, phone, email, city, job, profile, campaign, status, ageDays] of prospects) {
    const num = ++pState.seq;
    const id = `LEAD-${String(num).padStart(4, '0')}`;
    const t = NOW - Math.round(ageDays * DAY);
    pState.items[id] = {
        id, num, name, phone, email, city, job, profile, campaign, source: campaign.startsWith('FB') ? 'Facebook' : 'Instagram',
        form: 'Formulaire prospect', extra: {}, status, notes: [], keys: [`tel:${phone.replace(/\D/g, '')}`],
        history: [{ at: t, by: 'synchronisation', type: 'creation', text: 'Reçu depuis « Publicités Meta »' }],
        receivedAt: t, createdAt: t, updatedAt: t,
        origin: { sourceId: 'demo', sourceName: 'Publicités Meta', tab: 'Prospects', row: num + 1, initial: false },
        notif: { state: 'envoye' }
    };
}
writeJSON(path.join(DATA, 'prospects.json'), pState);

// ---------- Pipeline (leads de publicité) ----------
const lead = (jid, phone, stage, prenom, ville, services, ageDays, source = 'PRO') => ({
    jid, phone, source, stage,
    stageHistory: [{ stage, at: NOW - ageDays * DAY, by: 'thomas' }],
    objections: [], prenom, ville, statut: 'particulier', services, role: 'futur_prestataire',
    createdAt: NOW - ageDays * DAY, updatedAt: NOW - ageDays * DAY
});
const leads = {};
for (const l of [
    lead('33602030401@s.whatsapp.net', '+33602030401', 'decouverte', 'Yanis', 'Nice', ['Bureau réglable électrique'], 0.3),
    lead('33602030402@s.whatsapp.net', '+33602030402', 'interesse', 'Marion', 'Lyon', ['Bureau réglable électrique'], 1.2),
    lead('33602030403@s.whatsapp.net', '+33602030403', 'lien_envoye', 'Hugo', 'Toulouse', ['Bureau assis-debout'], 2.5),
    lead('33602030404@s.whatsapp.net', '+33602030404', 'app_installee', 'Inès', 'Nice', ['Chaise ergonomique'], 3.8),
    lead('33602030405@s.whatsapp.net', '+33602030405', 'compte_cree', 'Rachid', 'Lyon', ['Bureau réglable électrique'], 5.0),
    lead('33602030406@s.whatsapp.net', '+33602030406', 'dossier_envoye', 'Claire', 'Toulouse', ['Bureau réglable électrique'], 6.2),
    lead('33602030407@s.whatsapp.net', '+33602030407', 'dossier_valide', 'Antoine', 'Nice', ['Bureau assis-debout'], 8.0),
    lead('33602030408@s.whatsapp.net', '+33602030408', 'en_ligne', 'Samira', 'Lyon', ['Bureau réglable électrique'], 9.5),
]) leads[l.jid] = l;
writeJSON(path.join(DATA, 'leads_pro.json'), leads);

// ---------- Cas support ----------
const cases = [
    { id: 'Cdemo01', jid: '33602030406@s.whatsapp.net', phone: '+33602030406', categorie: 'dossier_validation', gravite: 'normale', resume: 'Claire a passé commande il y a 6 jours et demande où ça en est.', status: 'ouvert', createdAt: NOW - 6 * DAY, updatedAt: NOW - 2 * HOUR, remontee: { ticket: 'SUP-0001', priorite: 'normale', titre: 'Suivi de commande — Claire (bureau 140 cm)', sent: true } },
    { id: 'Cdemo02', jid: '33602030408@s.whatsapp.net', phone: '+33602030408', categorie: 'reclamation', gravite: 'haute', resume: 'Samira a reçu son bureau avec le plateau rayé, photo envoyée.', status: 'ouvert', createdAt: NOW - 2 * DAY, updatedAt: NOW - 5 * HOUR, remontee: { ticket: 'SUP-0002', priorite: 'haute', titre: 'Colis abîmé — Samira (Lyon)', sent: true } },
    { id: 'Cdemo03', jid: '33602030402@s.whatsapp.net', phone: '+33602030402', categorie: 'installation_app', gravite: 'faible', resume: 'Marion avait un souci avec le lien de commande, résolu pendant la conversation.', status: 'clos', createdAt: NOW - 3 * DAY, updatedAt: NOW - 3 * DAY },
];
writeJSON(path.join(DATA, 'support_cases.json'), cases);

// ---------- Demandes entrantes & liste d'attente ----------
writeJSON(path.join(DATA, 'client_requests.json'), [
    { id: 'Ddemo01', jid: '33603040501@s.whatsapp.net', phone: '+33603040501', service: 'Bureau réglable électrique', ville: 'Lyon', details: 'Modèle 140 cm chêne, demande le lien de commande.', createdAt: NOW - 5 * HOUR, updatedAt: NOW - 5 * HOUR },
    { id: 'Ddemo02', jid: '33603040502@s.whatsapp.net', phone: '+33603040502', service: 'Chaise ergonomique', ville: 'Nice', details: 'Demande si la chaise existe en gris.', createdAt: NOW - 1 * DAY, updatedAt: NOW - 1 * DAY },
]);
writeJSON(path.join(DATA, 'waitlist.json'), [
    { id: 'Wdemo01', jid: '33604050601@s.whatsapp.net', phone: '+33604050601', ville: 'Marseille', service: 'Bureau réglable électrique', createdAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY },
    { id: 'Wdemo02', jid: '33604050602@s.whatsapp.net', phone: '+33604050602', ville: 'Lille', service: 'Bureau assis-debout', createdAt: NOW - 4 * DAY, updatedAt: NOW - 4 * DAY },
]);

// ---------- Fiches contacts (CRM) ----------
const fiche = (role, prenom, ville, extra = {}) => ({
    profile: { role, prenom, ville, a_un_compte: 'inconnu', statut: 'inconnu', ...extra },
    source: 'ref_pub', firstSeenAt: NOW - 2 * DAY, lastSeenAt: NOW - 3 * HOUR,
    notes: '', memo: ''
});
writeJSON(path.join(DATA, 'crm.json'), {
    '33601020302@s.whatsapp.net': fiche('futur_client', 'Karim', 'Nice', { telephone_type: 'mobile' }),
    '33601020301@s.whatsapp.net': fiche('client', 'Léa', 'Lyon', { a_un_compte: 'non', telephone_type: 'mobile' }),
    '33602030401@s.whatsapp.net': fiche('futur_prestataire', 'Yanis', 'Nice', { services: ['Bureau réglable électrique'], statut: 'particulier' }),
});

// ---------- Conversations (console) ----------
const conv = (jid, msgs) => [jid, msgs.map(([from, text, minsAgo]) => ({ from, text, timestamp: NOW - minsAgo * 60000 }))];
writeJSON(path.join(DATA, 'history.json'), Object.fromEntries([
    conv('33601020302@s.whatsapp.net', [
        ['client', 'Bonjour, j\'ai vu votre pub Instagram pour le bureau réglable. Il existe en 140 cm ?', 190],
        ['bot', 'Bonjour Karim ! Oui, le modèle existe bien en 140 cm, en blanc et en chêne.', 188],
        ['client', 'super. et la livraison sur nice c\'est possible ?', 185],
        ['bot', 'Oui, la livraison couvre Nice et toute la métropole. Vous voulez que je vous aide à passer commande ?', 183],
        ['client', 'oui je veux bien', 180],
        ['bot', 'Parfait. Je vous ai envoyé le lien de commande du 140 cm. Je reste là si une question vient pendant la commande.', 179],
        ['system', '📞 Appel passé par l\'agent : réponse sur la taille 140 cm, aide à la commande', 175],
    ]),
    conv('33601020301@s.whatsapp.net', [
        ['client', 'bjr, je viens de laisser mon numéro sur votre pub facebook, c\'est pour le bureau', 300],
        ['bot', 'Bonjour Léa ! Bienvenue. Vous pensiez à une taille en particulier ?', 298],
        ['client', 'le 140 cm s\'il existe', 295],
        ['bot', 'Il existe, oui. Je peux vous guider pour la commande si vous voulez.', 293],
        ['client', 'c\'est fait, commande passée. merci !', 280],
        ['bot', 'Avec plaisir, belle journée Léa !', 279],
    ]),
    conv('33602030401@s.whatsapp.net', [
        ['client', 'salut, je viens de votre pub insta pour le bureau réglable', 1500],
        ['bot', 'Bonjour Yanis ! Avec plaisir. Vous cherchez une taille en particulier ?', 1498],
        ['client', 'le 140 cm, vous livrez sur nice ?', 1490],
        ['bot', 'Oui, Nice est livrée, et la livraison est offerte pour ce modèle. Je vous envoie le lien de commande ?', 1488],
    ]),
]));

console.log('Données de démonstration écrites :');
console.log('-', pState.seq, 'prospects publicitaires');
console.log('-', Object.keys(leads).length, 'fiches pipeline');
console.log('-', cases.length, 'cas support, 2 demandes, 2 villes en attente');
console.log('- 3 fiches contacts, 3 conversations');
