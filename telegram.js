// Bot Telegram de l'équipe Mini Lead Center : notifications système, pilotage de Thomas et tickets support
// (uniquement quand Thomas juge qu'un humain doit agir, voir leadcenter/escalade.js).
// Les prospects Google Sheets s'y branchent comme extension (prospects/commands.js), sans lien avec Thomas.
const TelegramBot = require('node-telegram-bot-api');
const logger = require('./logger');

// --- CONFIGURATION (modifiable à chaud depuis le dashboard) ---
let TOKEN = process.env.TELEGRAM_BOT_TOKEN;
let CHAT_ID = process.env.TELEGRAM_CHAT_ID;

function setCredentials(token, chatId) {
    TOKEN = String(token || process.env.TELEGRAM_BOT_TOKEN || '').trim();
    CHAT_ID = String(chatId || process.env.TELEGRAM_CHAT_ID || '').trim();
}

// Reconfigure le bot à chaud : coupe l'ancien polling et relance avec les nouveaux identifiants
async function reconfigure(token, chatId) {
    setCredentials(token, chatId);
    try {
        if (bot) {
            await bot.stopPolling({ cancel: true }).catch(() => { });
            bot = null;
        }
    } catch (e) { logger.warn(`[TELEGRAM] Arrêt ancien bot: ${e.message}`); }
    isConnected = false;
    await initTelegram();
    return isConnected;
}

// --- ETAT INTERNE ---
let bot = null;
let isConnected = false;
let botInfo = { username: 'Inconnu', firstName: 'Inconnu' };

let systemState = {
    aiStopped: false,
    isSleeping: false,
    sleepStart: 23,
    sleepEnd: 8,
    incidentNote: '',
    accountsMode: 'off',
    connectionStatus: 'INITIALIZING'
};

// --- INITIALISATION ---
async function initTelegram() {
    try {
        if (bot) return; // Déjà init
        if (!TOKEN) {
            logger.warn('📡 [TELEGRAM] Aucun token configuré : notifications désactivées.');
            return;
        }
        logger.info('📡 [TELEGRAM] Initialisation du bot...');
        bot = new TelegramBot(TOKEN, { polling: true });

        const me = await bot.getMe();
        botInfo = { username: me.username, firstName: me.first_name };
        logger.info(`📡 [TELEGRAM] Connecté en tant que @${me.username}`);

        bot.on('polling_error', (error) => {
            if (error.code !== 'EFATAL') logger.warn(`⚠️ [TELEGRAM] Polling Error: ${error.code || error.message}`);
            else logger.error(`🔥 [TELEGRAM] Fatal Polling Error: ${error.message}`);
        });

        setupCommands();
        isConnected = true;
        sendStartupAlert();
    } catch (e) {
        logger.error(`🔥 [TELEGRAM] Echec Initialisation: ${e.message}`);
        isConnected = false;
    }
}

function sendTestMessage() {
    safeSend(`🔔 <b>TEST</b>\n\nMessage de test envoyé depuis le dashboard Mini Lead Center.\nSi tu lis ça, tout fonctionne ✅`);
}

function updateSystemState(newState) {
    systemState = { ...systemState, ...newState };
}

function isAuthorized(msg) {
    return String(msg.chat.id) === String(CHAT_ID);
}

// --- CALLBACKS EXTERNES (liaison server.js) ---
let stopCallback = null;
let wakeCallback = null;
let sleepCallback = null;
let incidentCallback = null;
let rapportCallback = null;
let leadsCallback = null;
let leadStageCallback = null;

function setStopCallback(cb) { stopCallback = cb; }
function setWakeCallback(cb) { wakeCallback = cb; }
function setSleepCallback(cb) { sleepCallback = cb; }
function setIncidentCallback(cb) { incidentCallback = cb; }
function setRapportCallback(cb) { rapportCallback = cb; }
function setLeadsCallback(cb) { leadsCallback = cb; }
function setLeadStageCallback(cb) { leadStageCallback = cb; }

const KNOWN_COMMANDS = ['/help', '/ping', '/status', '/stop', '/start', '/rev', '/dormir', '/incident', '/incidentoff', '/rapport', '/entonnoir', '/valide', '/enligne'];

// --- EXTENSIONS (prospects, téléphonie…) : commandes et boutons ajoutés, réservés au même Chat ID autorisé ---
const extensions = [];
function setExtension(value) { if (value) extensions.push(value); }

const options = (view) => ({
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(view.keyboard ? { reply_markup: { inline_keyboard: view.keyboard } } : {})
});

