// Données fictives Téléphonie IA + SMS pour la démo (captures). 100 % fictif.
'use strict';
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'telephony');
fs.mkdirSync(DIR, { recursive: true });
const write = (name, obj) => fs.writeFileSync(path.join(DIR, name), JSON.stringify(obj, null, 2));
const NOW = Date.now(), MIN = 60000, HOUR = 3600000;

// --- Configuration (valeurs fictives : jamais de vraies clés) ---
write('config.json', {
    engine: { enabled: true, emergencyStop: false, inboundEnabled: true, outboundEnabled: true },
    provider: {
        active: 'twilio',
        twilio: { accountSid: 'ACdemo00000000000000000000000fake', authToken: 'jeton-fictif-demo', phoneNumber: '+33987654321' },
        telnyx: { apiKey: '', connectionId: '', phoneNumber: '' }
    },
    publicBaseUrl: 'https://demo.minileadcenter.fr',
    voice: { inworldApiKey: 'cle-fictive-demo', model: 'inworld-tts-2-flash', voiceId: 'claire', language: 'fr-FR', speakingRate: 1.0, temperature: null },
    stt: { provider: 'inworld', inworldApiKey: '', inworldModel: 'inworld/inworld-stt-1', deepgramApiKey: '', model: 'nova-3', language: 'fr' },
    llm: { model: '', maxTokens: 260 },
    limits: { maxCallDurationMin: 10, maxConcurrentCalls: 2, maxCallsPerDay: 100, availabilityDays: [1, 2, 3, 4, 5, 6], availabilityStart: 9, availabilityEnd: 19, budgetPerCall: 0, budgetPerDay: 5, budgetPerMonth: 50 },
});

// --- Appels ---
const call = (id, phone, name, mins, durationSec, transcript, summary, result, extra = {}) => ({
    id, direction: 'sortant', phone, name, interlocutorType: 'prospect', provider: 'twilio',
    campaignId: null, contactId: null, objective: 'Reprendre un prospect publicité Meta',
    startedAt: NOW - mins * MIN, answeredAt: NOW - mins * MIN + 8000,
    endedAt: NOW - mins * MIN + 8000 + durationSec * 1000, durationSec,
    status: 'termine', hangupCause: 'au_revoir', transcript, summary, facts: [], result, nextAction: '',
    cost: { telephony: 0.032, stt: 0.004, llm: 0.011, tts: 0.018, total: 0.065, estimated: true },
    errors: [], recordingFile: '', recordingMeta: null, source: 'interface', ...extra
});
const T = (who, text, agoSec) => ({ who, text, ts: NOW - agoSec * 1000 });
write('calls.json', [
    call('cademo01', '+33601020301', 'Léa Martin', 95, 143, [
        T('thomas', 'Bonjour Léa, ici Thomas de Mini Lead Center. Vous avez laissé votre numéro sur notre publicité Facebook pour le bureau réglable, je réponds à vos questions.', 5700),
        T('person', 'Ah oui bonjour ! Je voulais savoir si le modèle existe en 140 cm.', 5680),
        T('thomas', 'Oui, il existe bien en 140 cm, en blanc et en chêne. La livraison couvre toute la métropole.', 5650),
        T('person', 'Parfait, et je commande comment ?', 5630),
        T('thomas', 'Je vous envoie le lien de commande par WhatsApp tout de suite, et je reste disponible si besoin. Bonne journée Léa !', 5610),
        T('person', 'Merci, au revoir !', 5595),
    ], 'Prospect pub Facebook. Question taille 140 cm : confirmé (blanc, chêne). Lien de commande envoyé par WhatsApp.', 'interesse'),
    call('cademo02', '+33601020302', 'Karim Benali', 40, 96, [
        T('thomas', 'Bonjour Karim, Thomas de Mini Lead Center. Vous vous êtes manifesté sur notre publicité Instagram, je réponds à vos questions.', 2400),
        T('person', 'Oui, la livraison sur Nice c\'est possible ?', 2380),
        T('thomas', 'Oui, Nice est couverte. Je vous ai envoyé le lien de commande sur WhatsApp.', 2350),
        T('person', 'Super, merci beaucoup, au revoir.', 2330),
    ], 'Prospect pub Instagram. Livraison Nice confirmée, lien de commande envoyé.', 'interesse'),
    call('cademo03', '+33601020306', 'Thomas Roche', 300, 0, [], 'Pas de réponse après 35 secondes.', 'sans_reponse', { status: 'sans_reponse', answeredAt: null, endedAt: NOW - 300 * MIN + 35000 }),
]);

// --- Activité téléphonie ---
write('activity.json', [
    { id: 'acdemo03', at: NOW - 40 * MIN, kind: 'appel', text: 'Appel terminé avec Karim Benali (1 min 36) — intéressé' },
    { id: 'acdemo02', at: NOW - 95 * MIN, kind: 'appel', text: 'Appel terminé avec Léa Martin (2 min 23) — intéressée, lien de commande envoyé' },
    { id: 'acdemo01', at: NOW - 300 * MIN, kind: 'appel', text: 'Appel sans réponse — Thomas Roche' },
]);

// --- SMS ---
const sms = (id, direction, phone, name, body, status, minsAgo, extra = {}) => ({
    id, sid: `SMdemo${id}`, direction, phone, from: direction === 'out' ? '+33987654321' : phone,
    to: direction === 'out' ? phone : '+33987654321', body, kind: 'suivi', sender: 'number',
    name, status, errorCode: 0, segments: 1, price: null,
    createdAt: NOW - minsAgo * MIN, updatedAt: NOW - minsAgo * MIN, readAt: NOW - minsAgo * MIN, ...extra
});
write('sms.json', {
    lastSyncAt: NOW - 30 * MIN,
    messages: [
        sms('01', 'out', '+33601020301', 'Léa Martin', 'Bonjour Léa, ici Mini Lead Center. Voici le lien de commande du bureau 140 cm comme convenu au téléphone : https://votre-site.fr/commande', 'delivered', 88),
        sms('02', 'in', '+33601020301', 'Léa Martin', 'Merci ! Commande passée 😊', 'received', 80),
        sms('03', 'out', '+33601020301', 'Léa Martin', 'Avec plaisir, belle journée Léa !', 'delivered', 78),
        sms('04', 'out', '+33601020302', 'Karim Benali', 'Bonjour Karim, ici Mini Lead Center. Voici le lien de commande : https://votre-site.fr/commande', 'delivered', 35),
        sms('05', 'in', '+33601020304', 'Mehdi Cherif', 'Bonjour, votre pub pour le bureau m\'intéresse, rappellez-moi ?', 'received', 200, { readAt: 0 }),
    ]
});

console.log('Téléphonie + SMS de démonstration écrits (3 appels, 5 SMS, config fictive).');
