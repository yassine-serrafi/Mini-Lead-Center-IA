// Fonction structurée que Thomas appelle à chaque tour.
// L'ordre des propriétés compte : "analyse" vient en premier pour que le modèle raisonne AVANT d'écrire.
const S = require('./schema');

const TOOL_NAME = 'send_response';

function buildTools({ relances = false, escalade = false } = {}) {
    return [{
        type: 'function',
        function: {
            name: TOOL_NAME,
            description: "Envoie la réponse de Thomas sur WhatsApp, avec son raisonnement interne, la fiche mise à jour et les informations à enregistrer.",
            parameters: {
                type: 'object',
                properties: {
                    analyse: {
                        type: 'string',
                        description: "Raisonnement interne, jamais montré : 1) ce que tu sais déjà 2) qui est la personne, sur quels indices 3) toutes ses intentions et questions, y compris implicites 4) danger éventuel 5) ce qui manque vraiment 6) meilleure réponse et prochaine étape 7) vérification que chaque fait vient de [CONNAISSANCES] ou [INFOS CLÉS]. 3 à 8 lignes."
                    },
                    profil: {
                        type: 'object',
                        description: "Ce que tu sais de la personne MAINTENANT. Garde les valeurs déjà connues ; 'inconnu' ou vide si tu ne sais pas. Ne devine pas.",
                        properties: {
                            role: { type: 'string', enum: S.ROLES },
                            a_un_compte: { type: 'string', enum: S.ACCOUNT_STATES, description: "Compte Mini Lead Center : 'oui' seulement si c'est dit ou évident." },
                            prenom: { type: 'string' },
                            ville: { type: 'string' },
                            services: { type: 'array', items: { type: 'string', enum: S.SERVICES }, description: "Produits ou sujets concernés (ce qui intéresse le lead, ou l'objet de sa demande)." },
                            statut: { type: 'string', enum: S.STATUTS, description: "Achat personnel (particulier) ou pour une entreprise (professionnel)." },
                            telephone_type: { type: 'string', enum: S.PHONE_TYPES },
                            dossier: { type: 'string', enum: S.DOSSIER_STATES, description: "État de sa commande tel qu'ELLE le déclare (jamais vérifié). Mets-le à jour dès le message où elle en parle." },
                            langue: { type: 'string', description: "Code langue de la personne (fr, en, ar, es...)." }
                        },
                        required: ['role', 'a_un_compte']
                    },
                    cas_support: {
                        type: 'object',
                        description: "À décider à CHAQUE message, avant d'écrire la réponse : y a-t-il un problème à noter ou un cas existant à compléter ?",
                        properties: {
                            a_enregistrer: { type: 'boolean', description: "true dès le message où un problème apparaît (même s'il te reste des questions à poser) ou quand un cas déjà noté reçoit une information nouvelle. false pour une simple question." },
                            cas_id: { type: 'string', description: "Identifiant d'un cas de [CAS SUPPORT DÉJÀ NOTÉS] s'il s'agit du même problème." },
                            categorie: { type: 'string', enum: S.CASE_CATEGORIES },
                            resume: { type: 'string', description: "Résumé factuel et à jour du problème, 3 phrases au maximum : les faits déjà notés plus les nouveaux, sans raconter ce que tu as répondu." },
                            info_manquante: { type: 'string', description: "L'information la plus utile qui manque pour comprendre ce problème (vide si rien ne manque). Si elle est remplie, ta réponse la demande." },
                            gravite: { type: 'string', enum: S.CASE_SEVERITIES },
                            contradiction: { type: 'string', description: "Si deux informations de la personne se contredisent (dates, étapes), les deux versions telles qu'elle les a dites. Vide sinon." },
                            ...(escalade ? {
                                remontee: { type: 'boolean', description: "true seulement si un humain doit réellement agir. Voir REMONTÉE AU SUPPORT." },
                                priorite: { type: 'string', enum: S.PRIORITIES },
                                titre: { type: 'string', description: "Le problème en quelques mots." },
                                action: { type: 'string', description: "Ce que l'équipe doit faire, en une phrase." },
                                annonce: { type: 'string', description: "Phrase dite à la personne seulement si la transmission réussit." },
                                aggravation: { type: 'boolean', description: "true seulement si la situation s'est nettement aggravée depuis la transmission." }
                            } : {})
                        },
                        required: ['a_enregistrer', ...(escalade ? ['remontee'] : [])]
                    },
                    memo: {
                        type: 'string',
                        description: "Mémoire à jour de cette conversation (2 à 5 phrases) : situation, besoin, étape, ce qui a déjà été dit ou envoyé (liens, étapes), objections, ce qu'il ne faut pas répéter. Remplace le mémo précédent : garde ce qui reste utile."
                    },
                    messages: {
                        type: 'array',
                        items: { type: 'string' },
                        maxItems: 3,
                        description: "Tes bulles WhatsApp, dans l'ordre d'envoi. Une seule la plupart du temps ; deux ou trois si tu as des choses vraiment distinctes à dire. Chacune courte (1 à 3 phrases, ou une courte liste d'étapes). Liste vide si silent = true."
                    },
                    silent: {
                        type: 'boolean',
                        description: "true seulement si aucune réponse n'apporte quoi que ce soit (ex : simple 'ok 👍' après une réponse complète)."
                    },
                    ...(relances ? { relance: {
                        type: 'object',
                        description: "Faut-il revenir vers la personne si elle ne répond plus ? Voir la règle RELANCE.",
                        properties: {
                            utile: { type: 'boolean' },
                            ne_plus_contacter: { type: 'boolean', description: "true si elle demande à ne plus être contactée." },
                            envois: {
                                type: 'array', maxItems: 2,
                                items: { type: 'object', properties: { apres_heures: { type: 'number' }, texte: { type: 'string' } }, required: ['apres_heures', 'texte'] }
                            }
                        },
                        required: ['utile']
                    } } : {}),
                    lead: {
                        type: 'object',
                        description: "Lead ou prospect pas encore client : à remplir quand son étape avance ou qu'une objection apparaît.",
                        properties: {
                            etape: { type: 'string', enum: S.LEAD_STAGES_BOT },
                            objection: { type: 'string', description: "Objection ou frein exprimé, en quelques mots (vide sinon)." }
                        },
                        required: ['etape']
                    },
                    demande_client: {
                        type: 'object',
                        description: "Quand tu orientes un client vers Mini Lead Center Express ou l'application pour un besoin précis.",
                        properties: {
                            service: { type: 'string', enum: S.SERVICES },
                            ville: { type: 'string' },
                            zone: { type: 'string', enum: S.ZONES, description: "ouverte = zone de livraison couverte ; proche_a_verifier = commune proche, à vérifier ; hors_zone = pas encore couverte." },
                            urgence: { type: 'string', enum: S.URGENCES },
                            canal: { type: 'string', enum: S.CANAUX }
                        },
                        required: ['zone', 'canal']
                    },
                    liste_attente: {
                        type: 'object',
                        description: "Quand la personne est dans une ville pas encore ouverte.",
                        properties: {
                            ville: { type: 'string' },
                            role: { type: 'string', enum: S.WAITLIST_ROLES },
                            service: { type: 'string', enum: S.SERVICES }
                        },
                        required: ['ville', 'role']
                    }
                },
                required: ['analyse', 'profil', 'cas_support', 'memo', 'messages', 'silent', ...(relances ? ['relance'] : [])]
            }
        }
    }];
}

module.exports = { TOOL_NAME, buildTools };