function setupExtension(reply) {
    const show = (view) => bot.sendMessage(CHAT_ID, view.text, options(view));
    bot.onText(/^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i, async (msg, match) => {
        if (!isAuthorized(msg) || !extensions.length) return;
        const command = match[1].toLowerCase();
        const ext = extensions.find(e => e && Array.isArray(e.commands) && e.commands.includes(command));
        if (!ext) return;
        try {
            const view = await ext.onCommand(command, (match[2] || '').trim());
            if (view) await show(view);
        } catch (e) {
            logger.error(`⚠️ [TELEGRAM] /${command} : ${e.message}`);
            reply('⚠️ La commande a échoué. Réessayez.');
        }
    });

    bot.on('callback_query', async (query) => {
        const answer = (text) => bot.answerCallbackQuery(query.id, text ? { text } : {}).catch(() => { });
        if (!query.message || !isAuthorized(query.message)) return answer('Accès refusé');
        try {
            let view = null;
            for (const ext of extensions) {
                if (!ext || typeof ext.onCallback !== 'function') continue;
                view = await ext.onCallback(query.data);
                if (view) break;
            }
            if (!view) return answer();
            if (view.text && view.mode === 'send') await show(view);
            else if (view.text) {
                await bot.editMessageText(view.text, { chat_id: query.message.chat.id, message_id: query.message.message_id, ...options(view) })
                    .catch(e => { if (!/not modified/i.test(e.message)) throw e; });
            }
            await answer(view.toast);
        } catch (e) {
            logger.warn(`⚠️ [TELEGRAM] Bouton : ${e.message}`);
            await answer('Action impossible, réessayez.');
        }
    });
}

// Notification d'un nouveau prospect : ok seulement si Telegram a accepté le message
async function sendProspect(text, keyboard) {
    if (!isReady()) return { ok: false, error: 'Telegram non connecté' };
    try {
        await Promise.race([
            bot.sendMessage(CHAT_ID, text, options({ keyboard })),
            new Promise((_, reject) => setTimeout(() => reject(new Error('délai dépassé')), 15000).unref())
        ]);
        return { ok: true };
    } catch (e) {
        logger.warn(`⚠️ [TELEGRAM] Notification prospect non envoyée : ${e.message}`);
        return { ok: false, error: e.message, retryAfter: e.response?.body?.parameters?.retry_after };
    }
}
function isReady() { return !!(bot && isConnected && CHAT_ID); }

