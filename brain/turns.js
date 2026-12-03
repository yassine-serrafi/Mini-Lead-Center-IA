// Qui doit répondre, et quand ? Décisions de « tour de parole » pour que Thomas réponde TOUJOURS,
// sans jamais parler en même temps qu'un membre de l'équipe.
//
// - L'équipe a écrit récemment (fenêtre de reprise) → Thomas la laisse gérer.
// - La fenêtre est passée et la personne attend toujours → Thomas reprend, en continuité.
// - Un message est resté sans réponse (panne OpenAI, coupure WhatsApp, redémarrage) → Thomas le rattrape.
// - Un message auquel Thomas a volontairement choisi de ne pas répondre (« ok merci ») n'est jamais relancé.

const isOut = m => m && (m.from === 'me' || m.from === 'bot');

// Horodatage du dernier message écrit à la main par l'équipe (0 si aucun)
function lastOperatorTs(history = []) {
    for (let k = history.length - 1; k >= 0; k--) {
        if (isOut(history[k]) && history[k].by === 'operateur') return history[k].timestamp || 0;
    }
    return 0;
}

// L'équipe a-t-elle la main en ce moment ?
function isTeamActive(history = [], { now = Date.now(), takeoverMs = 0 } = {}) {
    const ts = lastOperatorTs(history);
    return takeoverMs > 0 && !!ts && now - ts < takeoverMs;
}

// Analyse une conversation : la personne attend-elle une réponse de Thomas ?
// Statuts : none (le dernier mot est à Thomas ou à l'équipe), handled (déjà traité, ex. silence voulu),
// team (l'équipe a la main), fresh (le circuit normal est en train de répondre), stale (trop ancien),
// answer (Thomas doit répondre maintenant : texts, turnStart, lastClientTs).
function analyzeTurn(history = [], {
    lastHandledTs = 0, now = Date.now(), takeoverMs = 0, minAgeMs = 60000, maxAgeMs = 12 * 3600000
} = {}) {
    // Messages de la personne depuis la dernière réponse (de Thomas ou de l'équipe)
    const pending = [];
    for (let k = history.length - 1; k >= 0; k--) {
        const m = history[k];
        if (isOut(m)) break;
        if (m.from === 'client') pending.unshift(m);
    }
    if (!pending.length) return { status: 'none' };

    const unhandled = pending.filter(m => (m.timestamp || 0) > lastHandledTs);
    if (!unhandled.length) return { status: 'handled' };

    const last = unhandled[unhandled.length - 1];
    if (isTeamActive(history, { now, takeoverMs })) {
        return { status: 'team', resumeAt: lastOperatorTs(history) + takeoverMs };
    }
    if (now - (last.timestamp || 0) > maxAgeMs) return { status: 'stale', lastClientTs: last.timestamp };
    if (now - (last.timestamp || 0) < minAgeMs) return { status: 'fresh' };
    return {
        status: 'answer',
        texts: unhandled.map(m => m.text).filter(Boolean),
        ids: unhandled.map(m => m.id).filter(Boolean),
        turnStart: unhandled[0].timestamp,
        lastClientTs: last.timestamp
    };
}

// Horodatage du dernier message de la personne (pour marquer un tour comme traité)
function lastClientTs(history = []) {
    for (let k = history.length - 1; k >= 0; k--) if (history[k].from === 'client') return history[k].timestamp || 0;
    return 0;
}

module.exports = { analyzeTurn, isTeamActive, lastOperatorTs, lastClientTs };
