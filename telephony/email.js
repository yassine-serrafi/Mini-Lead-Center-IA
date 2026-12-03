'use strict';
// Prise d'une adresse e-mail au téléphone, sans faute.
// Le principe : l'adresse relue à la personne est épelée par le code, exactement celle qui sera enregistrée,
// et elle n'est « confirmée » qu'après un oui clair. L'IA ne sert qu'à comprendre ce qui a été dicté.
const dns = require('dns');
const { mulawDecode, pcmFromBuffer } = require('./recorder');

const QUESTION = 'Pour que notre support vous contacte, cela se fait par e-mail. Pouvez-vous me donner votre adresse e-mail exacte ? Vous pouvez l\'épeler tranquillement, lettre par lettre.';
const MAX_FAILS = 3;        // ratés (rien compris, domaine inconnu, « non » sans correction)
const MAX_SPELLINGS = 4;    // adresses relues au plus

const FORMAT = /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9_])?@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const validEmail = (email) => FORMAT.test(email) && !email.includes('..') && email.length <= 254;
const cleanEmail = (value) => String(value || '').trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, '').replace(/^mailto:|[.,;:!?]+$/g, '');

// Fautes de transcription fréquentes sur les domaines connus (la personne réentend et confirme de toute façon)
const TYPOS = {
    'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmal.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmaill.com': 'gmail.com',
    'hotmial.com': 'hotmail.com', 'hotmal.com': 'hotmail.com', 'hotmial.fr': 'hotmail.fr', 'yaho.fr': 'yahoo.fr', 'yaho.com': 'yahoo.com',
    'outlok.com': 'outlook.com', 'outlok.fr': 'outlook.fr', 'oulook.com': 'outlook.com', 'orang.fr': 'orange.fr'
};
const fixDomain = (email) => {
    const [local, domain] = String(email).split('@');
    return domain && TYPOS[domain] ? `${local}@${TYPOS[domain]}` : email;
};

// Le domaine reçoit-il du courrier ? true, false, ou null si on ne peut pas savoir (jamais bloquant)
async function domainExists(domain, { resolver = dns.promises, timeoutMs = 1500 } = {}) {
    const missing = (e) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes(e?.code);
    const look = async () => {
        try { return (await resolver.resolveMx(domain)).length > 0 ? true : null; }
        catch (e) { if (!missing(e)) return null; }
        try { return (await resolver.resolve4(domain)).length > 0 ? true : false; }
        catch (e) { return missing(e) ? false : null; }
    };
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    try { return await Promise.race([look(), late]); } finally { clearTimeout(timer); }
}

