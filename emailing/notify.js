'use strict';
// =====================================================================
// Mini Lead Center Thomas — Emailing : notifications et commandes Telegram.
// Réutilise le bot existant (aucun nouveau bot) via telegram.sendProspect
// et le mécanisme d'extension. Callbacks préfixés « ml| » (téléphonie = tl|).
// Anti-spam : même type + même adresse = 1 notification / 10 min max.
// =====================================================================

const esc = (s, max = 300) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, max);
const COOLDOWN_MS = 10 * 60000;

function createEmailNotify({ telegram, store, getEngine = () => null, getCampaigns = () => null, logger = console }) {
    const lastSent = new Map();
    const send = (text, keyboard) => telegram.sendProspect(text, keyboard).catch(() => { });

    function throttled(type, key) {
        const k = `${type}:${key || ''}`;
        const last = lastSent.get(k) || 0;
        if (Date.now() - last < COOLDOWN_MS) return true;
        lastSent.set(k, Date.now());
        return false;
    }

    // Les messages sont construits par l'appelant (engine / campagnes) ;
    // ici on ajoute le clavier d'action quand une validation est en jeu.
    function notify(type, text, extra = {}) {
        if (!text) return;
        if (['new_important', 'reply_received'].includes(type) && throttled(type, extra.key || text.slice(0, 40))) return;
        let keyboard;
        if (type === 'validation_needed' && extra.pendingId) {
            keyboard = [[
                { text: '✅ Envoyer', callback_data: `ml|send|${extra.pendingId}` },
                { text: '❌ Rejeter', callback_data: `ml|reject|${extra.pendingId}` }
            ]];
        }
        send(String(text).slice(0, 3800), keyboard);
    }

    // ---------- Commandes ----------
    const pending = new Map(); // token -> action sensible à confirmer

    function findCampaign(arg) {
        const all = store.listCampaigns();
        return all.find((c) => c.id === arg) ||
            all.find((c) => c.name.toLowerCase().includes(String(arg || '').toLowerCase()));
    }

    const extension = {
        commands: ['mailcheck', 'mailstats', 'mailcouts', 'mailattente', 'mailpause', 'mailstop', 'mailon', 'mailoff'],

        helpBlock() {
            return `\n\n<b>E-MAILING IA</b>\n/mailcheck — Vérifier les boîtes maintenant\n/mailstats — Activité e-mail (jour / total)\n/mailcouts — Coûts (jour / mois)\n/mailattente — Réponses en attente de validation\n/mailpause &lt;campagne&gt; — Mettre en pause\n/mailstop &lt;campagne&gt; — Arrêter définitivement\n/mailon — Activer l'e-mailing\n/mailoff — Désactiver l'e-mailing`;
        },

        async onCommand(command, arg) {
            const engine = getEngine();
            switch (command) {
                case 'mailcheck': {
                    const accounts = store.getConfig().accounts || [];
                    if (!accounts.length) return { text: '📭 Aucun compte e-mail configuré.' };
                    const lines = [];
                    for (const a of accounts) {
                        const r = await engine.checkAccountNow(a.id);
                        lines.push(`${r.ok ? '✅' : '❌'} ${esc(a.email)} : ${r.ok ? `${r.found} message(s) neuf(s)` : esc(r.error, 120)}`);
                    }
                    return { text: `🔄 <b>VÉRIFICATION DES BOÎTES</b>\n\n${lines.join('\n')}` };
                }
                case 'mailstats': {
                    const st = engine.getState();
                    const convs = store.listConversations({ limit: 1000 });
                    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
                    const today = convs.filter((c) => c.updatedAt >= dayStart.getTime());
                    const waiting = store.listPendingReplies('en_attente').length;
                    return {
                        text: `📊 <b>STATISTIQUES E-MAILING</b>\nMoteur : ${st.running ? '✅ actif' : '⛔ arrêté'} · Mode : ${st.mode}${st.emergencyStop ? ' · 🛑 ARRÊT D\'URGENCE' : ''}\nEnvois : ${st.sendsLastHour}/h · ${st.sendsToday}/jour\nConversations aujourd'hui : ${today.length} (total ${convs.length})\nEn attente de validation : ${waiting}`
                    };
                }
                case 'mailcouts': {
                    const b = engine.budgetState();
                    const total = store.costEntries().reduce((s, e) => s + (e.amount || 0), 0);
                    return {
                        text: `💸 <b>COÛTS E-MAILING</b> (estimations)\nAujourd'hui : ${b.day.toFixed(3)} €${b.dayLimit ? ` / ${b.dayLimit} €` : ''}\nCe mois : ${b.month.toFixed(2)} €${b.monthLimit ? ` / ${b.monthLimit} €` : ''}\nTotal : ${total.toFixed(2)} €`
                    };
                }
                case 'mailattente': {
                    const list = store.listPendingReplies('en_attente').slice(0, 8);
                    if (!list.length) return { text: '✅ Aucune réponse en attente de validation.' };
                    const lines = list.map((p) => `• <b>${esc(p.to)}</b> — ${esc(p.subject, 80)}\n   /mailattente puis valider dans VuePro, ou :`);
                    const keyboard = list.slice(0, 4).map((p) => [
                        { text: `✅ ${p.to.slice(0, 20)}`, callback_data: `ml|send|${p.id}` },
                        { text: '❌', callback_data: `ml|reject|${p.id}` }
                    ]);
                    return { text: `⏳ <b>EN ATTENTE DE VALIDATION</b>\n\n${lines.join('\n')}`, keyboard };
                }
                case 'mailpause': case 'mailstop': {
                    const camp = findCampaign(arg);
                    if (!camp) return { text: '⚠️ Campagne introuvable. Nom ou identifiant attendu.' };
                    const token = `m${Date.now().toString(36)}`;
                    pending.set(token, { action: command, campaignId: camp.id });
                    return {
                        text: `${command === 'mailpause' ? '⏸ Mettre en pause' : '🛑 Arrêter DÉFINITIVEMENT'} la campagne e-mail « ${esc(camp.name)} » ?`,
                        keyboard: [[{ text: '✅ Confirmer', callback_data: `ml|ok|${token}` }, { text: '❌ Annuler', callback_data: `ml|no|${token}` }]]
                    };
                }
                case 'mailon': {
                    store.saveConfig({ engine: { enabled: true, emergencyStop: false } });
                    getEngine().restart();
                    return { text: '✅ E-mailing activé (arrêt d\'urgence levé).' };
                }
                case 'mailoff': {
                    store.saveConfig({ engine: { enabled: false } });
                    getEngine().stop();
                    return { text: '⛔ E-mailing désactivé. Surveillance et envois suspendus.' };
                }
            }
            return null;
        },

        async onCallback(data) {
            const [kind, action, token] = String(data || '').split('|');
            if (kind !== 'ml') return null;
            const engine = getEngine();

            if (action === 'send' || action === 'reject') {
                const p = store.getPendingReply(token);
                if (!p) return { text: '⚠️ Réponse introuvable (déjà traitée ?).', mode: 'edit', toast: 'Introuvable' };
                if (action === 'reject') {
                    engine.rejectPendingReply(token);
                    return { text: `❌ Réponse à ${esc(p.to)} rejetée.`, mode: 'edit', toast: 'Rejetée' };
                }
                const res = await engine.sendPendingReply(token);
                return res.ok
                    ? { text: `✅ E-mail envoyé à ${esc(p.to)}.`, mode: 'edit', toast: 'Envoyé' }
                    : { text: `❌ Envoi échoué vers ${esc(p.to)} : ${esc(res.error, 150)}`, mode: 'edit', toast: 'Échec' };
            }

            const act = pending.get(token);
            pending.delete(token);
            if (action === 'no' || !act) return { text: '❌ Annulé.', mode: 'edit', toast: 'Annulé' };
            if (act.action === 'mailpause') { getCampaigns().pause(act.campaignId); return { text: '⏸ Campagne mise en pause.', mode: 'edit', toast: 'En pause' }; }
            if (act.action === 'mailstop') { getCampaigns().stop(act.campaignId); return { text: '🛑 Campagne arrêtée définitivement.', mode: 'edit', toast: 'Arrêtée' }; }
            return null;
        }
    };

    return { notify, extension, send };
}

module.exports = { createEmailNotify };