// --- COMMANDES ---
function setupCommands() {
    if (!bot) return;
    const reply = (text) => bot.sendMessage(CHAT_ID, text, { parse_mode: 'HTML' }).catch(e => logger.warn(`[TELEGRAM] ${e.message}`));

    bot.onText(/^\/help$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        reply(
            `🤖 <b>COMMANDES — THOMAS (Mini Lead Center)</b>\n\n` +
            `<b>CONTRÔLE</b>\n` +
            `/ping — Vérifier que Thomas est en ligne\n` +
            `/status — État complet du système\n` +
            `/stop — Couper Thomas (plus aucune réponse)\n` +
            `/start — Relancer Thomas\n` +
            `/dormir — Activer le mode sommeil\n` +
            `/rev — Désactiver le mode sommeil\n\n` +
            `<b>INCIDENT</b>\n` +
            `/incident &lt;texte&gt; — Annoncer un incident (Thomas le relaie si utile)\n` +
            `/incidentoff — Fin de l'incident\n\n` +
            `<b>LEADS</b>\n` +
            `/entonnoir — Leads des publicités suivis par Thomas\n` +
            `/valide &lt;numéro&gt; — Marquer une commande comme confirmée\n` +
            `/enligne &lt;numéro&gt; — Marquer un lead comme client gagné\n\n` +
            `<b>STATISTIQUES</b>\n` +
            `/rapport — Rapport du jour\n\n` +
            `<b>DASHBOARD</b>\n${process.env.PUBLIC_URL || 'http://localhost:3000'}/vuepro.html` + extensions.map(e => e && e.helpBlock ? e.helpBlock() : '').join('')
        );
    });

    bot.onText(/^\/ping$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        reply(`🏓 Pong ! Thomas est en ligne.`);
    });

    bot.onText(/^\/status$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        const s = systemState;
        reply(
            `📊 <b>ÉTAT DU SYSTÈME</b>\n` +
            `——————————————\n` +
            `🌐 WhatsApp : <b>${s.connectionStatus === 'CONNECTED' ? '✅ CONNECTÉ' : '❌ ' + (s.connectionStatus || 'INCONNU')}</b>\n` +
            `🤖 Thomas : <b>${s.aiStopped ? '🔴 COUPÉ' : '🟢 ACTIF'}</b>\n` +
            `💤 Sommeil : <b>${s.isSleeping ? `🟡 ACTIVÉ (${s.sleepStart}h → ${s.sleepEnd}h)` : '🟢 DÉSACTIVÉ (24h/24)'}</b>\n` +
            `📢 Incident : <b>${s.incidentNote ? esc(s.incidentNote, 120) : 'aucun'}</b>\n` +
            `🧪 Comptes Mini Lead Center : <b>${s.accountsMode === 'mock' ? 'données de test locales' : 'aucun accès'}</b>\n` +
            `——————————————\n` +
            `🕐 <i>${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}</i>` + extensions.map(e => e && e.statusBlock ? e.statusBlock() : '').join('')
        );
    });

    bot.onText(/^\/stop$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (stopCallback) stopCallback(true);
        reply(`🛑 <b>THOMAS EST COUPÉ</b>\nIl ne répondra plus à personne.\nFais /start pour le relancer.`);
    });

    bot.onText(/^\/start$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (stopCallback) stopCallback(false);
        reply(`✅ <b>THOMAS EST RELANCÉ</b>\nIl reprend les réponses.`);
    });

    bot.onText(/^\/rev$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (wakeCallback) wakeCallback();
        reply(`☀️ <b>MODE SOMMEIL DÉSACTIVÉ</b>\nThomas répond 24h/24.`);
    });

    bot.onText(/^\/dormir$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (sleepCallback) sleepCallback(true);
        reply(`💤 <b>MODE SOMMEIL ACTIVÉ</b>\nThomas ne répondra plus pendant la plage de sommeil.`);
    });

    bot.onText(/^\/incident(?:\s+([\s\S]+))?$/i, (msg, match) => {
        if (!isAuthorized(msg)) return;
        const note = (match && match[1] ? match[1] : '').trim();
        if (!note) {
            reply(`ℹ️ Usage : <code>/incident Les notifications de l'application sont retardées, l'équipe corrige.</code>`);
            return;
        }
        if (incidentCallback) incidentCallback(note);
        reply(`📢 <b>INCIDENT ANNONCÉ</b>\n<i>${esc(note, 300)}</i>\nThomas en informera les personnes concernées. /incidentoff pour terminer.`);
    });

    bot.onText(/^\/incidentoff$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (incidentCallback) incidentCallback('');
        reply(`✅ <b>INCIDENT TERMINÉ</b>\nThomas n'en parle plus.`);
    });

    bot.onText(/^\/rapport$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (rapportCallback) rapportCallback();
    });

    bot.onText(/^\/entonnoir$/i, (msg) => {
        if (!isAuthorized(msg)) return;
        if (!leadsCallback) return;
        const d = leadsCallback();
        const lines = Object.entries(d.byStage).filter(([, n]) => n > 0).map(([s, n]) => `• ${d.stageLabels[s] || s} : <b>${n}</b>`);
        reply(
            `🧰 <b>LEADS DES PUBLICITÉS (${d.total})</b>\n——————————————\n` +
            (lines.length ? lines.join('\n') : 'Aucun pour le moment.') +
            (d.recent.length ? `\n\n<b>Derniers mouvements</b>\n${d.recent.join('\n')}` : '')
        );
    });

    const stageCommand = (stage, label) => (msg, match) => {
        if (!isAuthorized(msg)) return;
        const phone = (match && match[1] ? match[1] : '').trim();
        if (!phone) { reply(`ℹ️ Usage : <code>${label} 0612345678</code>`); return; }
        const lead = leadStageCallback ? leadStageCallback(phone, stage) : null;
        if (!lead) { reply(`❓ Aucun lead trouvé pour <code>${esc(phone, 30)}</code>.`); return; }
        reply(`✅ ${esc(lead.prenom || lead.phone || 'Lead', 60)} → <b>${stage === 'dossier_valide' ? 'Commande confirmée' : 'Client gagné'}</b>`);
    };
    bot.onText(/^\/valide(?:\s+(.+))?$/i, stageCommand('dossier_valide', '/valide'));
    bot.onText(/^\/enligne(?:\s+(.+))?$/i, stageCommand('en_ligne', '/enligne'));

    bot.on('message', (msg) => {
        if (!isAuthorized(msg)) return;
        if (!msg.text || !msg.text.startsWith('/')) return;
        const cmd = msg.text.split(/\s+/)[0].toLowerCase();
        const extra = extensions.some(e => e && Array.isArray(e.commands) && e.commands.includes(cmd.slice(1).split('@')[0]));
        if (!KNOWN_COMMANDS.includes(cmd) && !extra) {
            reply(`❓ Commande inconnue : <code>${esc(msg.text, 50)}</code>\nFais /help pour voir les commandes.`);
        }
    });

    setupExtension(reply);

    logger.info('📡 [TELEGRAM] Commandes enregistrées ✅');
}

