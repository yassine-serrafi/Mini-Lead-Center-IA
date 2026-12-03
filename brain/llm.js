// Construction des requêtes OpenAI et lecture robuste de la réponse structurée.
const S = require('./schema');
const { polishBubbles } = require('./style');
const { reviewReply } = require('./review');

// Un texte de relance part sans relecture humaine : au moindre défaut sérieux, il est écarté (pas réécrit,
// pour ne pas payer un appel de plus).
const BLOCKING = ['tutoiement', 'transmission', 'supposition', 'affirmation_dossier', 'demande_sensible'];
const TECHNICAL = ['installation_app', 'compte_connexion', 'bug_app'];
function soonForTechnical(relance, cas) {
    if (relance?.items.length && cas && !cas.remontee && TECHNICAL.includes(cas.categorie)) {
        relance.items[0].delaiHeures = Math.min(relance.items[0].delaiHeures, 4);
    }
    return relance;
}

function cleanRelance(raw, agentName) {
    if (!raw || typeof raw !== 'object') return null;
    const items = [];
    if (raw.utile === true && raw.ne_plus_contacter !== true && Array.isArray(raw.envois)) {
        for (const e of raw.envois.slice(0, 2)) {
            let texte = polishBubbles([cleanMessage(e?.texte, agentName)].filter(Boolean)).bubbles.join(' ').slice(0, 400);
            if (!texte || reviewReply([texte]).some(i => BLOCKING.includes(i.type))) continue;
            if (/nouveau num[ée]ro|nouvel (e-?mail|num[ée]ro)|nouvelle adresse/i.test(texte)) continue;
            // Écrit à l'avance : il ne peut rien affirmer sur un signalement, ni « clôturer » quoi que ce soit
            if (/signalée?\b|été signal|transmis|remonté|équipe|clôtur|cl[oô]turer|ferme(r)? (votre|le) (dossier|ticket)/i.test(texte)) continue;
            if (items.some(i => i.texte === texte)) continue;
            // La seconde relance dit toujours comment arrêter les messages
            const dejaDit = /\bstop\b|ne (voulez|souhaitez|désirez) plus|plus (de|recevoir de) messages?/i.test(texte);
            if (items.length === 1 && !dejaDit) texte = `${texte} Pour ne plus recevoir de message, répondez stop.`;
            items.push({ delaiHeures: Number(e.apres_heures) || 24, texte });
        }
    }
    return { ne_plus_contacter: raw.ne_plus_contacter === true, items };
}

// Modèles "à raisonnement" (famille o et gpt-5) : pas de temperature, max_completion_tokens,
// et un effort de raisonnement réglable. Les variantes "chat" se comportent comme gpt-4o.
function isReasoningModel(model) {
    const m = String(model || '').toLowerCase();
    if (m.includes('chat')) return false;
    return /^(o\d|gpt-5)/.test(m);
}

function buildRequestBody({ model, messages, tools, toolName, temperature, maxTokens, reasoningEffort }) {
    const body = {
        model,
        messages,
        tools,
        tool_choice: { type: 'function', function: { name: toolName } }
    };
    if (isReasoningModel(model)) {
        // Les jetons de raisonnement comptent dans la limite : on laisse de la marge.
        body.max_completion_tokens = Math.max(maxTokens || 0, 4000);
        if (reasoningEffort) body.reasoning_effort = reasoningEffort;
    } else {
        body.max_tokens = maxTokens || 1200;
        body.temperature = typeof temperature === 'number' ? temperature : 0.5;
    }
    return body;
}

// Extrait les arguments de l'appel de fonction. Renvoie { ok, args, reason }.
function parseToolCall(choice, toolName) {
    const call = (choice?.message?.tool_calls || []).find(c => c?.function?.name === toolName)
        || choice?.message?.tool_calls?.[0];
    if (!call?.function?.arguments) return { ok: false, reason: 'no_tool_call' };
    try {
        return { ok: true, args: JSON.parse(call.function.arguments) };
    } catch (e) {
        return { ok: false, reason: 'invalid_json' };
    }
}

function str(v, max) {
    const s = typeof v === 'string' ? v : (v == null ? '' : String(v));
    return max ? s.slice(0, max) : s;
}

