// Référentiels partagés par le cerveau de Thomas (prompt, outils, mémoire, données Mini Lead Center).

// Catalogue par défaut (exemple). La liste réelle se règle dans le dashboard (Configuration) : setServices()
// met à jour ces tableaux SUR PLACE, donc tous les modules qui les utilisent voient la nouvelle liste.
// « proOnly » = produits principaux du catalogue ; « open » = options et services associés (livraison, montage…).
const SERVICES_PRO_ONLY = [
    'Bureau réglable électrique', 'Bureau assis-debout', 'Chaise ergonomique',
    'Écran PC', 'Lampe de bureau', 'Rangement', 'Autres produits'
];
const SERVICES_OPEN = [
    'Livraison', 'Montage', 'Extension de garantie', 'Reprise ancien mobilier', 'Conseil'
];
const SERVICES = [...SERVICES_PRO_ONLY, ...SERVICES_OPEN];

// Rôles internes (codes stables) : un « lead » est un prospect venu d'une publicité,
// un « client » a déjà commandé. Les codes historiques sont conservés pour la compatibilité des données.
const ROLES = ['client', 'prestataire', 'futur_client', 'futur_prestataire', 'autre', 'inconnu'];
const ROLE_LABELS = {
    client: 'Client',
    prestataire: 'Lead',
    futur_client: 'Prospect intéressé',
    futur_prestataire: 'Nouveau lead',
    autre: 'Autre',
    inconnu: 'Inconnu'
};
const ACCOUNT_STATES = ['oui', 'non', 'inconnu'];
const STATUTS = ['particulier', 'professionnel', 'inconnu'];
const PHONE_TYPES = ['android', 'iphone', 'inconnu'];

// Entonnoir du lead (codes stables, libellés génériques). Les deux dernières étapes sont posées
// par l'équipe (dashboard / Telegram), jamais par Thomas, qui ne peut pas les vérifier.
const LEAD_STAGES = [
    'decouverte', 'interesse', 'lien_envoye', 'app_installee',
    'compte_cree', 'dossier_envoye', 'dossier_valide', 'en_ligne'
];
const LEAD_STAGES_TEAM = ['dossier_valide', 'en_ligne'];
const LEAD_STAGE_LOST = 'pas_interesse';
const LEAD_STAGES_BOT = [...LEAD_STAGES.filter(s => !LEAD_STAGES_TEAM.includes(s)), LEAD_STAGE_LOST];

const LEAD_STAGE_LABELS = {
    decouverte: 'Nouveau lead',
    interesse: 'Intéressé',
    lien_envoye: 'Lien envoyé',
    app_installee: 'En discussion',
    compte_cree: 'Commande en cours',
    dossier_envoye: 'Commande passée',
    dossier_valide: 'Commande confirmée',
    en_ligne: 'Client gagné',
    pas_interesse: 'Pas intéressé'
};

const ZONES = ['ouverte', 'proche_a_verifier', 'hors_zone'];
const URGENCES = ['immediate', 'planifiee', 'renseignement'];
const CANAUX = ['express', 'app'];

const CASE_CATEGORIES = [
    'inscription', 'installation_app', 'compte_connexion', 'dossier_validation', 'disponibilite',
    'reception_demandes', 'mission_en_cours', 'paiement_litige', 'reclamation', 'annulation',
    'suppression_compte', 'bug_app', 'securite', 'autre'
];
// État de la commande TEL QUE LA PERSONNE LE DÉCLARE (jamais vérifié par Thomas)
const PRIORITIES = ['normale', 'haute', 'urgente'];
const DOSSIER_STATES = ['inconnu', 'en_preparation', 'envoye', 'a_corriger', 'corrige_renvoye', 'declare_valide', 'declare_refuse'];
const DOSSIER_LABELS = {
    en_preparation: 'en cours de préparation', envoye: 'envoyée', a_corriger: 'correction ou information demandée',
    corrige_renvoye: 'correction renvoyée', declare_valide: 'confirmée', declare_refuse: 'refusée'
};
// États qui impliquent que la commande a été passée et attend une confirmation
const DOSSIER_PENDING = ['envoye', 'a_corriger', 'corrige_renvoye', 'declare_refuse'];
const CASE_SEVERITIES = ['faible', 'normale', 'haute'];
const WAITLIST_ROLES = ['client', 'prestataire']; // codes stables : prospect / lead

// Normalisation tolérante (casse, accents, espaces) pour comparer des libellés.
function normalizeKey(s) {
    return String(s || '')
        .normalize('NFD').replace(/[̀-ͯ]/g, '')
        .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

let SERVICE_BY_KEY = Object.fromEntries(SERVICES.map(s => [normalizeKey(s), s]));
function canonicalService(s) {
    return SERVICE_BY_KEY[normalizeKey(s)] || null;
}

// Remplace la liste des services (depuis la configuration). Renvoie false si la liste est vide.
function setServices({ proOnly = [], open = [] } = {}) {
    const clean = list => [...new Set((Array.isArray(list) ? list : String(list || '').split(','))
        .map(s => String(s).trim()).filter(Boolean))].slice(0, 40);
    const pro = clean(proOnly);
    const opn = clean(open).filter(s => !pro.includes(s));
    if (!pro.length && !opn.length) return false;
    SERVICES_PRO_ONLY.splice(0, SERVICES_PRO_ONLY.length, ...pro);
    SERVICES_OPEN.splice(0, SERVICES_OPEN.length, ...opn);
    SERVICES.splice(0, SERVICES.length, ...pro, ...opn);
    SERVICE_BY_KEY = Object.fromEntries(SERVICES.map(s => [normalizeKey(s), s]));
    return true;
}

function oneOf(value, allowed, fallback) {
    return allowed.includes(value) ? value : fallback;
}

module.exports = {
    SERVICES, SERVICES_PRO_ONLY, SERVICES_OPEN,
    ROLES, ROLE_LABELS, ACCOUNT_STATES, STATUTS, PHONE_TYPES,
    LEAD_STAGES, LEAD_STAGES_TEAM, LEAD_STAGE_LOST, LEAD_STAGES_BOT, LEAD_STAGE_LABELS,
    ZONES, URGENCES, CANAUX, CASE_CATEGORIES, CASE_SEVERITIES, WAITLIST_ROLES,
    DOSSIER_STATES, DOSSIER_LABELS, DOSSIER_PENDING, PRIORITIES,
    normalizeKey, canonicalService, setServices, oneOf
};