// --- ENVOI SÉCURISÉ (HTML) ---
async function safeSend(message) {
    if (!bot || !isConnected) {
        logger.debug('📡 [TELEGRAM] safeSend ignoré — bot non connecté');
        return;
    }
    try {
        await bot.sendMessage(CHAT_ID, message, { parse_mode: 'HTML' });
    } catch (e) {
        logger.error(`⚠️ [TELEGRAM] Echec envoi: ${e.message}`);
        try {
            await bot.sendMessage(CHAT_ID, message.replace(/<[^>]+>/g, ''));
        } catch (e2) {
            logger.error(`⚠️ [TELEGRAM] Retry plain text aussi échoué: ${e2.message}`);
        }
    }
}

// Ticket support : renvoie true seulement si Telegram a bien accepté le message
async function sendSupportTicket(message) {
    if (!bot || !isConnected || !CHAT_ID) return false;
    const send = (text, options) => Promise.race([
        bot.sendMessage(CHAT_ID, text, options),
        new Promise((_, reject) => setTimeout(() => reject(new Error('délai dépassé')), 15000))
    ]);
    try {
        await send(message, { parse_mode: 'HTML', disable_web_page_preview: true });
        return true;
    } catch (e) {
        logger.error(`⚠️ [TELEGRAM] Ticket non envoyé : ${e.message}`);
        if (!/parse entities/i.test(e.message)) return false;
        try { await send(message.replace(/<[^>]+>/g, ''), {}); return true; } catch (e2) { return false; }
    }
}

function esc(text, maxLen) {
    let s = String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (maxLen && s.length > maxLen) s = s.substring(0, maxLen) + '...';
    return s;
}

// --- NOTIFICATIONS SYSTÈME ---
function sendStartupAlert() {
    safeSend(
        `🚀 <b>THOMAS EST DÉMARRÉ</b>\n\n` +
        `Le serveur Mini Lead Center est en ligne.\n` +
        `🕐 ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}\n\n` +
        `Fais /status pour voir l'état complet.`
    );
}

async function sendConnectionAlert(status, detail) {
    if (status === 'DISCONNECTED') {
        await safeSend(`🚨 <b>WHATSAPP DÉCONNECTÉ</b>\n\nThomas ne répond plus.\nReconnexion automatique en cours.`);
    } else if (status === 'LOGGED_OUT') {
        await safeSend(`🔓 <b>WHATSAPP : SESSION FERMÉE</b>\n\nL'appareil a été retiré depuis le téléphone. Thomas ne répond plus.\nScannez le nouveau QR code dans VuePro.`);
    } else if (status === 'BLOCKED') {
        const why = detail === 440 ? 'la session est ouverte ailleurs (un second serveur ?)' : 'WhatsApp refuse la connexion (compte restreint ou session invalide)';
        await safeSend(`⛔ <b>WHATSAPP BLOQUÉ</b>\n\nThomas ne répond plus : ${why}.\nVérifiez le téléphone du numéro Mini Lead Center.`);
    } else if (status === 'API_ERROR') {
        await safeSend(`⛔ <b>WHATSAPP (API META)</b>\n\nThomas ne peut plus répondre.\n<code>${esc(detail, 300)}</code>\n\nVérifiez VuePro → Centre de contrôle → Connexion WhatsApp.`);
    } else if (status === 'CONNECTED') {
        await safeSend(`✅ <b>WHATSAPP RECONNECTÉ</b>\nThomas est de nouveau en ligne.`);
    } else if (status === 'SERVER_STOP') {
        await safeSend(`🛑 <b>SERVEUR ARRÊTÉ</b>\nArrêt manuel ou redémarrage en cours.`);
    } else if (status === 'SERVER_CRASH') {
        await safeSend(`🔥 <b>SERVEUR CRASHÉ</b>\n\nErreur : <code>${esc(detail || 'Inconnue', 300)}</code>\n\n👉 Redémarre le serveur.`);
    } else if (status === 'SERVER_ERROR') {
        await safeSend(`⚠️ <b>ERREUR SERVEUR (non fatale)</b>\n\n<code>${esc(detail, 300)}</code>`);
    }
}

