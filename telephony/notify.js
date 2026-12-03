'use strict';
// Notifications et commandes Telegram de la téléphonie.
// Réutilise le bot existant (aucun nouveau bot) : messages via telegram.sendProspect,
// commandes via le mécanisme d'extension (même Chat ID autorisé que le reste).
// Anti-spam : même type + même numéro = 1 notification / 10 min max.
const esc = (s, max = 300) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, max);
const COOLDOWN_MS = 10 * 60000;

const RESULT_LABELS = {
    interesse: '✅ Intéressé', non_interesse: '❌ Non intéressé', a_rappeler: '🔁 À rappeler',
    inscription_en_cours: '📝 Commande en cours', inscription_finalisee: '🎉 Commande finalisée',
    information_donnee: 'ℹ️ Information donnée', intervention_manuelle: '🙋 Intervention humaine demandée',
    sans_interet: 'Sans intérêt', autre: 'Autre'
};

function createNotify({ telegram, store, getEngine = () => null, getCampaigns = () => null, costs, logger = console }) {
    const lastSent = new Map();
    const send = (text, keyboard) => telegram.sendProspect(text, keyboard).catch(() => { });

    function throttled(type, phone) {
        const key = `${type}:${phone || ''}`;
        const last = lastSent.get(key) || 0;
        if (Date.now() - last < COOLDOWN_MS) return true;
        lastSent.set(key, Date.now());
        return false;
    }

    const MESSAGES = {
        sms_inbound: (d) => `📩 <b>SMS REÇU</b>\n${d.name ? `${esc(d.name)} ` : ''}(${esc(d.phone)})${d.stop ? '\nA répondu STOP : ajouté à « ne plus contacter ».' : ''}\nÀ lire dans VuePro → SMS reçus.`,
        voicemail: (d) => `📼 <b>MESSAGE VOCAL</b>\n${d.name ? `${esc(d.name)} ` : ''}(${esc(d.phone)})\n⏱ ${Math.round(d.durationSec || 0)} s\nÀ écouter dans VuePro → Messagerie vocale.`,
        voicemail_failed: (d) => `⚠️ <b>MESSAGE VOCAL NON RÉCUPÉRÉ</b>\n(${esc(d.phone)})\nÀ récupérer dans VuePro → Messagerie vocale.`,
        email_confirmed: (d) => `📧 <b>À CONTACTER PAR E-MAIL</b>${d.test ? ' (test navigateur)' : ''}\n<code>${esc(d.email)}</code>\nAdresse épelée et confirmée par la personne.\n${esc(d.name || '')} (${esc(d.phone)})${d.objective ? `\n🎯 ${esc(d.objective, 200)}` : ''}`,
        email_failed: (d) => `⚠️ <b>E-MAIL NON CONFIRMÉ : à rappeler</b>${d.test ? ' (test navigateur)' : ''}\n${esc(d.name || '')} (${esc(d.phone)})\n${d.email ? `Proposition NON confirmée : <code>${esc(d.email)}</code>` : 'Aucune adresse obtenue.'}`,
        inbound_call: (d) => `📞 <b>APPEL ENTRANT TERMINÉ</b>\n${esc(d.name)} (${esc(d.phone)})\n⏱ ${Math.round((d.durationSec || 0) / 60)} min${d.email ? `\n📧 ${esc(d.email)}` : ''}${d.summary ? `\n📝 ${esc(d.summary)}` : ''}`,
        outbound_done: (d) => `📤 <b>APPEL SORTANT TERMINÉ</b>\n${esc(d.name)} (${esc(d.phone)})\n⏱ ${Math.round((d.durationSec || 0) / 60)} min${d.result ? ` · ${RESULT_LABELS[d.result] || esc(d.result)}` : ''}${d.email ? `\n📧 ${esc(d.email)}` : ''}${d.summary ? `\n📝 ${esc(d.summary)}` : ''}`,
        missed: (d) => `📵 <b>APPEL MANQUÉ</b>\n${esc(d.name || '')} (${esc(d.phone)})`,
        interested: (d) => `⭐ <b>PROSPECT INTÉRESSÉ</b>\n${esc(d.name)} (${esc(d.phone)})${d.summary ? `\n📝 ${esc(d.summary)}` : ''}${d.nextAction ? `\n👉 ${esc(d.nextAction)}` : ''}`,
        manual_needed: (d) => `🙋 <b>INTERVENTION REQUISE</b>\n${esc(d.name)} (${esc(d.phone)})${d.summary ? `\n📝 ${esc(d.summary)}` : ''}`,
        callback_requested: (d) => `🔁 <b>RAPPEL DEMANDÉ</b>\n${esc(d.name)} (${esc(d.phone)})${d.nextAction ? `\n👉 ${esc(d.nextAction)}` : ''}`,
        campaign_started: (d) => `🚀 <b>CAMPAGNE DÉMARRÉE</b>\n« ${esc(d.name)} »\n${d.stats ? `${d.stats.total} contacts · budget suivi dans VuePro` : ''}`,
        campaign_paused: (d) => `⏸ <b>CAMPAGNE EN PAUSE</b>\n« ${esc(d.name)} »${d.reason ? `\nMotif : ${esc(d.reason)}` : ''}`,
        campaign_done: (d) => `🏁 <b>CAMPAGNE TERMINÉE</b>\n« ${esc(d.name)} »${d.reason ? ` (${esc(d.reason)})` : ''}${d.stats ? `\n📊 ${d.stats.appeles} appelés · ${d.stats.interesses} intéressés · ${d.stats.coutTotal} €` : ''}`,
        error: (d) => `⚠️ <b>ERREUR TÉLÉPHONIE</b>\n${esc(d.error)}${d.phone ? `\n(${esc(d.phone)})` : ''}`,
        provider_down: (d) => `🔌 <b>FOURNISSEUR INDISPONIBLE</b>\n${esc(d.error)}`,
        budget_warning: (d) => `💰 <b>BUDGET BIENTÔT ATTEINT</b>\nCampagne « ${esc(d.name)} » : ${(d.spend || 0).toFixed(2)} / ${d.budget} €`,
        budget_exceeded: (d) => `🛑 <b>BUDGET DÉPASSÉ</b>\n${(d.reasons || []).map(esc).join('\n')}\nLes appels sortants sont suspendus.`
    };

    function notify(type, data = {}) {
        if (!MESSAGES[type]) return;
        if (['inbound_call', 'outbound_done', 'interested', 'callback_requested', 'missed', 'sms_inbound'].includes(type) && throttled(type, data.phone)) return;
        send(MESSAGES[type](data));
    }

    // Envoi immédiat dont on veut savoir s'il a réussi (adresse e-mail prise pendant l'appel)
    const notifyNow = async (type, data = {}) => (MESSAGES[type] ? (await send(MESSAGES[type](data))) || { ok: false } : { ok: false });

    // ---------- Commandes ----------
    const pending = new Map(); // token de confirmation -> action

    async function callOne(number) {
        const { normalizePhone } = require('./util');
        const phone = normalizePhone(number);
        if (!phone) return `⚠️ Numéro invalide : <code>${esc(number)}</code>`;
        const r = await getEngine().makeOutboundCall({ phone, objective: 'Appel individuel demandé par Telegram', source: 'telegram' });
        return r.error ? `⚠️ ${esc(r.error)}` : `📞 Appel lancé vers <code>${esc(phone)}</code>.`;
    }

    function findCampaign(arg) {
        const all = store.listCampaigns();
        return all.find(c => c.id === arg) || all.find(c => c.name.toLowerCase().includes(String(arg || '').toLowerCase()));
    }

    const extension = {
        commands: ['teletat', 'telstats', 'telcouts', 'telappels', 'telcampagnes', 'telpause', 'telstop', 'telappel', 'telon', 'teloff'],

        helpBlock() {
            return `\n\n<b>TÉLÉPHONIE IA</b>\n/teletat — État du système téléphonique\n/telstats — Appels et campagnes\n/telcouts — Coûts (jour / semaine / mois)\n/telappels — Derniers appels\n/telcampagnes — Campagnes actives\n/telpause &lt;campagne&gt; — Mettre en pause\n/telstop &lt;campagne&gt; — Arrêter définitivement\n/telappel &lt;numéro&gt; — Lancer un appel (avec confirmation)\n/telon — Activer la téléphonie\n/teloff — Désactiver la téléphonie`;
        },

        async onCommand(command, arg) {
            const c = store.getConfig();
            switch (command) {
                case 'teletat': {
                    const st = getEngine().getState();
                    const prov = c.provider.active ? `${c.provider.active} (${c.provider[c.provider.active]?.phoneNumber || 'sans numéro'})` : 'non configuré';
                    return { text: `📞 <b>TÉLÉPHONIE IA</b>\nMoteur : ${st.enabled ? '✅ activé' : '⛔ désactivé'}${st.emergencyStop ? ' · 🛑 ARRÊT D\'URGENCE' : ''}\nEntrants : ${st.inboundEnabled ? '✅' : '⛔'} · Sortants : ${st.outboundEnabled ? '✅' : '⛔'}\nFournisseur : ${esc(prov)}\nAppels en cours : ${st.activeSessions.length}` };
                }
                case 'telstats': {
                    const calls = store.listCalls({ limit: 500 });
                    const today = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
                    const todayCalls = calls.filter(x => new Date(x.startedAt).toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' }) === today);
                    const actives = store.listCampaigns().filter(x => x.status === 'active');
                    return { text: `📊 <b>STATISTIQUES TÉLÉPHONIE</b>\nAujourd'hui : ${todayCalls.length} appel(s) (${todayCalls.filter(x => x.direction === 'entrant').length} entrants)\nTotal : ${calls.length} appels enregistrés\nCampagnes actives : ${actives.length}` };
                }
                case 'telcouts': {
                    const s = costs.summarize(store.costEntries());
                    return { text: `💸 <b>COÛTS TÉLÉPHONIE</b> (estimations)\nAujourd'hui : ${s.today.toFixed(2)} €\nCette semaine : ${s.week.toFixed(2)} €\nCe mois : ${s.month.toFixed(2)} €\nTotal : ${s.total.toFixed(2)} €` };
                }
                case 'telappels': {
                    const calls = store.listCalls({ limit: 5 });
                    if (!calls.length) return { text: '📞 Aucun appel enregistré.' };
                    const lines = calls.map(x => `${x.direction === 'entrant' ? '📥' : '📤'} ${esc(x.name || x.phone)} — ${x.status} (${Math.round((x.durationSec || 0) / 60)} min)${x.summary ? `\n   📝 ${esc(x.summary, 120)}` : ''}`);
                    return { text: `📞 <b>DERNIERS APPELS</b>\n\n${lines.join('\n\n')}` };
                }
                case 'telcampagnes': {
                    const actives = store.listCampaigns().filter(x => ['active', 'pause', 'programmee'].includes(x.status));
                    if (!actives.length) return { text: '📋 Aucune campagne en cours.' };
                    const lines = actives.map(x => {
                        const s = getCampaigns().stats(x.id);
                        return `• <b>${esc(x.name)}</b> (${x.status}) — ${s ? `${s.progression}% · ${s.interesses} intéressés` : ''}`;
                    });
                    return { text: `📋 <b>CAMPAGNES</b>\n\n${lines.join('\n')}` };
                }
                case 'telpause': case 'telstop': {
                    const camp = findCampaign(arg);
                    if (!camp) return { text: '⚠️ Campagne introuvable. Nom ou identifiant attendu (/telcampagnes pour la liste).' };
                    const token = `t${Date.now().toString(36)}`;
                    pending.set(token, { action: command, campaignId: camp.id });
                    return {
                        text: `${command === 'telpause' ? '⏸ Mettre en pause' : '🛑 Arrêter DÉFINITIVEMENT'} la campagne « ${esc(camp.name)} » ?`,
                        keyboard: [[{ text: '✅ Confirmer', callback_data: `tl|ok|${token}` }, { text: '❌ Annuler', callback_data: `tl|no|${token}` }]]
                    };
                }
                case 'telappel': {
                    if (!arg) return { text: '⚠️ Usage : /telappel &lt;numéro&gt;' };
                    const token = `t${Date.now().toString(36)}`;
                    pending.set(token, { action: 'telappel', number: arg });
                    return {
                        text: `📞 Lancer un appel de Thomas vers <code>${esc(arg)}</code> ?`,
                        keyboard: [[{ text: '✅ Appeler', callback_data: `tl|ok|${token}` }, { text: '❌ Annuler', callback_data: `tl|no|${token}` }]]
                    };
                }
                case 'telon': {
                    store.saveConfig({ engine: { enabled: true, emergencyStop: false } });
                    return { text: '✅ Téléphonie activée (arrêt d\'urgence levé).' };
                }
                case 'teloff': {
                    store.saveConfig({ engine: { enabled: false } });
                    return { text: '⛔ Téléphonie désactivée. Les campagnes sont suspendues.' };
                }
            }
            return null;
        },

        async onCallback(data) {
            const [kind, decision, token] = String(data || '').split('|');
            if (kind !== 'tl') return null;
            const action = pending.get(token);
            pending.delete(token);
            if (decision === 'no' || !action) return { text: '❌ Annulé.', mode: 'edit', toast: 'Annulé' };
            if (action.action === 'telpause') { getCampaigns().pause(action.campaignId); return { text: '⏸ Campagne mise en pause.', mode: 'edit', toast: 'En pause' }; }
            if (action.action === 'telstop') { getCampaigns().stopCampaign(action.campaignId); return { text: '🛑 Campagne arrêtée définitivement.', mode: 'edit', toast: 'Arrêtée' }; }
            if (action.action === 'telappel') { const msg = await callOne(action.number); return { text: msg, mode: 'edit', toast: 'Appel…' }; }
            return null;
        }
    };

    return { notify, notifyNow, extension, send };
}

module.exports = { createNotify };
