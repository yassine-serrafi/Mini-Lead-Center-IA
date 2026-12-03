// Garde-fous de style de Thomas.
// 1. polishBubbles : retire les formules creuses en FIN de message (tics fréquents des modèles OpenAI),
//    sans jamais toucher au fond de la réponse.
// 2. styleReport : repère ce qui sonne « robot » (pour les tests, les scénarios et le simulateur).

// Formules qui trahissent un chatbot : interdites partout.
const CLICHES = [
    [/n'h[ée]sit(ez|e) pas\b/i, "« N'hésitez pas »"],
    [/je reste (?:à|a) (?:votre|ta) (?:enti[èe]re )?disposition/i, '« Je reste à votre disposition »'],
    [/(?:avez-vous|as-tu) d'autres questions/i, "« Avez-vous d'autres questions ? »"],
    [/excellente question/i, '« Excellente question »'],
    [/je comprends (?:tout (?:à|a) fait|parfaitement)/i, '« Je comprends tout à fait »'],
    [/je suis (?:là|la) pour (?:vous|t')aider/i, '« Je suis là pour vous aider »'],
    [/en tant qu'(?:assistant|ia|intelligence artificielle)/i, "« En tant qu'assistant »"],
    [/\bcordialement\b/i, '« Cordialement »'],
    [/merci (?:beaucoup )?pour (?:votre|ton) message/i, '« Merci pour votre message »'],
    [/plateforme innovante|solution innovante|\bécosystème\b/i, 'jargon marketing']
];

// Phrases de clôture creuses : retirées si elles TERMINENT la dernière bulle.
// Uniquement des formules VIDES de sens : une phrase utile (« N'hésitez pas à me dire quand c'est installé ») est conservée.
const TRAILING_FILLERS = [
    /(?:^|\s+)N'h[ée]sit(?:ez|e) pas (?:si (?:vous avez|tu as) (?:d'autres |des |la moindre )?(?:questions?|besoin)|à (?:me|nous) (?:contacter|recontacter|écrire|solliciter|poser (?:vos|tes|d'autres|toutes vos|toutes tes) questions?)|à revenir vers (?:moi|nous))[^.!?\n]*[.!?]*\s*$/i,
    /(?:^|\s+)Je reste (?:à|a) (?:votre|ta) (?:enti[èe]re )?disposition[^.!?\n]*[.!?]*\s*$/i,
    /(?:^|\s+)(?:Avez-vous|As-tu) d'autres questions[^.!?\n]*[.!?]*\s*$/i,
    /(?:^|\s+)(?:Bien |Très )?[Cc]ordialement[^.!?\n]*[.!?]*\s*$/,
    /(?:^|\s+)(?:Je suis|Je reste) (?:là|la) si (?:vous avez|tu as) besoin[^.!?\n]*[.!?]*\s*$/i
];

const EMOJI = /\p{Extended_Pictographic}/gu;

function polishBubbles(bubbles = []) {
    const removed = [];
    const out = bubbles.map(b => String(b || '').replace(/!{2,}/g, '!').replace(/\?{2,}/g, '?'));
    let i = out.length - 1;
    while (i >= 0) {
        let changed = true;
        while (changed) {
            changed = false;
            for (const re of TRAILING_FILLERS) {
                const m = out[i].match(re);
                if (m) {
                    removed.push(m[0].trim());
                    out[i] = out[i].slice(0, m.index).trimEnd();
                    changed = true;
                }
            }
        }
        if (out[i]) break;   // la dernière bulle a encore du contenu : on s'arrête
        out.splice(i, 1);    // bulle devenue vide (elle ne contenait qu'une formule creuse)
        i--;
    }
    // Ne jamais rendre une réponse vide à cause du nettoyage
    if (!out.length) return { bubbles: bubbles.filter(Boolean), removed: [] };
    return { bubbles: out, removed };
}

// Début d'un message : le premier mot (« d'accord », « parfait »…), ou les deux premiers
// s'il commence par un mot-outil (« je », « vous », « le »…), pour ne pas signaler de fausses répétitions.
const SMALL_WORDS = new Set(['je', 'j', 'vous', 'tu', 'il', 'elle', 'on', 'le', 'la', 'les', 'l', 'un', 'une', 'des', 'de', 'du', 'c', 'ce', 'et', 'pour', 'si', 'en', 'à', 'a']);
const opener = s => {
    const words = String(s || '').toLowerCase().replace(/[^\p{L}\s']/gu, ' ').trim().split(/\s+/).filter(Boolean);
    if (!words.length) return '';
    return SMALL_WORDS.has(words[0].replace(/'.*$/, '')) && !/^d'accord$/.test(words[0]) ? words.slice(0, 2).join(' ') : words[0];
};

// Analyse le style d'une réponse (bulles d'un même tour).
// previous : bulles de la réponse précédente de Thomas ; midConversation : la conversation a déjà commencé.
function styleReport(bubbles = [], { previous = [], midConversation = false } = {}) {
    const issues = [];
    const text = bubbles.join('\n');
    for (const [re, label] of CLICHES) if (re.test(text)) issues.push({ type: 'cliche', label: `formule de chatbot : ${label}` });
    if (bubbles.length > 3) issues.push({ type: 'bulles', label: `${bubbles.length} bulles (3 maximum)` });
    bubbles.forEach((b, i) => {
        const lines = b.split('\n');
        const isList = lines.filter(l => /^\s*\d+[.)]\s/.test(l)).length >= 2;
        const limit = isList ? 700 : 450;
        if (b.length > limit) issues.push({ type: 'longueur', label: `bulle ${i + 1} trop longue (${b.length} caractères)` });
    });
    // Questions posées (hors listes d'étapes numérotées)
    const questions = text.split('\n').filter(l => !/^\s*\d+[.)]\s/.test(l)).join(' ').split('?').length - 1;
    if (questions > 1) issues.push({ type: 'questions', label: `${questions} questions dans la même réponse` });
    const excl = (text.match(/!/g) || []).length;
    if (excl > 1) issues.push({ type: 'exclamations', label: `${excl} points d'exclamation` });
    const emojis = (text.match(EMOJI) || []).length;
    if (emojis > 1) issues.push({ type: 'emojis', label: `${emojis} emojis` });
    if (midConversation && /^\s*(bonjour|bonsoir|salut|hello)\b/i.test(bubbles[0] || '')) issues.push({ type: 'salutation', label: 'nouveau « Bonjour » en pleine conversation' });
    if (previous.length && bubbles.length && opener(bubbles[0]) && opener(bubbles[0]) === opener(previous[0])) {
        issues.push({ type: 'repetition', label: `même début que la réponse précédente (« ${opener(bubbles[0])} »)` });
    }
    if (/^\s*[-•*]\s/m.test(text) && text.length < 300) issues.push({ type: 'liste', label: 'liste à puces pour une réponse courte' });
    // Ponctuation de texte écrit : deux-points (hors heures, liens et listes d'étapes), point-virgule, tiret long
    const prose = text.split('\n').filter(l => !/^\s*\d+[.)]\s/.test(l)).join('\n').replace(/https?:\/\/\S+/g, '');
    const colons = (prose.match(/[^\d\s]\s?:(?!\d)/g) || []).length;
    const semis = (prose.match(/;/g) || []).length;
    const dashes = (prose.match(/\s[—–]\s/g) || []).length;
    if (colons || semis || dashes) {
        const parts = [colons && `${colons} deux-points`, semis && `${semis} point-virgule`, dashes && `${dashes} tiret long`].filter(Boolean);
        issues.push({ type: 'ponctuation', label: `${parts.join(', ')} : ça fait texte écrit, pas WhatsApp` });
    }
    return issues;
}

module.exports = { polishBubbles, styleReport, CLICHES };
