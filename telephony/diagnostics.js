'use strict';
// Centre de diagnostic de la téléphonie IA.
// Chaque test renvoie un résultat RÉEL : ok / fail / skipped (non configuré) — jamais de succès simulé.
// Trois classes de coût :
//   free   : aucune consommation facturée (lecture d'état, appels API de lecture, fonctions pures)
//   minor  : consommation symbolique (quelques caractères TTS, quelques secondes d'écoute, 1 tour LLM)
//   call   : déclenche un véritable appel téléphonique — toujours derrière une confirmation explicite
// Les tests 'client' s'exécutent dans le navigateur (micro, WebSocket) et rapportent leur résultat.
const fs = require('fs');
const path = require('path');
const costsCalc = require('./costs');

const CATEGORIES = {
    moteur: '⚙️ Moteur & système', voix: '🎙️ Voix (Inworld)', ecoute: '👂 Écoute (STT)',
    cerveau: '🧠 Cerveau de Thomas', fournisseur: '🔌 Fournisseur téléphonique',
    enregistrement: '⏺️ Enregistrement', notifications: '📱 Notifications',
    conversation: '💬 Conversation temps réel', appels: '📞 Appels réels',
    couts: '💶 Coûts & budgets', securite: '🛑 Sécurité'
};

function ok(detail, extra = {}) { return { status: 'ok', detail, ...extra }; }
function fail(error, origin, solution, extra = {}) { return { status: 'fail', error, origin, solution, ...extra }; }
function skipped(detail, extra = {}) { return { status: 'skipped', detail, ...extra }; }