// --- SON DE LA DICTÉE ---
// Les paroles de la personne, en WAV, silence du début retiré (null s'il n'y a que du silence)
function audioClip(chunks, { encoding = 'mulaw', sampleRate = 8000 } = {}) {
    if (!chunks?.length) return null;
    const joined = Buffer.concat(chunks);
    const pcm = encoding === 'mulaw' ? mulawDecode(joined) : pcmFromBuffer(joined.subarray(0, joined.length - (joined.length % 2)));
    const frame = Math.round(sampleRate / 50); // 20 ms
    let first = -1;
    for (let i = 0; i + frame <= pcm.length && first < 0; i += frame) {
        let energy = 0;
        for (let k = i; k < i + frame; k++) energy += pcm[k] * pcm[k];
        if (Math.sqrt(energy / frame) > 500) first = i;
    }
    if (first < 0) return null;
    const speech = pcm.subarray(Math.max(0, first - sampleRate / 2));
    const data = Buffer.from(speech.buffer, speech.byteOffset, speech.byteLength);
    const head = Buffer.alloc(44);
    head.write('RIFF', 0);
    head.writeUInt32LE(36 + data.length, 4);
    head.write('WAVEfmt ', 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(sampleRate, 24);
    head.writeUInt32LE(sampleRate * 2, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write('data', 36);
    head.writeUInt32LE(data.length, 40);
    return { wav: Buffer.concat([head, data]), seconds: speech.length / sampleRate };
}

// --- ÉPELLATION (écrite pour la voix) ---
// Les lettres qui se confondent au téléphone sont accompagnées d'un prénom
const AS_IN = { b: 'Bernard', c: 'Céline', d: 'Denis', e: 'Émile', f: 'François', g: 'Gaston', j: 'Julien', m: 'Marie', n: 'Nicolas', p: 'Pierre', s: 'Sophie', t: 'Thomas', v: 'Victor' };
const SPECIAL = { w: 'double V', y: 'I grec', '.': 'point', '-': 'tiret', _: 'tiret du bas', '+': 'signe plus', '%': 'signe pourcent' };
const DOMAINS = {
    'gmail.com': 'gmail point com', 'yahoo.fr': 'yahoo point F R', 'yahoo.com': 'yahoo point com', 'hotmail.fr': 'hotmail point F R',
    'hotmail.com': 'hotmail point com', 'outlook.fr': 'outlook point F R', 'outlook.com': 'outlook point com', 'orange.fr': 'orange point F R',
    'wanadoo.fr': 'wanadoo point F R', 'free.fr': 'free point F R', 'sfr.fr': 'S F R point F R', 'laposte.net': 'la poste, en un seul mot, point net',
    'icloud.com': 'i cloud point com', 'live.fr': 'live point F R', 'live.com': 'live point com'
};
const ENDINGS = { com: 'com', fr: 'F R', net: 'net', org: 'org' };

function spellChars(text) {
    const out = [];
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        let n = 1;
        while (text[i + n] === c) n++;
        const letter = SPECIAL[c] || (/[a-z]/.test(c) ? (AS_IN[c] ? `${c.toUpperCase()} comme ${AS_IN[c]}` : c.toUpperCase()) : c);
        // « deux fois S » : deux lettres identiques de suite, la voix pourrait en avaler une
        if (n > 1 && /[a-z]/.test(c)) {
            out.push(`${n === 2 ? 'deux' : n} fois ${letter}`);
            i += n - 1;
        } else out.push(letter);
    }
    return out.join(', ');
}

function spellEmail(email) {
    const [local, domain] = String(email).split('@');
    let spoken = DOMAINS[domain];
    if (!spoken) {
        const parts = domain.split('.');
        const ending = parts.pop();
        spoken = `${parts.map(spellChars).join(', point, ')}, point ${ENDINGS[ending] || spellChars(ending)}`;
    }
    return `${spellChars(local)}, arobase, ${spoken}`;
}

// --- RÉPONSES COURTES ---
const words = (text) => String(text || '').toLowerCase().replace(/[.,;:!?…'’«»-]/g, ' ').split(/\s+/).filter(Boolean);
const only = (text, allowed) => { const w = words(text); return w.length > 0 && w.length <= 8 && w.every((x) => allowed.has(x)); };
const YES = new Set(['oui', 'ouais', 'exact', 'exactement', 'correct', 'correcte', 'c', 'est', 'ça', 'bien', 'tout', 'à', 'fait', 'parfait', 'bon', 'la', 'le', 'bonne', 'adresse', 'voilà', 'absolument', 'juste', 'merci', 'nickel', 'impeccable', 'super', 'ok', 'monsieur', 'madame']);
const STRONG = new Set(['oui', 'ouais', 'exact', 'exactement', 'correct', 'correcte', 'parfait', 'absolument', 'nickel', 'impeccable', 'voilà']);
const isClearYes = (text) => only(text, YES) && (words(text).some((w) => STRONG.has(w)) || /c['’]est (?:bien )?(?:ça|bon|juste)|tout à fait/i.test(text));
const NO = new Set(['non', 'pas', 'du', 'tout', 'c', 'est', 'faux', 'ça', 'incorrect', 'exact', 'correct', 'bon', 'ce', 'n', 'la', 'bonne', 'adresse', 'ah']);
const isBareNo = (text) => only(text, NO) && /\b(non|faux|incorrect|pas)\b/i.test(text);
const ACKS = new Set(['d', 'accord', 'ok', 'okay', 'hum', 'hmm', 'mm', 'euh', 'heu', 'alors', 'ben', 'bah', 'attendez', 'oui']);
const isOnlyAck = (text) => only(text, ACKS);
const REFUSAL = /je (?:ne |n['’])?(?:veux|souhaite|préfère) (?:pas|plus)|pas (?:d['’]|de )(?:e-?mail|mail|adresse|courriel)|(?:j['’]en ai|j['’]ai) pas (?:d['’]|de )?(?:e-?mail|mail|adresse|courriel)?|laissez tomber|annulez|tant pis/i;
const isRefusal = (text) => REFUSAL.test(String(text || ''));

// Une adresse apparaît-elle déjà dans ce que la personne vient de dire ?
const mentionsAddress = (text) => /@|\barobase\b/i.test(String(text || ''));
// Thomas a-t-il demandé de lui-même une adresse, sans la balise ? Seulement une vraie demande :
// « avez-vous confirmé votre adresse e-mail ? » (étape d'inscription) n'en est pas une
const REQUEST = /(?:quelle est|(?:pouvez|pourriez)[- ]vous (?:me |nous )?(?:donner|dire|indiquer|épeler|communiquer)|(?:donnez|épelez|indiquez)[- ](?:moi|nous))[^.!?]{0,30}(?:adresse (?:e-?mail|mail|électronique|courriel)|e-?mail\b|courriel)/i;
const asksForAddress = (text) => REQUEST.test(String(text || ''));

const newCapture = () => ({ phase: 'ask', said: [], candidate: '', fails: 0, spellings: 0, aside: 0 });

// Temps de silence avant de traiter : on épelle lentement, mais un « oui » doit partir vite
const captureWait = (mail, heard) => (mail.phase === 'confirm' ? (isClearYes(heard) ? 300 : 1300) : 1700);

// Un tour de la prise d'adresse. Modifie « mail » et dit quoi faire :
// { say } parler · { confirmed } adresse validée · { giveUp } abandon · { toBrain } question hors sujet
async function captureStep(mail, text, { extract, checkDomain = domainExists }) {
    const fail = (say) => (++mail.fails >= MAX_FAILS ? { giveUp: 'echec' } : { say });

    if (mail.phase === 'confirm') {
        if (isClearYes(text)) return { confirmed: mail.candidate };
        if (isRefusal(text)) return { giveUp: 'refus' };
        if (isBareNo(text)) {
            mail.phase = 'ask';
            mail.said = [];
            return fail('D\'accord, reprenons. Épelez-la avec un prénom pour chaque lettre, par exemple M comme Marie.');
        }
        if (isOnlyAck(text)) return { say: 'Je préfère être sûr. L\'adresse est-elle exacte, oui ou non ?' };
    } else if (isRefusal(text)) return { giveUp: 'refus' };

    const found = await extract({ candidate: mail.candidate, previous: mail.said.join(' '), said: text });
    if (!found.ok) return found.cancelled ? { cancelled: true } : fail('Pardon, je n\'ai pas bien saisi. Pouvez-vous redire l\'adresse ?');
    if (found.intent === 'refus') return { giveUp: 'refus' };
    if (found.intent === 'autre') return ++mail.aside > 2 ? { giveUp: 'echec' } : { toBrain: true };
    if (found.intent === 'partiel') {
        mail.said.push(text);
        if (mail.said.length > 6) { mail.said = []; return fail('Reprenons depuis le début. Redites-moi l\'adresse en entier.'); }
        return { say: mentionsAddress(mail.said.join(' ')) ? 'Et après l\'arobase ?' : 'Je vous écoute, continuez.' };
    }

    const email = fixDomain(cleanEmail(found.email));
    if (!validEmail(email)) {
        mail.said.push(text);
        return fail('Je n\'ai pas l\'adresse en entier. Redites-la avec ce qui suit l\'arobase.');
    }
    const domain = email.split('@')[1];
    if (await checkDomain(domain) === false) {
        mail.said = [email.split('@')[0]];
        mail.phase = 'ask';
        return fail(`Je ne trouve pas le domaine ${spellChars(domain.replace(/\.[a-z]+$/, ''))}. Pouvez-vous me redire ce qu'il y a après l'arobase ?`);
    }
    if (++mail.spellings > MAX_SPELLINGS) return { giveUp: 'echec' };
    mail.candidate = email;
    mail.phase = 'confirm';
    mail.said = [];
    return { say: `Je vous la relis. ${spellEmail(email)}. Est-ce bien exact ?` };
}

module.exports = {
    QUESTION, audioClip, validEmail, cleanEmail, fixDomain, domainExists, spellEmail, isClearYes, isBareNo, isOnlyAck, isRefusal,
    mentionsAddress, asksForAddress, newCapture, captureWait, captureStep
};