// Rapport journalier (23h, ou /rapport)
function sendDailyReport(stats) {
    const s = stats || {};
    const u = s.leadcenter || {};
    const labels = s.stageLabels || {};
    const stages = Object.entries((u.leads && u.leads.byStage) || {}).filter(([, n]) => n > 0)
        .map(([k, n]) => `${labels[k] || k} ${n}`).join(' · ') || '—';
    const zones = (u.requests && u.requests.byZone) || {};
    const cities = ((u.waitlist && u.waitlist.topCities) || []).slice(0, 3).map(c => `${esc(c.ville, 30)} (${c.total})`).join(', ') || '—';
    const objections = ((u.leads && u.leads.topObjections) || []).slice(0, 3).map(o => `« ${esc(o.label, 60)} »`).join(', ') || '—';

    safeSend(
        `📊 <b>RÉCAP DU ${esc(s.date || '', 20)}</b>\n` +
        `——————————————\n` +
        `👥 Nouveaux contacts : <b>${s.newContacts || 0}</b> · actifs aujourd'hui : <b>${s.activeContacts || 0}</b>\n` +
        `🧰 Nouveaux leads : <b>${(u.leads && u.leads.today) || 0}</b>\n` +
        `   Entonnoir : ${stages}\n` +
        `🏠 Prospects orientés aujourd'hui : <b>${(u.requests && u.requests.today) || 0}</b> (total : zone couverte ${zones.ouverte || 0}, à vérifier ${zones.proche_a_verifier || 0}, hors zone ${zones.hors_zone || 0})\n` +
        `🛠️ Problèmes signalés aujourd'hui : <b>${(u.cases && u.cases.today) || 0}</b> · ouverts : <b>${(u.cases && u.cases.open) || 0}</b>${u.cases && u.cases.safetyToday ? ` · 🆘 sécurité : <b>${u.cases.safetyToday}</b>` : ''}\n` +
        `🗺️ Villes demandées hors zone : ${cities}\n` +
        `🗣️ Objections fréquentes : ${objections}\n` +
        `✋ Conversations en mode manuel : <b>${s.manualInterventions || 0}</b>\n` +
        `——————————————\n` +
        `Détails dans le dashboard.`
    );
}

function sendSleepAlert(isGoingToSleep, start, end) {
    if (isGoingToSleep) {
        safeSend(`💤 <b>MODE SOMMEIL</b>\n\nIl est ${start}h : Thomas se met en veille jusqu'à ${end}h (déconnexion WhatsApp).`);
    } else {
        safeSend(`🌅 <b>RÉVEIL</b>\n\nThomas se reconnecte à WhatsApp.`);
    }
}

function sendSettingsAlert(settingName, value) {
    let message;
    switch (settingName) {
        case 'aiStopped':
            message = value ? "🛑 <b>THOMAS COUPÉ</b> (via dashboard)" : "✅ <b>THOMAS RELANCÉ</b> (via dashboard)";
            break;
        case 'isSleeping':
            message = value ? "💤 <b>MODE SOMMEIL ACTIVÉ</b> (via dashboard)" : "☀️ <b>MODE SOMMEIL DÉSACTIVÉ</b> (via dashboard)";
            break;
        case 'incident':
            message = value ? `📢 <b>INCIDENT ANNONCÉ</b> (via dashboard)\n<i>${esc(value, 300)}</i>` : "✅ <b>INCIDENT TERMINÉ</b> (via dashboard)";
            break;
        default:
            message = `⚙️ <b>PARAMÈTRE MODIFIÉ</b>\n${esc(settingName, 40)} : ${esc(value, 80)}`;
    }
    safeSend(message);
}

function sendCostAlert(threshold, exactCost) {
    safeSend(
        `💸 <b>ALERTE BUDGET OPENAI</b>\n\n` +
        `Le coût estimé vient de franchir <b>${threshold} $</b>.\n` +
        `💶 Coût estimé actuel : <b>${exactCost.toFixed(3)} $</b>\n\n` +
        `<i>Alerte automatique tous les 5 $. Détails dans le dashboard.</i>`
    );
}

module.exports = {
    initTelegram,
    setCredentials,
    reconfigure,
    setStopCallback,
    setWakeCallback,
    setSleepCallback,
    setIncidentCallback,
    setRapportCallback,
    setLeadsCallback,
    setLeadStageCallback,
    sendStartupAlert,
    sendConnectionAlert,
    sendDailyReport,
    sendTestMessage,
    sendSupportTicket,
    sendSleepAlert,
    sendSettingsAlert,
    sendCostAlert,
    updateSystemState,
    setExtension,
    sendProspect,
    isReady,
    getStatus: () => ({ isConnected, chatId: CHAT_ID, botInfo })
};