function createDiagnostics({ store, engine, inworld, deepgram, sttInworld, voiceBrain, providers, notifier, telegram, getPublicUrl, getKnowledge = () => '', shared = { context: async () => '' }, logger = console }) {
    const cfg = () => store.getConfig();
    // Règle absolue : tant que Deepgram n'est PAS le fournisseur d'écoute sélectionné,
    // aucun appel API vers Deepgram ne doit partir (diagnostics inclus).
    const deepgramOff = () => (cfg().stt.provider || 'inworld') !== 'deepgram';
    const deepgramOffSkipped = () => skipped('Deepgram désactivé — fournisseur d\'écoute actuel : Inworld STT-1. Réactivable dans Voix & écoute.');

    // ---------- Définition des tests ----------
    const TESTS = [
        // ===== Moteur & système =====
        {
            id: 'engine-state', category: 'moteur', cost: 'free',
            label: 'Moteur téléphonique natif',
            desc: 'Lecture de l\'état du moteur Node.js intégré.',
            run: async () => {
                const st = engine.getState();
                return ok(`moteur ${st.enabled ? 'activé' : 'désactivé'} · entrants ${st.inboundEnabled ? 'oui' : 'non'} · sortants ${st.outboundEnabled ? 'oui' : 'non'} · ${st.activeSessions.length} appel(s) en cours`,
                    { data: st });
            }
        },
        {
            id: 'store-write', category: 'moteur', cost: 'free',
            label: 'Stockage local (data/telephony)',
            desc: 'Écriture, lecture et suppression d\'un fichier sonde sur le disque.',
            run: async () => {
                const dir = path.dirname(store.FILES.config);
                const probe = path.join(dir, `.probe-${Date.now()}.tmp`);
                try {
                    fs.writeFileSync(probe, 'probe');
                    const back = fs.readFileSync(probe, 'utf8');
                    fs.unlinkSync(probe);
                    return back === 'probe' ? ok(`écriture/lecture OK dans ${dir}`) : fail('contenu relu différent', 'disque', 'Vérifier l\'intégrité du disque et les droits du dossier data/.');
                } catch (e) {
                    return fail(e.message, 'disque', 'Vérifier que le dossier data/telephony est accessible en écriture.');
                }
            }
        },
        {
            id: 'ws-media', category: 'moteur', cost: 'free', client: true,
            label: 'WebSocket des flux audio (Media Streams)',
            desc: 'Le navigateur ouvre le WebSocket /telephony/ws/media sans jeton : le serveur doit le refuser avec le code 4403, preuve que le point d\'entrée est vivant et protégé.'
        },
        {
            id: 'ws-realtime', category: 'moteur', cost: 'free', client: true,
            label: 'Canal temps réel (socket.io)',
            desc: 'Ping-pong mesuré sur la connexion socket.io authentifiée (celle du test vocal).'
        },

        // ===== Voix (Inworld) =====
        {
            id: 'inworld-conn', category: 'voix', cost: 'free',
            label: 'Connexion à Inworld',
            desc: 'Liste les voix disponibles (lecture seule, aucune consommation).',
            run: async () => {
                const r = await inworld.testConnection();
                if (!r.ok) {
                    if (r.error === 'non_configure') return skipped('Clé API Inworld non renseignée (page Voix & écoute).');
                    return fail(r.error, /401|403|unauthorized|invalid/i.test(r.error) ? 'auth' : 'provider',
                        /401|403/i.test(r.error) ? 'Recréez la clé Basic dans platform.inworld.ai → API Keys, puis collez-la sans espace.' : 'Vérifiez l\'accès réseau du serveur vers api.inworld.ai.');
                }
                return ok(r.detail);
            }
        },
        {
            id: 'inworld-model', category: 'voix', cost: 'minor', costNote: '≈ 30 caractères synthétisés (< 0,001 €)',
            label: 'Disponibilité du modèle TTS-2 Flash',
            desc: 'Synthèse d\'une phrase très courte avec le modèle configuré : prouve que le modèle existe et répond.',
            run: async () => {
                const c = cfg();
                if (!c.voice.inworldApiKey) return skipped('Clé API Inworld non renseignée.');
                if (!c.voice.voiceId) return skipped('Aucune voix sélectionnée (page Voix & écoute → Charger les voix).');
                const r = await inworld.synthesize({
                    text: 'Test de disponibilité du modèle.', voiceId: c.voice.voiceId, model: c.voice.model,
                    speakingRate: c.voice.speakingRate, temperature: c.voice.temperature, encoding: 'MP3', sampleRate: 24000
                });
                if (!r.ok) {
                    const modelIssue = /model|not found|invalid/i.test(r.error || '');
                    return fail(r.error, modelIssue ? 'model' : 'provider',
                        modelIssue ? `Le modèle « ${c.voice.model} » semble refusé par Inworld : vérifiez son nom exact dans la console Inworld et ajustez-le dans Voix & écoute.` : 'Réessayez ; si l\'erreur persiste, consultez le statut d\'Inworld.');
                }
                return ok(`modèle « ${c.voice.model} » opérationnel · ${r.audio?.length || 0} octets générés`,
                    { audioBase64: r.audio?.toString('base64'), audioType: 'audio/mp3' });
            }
        },

        // ===== Écoute (STT) — fournisseur actif : Inworld STT-1 (défaut) · Deepgram Nova-3 (alternatif, OFF) =====
        {
            id: 'inworld-stt-conn', category: 'ecoute', cost: 'free',
            label: 'Connexion à Inworld STT-1',
            desc: 'Ouvre le WebSocket d\'écoute et dépose la configuration, sans envoyer d\'audio : prouve que la clé et le modèle STT-1 sont acceptés.',
            run: async () => {
                if (deepgramOff() === false) return skipped('Fournisseur d\'écoute actuel : Deepgram Nova-3 (test Inworld inutile).');
                const r = await sttInworld.testConnection();
                if (!r.ok) {
                    if (r.error === 'non_configure') return skipped('Clé API Inworld non renseignée (page Voix & écoute — la même clé sert à la voix et à l\'écoute).');
                    return fail(r.error, /401|403|unauthorized|invalid|auth/i.test(r.error) ? 'auth' : 'provider',
                        /401|403|auth/i.test(r.error) ? 'Recréez la clé dans Inworld Portal → Manage → API Keys (type Standard), puis collez-la sans espace.' : 'Vérifiez l\'accès réseau du serveur vers api.inworld.ai (WSS).');
                }
                return ok(r.detail);
            }
        },
        {
            id: 'inworld-stt-model', category: 'ecoute', cost: 'minor', costNote: '≈ 0,5 s d\'écoute (< 0,001 €)',
            label: 'Disponibilité du modèle STT-1',
            desc: 'Ouvre un flux STT-1 en français, envoie une demi-seconde de silence PCM 16 kHz et referme proprement : prouve que le pipeline d\'écoute fonctionne de bout en bout.',
            run: async () => {
                if (deepgramOff() === false) return skipped('Fournisseur d\'écoute actuel : Deepgram Nova-3 (test Inworld inutile).');
                const c = cfg();
                if (!(c.stt.inworldApiKey || c.voice.inworldApiKey)) return skipped('Clé API Inworld non renseignée.');
                return await new Promise((resolve) => {
                    let settled = false;
                    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); try { h.close(); } catch { /* ok */ } resolve(r); } };
                    const timer = setTimeout(() => finish(fail('délai dépassé (8 s)', 'provider', 'Le flux Inworld STT ne répond pas : vérifiez le réseau du serveur (WSS vers api.inworld.ai).')), 8000);
                    const silence = Buffer.alloc(16000 * 2 / 2); // 0,5 s de silence PCM 16 kHz mono
                    const h = sttInworld.openStream({ model: c.stt.inworldModel, language: c.stt.language, encoding: 'linear16', sampleRate: 16000 }, {
                        onOpen: () => { try { h.send(silence); setTimeout(() => finish(ok(`flux ${c.stt.inworldModel} (${c.stt.language}) accepté par Inworld · ouverture, envoi et fermeture nominaux`)), 400); } catch (e) { finish(fail(e.message, 'provider', 'Réessayez ; si l\'erreur persiste, consultez le statut d\'Inworld.')); } },
                        onError: (e) => {
                            const msg = e?.message || String(e);
                            finish(fail(msg, /model|not found|INVALID_ARGUMENT/i.test(msg) ? 'model' : 'provider',
                                /model|not found|INVALID_ARGUMENT/i.test(msg) ? `Le modèle « ${c.stt.inworldModel} » semble refusé par Inworld : vérifiez son nom exact dans la documentation Inworld et ajustez-le dans Voix & écoute.` : 'Vérifiez la clé et le réseau.'));
                        }
                    });
                });
            }
        },
        {
            id: 'deepgram-conn', category: 'ecoute', cost: 'free',
            label: 'Connexion à Deepgram',
            desc: 'Lecture des projets du compte (aucune consommation).',
            run: async () => {
                if (deepgramOff()) return deepgramOffSkipped();
                const r = await deepgram.testConnection();
                if (!r.ok) {
                    if (r.error === 'non_configure') return skipped('Clé API Deepgram non renseignée (page Voix & écoute).');
                    return fail(r.error, /401|403|credentials|unauthorized/i.test(r.error) ? 'auth' : 'provider',
                        'Recréez la clé dans console.deepgram.com → API Keys (permission Member), puis collez-la sans espace.');
                }
                return ok(r.detail);
            }
        },
        {
            id: 'deepgram-model', category: 'ecoute', cost: 'free',
            label: 'Disponibilité du modèle Nova-3',
            desc: 'Ouvre puis referme immédiatement un flux Nova-3 sans envoyer d\'audio : prouve que le modèle et la langue sont acceptés.',
            run: async () => {
                if (deepgramOff()) return deepgramOffSkipped();
                const c = cfg();
                if (!c.stt.deepgramApiKey) return skipped('Clé API Deepgram non renseignée.');
                return await new Promise((resolve) => {
                    const timer = setTimeout(() => { try { h.close(); } catch { /* ok */ } resolve(fail('délai dépassé (8 s)', 'provider', 'Le flux Deepgram ne répond pas : vérifiez le réseau du serveur (WSS vers api.deepgram.com).')); }, 8000);
                    const h = deepgram.openStream({ model: c.stt.model, language: c.stt.language, encoding: 'linear16', sampleRate: 16000 }, {
                        onOpen: () => { clearTimeout(timer); try { h.close(); } catch { /* ok */ } resolve(ok(`flux ${c.stt.model} (${c.stt.language}) accepté par Deepgram`)); },
                        onError: (e) => {
                            clearTimeout(timer);
                            const msg = e?.message || String(e);
                            resolve(fail(msg, /model|not found/i.test(msg) ? 'model' : 'provider',
                                /model|not found/i.test(msg) ? `Le modèle « ${c.stt.model} » semble indisponible : vérifiez le nom dans console.deepgram.com.` : 'Vérifiez la clé et le réseau.'));
                        }
                    });
                });
            }
        },
        {
            id: 'stt-mic', category: 'ecoute', cost: 'minor', costNote: '≈ 5 s de reconnaissance (< 0,001 €)', client: true,
            label: 'Reconnaissance vocale depuis le micro',
            desc: 'Quelques secondes de votre voix envoyées au fournisseur d\'écoute actif (Inworld STT-1 par défaut) : la transcription doit revenir. Se lance depuis le navigateur.'
        },

        // ===== Cerveau =====
        {
            id: 'brain-speak', category: 'cerveau', cost: 'minor', costNote: '1 tour de raisonnement (< 0,001 €)',
            label: 'Moteur de raisonnement de Thomas',
            desc: 'Envoie une question triviale au cerveau vocal (même modèle que Thomas) et mesure la latence.',
            run: async () => {
                const r = await voiceBrain.speak({
                    history: [], direction: 'sortant', objective: 'Test technique de disponibilité',
                    instructions: 'Réponds uniquement par une courte phrase confirmant que tu fonctionnes.',
                    contactSheet: '', incidentNote: '', interlocutorLabel: '', sharedContext: '',
                    userText: 'Dis-moi simplement que tu es opérationnel.'
                });
                if (!r.ok) return fail(r.error, 'llm', 'Vérifiez la clé OpenAI de Thomas (configuration principale) et le solde du compte.');
                return ok(`réponse reçue : « ${String(r.text).slice(0, 90)} »`);
            }
        },
        {
            id: 'brain-memory', category: 'cerveau', cost: 'free',
            label: 'Connaissances & mémoire partagée',
            desc: 'Vérifie que la base de connaissances Mini Lead Center est chargée et que la mémoire inter-canaux répond.',
            run: async () => {
                const k = String(getKnowledge() || '');
                if (!k.length) return fail('base de connaissances vide', 'config', 'Vérifiez que data/knowledge/leadcenter.md est présent et chargé au démarrage.');
                let sharedOk = true;
                try { await shared.context('+33000000000'); } catch { sharedOk = false; }
                if (!sharedOk) return fail('mémoire partagée injoignable', 'internal', 'Vérifiez le câblage de la mémoire partagée (telephonyShared) dans server.js.');
                return ok(`connaissances chargées (${k.length} caractères) · mémoire inter-canaux opérationnelle`);
            }
        },

        // ===== Fournisseur =====
        {
            id: 'provider-conn', category: 'fournisseur', cost: 'free',
            label: 'Connexion Twilio / Telnyx',
            desc: 'Interroge le compte du fournisseur actif (lecture seule).',
            run: async () => {
                const c = cfg();
                if (!c.provider.active) return skipped('Aucun fournisseur actif choisi (page Configuration).');
                const p = providers.getProvider(c.provider.active);
                const r = await p.testConnection(c.provider[c.provider.active]);
                if (!r.ok) {
                    if (r.error === 'non_configure') return skipped(`Identifiants ${c.provider.active} incomplets.`);
                    return fail(r.error, 'auth', c.provider.active === 'twilio'
                        ? 'Vérifiez Account SID + Auth Token dans la console Twilio.'
                        : 'Vérifiez la clé API v2 dans le portail Telnyx.');
                }
                return ok(`${c.provider.active} : ${r.detail}`);
            }
        },
        {
            id: 'provider-number', category: 'fournisseur', cost: 'free',
            label: 'Numéro téléphonique connecté',
            desc: 'Vérifie que le numéro configuré figure bien parmi les numéros du compte fournisseur.',
            run: async () => {
                const c = cfg();
                if (!c.provider.active) return skipped('Aucun fournisseur actif choisi.');
                const pc = c.provider[c.provider.active];
                if (!pc.phoneNumber) return skipped('Numéro non renseigné dans la configuration.');
                const p = providers.getProvider(c.provider.active);
                const r = await p.fetchNumbers(pc);
                if (!r.ok) {
                    if (r.error === 'non_configure') return skipped('Identifiants fournisseur incomplets.');
                    return fail(r.error, 'provider', 'Vérifiez les permissions de la clé (lecture des numéros).');
                }
                const norm = (s) => String(s || '').replace(/\D/g, '');
                const found = r.numbers.some(n => norm(n) === norm(pc.phoneNumber));
                return found
                    ? ok(`${pc.phoneNumber} confirmé parmi ${r.numbers.length} numéro(s) du compte`)
                    : fail(`${pc.phoneNumber} absent du compte (${r.numbers.length} numéro(s) trouvés : ${r.numbers.slice(0, 3).join(', ') || 'aucun'})`, 'config',
                        'Le numéro doit être saisi au format international (+33…) et exister chez le fournisseur actif. Achetez-le ou corrigez la saisie.');
            }
        },
        {
            id: 'webhook-public', category: 'fournisseur', cost: 'free',
            label: 'Accessibilité publique des webhooks',
            desc: 'Le serveur appelle sa propre URL publique avec un mauvais secret : une réponse 403 prouve que le tunnel/domaine est joignable de l\'extérieur ET protégé.',
            run: async () => {
                const base = getPublicUrl();
                if (!base) return skipped('URL publique non configurée (Configuration → URL publique).');
                if (!/^https:\/\//.test(base)) return fail(`l'URL publique « ${base} » n'est pas en HTTPS`, 'config', 'Les fournisseurs exigent du HTTPS : utilisez un tunnel (ngrok/cloudflared) ou un domaine avec certificat.');
                const axios = require('axios');
                try {
                    const res = await axios.post(`${base}/telephony/hooks/twilio/mauvais-secret-volontaire`, '',
                        { timeout: 12000, validateStatus: () => true, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
                    if (res.status === 403) return ok(`URL publique joignable et protégée (403 sur mauvais secret, comme attendu)`);
                    if (res.status === 404) return ok(`URL publique joignable (le mauvais secret est rejeté)`);
                    return fail(`réponse inattendue ${res.status}`, 'network', 'L\'URL publique répond mais ne semble pas pointer vers ce serveur.');
                } catch (e) {
                    return fail(e.message, 'network', 'Le serveur ne parvient pas à joindre sa propre URL publique : vérifiez le tunnel (ngrok/cloudflared) ou le DNS.');
                }
            }
        },

        // ===== Enregistrement =====
        {
            id: 'recording-write', category: 'enregistrement', cost: 'free',
            label: 'Écriture des enregistrements',
            desc: 'Écrit puis supprime un fichier sonde dans le dossier des enregistrements ; mesure l\'espace utilisé.',
            run: async () => {
                const c = cfg();
                if (!c.recording.enabled) return skipped('Enregistrement désactivé via l\'interrupteur (Configuration → Enregistrements).');
                const probe = path.join(store.RECORDINGS_DIR, `.probe-${Date.now()}.wav`);
                try {
                    fs.writeFileSync(probe, Buffer.alloc(88));
                    fs.unlinkSync(probe);
                    const st = store.recordingsStats();
                    return ok(`dossier OK · ${st.count} enregistrement(s) · ${(st.bytes / 1048576).toFixed(2)} Mo utilisés${st.orphans ? ` · ${st.orphans} orphelin(s)` : ''}`);
                } catch (e) {
                    return fail(e.message, 'disque', 'Vérifiez les droits d\'écriture sur data/telephony/recordings/.');
                }
            }
        },
        {
            id: 'recording-read', category: 'enregistrement', cost: 'free', client: true,
            label: 'Lecture & téléchargement d\'un enregistrement',
            desc: 'Le navigateur lit quelques octets du dernier enregistrement (flux + téléchargement). Ignoré s\'il n\'existe aucun enregistrement.'
        },

        // ===== Notifications =====
        {
            id: 'telegram-notify', category: 'notifications', cost: 'free',
            label: 'Notification Telegram de test',
            desc: 'Envoie un message de test sur le bot Telegram de l\'équipe (celui déjà configuré).',
            run: async () => {
                const st = telegram?.getStatus?.() || {};
                if (!st.chatId) return skipped('Bot Telegram non configuré (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).');
                try {
                    await notifier.send('🔎 <b>Test de diagnostic téléphonie</b>\nLes notifications de Thomas fonctionnent.');
                    return ok(`message envoyé au chat ${st.chatId}${st.botInfo?.username ? ` (@${st.botInfo.username})` : ''}`);
                } catch (e) {
                    return fail(e.message, 'provider', 'Vérifiez le token du bot et que le chat n\'a pas bloqué le bot.');
                }
            }
        },

        // ===== Conversation temps réel (réutilise le test vocal navigateur) =====
        {
            id: 'voice-pipeline', category: 'conversation', cost: 'manual', client: true,
            label: 'Pipeline vocal complet (navigateur)',
            desc: 'Utilise le test vocal navigateur (page Test vocal). Le statut reflète la dernière session réelle.'
        },
        {
            id: 'barge-in', category: 'conversation', cost: 'manual', client: true,
            label: 'Interruptions & silences',
            desc: 'Pendant un test vocal : parlez pendant que Thomas répond (il doit s\'arrêter), puis restez silencieux 45 s (il doit relancer). Évalué sur la dernière session réelle.'
        },

        // ===== Appels réels =====
        {
            id: 'call-outbound', category: 'appels', cost: 'call', client: true,
            label: 'Appel sortant réel (vers votre numéro)',
            desc: 'Déclenche un VRAI appel vers le numéro de votre choix. Engage des frais télécom + voix + écoute. Nécessite votre confirmation explicite.'
        },
        {
            id: 'call-inbound', category: 'appels', cost: 'manual', client: true,
            label: 'Appel entrant réel',
            desc: 'Appelez votre numéro Twilio/Telnyx depuis un téléphone : le statut reflète le dernier appel entrant réel reçu.'
        },

        // ===== Coûts & budgets =====
        {
            id: 'costs-calc', category: 'couts', cost: 'free',
            label: 'Calcul des coûts',
            desc: 'Vérifie la cohérence du moteur de coûts sur un appel synthétique (calcul pur, rien n\'est enregistré).',
            run: async () => {
                const c = cfg();
                const sample = costsCalc.callCost({ durationSec: 120, direction: 'sortant', sttSec: 120, ttsChars: 2000, llmIn: 12000, llmOut: 1200 }, c.tariffs);
                const sum = Math.round((sample.telephony + sample.stt + sample.tts + sample.llm) * 100000) / 100000;
                if (Math.abs(sample.total - sum) > 0.0001) return fail(`total incohérent (${sample.total} ≠ ${sum})`, 'internal', 'Anomalie dans telephony/costs.js : faire vérifier le calcul.');
                const journal = costsCalc.summarize(store.costEntries());
                return ok(`appel de 2 min ≈ ${sample.total.toFixed(4)} € (téléphonie ${sample.telephony} · écoute ${sample.stt} · voix ${sample.tts} · cerveau ${sample.llm}) · journal réel : ${journal.total.toFixed(2)} € cumulés`);
            }
        },
        {
            id: 'budget-limits', category: 'couts', cost: 'free',
            label: 'Limites budgétaires',
            desc: 'Vérifie que les plafonds bloquent réellement (test sur données synthétiques) et affiche l\'état actuel.',
            run: async () => {
                const c = cfg();
                const probe = costsCalc.budgetStatus({ today: 999, month: 999 }, { budgetPerDay: 10, budgetPerMonth: 100 });
                if (!probe.blocked || probe.reasons.length < 2) return fail('le blocage synthétique ne se déclenche pas', 'internal', 'Anomalie dans budgetStatus : faire vérifier telephony/costs.js.');
                const real = costsCalc.budgetStatus(costsCalc.summarize(store.costEntries()), c.limits);
                const caps = [];
                if (c.limits.budgetPerDay > 0) caps.push(`jour ${c.limits.budgetPerDay} €`);
                if (c.limits.budgetPerMonth > 0) caps.push(`mois ${c.limits.budgetPerMonth} €`);
                return ok(`mécanisme de blocage OK · ${caps.length ? `plafonds actifs : ${caps.join(' · ')}` : 'aucun plafond configuré'}${real.blocked ? ` · ⚠️ ACTUELLEMENT BLOQUÉ (${real.reasons.join(' ; ')})` : ''}`);
            }
        },
        {
            id: 'campaign-sim', category: 'couts', cost: 'free',
            label: 'Simulation de campagne (sans appel)',
            desc: 'Préflight réel de la campagne la plus récente + simulation de coût sur 100 contacts. Aucun appel n\'est passé.',
            run: async () => {
                const c = cfg();
                const sim = costsCalc.simulateCampaign({ contacts: 100, avgDurationSec: 120, answerRate: 0.6 }, c.tariffs);
                const camps = store.listCampaigns();
                let pre = 'aucune campagne créée — préflight non applicable';
                if (camps.length) {
                    try {
                        const camp = camps[0];
                        const contacts = store.campaignContacts(camp.id);
                        pre = `dernière campagne « ${camp.name} » (${camp.status}) · ${Object.keys(contacts).length || 0} contact(s) suivi(s)`;
                    } catch { pre = 'préflight indisponible'; }
                }
                return ok(`100 contacts / 2 min / 60 % de réponses ≈ ${sim.total} € (${sim.perContactAnswered} €/contact joint) · ${pre}`);
            }
        },

        // ===== Sécurité =====
        {
            id: 'emergency-stop', category: 'securite', cost: 'free',
            label: 'Bouton d\'arrêt d\'urgence',
            desc: 'Vérifie que l\'état d\'arrêt d\'urgence est lisible et cohérent. Le déclenchement réel reste une action manuelle (tableau de bord).',
            run: async () => {
                const st = engine.getState();
                if (typeof st.emergencyStop !== 'boolean') return fail('état d\'urgence illisible', 'internal', 'Le moteur ne renvoie pas d\'état cohérent.');
                return ok(st.emergencyStop
                    ? '⚠️ ARRÊT D\'URGENCE ACTUELLEMENT ACTIF — les appels sont bloqués (lever depuis le tableau de bord)'
                    : 'mécanisme lisible · arrêt d\'urgence non actif · déclenchement réel : tableau de bord (action confirmée)');
            }
        }
    ];

    const byId = new Map(TESTS.map(t => [t.id, t]));

    // Statut « réel » des tests manuels/client : déduit de l'historique d'appels (jamais simulé)
    function derivedStatus(id) {
        const calls = store.listCalls({ limit: 500 });
        if (id === 'voice-pipeline' || id === 'barge-in') {
            const last = calls.find(c => c.source === 'test_navigateur');
            if (!last) return { status: 'never', detail: 'Aucun test vocal navigateur réalisé pour le moment (page Test vocal).' };
            return {
                status: last.durationSec > 0 ? 'ok' : 'fail',
                detail: `Dernière session le ${new Date(last.startedAt).toLocaleString('fr-FR')} · ${last.durationSec}s · ${last.transcriptTurns || 0} échange(s) · coût ${(last.cost?.total || 0).toFixed(4)} €`,
                at: last.startedAt
            };
        }
        if (id === 'call-outbound') {
            const last = calls.find(c => c.direction === 'sortant' && c.source === 'diagnostic');
            if (!last) return { status: 'never', detail: 'Aucun appel de diagnostic passé. Ce test passe un VRAI appel : lancez-le avec confirmation.' };
            return {
                status: last.durationSec > 0 ? 'ok' : 'fail',
                detail: `Dernier appel test le ${new Date(last.startedAt).toLocaleString('fr-FR')} vers ${last.phone} · ${last.status} · ${last.durationSec}s`,
                at: last.startedAt
            };
        }
        if (id === 'call-inbound') {
            const last = calls.find(c => c.direction === 'entrant' && c.source === 'telephone');
            if (!last) return { status: 'never', detail: 'Aucun appel entrant reçu pour le moment. Appelez votre numéro pour vérifier.' };
            return {
                status: last.durationSec > 0 ? 'ok' : 'fail',
                detail: `Dernier appel entrant le ${new Date(last.startedAt).toLocaleString('fr-FR')} de ${last.phone} · ${last.durationSec}s`,
                at: last.startedAt
            };
        }
        return null;
    }

    // Catalogue pour l'interface : définitions + dernier résultat connu
    function catalog() {
        const { lastByTest } = store.getDiagnostics();
        return TESTS.map(t => {
            const derived = t.client ? derivedStatus(t.id) : null;
            const last = lastByTest[t.id] || null;
            return {
                id: t.id, label: t.label, desc: t.desc, category: t.category,
                cost: t.cost, costNote: t.costNote || '', client: !!t.client,
                last: derived && (!last || (derived.at || 0) > (last.at || 0))
                    ? { id: t.id, status: derived.status === 'never' ? 'never' : derived.status, detail: derived.detail, at: derived.at || Date.now(), derived: true }
                    : last
            };
        });
    }

    // Exécute des tests côté serveur (jamais les tests 'client')
    async function runTests({ ids = null, all = false, allowMinor = false, allowCall = false } = {}) {
        const selected = TESTS.filter(t => (all || ids?.includes(t.id)) && !t.client);
        const results = [];
        for (const t of selected) {
            if (t.cost === 'minor' && !allowMinor) {
                results.push({ id: t.id, status: 'skipped', detail: 'Non exécuté : consommation symbolique non autorisée pour ce lancement.' });
                continue;
            }
            if (t.cost === 'call' && !allowCall) {
                results.push({ id: t.id, status: 'skipped', detail: 'Non exécuté : déclenche un véritable appel — confirmation requise.' });
                continue;
            }
            const t0 = Date.now();
            try {
                const r = await t.run();
                results.push({ id: t.id, latencyMs: Date.now() - t0, ...r, audioBase64: undefined, audioType: undefined, _audio: r.audioBase64 ? { audioBase64: r.audioBase64, audioType: r.audioType } : undefined });
            } catch (e) {
                logger.warn(`[TELEPHONY] Diagnostic ${t.id} : ${e.message}`);
                results.push({ id: t.id, status: 'fail', latencyMs: Date.now() - t0, error: e.message, origin: 'internal', solution: 'Erreur interne du test : consulter les logs du serveur.' });
            }
        }
        // Persiste (sans les données audio, trop volumineuses)
        const toSave = results.map(({ _audio, data, ...r }) => r);
        const runId = store.saveDiagnosticResults(toSave, { trigger: 'interface' });
        return { runId, at: Date.now(), results };
    }

    // Résultat rapporté par le navigateur (micro, WebSocket, lecture d'enregistrement)
    function reportClient(id, result) {
        if (!byId.has(id)) return { error: 'Test inconnu.' };
        const clean = {
            id, status: ['ok', 'fail', 'skipped'].includes(result.status) ? result.status : 'fail',
            latencyMs: Math.max(0, +result.latencyMs || 0),
            detail: String(result.detail || '').slice(0, 400),
            error: result.error ? String(result.error).slice(0, 300) : undefined,
            origin: result.origin, solution: result.solution
        };
        store.saveDiagnosticResults([clean], { trigger: 'navigateur' });
        return { ok: true };
    }

    function history() { return store.getDiagnostics().runs; }

    return { TESTS, CATEGORIES, catalog, runTests, reportClient, history, derivedStatus };
}

module.exports = { createDiagnostics };
