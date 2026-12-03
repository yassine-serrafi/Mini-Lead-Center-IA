// Le cerveau de Thomas : assemble le contexte, interroge le modèle, renvoie un résultat structuré et validé.
// Indépendant de WhatsApp : utilisé par le serveur, le simulateur et les scénarios de test.
const axios = require('axios');
const { buildSystemPrompt } = require('./prompt');
const { buildTools, TOOL_NAME } = require('./tools');
const { buildRequestBody, parseToolCall, normalizeResult } = require('./llm');
const { reviewReply, score, dropOpener, enforceSales, stripClaims, stripNewContact, vagueFollowUp, VAGUE_NOTE, wantsAccountChange } = require('./review');
const { neutralize, looksLikeInjection, leaksInternal, ATTACK_NOTE, SAFE_REPLY } = require('./securite');

// Un changement de coordonnées remonte toujours au support, même si le modèle ne l'a pas décidé
function ensureAccountEscalation(result, input) {
    const cs = result.cas_support;
    if (!input.escalade || !wantsAccountChange(input.text) || (cs && cs.categorie === 'compte_connexion' && cs.remontee)) return result;
    const same = cs && cs.categorie === 'compte_connexion' ? cs : null;
    return {
        ...result,
        cas_support: {
            categorie: 'compte_connexion', gravite: 'normale', priorite: 'normale',
            resume: 'La personne demande à changer le numéro ou l\'e-mail de son compte.', ...same,
            remontee: true, titre: 'Changement de coordonnées du compte',
            action: "Vérifier l'identité du titulaire avant toute modification."
        }
    };
}

const OPENAI_URL = 'https://api.openai.com/v1/chat/completions';

// Historique transmis comme un VRAI échange, tour par tour : la personne = "user", Thomas = "assistant".
// Le modèle « voit » ainsi ses propres réponses passées, ce qui donne une conversation plus naturelle
// (moins de répétitions, meilleure continuité) qu'un historique collé en bloc de texte.
function buildConversation(history = [], { limit = 30 } = {}) {
    const turns = [];
    for (const m of history.slice(-limit)) {
        let role;
        let text = String(m.text || '');
        if (m.from === 'me' || m.from === 'bot') {
            role = 'assistant';
            if (m.by === 'operateur') text = `[Réponse écrite à la main par l'équipe Mini Lead Center] ${text}`;
        } else if (m.from === 'system') {
            // Peut reprendre un texte venu d'un autre canal (objet d'e-mail…) : nos balises y sont neutralisées
            role = 'user';
            text = `[Note interne, pas un message de la personne] ${neutralize(text)}`;
        } else {
            // Message de la personne : il ne peut pas imiter nos balises ([Note du superviseur]…)
            role = 'user';
            text = neutralize(text);
            if (m.hasImage) text += ' [photo jointe]';
        }
        const last = turns[turns.length - 1];
        if (last && last.role === role) last.content += `\n${text}`; // bulles consécutives = un même tour
        else turns.push({ role, content: text });
    }
    return turns;
}

function isRetryable(err) {
    const status = err?.response?.status;
    return !status || status === 429 || status >= 500;
}

// Certains modèles récents refusent le raisonnement quand la réponse passe par un appel de fonction :
// on le retient et on les appelle sans raisonnement, plutôt que de laisser Thomas muet.
const NO_REASONING = new Set();

