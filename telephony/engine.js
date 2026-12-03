'use strict';
// Moteur vocal de Thomas : orchestre les sessions audio.
//   oreille  = Deepgram Nova-3 (flux temps réel)
//   cerveau  = voice-brain (OpenAI de Thomas, mêmes connaissances et même mémoire)
//   voix     = Inworld TTS-2 Flash (flux)
// Canaux : navigateur (test vocal, socket.io) et téléphone (Twilio/Telnyx Media Streams, μ-law 8 kHz).
// Gère les interruptions (barge-in), la durée maximale, le silence, les coûts et le résumé final.
const { callCost } = require('./costs');
const { createRecorder, mulawDecode, pcmFromBuffer } = require('./recorder');
const mailbox = require('./email'); // prise d'une adresse e-mail, épelée puis confirmée

const FRAME_MS = 20;                 // cadence téléphonie : 20 ms par trame
const MULAW_FRAME = 160;             // 20 ms à 8 kHz en μ-law
const MAX_SILENCE_MS = 15000;        // silence après la fin de ses paroles : Thomas relance, puis raccroche
const MAIL_SILENCE_MS = 20000;       // pendant une adresse : on laisse le temps de la chercher
const KEPT_SECONDS = 45;             // derniers sons de la personne, pour réécouter une adresse dictée
const TURN_GRACE_MS = 100;           // courte pause après une phrase terminée, au cas où elle continue
// « oui », « d'accord » pendant que Thomas parle : pas une interruption ; « allô » au décroché : pas un tour
const ACKS = new Set(['oui', 'ouais', 'ok', 'okay', 'd', 'accord', 'mm', 'mmh', 'mhm', 'hum', 'hmm', 'euh', 'heu', 'ah', 'oh', 'bien', 'très', 'voilà', 'je', 'vois', 'c', 'est', 'ça', 'super', 'exact', 'bon']);
// Début de phrase : la suite arrive, on lui laisse le temps
const OPENERS = new Set(['attendez', 'attends', 'euh', 'heu', 'alors', 'donc', 'et', 'mais', 'excusez', 'moi', 'pardon', 'en', 'fait', 'je', 'voulais', 'savoir', 'dites', 'juste', 'une', 'question', 'minute', 'seconde']);
const UNFINISHED = /(?:,|(?:^|\s)(?:et|ou|mais|donc|parce que|que|si|de|à|au|pour|avec|le|la|les|un|une|des|je|mon|ma|mes|est-ce que))\s*[.…]?$/i;
const GREETINGS = new Set(['allô', 'allo', 'alô', 'alo', 'alou', 'oui', 'bonjour', 'bonsoir', 'salut', 'je', 'vous', 'écoute']);
// Prononciation : ce qui est envoyé à la voix seulement (textes, fiches et historiques gardent « Mini Lead Center »)
const PRONOUNCE = [[/Mini Lead Center/gi, 'Mini Lid Center']];
const pronounce = (sentence) => PRONOUNCE.reduce((out, [from, to]) => out.replace(from, to), sentence);
const FAREWELL = /au revoir|bonne (?:journée|soirée|fin de journée|fin de soirée)|à (?:très )?bientôt/i;
const wordsOf = (sentence) => String(sentence || '').toLowerCase().replace(/[.,;:!?…'’«»-]/g, ' ').split(/\s+/).filter(Boolean);
// Temps laissé après une phrase terminée, plus long si elle n'a manifestement pas fini
const waitFor = (sentence) => (UNFINISHED.test(sentence.trim()) ? 800 : !sentence.includes('?') && onlyFrom(sentence, OPENERS) ? 900 : TURN_GRACE_MS);
// Haut-parleur : ses propres mots qui reviennent ne sont pas une interruption
function isEcho(heard, saying) {
    const words = wordsOf(heard);
    if (words.length < 3) return false;
    const mine = new Set(wordsOf(saying));
    return words.filter((w) => mine.has(w)).length / words.length >= 0.8;
}
function onlyFrom(sentence, set) {
    const words = wordsOf(sentence);
    return words.length > 0 && words.length <= 4 && words.every((w) => set.has(w));
}
const GOODBYE_TEXT = "Je vous laisse, merci et à très bientôt.";
const RECORDING_NOTICE = "Avant de commencer, je vous informe que cet appel est enregistré à des fins de qualité et de suivi. Si vous ne le souhaitez pas, dites-le-moi simplement.";
const RECORDING_INSTRUCTION = "L'appel est enregistré et la personne en a été informée en début de conversation. Si elle refuse l'enregistrement, excuse-toi poliment et termine l'appel avec [FIN].";

function splitSentences(text) {
    const parts = String(text).split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
    const out = [];
    for (const p of parts.length ? parts : [String(text)]) {
        if (p.length <= 260) { out.push(p); continue; }
        // Phrase très longue : coupe aux virgules / points-virgules
        let rest = p;
        while (rest.length > 260) {
            const cut = Math.max(rest.lastIndexOf(', ', 260), rest.lastIndexOf('; ', 260), rest.lastIndexOf(' et ', 260));
            if (cut < 80) { out.push(rest.slice(0, 260)); rest = rest.slice(260); }
            else { out.push(rest.slice(0, cut + 1)); rest = rest.slice(cut + 1); }
        }
        if (rest.trim()) out.push(rest.trim());
    }
    return out;
}

function createEngine({
    store, inworld, deepgram, sttInworld, voiceBrain, providers,
    notify = () => { }, shared = { context: async () => '', note: () => { } },
    notifyNow = async () => ({ ok: false }), checkDomain = mailbox.domainExists,
    getPublicUrl = () => '', logger = console
}) {
    const sessions = new Map(); // sessionId -> session
    const pendingOutbound = new Map(); // providerCallId -> sessionId

    const cfg = () => store.getConfig();
    const engineOn = () => cfg().engine.enabled && !cfg().engine.emergencyStop;

    // ---------- Fournisseur d'écoute actif (Inworld STT-1 par défaut, Deepgram en alternative) ----------
    function sttSelection() {
        const c = cfg();
        const provider = c.stt.provider === 'deepgram' ? 'deepgram' : 'inworld';
        if (provider === 'deepgram') {
            return {
                provider, client: deepgram, key: c.stt.deepgramApiKey,
                model: c.stt.model || 'nova-3',
                missing: 'Deepgram est sélectionné comme fournisseur d\'écoute mais sa clé API est manquante (Voix & écoute → Deepgram).'
            };
        }
        return {
            provider, client: sttInworld, key: c.stt.inworldApiKey || c.voice.inworldApiKey,
            model: c.stt.inworldModel || 'inworld/inworld-stt-1',
            missing: 'Inworld STT-1 nécessite une clé API Inworld (Voix & écoute). La même clé que la voix peut être réutilisée.'
        };
    }

    // ---------- Outils communs ----------
    function sttSeconds(session) {
        return session.dg?.stats?.secondsBilled || ((session.sttOpenedAt ? Date.now() - session.sttOpenedAt : 0) / 1000);
    }

    async function finalizeSession(session, { status = 'termine', hangupCause = '' } = {}) {
        if (session.ended) return;
        session.ended = true;
        clearTimeout(session.silenceTimer);
        clearTimeout(session.maxTimer);
        clearInterval(session.pacer);
        clearTimeout(session.utterTimer);
        session.llmAbort?.abort();
        session.currentAbort?.abort();
        try { session.dg?.finish(); session.dg?.close(); } catch { /* flux déjà fermé */ }

        const endedAt = Date.now();
        const durationSec = session.answeredAt ? Math.round((endedAt - session.answeredAt) / 1000) : 0;
        const c = cfg();
        const cost = callCost({
            durationSec, direction: session.direction,
            sttSec: Math.round(sttSeconds(session) + (session.sttExtraSec || 0)), ttsChars: session.ttsChars,
            llmIn: session.llmIn || 0, llmOut: session.llmOut || 0, // aussi suivie globalement (trackUsage serveur)
            sttProvider: session.sttProvider || cfg().stt.provider
        }, c.tariffs);

        const patch = {
            endedAt, durationSec, status, hangupCause,
            cost
        };

        if (session.mail) {
            patch.email = session.mail.candidate;
            patch.emailStatus = 'non_confirmee';
            tell('email_failed', session, session.mail.candidate).catch(() => { });
            session.mail = null;
        }

        // Résumé intelligent (seulement s'il y a eu un vrai échange)
        if (session.transcript.length >= 2 && status === 'termine') {
            try {
                const s = await voiceBrain.summarize({
                    transcript: session.transcript, objective: session.objective,
                    direction: session.direction, interlocutorLabel: session.interlocutorLabel
                });
                if (s.ok) {
                    patch.summary = s.summary; patch.result = s.result; patch.nextAction = s.nextAction;
                    patch.facts = s.facts; patch.interlocutorType = s.interlocutorType;
                    if (s.optOut) store.addExclusion(session.phone, 'Demande de ne plus être contacté (appel)', 'appel');
                }
            } catch (e) { logger.warn(`[TELEPHONY] Résumé : ${e.message}`); }
        }

        store.updateCall(session.callId, patch);

        // Enregistrement audio : mixage des deux pistes et écriture du WAV
        if (session.recorder) {
            try {
                if (session.recorder.samples > 0) {
                    store.saveRecording(session.callId, session.recorder.toWav(), {
                        durationSec: session.recorder.durationSec(), sampleRate: session.recorder.sampleRate
                    });
                }
            } catch (e) { logger.warn(`[TELEPHONY] Enregistrement : ${e.message}`); }
            session.recorder = null;
        }

        const sttKind = (session.sttProvider || cfg().stt.provider) === 'deepgram' ? 'deepgram' : 'inworld-stt';
        for (const [kind, amount] of Object.entries({ telephonie: cost.telephony, [sttKind]: cost.stt, inworld: cost.tts, llm: cost.llm })) {
            if (amount > 0) store.addCost({ kind, refId: session.callId, detail: `Appel ${session.direction} ${session.phone}`, amount, estimated: true });
        }

        // Suivi de campagne
        if (session.campaignId && session.contactId) {
            const mapStatus = { termine: patch.result === 'interesse' ? 'interesse' : (patch.result === 'non_interesse' ? 'non_interesse' : 'termine'), sans_reponse: 'sans_reponse', occupe: 'occupe', echec: 'echec' };
            store.setCampaignContact(session.campaignId, session.contactId, {
                status: mapStatus[status] || 'termine',
                lastCallAt: endedAt, lastDurationSec: durationSec,
                cost: (store.campaignContacts(session.campaignId).find(x => x.contactId === session.contactId)?.cost || 0) + cost.total,
                summary: patch.summary || '', nextAction: patch.nextAction || ''
            });
        }

        // Mémoire partagée : Thomas se souvient de l'appel sur les autres canaux
        if (session.transcript.length >= 2) {
            const note = `Appel téléphonique ${session.direction} (${Math.round(durationSec / 60)} min). ${patch.summary || ''}`.trim();
            try { shared.note(session.phone, note, { callId: session.callId, at: endedAt }); } catch { /* mémo indisponible */ }
        }

        // Notifications Telegram (configurables)
        const notif = c.notifications;
        const who = session.contact?.name || session.phone;
        const email = store.getCall(session.callId)?.emailStatus === 'confirmee' ? session.mailDone : '';
        if (session.direction === 'entrant' && notif.inbound_call) notify('inbound_call', { phone: session.phone, name: who, durationSec, summary: patch.summary, email });
        if (session.direction === 'sortant' && status === 'termine' && notif.outbound_done) notify('outbound_done', { phone: session.phone, name: who, durationSec, summary: patch.summary, result: patch.result, email });
        if (patch.result === 'interesse' && notif.interested) notify('interested', { phone: session.phone, name: who, summary: patch.summary, nextAction: patch.nextAction });
        if (patch.manualNeeded && notif.manual_needed) notify('manual_needed', { phone: session.phone, name: who, summary: patch.summary });
        if (patch.result === 'a_rappeler' && notif.callback_requested) notify('callback_requested', { phone: session.phone, name: who, nextAction: patch.nextAction });

        sessions.delete(session.id);
        logger.info(`[TELEPHONY] Appel ${session.callId} terminé (${status}, ${durationSec}s, ${cost.total}€ estimés).`);
    }

    // ---------- Parole de Thomas ----------
    const remainingPlayMs = (session) => Math.max(0, (session.playUntil || 0) - Date.now());
    const isTalking = (session) => session.speaking || session.audioQueue.length > 0 || remainingPlayMs(session) > 0;

    async function synthesize(session, turn, sentence, slow = false) {
        const c = cfg();
        const phone = session.kind === 'phone';
        for (const part of splitSentences(sentence)) {
            if (session.ended || turn !== session.turn) return;
            const abort = new AbortController();
            session.currentAbort = abort;
            const r = await inworld.synthesizeStream({
                text: pronounce(part), voiceId: session.voiceId || c.voice.voiceId,
                model: c.voice.model, speakingRate: slow ? Math.min(c.voice.speakingRate || 1, 0.9) : c.voice.speakingRate, temperature: c.voice.temperature,
                encoding: phone ? 'MULAW' : 'LINEAR16', sampleRate: phone ? 8000 : 16000,
                signal: abort.signal,
                onAudio: (buf) => { if (turn === session.turn && !session.ended) enqueueAudio(session, buf); }
            });
            session.ttsChars += r.chars || 0;
            if (r.error && !r.cancelled) {
                session.errors?.push?.(`TTS : ${r.error}`);
                logger.warn(`[TELEPHONY] TTS : ${r.error}`);
                return;
            }
        }
    }

    // Les phrases d'un même tour sont dites dans l'ordre, au fur et à mesure qu'elles arrivent
    function speaker(session, turn) {
        let chain = Promise.resolve();
        return {
            say(sentence, { slow = false } = {}) {
                if (turn !== session.turn) return;
                session.speaking = true;
                session.saying = `${session.saying || ''} ${sentence}`;
                chain = chain.then(() => synthesize(session, turn, sentence, slow)).catch((e) => logger.warn(`[TELEPHONY] TTS : ${e.message}`));
            },
            async done({ hangupAfter = false } = {}) {
                await chain;
                if (turn !== session.turn || session.ended) return;
                session.speaking = false;
                armSilenceWatch(session);
                // Raccrochage différé : le temps que tout soit entendu, annulé si la personne reprend la parole
                if (hangupAfter) setTimeout(() => { if (!session.ended && turn === session.turn) endSession(session, { reason: 'thomas_a_termine', status: 'termine' }); }, Math.min(remainingPlayMs(session) + 800, 15000));
            }
        };
    }

    // Nouveau tour : ce qui était en préparation ou en train d'être dit est abandonné
    function newTurn(session) {
        session.llmAbort?.abort();
        session.llmAbort = null;
        session.currentAbort?.abort();
        session.turn = (session.turn || 0) + 1;
        session.speaking = false;
        session.saying = '';
        return session.turn;
    }

    async function speak(session, text, { hangupAfter = false } = {}) {
        if (session.ended) return;
        const out = speaker(session, newTurn(session));
        out.say(text);
        await out.done({ hangupAfter });
    }

    function enqueueAudio(session, buf) {
        session.audioQueue.push(buf);
        session.queueBytes += buf.length;
        // Heure à laquelle la personne aura fini d'entendre (μ-law 8 kHz : 8 octets par ms ; PCM 16 kHz : 32)
        session.playUntil = Math.max(Date.now(), session.playUntil || 0) + buf.length / (session.kind === 'phone' ? 8 : 32);
        // Piste « Thomas » de l'enregistrement (μ-law côté téléphone, PCM 16 côté navigateur)
        if (session.recorder) {
            try { session.recorder.add(session.kind === 'phone' ? mulawDecode(buf) : pcmFromBuffer(buf)); }
            catch { /* l'enregistrement ne doit jamais casser l'appel */ }
        }
    }

    // Enregistrement oui/non pour cette session : campagne (surcharge) > config globale
    function decideRecording(session, c) {
        if (!c.recording) return false;
        if (session.kind === 'browser') return !!(c.recording.enabled && c.recording.browserTests);
        if (session.campaignId) {
            const camp = store.getCampaign(session.campaignId);
            if (camp && (camp.recording === true || camp.recording === false)) return camp.recording;
        }
        return !!c.recording.enabled;
    }

    // Cadence d'envoi : 1 trame / 20 ms (téléphone) ; flux direct (navigateur)
    function startPacer(session) {
        if (session.kind === 'browser') {
            session.pacer = setInterval(() => {
                while (session.audioQueue.length) {
                    const buf = session.audioQueue.shift();
                    session.queueBytes -= buf.length;
                    session.emit('audio', buf);
                }
            }, 30);
            return;
        }
        session.pacer = setInterval(() => {
            if (!session.audioQueue.length || !session.ws || session.ws.readyState !== 1) return;
            let chunk = session.audioQueue.shift();
            session.queueBytes -= chunk.length;
            while (chunk.length) {
                const frame = chunk.slice(0, MULAW_FRAME * 2); // 40 ms par message
                chunk = chunk.slice(MULAW_FRAME * 2);
                if (chunk.length) session.audioQueue.unshift(chunk), session.queueBytes += chunk.length;
                try { session.ws.send(providers.getProvider(session.provider).buildAudioMessage(session.streamId, frame.toString('base64'))); } catch { /* socket fermé */ }
                break; // 1 message par tick de 20 ms
            }
        }, FRAME_MS);
    }

    // Interruption : la personne parle pendant que Thomas parle
    function handleBargeIn(session) {
        if (!isTalking(session)) return;
        newTurn(session);
        session.audioQueue = [];
        session.queueBytes = 0;
        session.playUntil = 0;
        if (session.kind === 'phone' && session.ws?.readyState === 1) {
            try { session.ws.send(providers.getProvider(session.provider).buildClearMessage(session.streamId)); } catch { /* socket fermé */ }
        } else if (session.kind === 'browser') {
            session.emit('interrupt');
        }
    }

    // ---------- Tour de conversation ----------
    async function reply(session, { userText = null, opening = false, prefix = '', only = '' } = {}) {
        const turn = newTurn(session);
        const out = speaker(session, turn);
        const abort = new AbortController();
        session.llmAbort = abort;
        session.opening = opening;
        const said = [];
        for (const sentence of [prefix, only].filter(Boolean)) { said.push(sentence); out.say(sentence); }
        // Au fil de l'eau quand le cerveau le permet, sinon d'un seul bloc
        const generate = voiceBrain.speakStream || (async ({ onSentence, signal, ...input }) => {
            const r = await voiceBrain.speak(input);
            if (r.ok && !signal.aborted) onSentence(r.text);
            return r;
        });
        const r = only ? { ok: true, hangup: false } : await generate({
            history: session.transcript.slice(-20), userText,
            greeted: Boolean(prefix) || session.transcript.some((t) => t.who === 'thomas'),
            direction: session.direction, objective: session.objective, instructions: session.instructions,
            contactSheet: session.contactSheet, interlocutorLabel: session.interlocutorLabel,
            sharedContext: session.sharedContext, incidentNote: session.incidentNote,
            signal: abort.signal,
            onSentence: (sentence) => { if (turn === session.turn) { said.push(sentence); out.say(sentence); } }
        });
        if (session.llmAbort === abort) session.llmAbort = null;
        session.llmIn = (session.llmIn || 0) + (r.usage?.prompt_tokens || 0);
        session.llmOut = (session.llmOut || 0) + (r.usage?.completion_tokens || 0);
        if (session.ended) return r;
        let dictated = '';
        if (turn === session.turn && r.ok && !session.mail) {
            if (r.askEmail && session.mailDone) {
                const known = 'Votre adresse est déjà notée. Puis-je vous aider pour autre chose ?';
                said.push(known);
                out.say(known);
                r.hangup = false;
            } else if (!session.mailDone && (r.askEmail || mailbox.asksForAddress(said.join(' ')))) {
                session.mail = mailbox.newCapture();
                r.hangup = false;
                const lastSaid = [...session.transcript].reverse().find((t) => t.who === 'person')?.text || '';
                if (r.askEmail && mailbox.mentionsAddress(lastSaid)) dictated = lastSaid; // déjà donnée : on la relit
                else if (r.askEmail && !mailbox.asksForAddress(said.join(' '))) { said.push(mailbox.QUESTION); out.say(mailbox.QUESTION); }
            }
        }
        const spokenSoFar = said.join(' ');
        if (spokenSoFar) {
            store.appendTranscript(session.callId, 'thomas', spokenSoFar);
            session.transcript.push({ who: 'thomas', text: spokenSoFar });
            session.emit('transcript', { who: 'thomas', text: spokenSoFar });
        }
        // Au revoir des deux côtés : on raccroche, même si la balise de fin a été oubliée
        const last = [...session.transcript].reverse().find((t) => t.who === 'person')?.text || '';
        const bothSaidBye = FAREWELL.test(last) && FAREWELL.test(spokenSoFar) && !spokenSoFar.includes('?');
        if (turn === session.turn && r.ok) await out.done({ hangupAfter: !session.mail && (r.hangup || bothSaidBye) });
        if (dictated && turn === session.turn && !session.ended) await handleMail(session, dictated);
        return r;
    }

    // ---------- Adresse e-mail (telephony/email.js) ----------
    async function sayAndLog(session, text, { slow = false } = {}) {
        if (session.ended) return;
        store.appendTranscript(session.callId, 'thomas', text);
        session.transcript.push({ who: 'thomas', text });
        session.emit('transcript', { who: 'thomas', text });
        const out = speaker(session, newTurn(session));
        out.say(text, { slow });
        await out.done();
    }

    // Prévient le support tout de suite ; la personne n'attend pas plus de 2,5 s
    function tell(type, session, email) {
        const data = { phone: session.phone, name: session.contact?.name || '', email, objective: session.objective, test: session.kind === 'browser' };
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 2500); });
        const sent = Promise.resolve().then(() => notifyNow(type, data)).then((r) => !!r?.ok).catch(() => false);
        return Promise.race([sent, late]).finally(() => clearTimeout(timer));
    }

    // Son de la personne depuis le dernier tour (45 s au plus, gardé en mémoire seulement)
    const audioFormat = (session) => (session.kind === 'phone' ? { encoding: 'mulaw', sampleRate: 8000 } : { encoding: 'linear16', sampleRate: 16000 });
    function keepAudio(session, chunk) {
        const limit = KEPT_SECONDS * (session.kind === 'phone' ? 8000 : 32000);
        (session.audioIn ||= []).push(chunk);
        session.audioInBytes = (session.audioInBytes || 0) + chunk.length;
        while (session.audioInBytes > limit) session.audioInBytes -= session.audioIn.shift().length;
    }
    function takeAudio(session) {
        const chunks = session.audioIn || [];
        session.audioIn = [];
        session.audioInBytes = 0;
        return chunks;
    }

    async function handleMail(session, text) {
        const audio = session.turnAudio || [];
        const turn = newTurn(session);
        const abort = new AbortController();
        session.llmAbort = abort; // si elle continue à parler, on repart avec la suite
        const draft = { ...session.mail, said: [...session.mail.said] };
        let action;
        try {
            action = await mailbox.captureStep(draft, text, {
                checkDomain,
                extract: async (input) => {
                    // La dictée est réécoutée sur le son, bien plus fidèle que le texte entendu en direct
                    const clip = voiceBrain.transcribeSpelled && mailbox.audioClip(audio, audioFormat(session));
                    let said = input.said;
                    if (clip) {
                        const again = await voiceBrain.transcribeSpelled({ wav: clip.wav, signal: abort.signal });
                        session.sttExtraSec = (session.sttExtraSec || 0) + clip.seconds;
                        if (again.ok && again.text) said = again.text;
                    }
                    const r = await voiceBrain.extractEmail({ ...input, said, signal: abort.signal });
                    session.llmIn = (session.llmIn || 0) + (r.usage?.prompt_tokens || 0);
                    session.llmOut = (session.llmOut || 0) + (r.usage?.completion_tokens || 0);
                    return r;
                }
            });
        } finally {
            if (session.llmAbort === abort) session.llmAbort = null;
        }
        if (session.ended || !session.mail) return;
        if (turn !== session.turn || action.cancelled) { // elle parlait encore : on garde le début
            session.mail.said.push(text);
            session.audioIn = [...audio, ...(session.audioIn || [])];
            session.audioInBytes = session.audioIn.reduce((n, c) => n + c.length, 0);
            return;
        }
        session.mail = draft;
        if (action.confirmed) return confirmMail(session, action.confirmed);
        if (action.giveUp) return giveUpMail(session, action.giveUp);
        if (action.toBrain) return reply(session, { userText: '(Note : tu es en train de noter son adresse e-mail. Réponds en une phrase à sa question, puis redemande-lui son adresse. N\'écris pas la balise [EMAIL].)' });
        return sayAndLog(session, action.say, { slow: draft.phase === 'confirm' && action.say.startsWith('Je vous la relis') });
    }

    async function confirmMail(session, email) {
        session.mail = null;
        session.mailDone = email;
        newTurn(session);
        store.updateCall(session.callId, { email, emailStatus: 'confirmee' });
        session.instructions = [session.instructions, 'Son adresse e-mail est notée et confirmée : ne la redemande pas, ne la répète pas et n\'écris plus la balise [EMAIL].'].filter(Boolean).join('\n');
        // « transmis » n'est annoncé que si l'envoi au support a réellement réussi
        const sent = await tell('email_confirmed', session, email);
        await sayAndLog(session, sent
            ? 'Parfait, c\'est noté et transmis à notre support, qui vous écrira à cette adresse. Puis-je vous aider pour autre chose ?'
            : 'Parfait, c\'est bien noté. Puis-je vous aider pour autre chose ?');
    }

    async function giveUpMail(session, reason) {
        const candidate = session.mail?.candidate || '';
        session.mail = null;
        newTurn(session);
        if (reason === 'refus') {
            store.updateCall(session.callId, { emailStatus: 'refusee' });
            return sayAndLog(session, 'Pas de souci. Puis-je vous aider pour autre chose ?');
        }
        session.mailDone = candidate || '-';
        store.updateCall(session.callId, { email: candidate, emailStatus: 'non_confirmee' });
        session.instructions = [session.instructions, 'Son adresse e-mail n\'a pas pu être notée : ne la redemande pas et n\'écris plus la balise [EMAIL].'].filter(Boolean).join('\n');
        const sent = await tell('email_failed', session, candidate);
        return sayAndLog(session, sent
            ? 'Je préfère ne pas me tromper. Je signale à notre support de vous rappeler pour noter votre adresse. Puis-je vous aider pour autre chose ?'
            : 'Je préfère ne pas me tromper, je n\'enregistre donc pas l\'adresse. Puis-je vous aider pour autre chose ?');
    }

    async function handleUserSpeech(session, text) {
        if (session.ended) return;
        session.lastSpeechAt = Date.now();
        session.replyDue = false;
        if (text) {
            store.appendTranscript(session.callId, 'person', text);
            session.transcript.push({ who: 'person', text });
            session.emit('transcript', { who: 'person', text });
        }
        if (session.mail) {
            if (text) await handleMail(session, text);
            return;
        }
        const r = await reply(session);
        if (session.ended || r.ok || r.cancelled) return;
        session.errors?.push?.(`LLM : ${r.error}`);
        store.updateCall(session.callId, { errors: [...(store.getCall(session.callId)?.errors || []), `LLM : ${r.error}`] });
        notify('error', { phone: session.phone, error: `Cerveau : ${r.error}` });
        await speak(session, "Un instant, je rencontre une petite difficulté technique. Pouvez-vous répéter ?", {});
    }

    // Ce que l'écoute entend, mot à mot
    function hearPerson(session, text, final, speechFinal) {
        if (session.ended || !String(text || '').trim()) return;
        session.emit('live', { text, final });
        const busy = session.speaking || remainingPlayMs(session) > 1200;
        if (busy && onlyFrom(text, ACKS)) return;                                   // il continue de parler
        if (isTalking(session) && isEcho(text, session.saying)) return;             // écho de sa propre voix
        if (session.opening && (session.llmAbort || busy) && onlyFrom(text, GREETINGS)) return; // la présentation suffit
        heardPerson(session);
        if (isTalking(session)) handleBargeIn(session);
        else if (session.llmAbort) { newTurn(session); session.replyDue = true; }    // elle continue pendant qu'il réfléchit
        clearTimeout(session.utterTimer);
        if (final) session.utterBuffer = session.utterBuffer ? `${session.utterBuffer} ${text}` : text;
        if (!session.utterBuffer && !session.replyDue) return;
        // Tant que des mots arrivent, on attend la suite au lieu de couper la phrase en deux
        // Une adresse s'épelle avec des pauses : on attend davantage avant de répondre
        const delay = session.mail ? (final ? mailbox.captureWait(session.mail, session.utterBuffer) : 3000)
            : (final ? (speechFinal ? 0 : waitFor(session.utterBuffer)) : 2000);
        session.utterTimer = setTimeout(() => flushTurn(session), delay);
    }

    function flushTurn(session) {
        const heard = session.utterBuffer || '';
        session.utterBuffer = '';
        session.turnAudio = takeAudio(session);
        if (session.ended || (!heard && !session.replyDue)) return;
        handleUserSpeech(session, heard).catch((e) => logger.error(`[TELEPHONY] Tour : ${e.message}`));
    }

    function heardPerson(session) {
        session.lastSpeechAt = Date.now();
        session.silenceCount = 0;
        armSilenceWatch(session);
    }

    // Le silence se compte à partir de la fin des paroles de Thomas ou de la dernière parole entendue
    function armSilenceWatch(session) {
        clearTimeout(session.silenceTimer);
        if (session.ended) return;
        session.silenceTimer = setTimeout(async () => {
            if (session.ended) return;
            if (isTalking(session) || session.llmAbort) { armSilenceWatch(session); return; }
            session.silenceCount = (session.silenceCount || 0) + 1;
            if (session.silenceCount >= 2) { await speak(session, GOODBYE_TEXT, { hangupAfter: true }); return; }
            await speak(session, !session.mail ? "Vous êtes toujours en ligne ? Je vous écoute."
                : session.mail.phase === 'confirm' ? "Je n'ai pas entendu. L'adresse est-elle exacte ?" : "Je vous écoute, prenez votre temps.", {});
        }, remainingPlayMs(session) + (session.mail ? MAIL_SILENCE_MS : MAX_SILENCE_MS));
    }

    // ---------- Démarrage d'une session ----------
    async function startSession(session) {
        sessions.set(session.id, session);
        session.lastSpeechAt = Date.now();
        startPacer(session);
        armSilenceWatch(session);

        // Enregistrement audio : décision (campagne > globale), annonce au correspondant
        const rc = cfg().recording || {};
        if (decideRecording(session, cfg())) {
            session.recorder = createRecorder({
                sampleRate: session.kind === 'phone' ? 8000 : 16000,
                startedAt: Date.now(), maxMinutes: rc.maxMinutes || 15
            });
            if (rc.informCaller !== false) {
                session.instructions = [session.instructions, RECORDING_INSTRUCTION].filter(Boolean).join('\n');
                await speak(session, RECORDING_NOTICE, {});
            }
        }

        // Durée maximale de l'appel
        const maxMin = session.maxDurationMin || cfg().limits.maxCallDurationMin || 10;
        session.maxTimer = setTimeout(async () => {
            if (session.ended) return;
            await speak(session, "Nous avons atteint la durée maximale de cet appel, je dois vous laisser. L'équipe peut vous rappeler si besoin. Au revoir !", { hangupAfter: true });
        }, maxMin * 60000);

        // Flux de reconnaissance vocale — fournisseur actif (Inworld STT-1 par défaut)
        const c = cfg();
        const stt = sttSelection();
        session.sttProvider = stt.provider;
        if (!stt.key) {
            logger.error(`[TELEPHONY] ${stt.missing}`);
            session.emit('error', { error: `Reconnaissance vocale non configurée : ${stt.missing}` });
        }
        session.dg = stt.client.openStream({
            encoding: session.kind === 'phone' ? 'mulaw' : 'linear16',
            sampleRate: session.kind === 'phone' ? 8000 : 16000,
            model: stt.model, language: c.stt.language
        }, {
            onOpen: () => { session.sttOpenedAt = Date.now(); },
            onTranscript: ({ text, final, speechFinal }) => hearPerson(session, text, final, speechFinal),
            onSpeechStarted: () => heardPerson(session),
            onError: (e) => {
                logger.warn(`[TELEPHONY] STT (${stt.provider}) : ${e.message}`);
                session.errors?.push?.(`STT : ${e.message}`);
                notify('error', { phone: session.phone, error: `Reconnaissance vocale : ${e.message}` });
            },
            onClose: () => { }
        });

        // Réplique d'ouverture
        try {
            // Accueil immédiat quand le cerveau le propose : la personne n'attend pas le modèle
            const hello = voiceBrain.greeting?.(session.direction);
            const opening = hello ? await reply(session, hello.question
                ? { opening: true, only: `${hello.intro} ${hello.question}` }
                : { opening: true, prefix: hello.intro, userText: `(Tu viens de dire : « ${hello.intro} » Sans saluer ni te représenter à nouveau, explique en une phrase pourquoi tu appelles et demande si la personne a un instant.)` })
            : await reply(session, {
                opening: true,
                userText: session.direction === 'entrant'
                    ? "(La personne vient de décrocher. Salue-la, présente-toi en précisant que tu es un assistant virtuel, et demande comment tu peux l'aider.)"
                    : "(La personne vient de décrocher. Salue-la, présente-toi en précisant que tu es un assistant virtuel, et explique en une phrase pourquoi tu appelles.)"
            });
            if (!opening.ok && !opening.cancelled) {
                logger.error(`[TELEPHONY] Ouverture impossible : ${opening.error}`);
                session.emit('error', { error: `Cerveau : ${opening.error}` });
            }
        } catch (e) {
            logger.error(`[TELEPHONY] Ouverture : ${e.message}`);
        }
    }

    function endSession(session, { reason = '', status = 'termine' } = {}) {
        if (!session || session.ended) return;
        if (session.kind === 'phone' && session.providerCallId && session.direction === 'sortant') {
            // Raccrochage côté fournisseur pour les appels sortants non encore terminés
            const p = providers.getProvider(session.provider);
            const c = cfg().provider[session.provider];
            if (session.provider === 'telnyx') providers.getProvider('telnyx').hangup(c, session.providerCallId);
            else providers.hangupTwilio(c, session.providerCallId);
        }
        if (session.ws) { try { session.ws.close(); } catch { /* déjà fermé */ } }
        session.emit('end', { reason, status });
        return finalizeSession(session, { status, hangupCause: reason });
    }

    // ---------- Session navigateur (test vocal) ----------
    async function startBrowserSession({ emit, direction = 'entrant', simulateProfile = '', objective = '', instructions = '', phone = '' }) {
        const c = cfg();
        const stt = sttSelection();
        if (!stt.key) return { error: stt.missing };
        if (!c.voice.inworldApiKey) return { error: 'Inworld n\'est pas configuré (clé API manquante).' };
        if (!c.voice.voiceId) return { error: 'Aucune voix sélectionnée. Choisissez une voix dans « Configuration vocale et IA ».' };

        const profileLabels = {
            prospect: 'nouveau lead (simulation)', client: 'client (simulation)',
            prestataire: 'lead qualifié (simulation)', inconnu: ''
        };
        const session = {
            id: `bs${Date.now().toString(36)}`, kind: 'browser', direction: 'sortant',
            phone: phone || '(test navigateur)', contact: null,
            objective, instructions,
            interlocutorLabel: profileLabels[simulateProfile] ?? '',
            contactSheet: simulateProfile ? `Simulation demandée par l'équipe : la personne joue le rôle « ${simulateProfile} ».` : '',
            sharedContext: '', incidentNote: '',
            voiceId: c.voice.voiceId,
            transcript: [], audioQueue: [], queueBytes: 0, ttsChars: 0,
            speaking: false, interrupted: false, ended: false,
            emit,
            startedAt: Date.now(), answeredAt: Date.now()
        };
        session.callId = store.createCall({
            direction: 'sortant', phone: session.phone, name: 'Test vocal navigateur',
            interlocutorType: simulateProfile || 'test', objective, source: 'test_navigateur'
        }).id;
        store.updateCall(session.callId, { answeredAt: Date.now() });
        await startSession(session);
        return { sessionId: session.id, callId: session.callId };
    }

    function browserAudio(sessionId, buf) {
        const s = sessions.get(sessionId);
        if (s && !s.ended && s.dg) { s.dg.send(buf); keepAudio(s, buf); }
        if (s?.recorder) { try { s.recorder.add(pcmFromBuffer(buf)); } catch { /* jamais bloquant */ } }
    }
    function stopBrowserSession(sessionId) {
        const s = sessions.get(sessionId);
        if (s) endSession(s, { reason: 'test_termine', status: 'termine' });
    }

    // ---------- Session téléphone (Media Streams) ----------
    async function handleMediaStream(ws, { provider, token, callId: preCallId }) {
        // Écouteur posé avant tout refus : une trame invalide sur cette adresse publique
        // ne doit jamais remonter en exception non gérée et arrêter le serveur.
        ws.on('error', () => { });
        const c = cfg();
        if (token !== c.webhookSecret) { ws.close(4403, 'jeton invalide'); return; }
        const p = providers.getProvider(provider);
        if (!p) { ws.close(4400, 'fournisseur inconnu'); return; }

        let session = null;
        ws.on('message', async (raw) => {
            let msg; try { msg = JSON.parse(raw.toString()); } catch { return; }
            const ev = p.parseStreamMessage(msg);
            if (ev.type === 'start') {
                const existing = preCallId ? store.getCall(preCallId) : null;
                session = sessions.get(preCallId) || null;
                if (!session) {
                    // Appel entrant (ou sortant dont le webhook a préparé la fiche)
                    session = {
                        id: `ps${Date.now().toString(36)}${Math.floor(Math.random() * 99)}`,
                        kind: 'phone', provider, ws,
                        streamId: ev.streamId, providerCallId: ev.callId || '',
                        direction: existing?.direction || 'entrant',
                        phone: existing?.phone || ev.from || '', contact: null,
                        objective: existing?.objective || '', instructions: existing?.instructions || '',
                        contactSheet: '', interlocutorLabel: existing?.interlocutorType || '', sharedContext: '',
                        voiceId: cfg().voice.voiceId,
                        campaignId: existing?.campaignId || null, contactId: existing?.contactId || null,
                        transcript: [], audioQueue: [], queueBytes: 0, ttsChars: 0,
                        speaking: false, interrupted: false, ended: false,
                        emit: () => { },
                        startedAt: Date.now(), answeredAt: Date.now()
                    };
                    session.callId = existing?.id || store.createCall({
                        direction: session.direction, phone: session.phone,
                        interlocutorType: 'inconnu', provider, source: 'telephone'
                    }).id;

                    // Identification de l'interlocuteur dans nos données
                    try {
                        const id3 = await identifyInterlocutor(session.phone);
                        session.contact = id3.contact; session.contactSheet = id3.contactSheet;
                        session.interlocutorLabel = id3.interlocutorLabel;
                        session.sharedContext = await shared.context(session.phone);
                        if (id3.contact) store.updateCall(session.callId, { name: id3.contact.name || '', interlocutorType: id3.type || 'inconnu' });
                    } catch { /* identification impossible : l'appel continue */ }

                    store.updateCall(session.callId, { answeredAt: Date.now(), status: 'en_cours' });
                    await startSession(session);
                } else {
                    session.ws = ws; session.streamId = ev.streamId; session.providerCallId = ev.callId || session.providerCallId;
                }
                return;
            }
            if (!session) return;
            if (ev.type === 'audio' && session.dg) {
                session.dg.send(ev.payload);
                keepAudio(session, ev.payload);
                if (session.recorder) { try { session.recorder.add(mulawDecode(ev.payload)); } catch { /* jamais bloquant */ } }
            }
            else if (ev.type === 'stop') { endSession(session, { reason: 'raccroche_distant', status: 'termine' }); }
        });
        ws.on('close', () => { if (session && !session.ended) endSession(session, { reason: 'flux_ferme', status: 'termine' }); });
        ws.on('error', () => { if (session && !session.ended) endSession(session, { reason: 'erreur_flux', status: 'echec' }); });
    }

    // Identification : fiche Thomas (CRM), prospects Google Sheets, listes de contacts
    let identifyHooks = { crm: null, prospects: null };
    function setIdentifyHooks(h) { identifyHooks = { ...identifyHooks, ...h }; }
    async function identifyInterlocutor(phone) {
        const out = { contact: null, contactSheet: '', interlocutorLabel: '', type: 'inconnu' };
        const fromList = store.findContactByPhone(phone);
        if (fromList) {
            out.contact = fromList;
            out.type = fromList.type || 'prospect_prestataire';
            out.interlocutorLabel = fromList.type || 'contact de liste d\'appels';
            out.contactSheet = [
                fromList.name && `Nom : ${fromList.name}`, `Téléphone : ${fromList.phone}`,
                fromList.job && `Métier : ${fromList.job}`, fromList.city && `Ville : ${fromList.city}`,
                fromList.company && `Entreprise : ${fromList.company}`, fromList.notes && `Notes : ${fromList.notes}`
            ].filter(Boolean).join('\n');
        }
        if (identifyHooks.crm) {
            try {
                const crm = await identifyHooks.crm(phone);
                if (crm?.sheet) {
                    out.contactSheet = [out.contactSheet, crm.sheet].filter(Boolean).join('\n');
                    if (!out.contact && crm.name) out.contact = { name: crm.name, phone };
                    out.interlocutorLabel = crm.role || out.interlocutorLabel;
                    out.type = crm.type || out.type;
                }
            } catch { /* pas de fiche CRM */ }
        }
        if (identifyHooks.prospects) {
            try {
                const p = await identifyHooks.prospects(phone);
                if (p) {
                    out.contactSheet = [out.contactSheet, `Prospect Google Sheets : ${[p.name, p.job, p.city, p.campaign].filter(Boolean).join(', ')}`].filter(Boolean).join('\n');
                    if (!out.contact) out.contact = { name: p.name || '', phone };
                    out.interlocutorLabel = out.interlocutorLabel || (p.profile === 'client' ? 'client potentiel' : 'lead de publicité');
                }
            } catch { /* pas de prospect */ }
        }
        return out;
    }

    // ---------- Appel sortant ----------
    async function makeOutboundCall({ phone, objective = '', instructions = '', campaignId = null, contactId = null, voiceId = '', maxDurationMin = null, source = 'interface' }) {
        const c = cfg();
        if (c.engine.emergencyStop) return { error: 'Arrêt d\'urgence actif : aucun appel ne peut partir.' };
        if (!c.engine.enabled) return { error: 'La téléphonie est désactivée (interrupteur dans « Configuration téléphonique »).' };
        if (!c.engine.outboundEnabled) return { error: 'Les appels sortants sont désactivés.' };
        const providerName = c.provider.active;
        const p = providers.getProvider(providerName);
        const pcfg = c.provider[providerName];
        if (!p || !pcfg?.phoneNumber) return { error: 'Aucun fournisseur téléphonique configuré.' };
        if (store.isExcluded(phone)) return { error: `${phone} est sur la liste d'exclusion (ne plus contacter).` };

        // Limites globales
        const active = store.activeCalls();
        if (active.length >= (c.limits.maxConcurrentCalls || 2)) return { error: `Nombre maximal d'appels simultanés atteint (${c.limits.maxConcurrentCalls}).` };
        const today = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
        const callsToday = store.listCalls({ limit: 500 }).filter(x => new Date(x.startedAt).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }) === today).length;
        if (callsToday >= (c.limits.maxCallsPerDay || 100)) return { error: `Nombre maximal d'appels par jour atteint (${c.limits.maxCallsPerDay}).` };

        // Budgets
        const summary = require('./costs').summarize(store.costEntries());
        const { budgetStatus } = require('./costs');
        const bs = budgetStatus(summary, c.limits);
        if (bs.blocked) return { error: `Plafond budgétaire : ${bs.reasons.join(' ; ')}.` };

        // Horaires de disponibilité
        const nowParis = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
        const hour = nowParis.getHours(), day = nowParis.getDay();
        if (!(c.limits.availabilityDays || []).includes(day) || hour < (c.limits.availabilityStart ?? 9) || hour >= (c.limits.availabilityEnd ?? 19)) {
            return { error: `Hors des horaires de disponibilité (${(c.limits.availabilityStart ?? 9)}h-${(c.limits.availabilityEnd ?? 19)}h, jours autorisés : ${(c.limits.availabilityDays || []).join(', ')}).` };
        }

        const base = getPublicUrl();
        if (!base) return { error: 'URL publique non configurée (nécessaire pour les webhooks du fournisseur).' };
        const call = store.createCall({
            direction: 'sortant', phone, contactId, campaignId, objective, provider: providerName, source
        });
        store.updateCall(call.id, { status: 'en_sonnerie', instructions });

        const streamUrl = `${base.replace(/^http/, 'ws')}/telephony/ws/media?token=${encodeURIComponent(c.webhookSecret)}&provider=${providerName}&call=${call.id}`;
        const webhookUrl = `${base}/telephony/hooks/${providerName}/${c.webhookSecret}?call=${call.id}`;
        const statusUrl = `${base}/telephony/hooks/${providerName}-status/${c.webhookSecret}`;

        try {
            let r;
            if (providerName === 'twilio') r = await p.makeCall(pcfg, { to: phone, webhookUrl, statusUrl });
            else r = await p.makeCall(pcfg, { to: phone, webhookUrl });
            store.updateCall(call.id, { providerCallId: r.callId });
            pendingOutbound.set(r.callId, call.id);
            store.logActivity('appel', `Appel sortant vers ${phone} (${source}).`);
            return { ok: true, callId: call.id, providerCallId: r.callId, streamUrl };
        } catch (e) {
            const msg = e?.response?.data?.message || e?.response?.data?.errors?.[0]?.detail || e.message;
            store.updateCall(call.id, { status: 'echec', endedAt: Date.now(), errors: [msg] });
            notify('error', { phone, error: `Appel sortant impossible : ${msg}` });
            return { error: msg };
        }
    }

    // ---------- Statuts remontés par le fournisseur (appels sans flux audio) ----------
    // Un appel non décroché n'ouvre jamais de Media Stream : c'est ici qu'on le conclut.
    function handleProviderStatus(providerName, st) {
        const callId = pendingOutbound.get(st.callId) || store.listCalls({ limit: 500 }).find(c => c.providerCallId === st.callId)?.id;
        if (!callId) return { ok: false };
        const call = store.getCall(callId);
        if (!call || call.endedAt || call.status === 'termine') return { ok: true };
        const sess = [...sessions.values()].find(s => s.callId === callId);

        const status = st.status || st.eventType || '';
        if (/answered|in-progress|call\.answered/i.test(status)) {
            const answeredAt = call.answeredAt || sess?.answeredAt || Date.now();
            if (sess && !sess.answeredAt) sess.answeredAt = answeredAt;
            store.updateCall(callId, { answeredAt, status: 'en_cours' });
            return { ok: true };
        }
        if (/ringing|initiated/i.test(status)) {
            if (!sess && !call.answeredAt) store.updateCall(callId, { status: 'en_sonnerie' });
            return { ok: true };
        }
        if (/hangup|completed|busy|no-answer|failed|canceled/i.test(status)) {
            if (sess) { endSession(sess, { reason: status, status: 'termine' }); return { ok: true }; }
            // Jamais décroché
            const map = { busy: 'occupe', 'no-answer': 'sans_reponse', failed: 'echec', canceled: 'echec' };
            const final = map[status] || (st.durationSec > 0 ? 'termine' : 'sans_reponse');
            const hangupCause = /hangup/.test(status) ? (st.hangupCause || '') : status;
            const normalized = /call\.hangup/.test(status) ? (st.durationSec > 0 ? 'termine' : ({ USER_BUSY: 'occupe', NO_ANSWER: 'sans_reponse', NO_USER_RESPONSE: 'sans_reponse' }[st.hangupCause] || 'sans_reponse')) : final;
            store.updateCall(callId, { status: normalized, endedAt: Date.now(), durationSec: st.durationSec || 0, hangupCause });
            if (call.campaignId && call.contactId) {
                store.setCampaignContact(call.campaignId, call.contactId, { status: normalized === 'termine' ? 'termine' : normalized, lastCallAt: Date.now(), lastDurationSec: st.durationSec || 0 });
            }
            const c = cfg();
            if ((normalized === 'sans_reponse' || normalized === 'echec') && c.notifications.missed && call.direction === 'entrant') {
                notify('missed', { phone: call.phone, name: call.name });
            }
            store.logActivity('appel', `Appel ${call.direction} ${call.phone} : ${normalized}.`);
        }
        return { ok: true };
    }

    // ---------- État et arrêt d'urgence ----------
    function getState() {
        const c = cfg();
        return {
            enabled: c.engine.enabled, emergencyStop: c.engine.emergencyStop,
            inboundEnabled: c.engine.inboundEnabled, outboundEnabled: c.engine.outboundEnabled,
            activeSessions: [...sessions.values()].filter(s => !s.ended).map(s => ({
                id: s.id, kind: s.kind, direction: s.direction, phone: s.phone,
                callId: s.callId, startedAt: s.startedAt, speaking: s.speaking
            })),
            provider: c.provider.active || null,
            sttProvider: c.stt.provider === 'deepgram' ? 'deepgram' : 'inworld'
        };
    }

    async function emergencyStop() {
        store.saveConfig({ engine: { emergencyStop: true } });
        const actives = [...sessions.values()].filter(s => !s.ended);
        for (const s of actives) await endSession(s, { reason: 'arret_urgence', status: 'termine' });
        store.logActivity('securite', `ARRÊT D'URGENCE : ${actives.length} appel(s) interrompu(s), nouveaux appels bloqués.`);
        return actives.length;
    }

    return {
        startBrowserSession, browserAudio, stopBrowserSession,
        handleMediaStream, makeOutboundCall, endSession, handleProviderStatus,
        getState, emergencyStop, setIdentifyHooks,
        _sessions: sessions
    };
}

module.exports = { createEngine, splitSentences };
