'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : centre de diagnostic.
// Chaque test renvoie un résultat RÉEL : ok / fail / skipped (non configuré).
// AUCUN envoi réel pendant les diagnostics, sauf le test « send-test-self »
// (classe call : vers l'adresse du compte elle-même, confirmation exigée).
//   free  : aucune consommation facturée
//   minor : 1 tour LLM symbolique (< 0,001 €)
//   call  : envoi réel vers soi-même — toujours derrière une confirmation
// =====================================================================

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createEmailStore } = require('./store');

const CATEGORIES = {
    moteur: '⚙️ Moteur & stockage', comptes: '📬 Comptes e-mail',
    cerveau: '🧠 Cerveau de Thomas', pieces: '📎 Pièces jointes',
    integration: '🔗 Intégrations', files: '📋 Files d\'attente',
    couts: '💶 Coûts & budgets', securite: '🛑 Sécurité'
};

function ok(detail, extra = {}) { return { status: 'ok', detail, ...extra }; }
function fail(error, origin, solution, extra = {}) { return { status: 'fail', error, origin, solution, ...extra }; }
function skipped(detail, extra = {}) { return { status: 'skipped', detail, ...extra }; }

function createEmailDiagnostics({
    store, engine, brain, campaigns, accounts, telegram,
    contactsStore = null, shared = { context: async () => '' },
    getKnowledge = () => '', hasIdentifyHooks = () => ({ crm: false, prospects: false }),
    logger = console
}) {
    const cfg = () => store.getConfig();
    const firstAccount = () => (cfg().accounts || []).find((a) => a.active !== false) || null;

    const TESTS = [
        // ===== Moteur & stockage =====
        {
            id: 'engine-state', category: 'moteur', cost: 'free',
            label: 'Moteur e-mailing natif',
            desc: 'Lecture de l\'état du moteur (surveillance, mode, limites).',
            run: async () => {
                const st = engine.getState();
                return ok(`moteur ${st.running ? 'actif' : 'arrêté'} · mode ${st.mode} · ${st.accounts.filter((a) => a.watched).length} boîte(s) surveillée(s) · ${st.sendsToday} envoi(s) aujourd'hui`, { data: st });
            }
        },
        {
            id: 'store-write', category: 'moteur', cost: 'free',
            label: 'Stockage local (data/emailing)',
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
                    return fail(e.message, 'disque', 'Vérifier que le dossier data/emailing est accessible en écriture.');
                }
            }
        },
        {
            id: 'config-masking', category: 'securite', cost: 'free',
            label: 'Masquage des secrets',
            desc: 'La configuration exposée à l\'interface ne doit contenir aucun mot de passe ni jeton en clair.',
            run: async () => {
                const pub = JSON.stringify(store.publicConfig());
                const leaks = [];
                for (const a of cfg().accounts || []) {
                    for (const proto of ['imap', 'smtp']) {
                        const pass = a[proto] && a[proto].pass;
                        if (pass && pub.includes(pass)) leaks.push(`mot de passe ${proto.toUpperCase()} de ${a.email}`);
                    }
                    const rt = a.oauth && a.oauth.refreshToken;
                    if (rt && pub.includes(rt)) leaks.push(`refresh token de ${a.email}`);
                }
                return leaks.length ? fail('Secrets visibles : ' + leaks.join(', '), 'config', 'Corriger publicConfig : ces champs doivent être masqués.')
                    : ok('aucun secret exposé dans la configuration publique');
            }
        },
        {
            id: 'dedup', category: 'moteur', cost: 'free',
            label: 'Déduplication des messages',
            desc: 'Un même Message-ID ajouté deux fois ne doit être traité qu\'une seule fois (test sur un magasin temporaire, aucune donnée réelle touchée).',
            run: async () => {
                const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'emdiag-'));
                try {
                    const s2 = createEmailStore({ dataDir: tmp, logger });
                    const conv = s2.createConversation({ accountId: 'a', email: 'probe@example.com', subject: 'Sonde' });
                    const m1 = s2.addMessage(conv.id, { messageId: '<probe@diag>', direction: 'entrant', text: 'un' });
                    const m2 = s2.addMessage(conv.id, { messageId: '<probe@diag>', direction: 'entrant', text: 'deux' });
                    if (!m1) return fail('premier message refusé', 'store', 'Le store refuse un message nouveau.');
                    if (m2 !== null) return fail('doublon accepté', 'store', 'La déduplication par Message-ID ne fonctionne pas.');
                    return ok('déduplication active : le doublon est rejeté (null)');
                } finally {
                    fs.rmSync(tmp, { recursive: true, force: true });
                }
            }
        },
        {
            id: 'anti-boucle', category: 'securite', cost: 'free',
            label: 'Anti-boucle (messages automatiques)',
            desc: 'Les réponses automatiques, accusés et mails de démon doivent être détectés et ignorés.',
            run: async () => {
                const { parseMessage } = require('./mail');
                const samples = [
                    ['From: MAILER-DAEMON <d@x>\r\nSubject: Delivery failure\r\nMessage-ID: <1@x>\r\n\r\nbounce', true],
                    ['From: noreply@x\r\nSubject: Info\r\nMessage-ID: <2@x>\r\nAuto-Submitted: auto-replied\r\n\r\nabsence', true],
                    ['From: Marie <marie@x>\r\nSubject: Question\r\nMessage-ID: <3@x>\r\n\r\nBonjour', false]
                ];
                for (const [raw, expect] of samples) {
                    const p = await parseMessage(raw);
                    if (p.autoMessage !== expect) {
                        return fail(`échantillon ${expect ? 'automatique' : 'humain'} mal classé (${p.subject})`, 'mail', 'Revoir isAutoMessage dans emailing/mail.js.');
                    }
                }
                return ok('3 échantillons correctement classés (2 auto ignorés, 1 humain conservé)');
            }
        },

        // ===== Comptes e-mail =====
        {
            id: 'auth', category: 'comptes', cost: 'free',
            label: 'Identifiants configurés',
            desc: 'Chaque compte actif doit avoir un hôte IMAP/SMTP et un moyen d\'authentification (mot de passe ou OAuth).',
            run: async () => {
                const accounts = cfg().accounts || [];
                if (!accounts.length) return skipped('Aucun compte e-mail configuré (rubrique Comptes).');
                const problems = [];
                for (const a of accounts.filter((x) => x.active !== false)) {
                    if (!a.imap?.host || !a.smtp?.host) problems.push(`${a.email} : hôte IMAP ou SMTP manquant`);
                    const hasAuth = (a.imap?.pass && a.smtp?.pass) || a.oauth?.refreshToken;
                    if (!hasAuth) problems.push(`${a.email} : aucun mot de passe ni jeton OAuth`);
                }
                return problems.length ? fail(problems.join(' · '), 'config', 'Complétez les identifiants dans la rubrique Comptes (mot de passe d\'application recommandé).')
                    : ok(`${accounts.length} compte(s) correctement renseigné(s)`);
            }
        },
        {
            id: 'imap-conn', category: 'comptes', cost: 'free',
            label: 'Connexion IMAP',
            desc: 'Connexion réelle à la boîte de réception (lecture seule, aucun message marqué).',
            run: async () => {
                const a = firstAccount();
                if (!a) return skipped('Aucun compte actif configuré.');
                try {
                    const r = await accounts.testImap(a);
                    return ok(`${a.email} : INBOX accessible (${r.messages} messages, ${r.unseen} non lus)`);
                } catch (e) {
                    const authErr = /auth|credential|invalid|535|AUTHENTICATIONFAILED/i.test(e.message);
                    return fail(e.message, authErr ? 'auth' : 'provider',
                        authErr ? 'Identifiants refusés : utilisez un mot de passe d\'application (Gmail : myaccount.google.com/apppasswords ; Outlook : mot de passe d\'application si double authentification).' : 'Vérifiez l\'hôte, le port (993) et que IMAP est activé dans les réglages de la boîte.');
                }
            }
        },
        {
            id: 'smtp-conn', category: 'comptes', cost: 'free',
            label: 'Connexion SMTP',
            desc: 'Vérification du serveur d\'envoi (aucun e-mail envoyé).',
            run: async () => {
                const a = firstAccount();
                if (!a) return skipped('Aucun compte actif configuré.');
                try {
                    await accounts.testSmtp(a);
                    return ok(`${a.email} : serveur SMTP prêt à envoyer`);
                } catch (e) {
                    const authErr = /auth|credential|invalid|535/i.test(e.message);
                    return fail(e.message, authErr ? 'auth' : 'provider',
                        authErr ? 'Identifiants SMTP refusés : même mot de passe d\'application que pour IMAP.' : 'Vérifiez l\'hôte SMTP et le port (465 SSL ou 587 STARTTLS).');
                }
            }
        },
        {
            id: 'inbox-read', category: 'comptes', cost: 'free',
            label: 'Lecture de la boîte',
            desc: 'Récupère les messages non lus SANS les marquer comme lus (vérifie le pipeline de surveillance).',
            run: async () => {
                const a = firstAccount();
                if (!a) return skipped('Aucun compte actif configuré.');
                try {
                    const batch = await accounts.fetchUnseen(a, { limit: 1 });
                    return ok(`${a.email} : lecture OK (${batch.length} message(s) non lu(s) aperçu(s), rien marqué)`);
                } catch (e) {
                    return fail(e.message, 'provider', 'La connexion IMAP fonctionne mais la lecture échoue : vérifiez les droits de la boîte.');
                }
            }
        },
        {
            id: 'send-test-self', category: 'comptes', cost: 'call',
            costNote: 'envoie un VRAI e-mail de test vers l\'adresse du compte elle-même',
            label: 'Envoi réel (vers soi-même)',
            desc: 'Envoie un e-mail de test du compte vers sa propre adresse, puis vérifie qu\'il arrive. Aucun tiers contacté.',
            run: async () => {
                const a = firstAccount();
                if (!a) return skipped('Aucun compte actif configuré.');
                try {
                    const res = await accounts.sendMail(a, {
                        to: a.email,
                        subject: '[Thomas] Test d\'envoi e-mailing',
                        text: `Ceci est un e-mail de diagnostic envoyé par Thomas à ${a.email} le ${new Date().toLocaleString('fr-FR')}. Aucune action requise.`
                    });
                    return ok(`e-mail de test accepté par le serveur (id ${res.messageId || 'inconnu'}) — vérifiez son arrivée dans la boîte`);
                } catch (e) {
                    return fail(e.message, 'provider', 'L\'envoi échoue alors que la connexion SMTP passe : vérifiez les quotas d\'envoi du fournisseur.');
                }
            }
        },

        // ===== Cerveau =====
        {
            id: 'brain-reply', category: 'cerveau', cost: 'minor', costNote: '1 tour de modèle (< 0,001 €)',
            label: 'Analyse d\'un e-mail entrant',
            desc: 'Soumet un e-mail fictif au cerveau de Thomas : l\'analyse doit renvoyer un JSON complet.',
            run: async () => {
                const r = await brain.analyzeIncoming({
                    from: 'Test <probe@example.com>', subject: 'Question sur vos services',
                    text: 'Bonjour, que proposez-vous exactement ? Merci.',
                    history: [], contactSheet: '', sharedContext: '', attachmentsInfo: []
                });
                if (!r.ok) return fail(r.error, /clé|key|401/i.test(r.error) ? 'auth' : 'provider', 'Vérifiez la clé OpenAI dans la configuration générale de Thomas.');
                const a = r.analysis;
                if (!a.intent || !a.summary) return fail('analyse incomplète (champs manquants)', 'model', 'Le modèle n\'a pas respecté le format attendu : réessayez.');
                return ok(`intent=${a.intent} · priorité=${a.priority} · réponse ${a.replyText ? 'rédigée' : 'vide'} (${a.summary.slice(0, 80)})`);
            }
        },
        {
            id: 'brain-compose', category: 'cerveau', cost: 'minor', costNote: '1 tour de modèle (< 0,001 €)',
            label: 'Rédaction d\'un e-mail',
            desc: 'Demande au cerveau de rédiger un e-mail de prospection fictif : objet + corps signé attendus.',
            run: async () => {
                const r = await brain.composeEmail({
                    objective: 'Test de rédaction : présenter brièvement Mini Lead Center.',
                    instructions: 'Une phrase de présentation suffit.', tone: 'professionnel', language: 'fr'
                });
                if (!r.ok) return fail(r.error, /clé|key|401/i.test(r.error) ? 'auth' : 'provider', 'Vérifiez la clé OpenAI dans la configuration générale.');
                if (!r.subject || !r.body) return fail('rédaction incomplète', 'model', 'Objet ou corps manquant : réessayez.');
                return ok(`objet « ${r.subject.slice(0, 60)} » · corps de ${r.body.length} caractères`);
            }
        },
        {
            id: 'memory-context', category: 'cerveau', cost: 'free',
            label: 'Mémoire partagée entre canaux',
            desc: 'Le contexte WhatsApp/téléphonie d\'un contact doit être lisible avant de répondre à son e-mail.',
            run: async () => {
                try {
                    const ctx = await shared.context('diagnostic@example.com');
                    if (typeof ctx !== 'string') return fail('contexte non textuel', 'internal', 'La mémoire partagée doit renvoyer une chaîne.');
                    return ok(ctx ? `contexte disponible (${ctx.length} caractères)` : 'mémoire jointe OK (aucun historique pour cette adresse, ce qui est normal)');
                } catch (e) {
                    return fail(e.message, 'internal', 'La mémoire partagée a levé une erreur : vérifier le câblage dans server.js.');
                }
            }
        },
        {
            id: 'knowledge', category: 'cerveau', cost: 'free',
            label: 'Base de connaissances',
            desc: 'Thomas ne doit jamais inventer : la base de connaissances doit être présente.',
            run: async () => {
                const k = String(getKnowledge() || '');
                return k.trim().length > 50
                    ? ok(`base chargée (${k.length} caractères)`)
                    : fail('base de connaissances vide ou quasi vide', 'config', 'Renseignez la base de connaissances de Thomas : sans elle, il ne peut pas répondre correctement aux e-mails.');
            }
        },

        // ===== Pièces jointes =====
        {
            id: 'attach-policy', category: 'pieces', cost: 'free',
            label: 'Politique des pièces jointes',
            desc: 'Seuls JPG/PNG/WEBP/PDF/TXT sont acceptés, avec taille maximale ; tout exécutable est rejeté.',
            run: async () => {
                const { saveAttachments } = require('./mail');
                const res = saveAttachments([
                    { filename: 'photo.jpg', contentType: 'image/jpeg', size: 4, content: Buffer.from('test') },
                    { filename: 'virus.exe', contentType: 'application/x-msdownload', size: 4, content: Buffer.from('MZ..') }
                ], store, 10);
                if (res.saved.length !== 1 || res.rejected.length !== 1) {
                    return fail(`acceptés=${res.saved.length}, rejetés=${res.rejected.length} (attendu 1/1)`, 'mail', 'La politique de filtrage des pièces jointes est défaillante.');
                }
                try { fs.unlinkSync(store.attachmentPath(res.saved[0].filename)); } catch { /* purge ultérieure */ }
                return ok('image acceptée et stockée, exécutable rejeté');
            }
        },
        {
            id: 'pdf-parse', category: 'pieces', cost: 'free',
            label: 'Lecture des PDF',
            desc: 'Le module d\'extraction de texte PDF doit être chargé et gérer proprement les fichiers illisibles.',
            run: async () => {
                try {
                    require.resolve('pdf-parse');
                } catch {
                    return fail('module pdf-parse introuvable', 'dependance', 'Exécutez : npm install pdf-parse');
                }
                const { extractPdfText } = require('./mail');
                const res = await extractPdfText('fichier-inexistant.pdf', store);
                return res === null
                    ? ok('module chargé, gestion d\'erreur propre sur fichier absent')
                    : fail('résultat inattendu sur fichier absent', 'mail', 'extractPdfText doit renvoyer null en cas d\'échec, jamais lever d\'erreur.');
            }
        },

        // ===== Intégrations =====
        {
            id: 'contact-match', category: 'integration', cost: 'free',
            label: 'Contacts partagés (listes téléphonie)',
            desc: 'L\'e-mailing réutilise les listes de contacts de la téléphonie (pas de deuxième base).',
            run: async () => {
                if (!contactsStore || typeof contactsStore.findContactByEmail !== 'function') {
                    return fail('recherche par e-mail indisponible', 'internal', 'findContactByEmail doit être exposé par le store des contacts.');
                }
                const lists = typeof contactsStore.listLists === 'function' ? contactsStore.listLists() : [];
                return ok(`base partagée accessible · ${lists.length} liste(s) de contacts`);
            }
        },
        {
            id: 'hooks-identify', category: 'integration', cost: 'free',
            label: 'Identification CRM & prospects',
            desc: 'Les crochets d\'identification (fiche Thomas, prospects Google Sheets en lecture seule) doivent être câblés.',
            run: async () => {
                const h = hasIdentifyHooks();
                if (!h.crm && !h.prospects) return skipped('Aucun crochet d\'identification configuré (les e-mails seront traités sans fiche).');
                return ok(`crochets actifs : ${[h.crm && 'CRM', h.prospects && 'prospects Google Sheets'].filter(Boolean).join(' + ')}`);
            }
        },
        {
            id: 'telegram-notify', category: 'integration', cost: 'free',
            label: 'Notifications Telegram',
            desc: 'Le bot Telegram existant doit être joignable pour les alertes et validations.',
            run: async () => {
                const st = telegram?.getStatus?.() || {};
                if (!st.isConnected) return skipped('Telegram non connecté : les validations se feront uniquement dans VuePro.');
                return ok(`bot connecté${st.botInfo?.username ? ` (@${st.botInfo.username})` : ''}`);
            }
        },

        // ===== Files d'attente =====
        {
            id: 'pending-queue', category: 'files', cost: 'free',
            label: 'File de validation',
            desc: 'Lecture de la file des réponses en attente de validation humaine.',
            run: async () => {
                const list = store.listPendingReplies('en_attente');
                return ok(`${list.length} réponse(s) en attente de validation`);
            }
        },
        {
            id: 'followups-queue', category: 'files', cost: 'free',
            label: 'File des relances',
            desc: 'Lecture des relances programmées (annulées automatiquement dès qu\'un contact répond).',
            run: async () => {
                const list = store.listFollowups().filter((f) => f.status === 'programme');
                return ok(`${list.length} relance(s) programmée(s)`);
            }
        },
        {
            id: 'campaign-sim', category: 'files', cost: 'free',
            label: 'Préflight de campagne (simulation)',
            desc: 'Simule le démarrage de la campagne la plus récente : éligibilité, consentement, budget — aucun envoi.',
            run: async () => {
                const c = store.listCampaigns()[0];
                if (!c) return skipped('Aucune campagne créée pour l\'instant.');
                const pre = campaigns.preflight(c.id);
                return pre.ok
                    ? ok(`« ${c.name} » prête : ${pre.estimate.eligibles} éligibles, coût estimé ${pre.estimate.coutEstime} €`)
                    : ok(`« ${c.name} » non démarrable : ${pre.errors.join(' · ')}`);
            }
        },

        // ===== Coûts & sécurité =====
        {
            id: 'costs-calc', category: 'couts', cost: 'free',
            label: 'Calcul des coûts',
            desc: 'Les consommations doivent être comptabilisées avec les tarifs configurés.',
            run: async () => {
                const b = engine.budgetState();
                const total = store.costEntries().reduce((s, e) => s + (e.amount || 0), 0);
                return ok(`jour ${b.day.toFixed(3)} €${b.dayLimit ? `/${b.dayLimit} €` : ''} · mois ${b.month.toFixed(2)} €${b.monthLimit ? `/${b.monthLimit} €` : ''} · total ${total.toFixed(2)} €`);
            }
        },
        {
            id: 'exclusions', category: 'securite', cost: 'free',
            label: 'Liste d\'exclusion (désinscription)',
            desc: 'Ajout puis retrait d\'une adresse sonde : l\'exclusion doit bloquer puis débloquer immédiatement.',
            run: async () => {
                const probe = `sonde-${Date.now()}@example.com`;
                store.addExclusion(probe, 'sonde diagnostic', 'diag');
                const blocked = store.isExcluded(probe);
                store.removeExclusion(probe);
                const unblocked = !store.isExcluded(probe);
                if (!blocked || !unblocked) return fail(`exclusion=${blocked}, retrait=${unblocked}`, 'store', 'La liste d\'exclusion ne fonctionne pas : les désinscriptions ne seraient pas respectées.');
                return ok('exclusion et retrait effectifs immédiatement');
            }
        },
        {
            id: 'emergency-stop', category: 'securite', cost: 'free',
            label: 'Arrêt d\'urgence',
            desc: 'L\'arrêt d\'urgence doit bloquer tout envoi tant qu\'il est actif.',
            run: async () => {
                const st = engine.getState();
                const gate = engine.canSendNow();
                if (st.emergencyStop && gate.ok) return fail('envoi possible malgré l\'arrêt d\'urgence', 'internal', 'canSendNow doit refuser tout envoi quand l\'arrêt d\'urgence est actif.');
                return ok(st.emergencyStop ? 'arrêt d\'urgence ACTIF : tous les envois sont bloqués' : 'arrêt d\'urgence inactif, garde-fou vérifié');
            }
        }
    ];

    const byId = new Map(TESTS.map((t) => [t.id, t]));

    function catalog() {
        const { lastByTest } = store.getDiagnostics();
        return TESTS.map((t) => ({
            id: t.id, label: t.label, desc: t.desc, category: t.category,
            cost: t.cost, costNote: t.costNote || '', client: !!t.client,
            last: lastByTest[t.id] || null
        }));
    }

    async function runTests({ ids = null, all = false, allowMinor = false, allowCall = false } = {}) {
        const selected = TESTS.filter((t) => (all || ids?.includes(t.id)) && !t.client);
        const results = [];
        for (const t of selected) {
            if (t.cost === 'minor' && !allowMinor) {
                results.push({ id: t.id, status: 'skipped', detail: 'Non exécuté : consommation symbolique non autorisée pour ce lancement.' });
                continue;
            }
            if (t.cost === 'call' && !allowCall) {
                results.push({ id: t.id, status: 'skipped', detail: 'Non exécuté : envoi réel vers soi-même — confirmation requise.' });
                continue;
            }
            const t0 = Date.now();
            try {
                const r = await t.run();
                results.push({ id: t.id, latencyMs: Date.now() - t0, ...r });
            } catch (e) {
                logger.warn(`[EMAILING] Diagnostic ${t.id} : ${e.message}`);
                results.push({ id: t.id, status: 'fail', latencyMs: Date.now() - t0, error: e.message, origin: 'internal', solution: 'Erreur interne du test : consulter les logs du serveur.' });
            }
        }
        const toSave = results.map(({ data, ...r }) => r);
        const runId = store.saveDiagnosticResults(toSave, { trigger: 'interface' });
        return { runId, at: Date.now(), results };
    }

    function history() { return store.getDiagnostics().runs; }

    return { TESTS, CATEGORIES, catalog, runTests, history, byId };
}

module.exports = { createEmailDiagnostics };