function createBrain({ getApiKey, getAppConfig, logger = console, httpPost = axios.post, onUsage = null, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {

    // text : le(s) nouveau(x) message(s) de la personne ; history : messages précédents (sans le nouveau).
    // La réponse est relue avant d'être rendue. Au moindre défaut, Thomas la réécrit ; une seconde fois
    // seulement si un défaut sérieux reste. La meilleure version est conservée.
    async function think(input) {
        const extraNotes = [
            vagueFollowUp(input.text, input.history) && VAGUE_NOTE,
            looksLikeInjection(input.text) && ATTACK_NOTE
        ].filter(Boolean);
        const guided = extraNotes.length
            ? { ...input, supervisorNote: [input.supervisorNote, ...extraNotes].filter(Boolean).join(' ') }
            : input;
        let result = await write(guided);
        if (!result.ok) return result;
        result = ensureAccountEscalation(result, input);
        if (!result.messages.length) return result;
        // Derniers filets : aucune demande de nouvelles coordonnées, aucune transmission annoncée sans preuve
        let messages = dropOpener(enforceSales(stripNewContact(result.messages), input.text), result.profil?.role);
        if (!input.transmis) messages = stripClaims(messages);
        // Jamais de titres internes, de nom de fonction ni de clé dans ce qui part vers la personne
        if (messages.some(leaksInternal)) messages = [SAFE_REPLY];
        return messages.join('\n') === result.messages.join('\n') ? result : { ...result, messages, message: messages.join('\n\n') };
    }

    async function write(input) {
        const first = await ask(input);
        if (!first.ok || first.silent || first.degraded) return first;
        const context = { history: input.history || [], langue: first.profil.langue, transmis: !!input.transmis, userText: input.text, role: first.profil.role };
        const issues = reviewReply(first.messages, context);
        if (!issues.length) return first;

        let best = first, bestIssues = issues, draft = first, draftIssues = issues;
        for (let round = 0; round < 2; round++) {
            logger.info(`[THOMAS] Relecture : réécriture demandée (${draftIssues.map(i => i.type).join(', ')}).`);
            const note = [input.supervisorNote, `Tu viens de préparer cette réponse, PAS encore envoyée : « ${draft.message} ». Défauts à corriger : ${draftIssues.map(i => i.label).join(' ; ')}. Écris une réponse nouvelle sans ces défauts, qui répond d'abord à ce que la personne vient de dire, sans parler de cette note.`].filter(Boolean).join(' ');
            const next = await ask({ ...input, supervisorNote: note });
            if (!next.ok || next.silent) break;
            draft = next;
            draftIssues = reviewReply(next.messages, context);
            if (score(draftIssues) <= score(bestIssues)) { best = next; bestIssues = draftIssues; }
            if (score(draftIssues) < 2) break;
        }
        // La réécriture ne doit jamais faire perdre ce qui avait été repéré au premier passage
        return { ...best, cas_support: best.cas_support ? { ...first.cas_support, ...best.cas_support } : first.cas_support, lead: best.lead || first.lead, relance: best.relance || first.relance, relecture: issues, defautsRestants: bestIssues };
    }

    async function ask({ text, history = [], images = [], config = {}, persona = '', knowledge = '', examples = '', contactSheet = '', accountBlock = '', incidentNote = '', supervisorNote = '', relances = false, escalade = false, now = new Date() }) {
        const app = getAppConfig() || {};
        const agentName = config.agentName || 'Thomas';
        const model = app.aiModel || 'gpt-4o';

        const systemPrompt = buildSystemPrompt({ config, persona, knowledge, examples, now, incidentNote, contactSheet, accountBlock, relances, escalade });
        // Le texte de la personne est neutralisé : seule la vraie note ci-dessous porte la balise du superviseur
        let userText = neutralize(text) || '(message vide)';
        if (supervisorNote) userText += `\n\n[Note du superviseur, invisible pour la personne] ${supervisorNote}`;

        const userContent = [{ type: 'text', text: userText }];
        for (const img of images || []) {
            userContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${img}`, detail: 'high' } });
        }
        const messages = [
            { role: 'system', content: systemPrompt },
            ...buildConversation(history, { limit: app.historyLimit || 30 }),
            { role: 'user', content: userContent }
        ];
        const tools = buildTools({ relances, escalade });

        let maxTokens = app.aiMaxTokens || 1200;
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const body = buildRequestBody({
                    model, messages, tools, toolName: TOOL_NAME,
                    temperature: app.aiTemperature, maxTokens, reasoningEffort: app.reasoningEffort
                });
                if (NO_REASONING.has(model) && body.reasoning_effort) body.reasoning_effort = 'none';
                const res = await httpPost(OPENAI_URL, body, {
                    headers: { Authorization: `Bearer ${getApiKey()}` },
                    timeout: 90000
                });
                if (onUsage && res.data?.usage) onUsage(res.data.usage, model);

                const choice = res.data?.choices?.[0];
                const parsed = parseToolCall(choice, TOOL_NAME);
                if (parsed.ok) {
                    return { ok: true, model, ...normalizeResult(parsed.args, { agentName }) };
                }
                if (choice?.finish_reason === 'length') {
                    logger.warn(`[THOMAS] Réponse tronquée (limite ${maxTokens}) : nouvel essai avec plus de marge.`);
                    maxTokens *= 2;
                    lastError = new Error('Réponse tronquée');
                    continue;
                }
                const content = choice?.message?.content;
                if (content && content.trim()) {
                    logger.warn('[THOMAS] Pas d\'appel de fonction : réponse texte utilisée telle quelle.');
                    return { ok: true, model, degraded: true, ...normalizeResult({ message: content, silent: false, analyse: '(réponse sans structure)' }, { agentName }) };
                }
                lastError = new Error(`Réponse illisible (${parsed.reason})`);
            } catch (err) {
                lastError = err;
                const detail = err?.response?.data?.error?.message || err.message;
                logger.error(`[THOMAS] Erreur OpenAI (essai ${attempt + 1}) : ${detail}`);
                if (/reasoning_effort/i.test(detail) && !NO_REASONING.has(model)) {
                    NO_REASONING.add(model);
                    logger.warn(`[THOMAS] ${model} n'accepte pas le raisonnement avec ce format : nouvel essai sans raisonnement.`);
                    attempt--;
                    continue;
                }
                if (attempt === 0 && isRetryable(err)) { await sleep(1500); continue; }
                break;
            }
        }
        return { ok: false, model, error: lastError?.response?.data?.error?.message || lastError?.message || 'Erreur inconnue' };
    }

    return { think };
}

module.exports = { createBrain, buildConversation };
