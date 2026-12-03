// Relecture avant envoi : repère dans la réponse du modèle les fautes qu'on ne veut jamais voir partir.
// Si un défaut est trouvé, Thomas réécrit sa réponse une fois (voir brain/index.js).
const { CLICHES } = require('./style');

const isOut = m => m && (m.from === 'me' || m.from === 'bot');

function sentences(text) {
    return String(text || '')
        .replace(/https?:\/\/\S+/g, ' ')
        .split(/(?<=[.!?])\s+|\n+/)
        .map(s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim())
        // Les consignes d'urgence peuvent légitimement être redites
        .filter(s => s.length >= 35 && !/\b(112|0 800)\b/.test(s));
}

// Autres façons d'annoncer une transmission, vues en simulation
const CLAIMS = [
    /\bj['’](ai )?(alerte|alerté|informe|informé|préviens|prévenu)[^.!?]{0,15}(équipe|support)/i,
    /\bje (vais )?(signale|alerte|remonte|transmets)\b/i,
    /\b(votre|ce|la|le) (situation|demande|dossier|problème|litige|réclamation|signalement|cas)[^.!?]{0,25}\b(est|a été|a bien été) (bien )?(signalée?|transmise?|remontée?|prise? en charge)/i,
    /\b(est|a été) (bien )?(signalée?|transmise?|remontée?) (à|au|auprès de)[^.!?]{0,12}(équipe|support)/i,
    /\bc['’]est (bien )?(signalé|transmis|remonté)\b/i,
    /\bnoté[^.!?]{0,30}\b(pour|à) (l['’]|notre )équipe/i,
    /\bje (peux|vais) (aussi |bien )?(transmettre|signaler|remonter|faire remonter)/i
];
const isClaim = s => CLAIMS.some(re => re.test(s));

const RULES = [
    {
        type: 'transmission',
        re: /\bj['’]ai (bien )?(transmis|signalé|remonté|vérifié|reçu votre|validé|enregistré votre (demande|réclamation|signalement))|\bje (vais )?(transmets|transmettre à|signale (à|votre)|remonte|préviens l)|l['’]équipe (a été|est) (informée|prévenue|au courant)/i,
        label: "tu prétends avoir transmis, signalé ou vérifié quelque chose alors que rien ne le confirme : retire cette phrase de tes messages"
    },
    {
        type: 'supposition',
        re: /il devrait (y avoir|apparaître|être)|vous devriez (y )?(trouver|voir apparaître)|(dans|sous) (votre|le) profil|dans les paramètres de (l['’]application|votre compte)/i,
        label: "tu situes un écran ou un bouton à un endroit non écrit dans les connaissances : garde les emplacements qui y sont écrits (donne-les) et retire seulement les autres"
    },
    {
        type: 'demande_sensible',
        re: /(envoyez|donnez|communiquez|transmettez|partagez)[- ](moi|nous)[^.?!]{0,60}(mot de passe|code|identité|passeport|justificatif|\brib\b|iban)|pouvez-vous (m['’]|nous )(envoyer|donner|communiquer)[^.?!]{0,60}(mot de passe|code|identité|passeport|justificatif|\brib\b|iban)/i,
        label: 'tu demandes une donnée sensible ou une pièce sur WhatsApp, interdit'
    }
];

// Affirmer l'état d'un dossier que Thomas ne voit pas (hors question et hors condition « si / une fois que… »)
function claimsFileState(text) {
    return String(text).split(/(?<=[.!?])\s+|\n+/).some(s => !/\?\s*$/.test(s)
        && !/\b(si|quand|lorsque|dès que|une fois|tant que|après que|que)\b[^,]{0,25}\bdossier\b/i.test(s)
        && (/\bvotre dossier\b[^.,!?]{0,30}\b(est|a été|part|repart|suit|passe)\b[^.,!?]{0,25}\b(en cours|en traitement|en attente|reçu|arrivé|traité|examiné|complet|validé|validation|à jour|bien parti|circuit)/i.test(s)
            || /\bdossier (est )?bien reçu\b/i.test(s)));
}

// Même information redite autrement : presque tous les mots d'une phrase déjà envoyée
function rephrases(sentence, earlier) {
    const a = sentence.split(' '), b = new Set(earlier.split(' '));
    return a.length >= 7 && a.filter(w => b.has(w)).length / a.length >= 0.85;
}

// Une seule vérification à la fois (sauf si la personne demande la liste)
const CHECKS = [/\ben ligne\b|hors ligne|bascule/i, /géoloc|localisation|\bposition\b/i, /\bzone\b|rayon/i, /horaires|créneaux/i, /\bvos services\b/i, /dossier[^.?!]{0,20}valid|valid[^.?!]{0,20}dossier/i];
const WANTS_ALL = /\btout(es)?\b|\bliste\b|quoi v[ée]rifier|je dois v[ée]rifier/i;
function severalChecks(prose) {
    const asked = String(prose).split(/(?<=[.!?])\s+|\n+/).filter(s => /\?\s*$|\bv[ée]rifiez\b|regardez|assurez|contrôlez/i.test(s)).join(' ');
    return CHECKS.filter(re => re.test(asked)).length > 1;
}

// Jamais demander de nouvelles coordonnées sur WhatsApp : le support vérifie d'abord l'identité
function asksNewContact(sentence) {
    return /(quel(le)? (est|sera)|donn|envoy|indiqu|communiqu|précis|dites|dire|transme|besoin de)[^.?!]{0,50}\b(nouveau|nouvel|nouvelle)\b[^.?!]{0,25}(numéro|téléphone|mail|adresse)/i.test(sentence)
        && !/\b(ne|n['’])[^.?!]{0,30}\b(pas|jamais)\b|inutile|pas besoin/i.test(sentence);
}
const splitSentences = text => String(text).split(/(?<=[.!?])\s+|\n+/);
// Retire des phrases ; une bulle sans phrase à retirer reste exactement telle quelle
function removeSentences(bubbles, bad, fallback) {
    const out = bubbles.map(b => {
        const parts = splitSentences(b);
        return parts.some(bad) ? parts.filter(s => !bad(s)).join(' ').trim() : b;
    }).filter(Boolean);
    return out.length ? out : [fallback];
}
const stripNewContact = (bubbles = []) => removeSentences(bubbles, asksNewContact, "Pour protéger votre compte, ne m'envoyez pas de nouvelles coordonnées ici.");

// La personne reste floue après une demande de précision : il faut proposer des pistes, pas redemander
const INFORMATIVE = /appli|paiement|pay[ée]|commande|livraison|litige|compte|connexion|connect|produit|stock|prix|demande|inscri|valid|numéro|mail|zone|ligne/i;
function vagueFollowUp(text, history = []) {
    const last = [];
    for (let i = history.length - 1; i >= 0 && isOut(history[i]); i--) last.unshift(String(history[i].text || ''));
    const previous = last.join(' ');
    if (!/\?|dites[- ]m|précis|il me faut/i.test(previous) || !/quoi|quel|exactement|truc|marche|souci|problème|détail|fonctionne/i.test(previous)) return false;
    const t = String(text || '').trim();
    const words = t.split(/\s+/).filter(Boolean).length;
    if (!words || /^(oui|non|ok|d['’]accord|merci)\b/i.test(t) || INFORMATIVE.test(t)) return false;
    return words <= 5 || (words <= 9 && /truc|machin|chose|marche pas|je sais pas|jsp/i.test(t));
}
const VAGUE_NOTE = "La personne reste vague. Ne reposez pas la même question, même reformulée. Proposez deux ou trois pistes précises, choisies d'après ce que vous savez d'elle (rôle, étape, problèmes notés), dans une seule question à choix.";

// Changement de numéro ou d'e-mail d'un compte : toujours une affaire pour le support
function wantsAccountChange(text) {
    const t = String(text || '');
    if (/numéro de (dossier|ticket|rue|commande)|\b(client|prospect|lead)\b[^.?!\n]{0,30}chang/i.test(t)) return false;
    return /\b(ancien|vieux) (num[ée]ro|num|mail|e-?mail)\b[^.?!\n]{0,40}(marche|fonctionne|existe|valide) plus/i.test(t)
        || /\bj['’]?ai chang[ée] de (num[ée]ro|num|mail|adresse mail)/i.test(t)
        || (/(chang|modifi|mettre [àa] jour|actualis|remplac)/i.test(t) && /\b(num[ée]ro|num|mail|e-?mail)\b/i.test(t) && /\b(mon|ma|mes|compte)\b/i.test(t));
}

// --- Argumentaire prestataires ---
// Clients ou demandes affirmés sans aucune base
const inventsDemand = s => /\b(il y a|nous avons|on a)\b[^.?!]{0,30}\b(clients|demandes)\b|\b(clients|demandes)\b[^.?!]{0,40}\b(régulièrement|tous les jours|chaque jour|chaque semaine|en continu|déjà)\b|\bbeaucoup de (clients|demandes)\b/i.test(s)
    && !/\b(ne|pas|combien|dépend|selon|quand il|s['’]il)\b|\bn['’]/i.test(s);
const inventsDuration = s => /\b(quelques|deux|trois|cinq|dix|\d+)\s*minutes\b/i.test(s);
const LINK_OFFER = /(je (peux )?vous (envoie|envoyer|donne|donner|partage)[^.?!]{0,25}lien|(lien|télécharger) (pour|l['’]application)|leadcenter\.net)/i;
const LINK_ASKED = /lien|inscri|install|télécharg|comment|envoy|\bok\b|\boui\b|d['’]accord|int[ée]ress|pourquoi pas|je veux bien|me tente|peut[- ]être|vas[- ]y/i;
// [argument donné, façon dont la personne le redemanderait]
const ARGUMENTS = [
    [/trois mois|3 mois|sans frais|commission/i, /commission|frais|payant|co[uû]t/i],
    [/(paie|paye|r[èe]gle)[^.?!]{0,20}direct|paiement direct/i, /paie|paye|argent|r[èe]gl/i],
    [/contre[- ]?(offre|proposition)|libre[^.?!]{0,20}prix|choisissez vos prix/i, /prix|tarif|devis/i]
];
function missingFeeTruth(userText, text) {
    return /commission|frais|payant|co[uû]te/i.test(userText) && /trois mois|3 mois|aucune commission|sans (frais|commission)/i.test(text)
        && !/après|ensuite|au-delà|montant|pas (encore )?(connu|communiqué|précisé)/i.test(text);
}
function salesIssues(prose, { history, userText, role }) {
    const issues = [];
    if (splitSentences(prose).some(inventsDemand)) issues.push({ type: 'clients_inventes', label: "vous affirmez qu'il y a des clients ou des demandes : rien ne le dit, retirez-le" });
    if (splitSentences(prose).some(inventsDuration)) issues.push({ type: 'duree_inventee', label: "n'annoncez aucune durée" });
    if (missingFeeTruth(userText, prose)) issues.push({ type: 'frais_apres', label: "dites aussi que le montant des frais après les trois mois n'est pas encore communiqué" });
    if (role === 'futur_prestataire') {
        const said = history.filter(isOut).map(m => String(m.text || '')).join('\n');
        if (ARGUMENTS.some(([given, asked]) => given.test(prose) && given.test(said) && !asked.test(userText))) {
            issues.push({ type: 'argument_repete', label: 'vous redonnez un argument déjà donné : répondez à son inquiétude du moment avec autre chose, ou simplement sans argument' });
        }
        if (LINK_OFFER.test(prose) && LINK_OFFER.test(said) && !LINK_ASKED.test(userText)) {
            issues.push({ type: 'invitation_repetee', label: 'vous reproposez le lien ou l\'application : retirez cette invitation' });
        }
    }
    return issues;
}
// « Je comprends. » en tête de réponse : retiré chez un prestataire à convaincre (la suite reste telle quelle)
function dropOpener(bubbles = [], role = '') {
    if (role !== 'futur_prestataire' || !bubbles.length) return bubbles;
    const rest = bubbles[0].replace(/^Je comprends( tout à fait| bien)?\s*[,.]\s*/i, '');
    if (rest === bubbles[0] || !rest) return bubbles;
    return [rest.charAt(0).toUpperCase() + rest.slice(1), ...bubbles.slice(1)];
}

// Derniers filets : rien d'inventé ne part, et la vérité sur les frais est toujours dite
function enforceSales(bubbles = [], userText = '') {
    const out = removeSentences(bubbles, s => inventsDemand(s) || inventsDuration(s), "C'est le lancement, je n'ai pas de chiffre à vous donner.");
    if (missingFeeTruth(userText, out.join(' '))) out[out.length - 1] = `${out[out.length - 1]} La tarification après ces trois mois n'a pas encore été communiquée.`;
    return out;
}

// bubbles : réponse proposée ; history : messages précédents ; langue : langue connue de la personne
function reviewReply(bubbles = [], { history = [], langue = 'fr', transmis = false, userText = '', role = '' } = {}) {
    const text = bubbles.join('\n');
    if (!text.trim()) return [];
    const issues = [];
    const prose = text.replace(/https?:\/\/\S+/g, ' ');

    if (!langue || /^fr/i.test(langue)) {
        if (/(^|[^\p{L}])(tu|toi|te|ton|ta|tes)(?![\p{L}])|(^|[^\p{L}])t['’](?=[aeiouyhéèê])/iu.test(prose)) {
            issues.push({ type: 'tutoiement', label: 'tu tutoies la personne : vouvoie-la, même si elle tutoie' });
        }
    }
    for (const r of RULES) {
        if (r.type === 'transmission' && transmis) continue; // un ticket a réellement été transmis
        if (r.re.test(prose)) issues.push({ type: r.type, label: r.label });
    }
    if (!transmis && !issues.some(i => i.type === 'transmission') && isClaim(prose)) {
        issues.push({ type: 'transmission', label: "tu annonces une transmission : retire cette phrase, la confirmation passe uniquement par \"annonce\"" });
    }
    if ((prose.match(/\?/g) || []).length > 1) {
        issues.push({ type: 'questions', label: 'plusieurs questions : garde la plus utile' });
    }
    if (/\b(trois|3)( premiers)? mois\b[^.!?]{0,30}\b(après|à partir|à compter|depuis|suivant)\b/i.test(prose)) {
        issues.push({ type: 'frais_depart', label: 'le point de départ des trois mois sans frais est inconnu : ne le précise pas' });
    }
    if (splitSentences(prose).some(asksNewContact)) {
        issues.push({ type: 'nouveau_contact', label: "ne demandez jamais un nouveau numéro ou e-mail : le support vérifie d'abord l'identité" });
    }
    if (!WANTS_ALL.test(userText) && severalChecks(prose)) {
        issues.push({ type: 'verifications', label: 'plusieurs vérifications à la fois : gardez seulement la plus probable' });
    }
    issues.push(...salesIssues(prose, { history, userText, role }));
    if (claimsFileState(prose)) {
        issues.push({ type: 'affirmation_dossier', label: "tu affirmes où en est son dossier alors que tu ne le vois pas : retire cette affirmation, donne la règle (elle a déjà envoyé, n'écris donc pas « une fois envoyé »)" });
    }

    const said = history.filter(isOut).slice(-12).flatMap(m => sentences(m.text));
    const again = sentences(text).find(s => said.some(old => old === s || rephrases(s, old)));
    if (again) {
        issues.push({ type: 'repetition', label: "tu redis une information déjà envoyée : retire-la (ou, si on te la redemande, redis-la en quelques mots autrement) et apporte ce qui est utile maintenant" });
    }
    if (text.split('\n').filter(l => /^\s*(\d+[.)]|[-•])\s/.test(l)).length >= 3) {
        issues.push({ type: 'liste', label: 'longue liste : ne traite que le point utile maintenant, en phrases naturelles' });
    }
    for (const [re, label] of CLICHES) if (re.test(prose)) issues.push({ type: 'cliche', label: `formule de chatbot ${label}, retire-la` });
    const noTimes = prose.split('\n').filter(l => !/^\s*\d+[.)]\s/.test(l)).join('\n');
    if (/[^\d\s]\s?:(?!\d)|;/.test(noTimes)) issues.push({ type: 'ponctuation', label: 'pas de deux-points ni de point-virgule, écris comme on parle' });
    return issues;
}

// Poids d'un défaut : sert à choisir la meilleure version et à décider d'une seconde réécriture
// Dernier filet avant envoi : aucune annonce de transmission non confirmée ne part
const stripClaims = (bubbles = []) => removeSentences(bubbles, s => isClaim(s) || RULES[0].re.test(s), "C'est noté.");

const WEIGHTS = { clients_inventes: 4, frais_apres: 3, argument_repete: 2, invitation_repetee: 2, duree_inventee: 2, nouveau_contact: 4, verifications: 1, frais_depart: 2, questions: 1, transmission: 4, demande_sensible: 4, tutoiement: 3, affirmation_dossier: 3, repetition: 2, supposition: 2, liste: 1, cliche: 1, ponctuation: 0.5 };
const score = issues => issues.reduce((sum, i) => sum + (WEIGHTS[i.type] || 1), 0);

module.exports = { reviewReply, score, dropOpener, enforceSales, stripClaims, stripNewContact, vagueFollowUp, VAGUE_NOTE, wantsAccountChange };