// Nettoie le message destiné au client (préfixes de rôle, tags résiduels, blancs).
function cleanMessage(msg, agentName = 'Thomas') {
    let m = str(msg).trim();
    const name = String(agentName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = new RegExp(`^(${name}|assistant)\\s*(\\(toi\\))?\\s*:\\s*`, 'i');
    m = m.replace(prefix, '');
    m = m.replace(/^\[(?:Réponse écrite à la main|Note)[^\]]*\]\s*/i, ''); // étiquettes internes de l'historique
    m = m.replace(/\[(SILENCE|ALERT|SYSTEM[^\]]*)\]/gi, '');
    m = m.replace(/\n{3,}/g, '\n\n').trim();
    return m.slice(0, 3000);
}

function cleanObject(obj, spec) {
    if (!obj || typeof obj !== 'object') return null;
    const out = {};
    for (const [k, rule] of Object.entries(spec)) {
        const v = obj[k];
        if (rule === 'text') { if (str(v).trim()) out[k] = str(v, 300).trim(); }
        else if (rule === 'longtext') { if (str(v).trim()) out[k] = str(v, 900).trim(); }
        else if (rule === 'service') { const s = S.canonicalService(v); if (s) out[k] = s; }
        else if (Array.isArray(rule)) { if (rule.includes(v)) out[k] = v; }
    }
    return out;
}

// Valide et normalise tout ce que renvoie le modèle : rien ne passe s'il n'est pas dans le référentiel.
function normalizeResult(args = {}, { agentName = 'Thomas' } = {}) {
    const profil = cleanObject(args.profil, {
        role: S.ROLES, a_un_compte: S.ACCOUNT_STATES, statut: S.STATUTS,
        telephone_type: S.PHONE_TYPES, dossier: S.DOSSIER_STATES, prenom: 'text', ville: 'text', langue: 'text'
    }) || {};
    if (Array.isArray(args.profil?.services)) {
        profil.services = [...new Set(args.profil.services.map(S.canonicalService).filter(Boolean))];
    }

    // Bulles WhatsApp : "messages" (tableau, 3 max) ; "message" (texte unique) accepté par compatibilité.
    const raw = Array.isArray(args.messages) ? args.messages : (args.message != null ? [args.message] : []);
    let messages = raw.map(m => cleanMessage(m, agentName)).filter(Boolean);
    if (messages.length > 3) messages = [...messages.slice(0, 2), messages.slice(2).join('\n\n')];
    // Garde-fou de style : formules creuses de fin de message retirées
    const polished = polishBubbles(messages);
    messages = polished.bubbles;
    let silent = args.silent === true;
    if (silent) messages = [];
    if (!messages.length) silent = true;

    const lead = cleanObject(args.lead, { etape: S.LEAD_STAGES_BOT, objection: 'text' });
    const demande = cleanObject(args.demande_client, {
        service: 'service', ville: 'text', zone: S.ZONES, urgence: S.URGENCES, canal: S.CANAUX
    });
    const cas = args.cas_support && args.cas_support.a_enregistrer === false
        ? null
        : cleanObject(args.cas_support, { categorie: S.CASE_CATEGORIES, resume: 'longtext', gravite: S.CASE_SEVERITIES, cas_id: 'text', contradiction: 'text', priorite: S.PRIORITIES, titre: 'text', action: 'text', annonce: 'text' });
    // Remontée au support : seulement sur décision explicite
    if (cas && args.cas_support.remontee === true) cas.remontee = true;
    if (cas && args.cas_support.aggravation === true) cas.aggravation = true;
    const attente = cleanObject(args.liste_attente, { ville: 'text', role: S.WAITLIST_ROLES, service: 'service' });

    return {
        analyse: str(args.analyse, 2000).trim(),
        profil,
        memo: str(args.memo, 1500).trim(),
        messages,
        message: messages.join('\n\n'), // texte complet (journaux, vérifications, historique simulé)
        styleFixes: polished.removed,   // formules retirées par le garde-fou (visibles dans le simulateur)
        silent,
        lead: lead && lead.etape ? lead : null,
        demande_client: demande && demande.zone ? demande : null,
        cas_support: cas && cas.categorie && cas.resume ? { gravite: 'normale', ...cas } : null,
        liste_attente: attente && attente.ville && attente.role ? attente : null,
        relance: soonForTechnical(cleanRelance(args.relance, agentName), cas)
    };
}

module.exports = { isReasoningModel, buildRequestBody, parseToolCall, normalizeResult, cleanMessage };
