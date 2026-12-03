// Messages et commandes Telegram des prospects : textes, boutons et navigation.
// Ce module ne parle qu'à l'équipe sur Telegram ; il n'envoie jamais rien à un prospect.
const { STATUSES, PROFILES, slug } = require('./normalize');
const { FILTERS } = require('./store');

const PAGE = 8;
const STATUS_KEYS = Object.keys(STATUSES);
const STATUS_ICONS = { a_contacter: '🆕', contacte: '📞', interesse: '⭐', a_relancer: '⏰', converti: '✅', non_interesse: '🚫' };
const LIST_COMMANDS = {
    leads: 'all', aujourdhui: 'today', hier: 'yesterday', semaine: 'week', mois: 'month', nouveaux: 'new', clients: 'clients',
    pros: 'providers', prestataires: 'providers', contactes: 'contacted', interesses: 'interested', arelancer: 'followup', convertis: 'converted', noninteresses: 'lost'
};
const COMMANDS = ['menu', 'stats', 'dernier', 'lead', 'recherche', 'villes', 'campagnes', 'sync', ...Object.keys(LIST_COMMANDS)];

const esc = (v, max = 300) => {
    const s = String(v ?? '');
    return (s.length > max ? `${s.slice(0, max)}…` : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
};
const paris = (ts, options) => new Date(ts).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', ...options });
const day = (ts) => paris(ts, { day: '2-digit', month: '2-digit', year: 'numeric' });
const moment = (ts) => {
    const time = paris(ts, { hour: '2-digit', minute: '2-digit' });
    return time === '00:00' ? day(ts) : `${day(ts)} à ${time}`;
};
const ago = (ts, now = Date.now()) => {
    const min = Math.floor((now - ts) / 60000);
    if (min < 1) return "à l'instant";
    if (min < 60) return `il y a ${min} min`;
    return min < 1440 ? `il y a ${Math.floor(min / 60)} h` : `il y a ${Math.floor(min / 1440)} j`;
};
const label = (p) => p.name || p.phone || p.email || p.id;
const button = (text, data) => ({ text, callback_data: data });

// Les informations présentes seulement : rien d'inventé, aucun champ vide
function infoLines(p) {
    return [
        ['Nom', p.name], ['Profil', p.profile !== 'inconnu' ? PROFILES[p.profile] : ''], ['Métier', p.job], ['Ville', p.city],
        ['Téléphone', p.phone], ['E-mail', p.email], ['Source', p.source], ['Campagne', p.campaign], ['Formulaire', p.form]
    ].filter(([, v]) => v).map(([k, v]) => `${k} : ${esc(v)}`);
}
// Réponses libres du formulaire utiles pour le premier contact (pas les colonnes techniques)
const answers = (p) => Object.entries(p.extra || {})
    .filter(([h]) => h.includes('?') || /message|besoin|commentaire|description|disponib|experience|precision/.test(slug(h)))
    .slice(0, 4).map(([h, v]) => `${esc(h.replace(/_/g, ' '), 80)} : ${esc(v, 200)}`);

function formatNotification(p) {
    const lines = [`Identifiant : <b>${p.id}</b>`, ...infoLines(p), ...answers(p)];
    if (p.receivedAt) lines.push(`Date : ${moment(p.receivedAt)}`);
    lines.push(`Statut : ${STATUSES[p.status]}`);
    return {
        text: `🟢 <b>NOUVEAU PROSPECT Mini Lead Center</b>\n\n${lines.join('\n')}`,
        keyboard: [[button('📄 Fiche', `pn|${p.num}`), button('🔄 Statut', `pm|${p.num}`)]]
    };
}
function formatDigest(batch) {
    return {
        text: `🟢 <b>${batch.length} NOUVEAUX PROSPECTS Mini Lead Center</b>\n\nArrivés en une seule fois (${batch[0].id} à ${batch[batch.length - 1].id}).`,
        keyboard: [[button('📋 Voir les prospects à contacter', 'pl|new|0')]]
    };
}

function createProspectCommands(service, { now = Date.now } = {}) {
    const searches = new Map(); // recherches récentes, pour naviguer dans leurs résultats
    let searchSeq = 0;

    function listOf(filter) {
        if (/^s\d+$/.test(filter)) {
            const q = searches.get(filter);
            return q === undefined ? null : { title: `Recherche « ${q} »`, items: service.filter('all', q) };
        }
        return FILTERS[filter] ? { title: FILTERS[filter], items: service.filter(filter) } : null;
    }

    function listView(filter, page = 0) {
        const l = listOf(filter);
        if (!l) return { text: 'Cette recherche a expiré. Relancez /recherche.' };
        if (!l.items.length) return { text: `📋 <b>${esc(l.title)}</b>\n\nAucun prospect.` };
        const pages = Math.ceil(l.items.length / PAGE);
        const n = Math.min(Math.max(0, page), pages - 1);
        const slice = l.items.slice(n * PAGE, (n + 1) * PAGE);
        const rows = slice.map(p => `${STATUS_ICONS[p.status]} <b>${p.id}</b> · ${esc(label(p), 40)}${[p.job, p.city].filter(Boolean).length ? ` · ${esc([p.job, p.city].filter(Boolean).join(', '), 60)}` : ''}\n      ${STATUSES[p.status]}${p.receivedAt ? ` · ${day(p.receivedAt)}` : ''}`);
        const keyboard = [];
        for (let i = 0; i < slice.length; i += 2) keyboard.push(slice.slice(i, i + 2).map(p => button(`${p.num} · ${String(label(p)).slice(0, 18)}`, `pc|${p.num}|${filter}`)));
        const nav = [];
        if (n > 0) nav.push(button('◀ Page précédente', `pl|${filter}|${n - 1}`));
        if (n < pages - 1) nav.push(button('Page suivante ▶', `pl|${filter}|${n + 1}`));
        if (nav.length) keyboard.push(nav);
        return { text: `📋 <b>${esc(l.title)}</b> (${l.items.length})${pages > 1 ? ` · page ${n + 1}/${pages}` : ''}\n\n${rows.join('\n')}`, keyboard };
    }

    function cardView(ref, filter = 'all') {
        const p = service.get(ref);
        if (!p) return { text: 'Prospect introuvable.' };
        const l = listOf(filter) || { items: service.filter('all') };
        // Position dans la liste, même si un changement de statut vient d'en sortir ce prospect
        const at = l.items.findIndex(x => x.num === p.num);
        const after = at >= 0 ? at : l.items.findIndex(x => (x.receivedAt || 0) < (p.receivedAt || 0) || ((x.receivedAt || 0) === (p.receivedAt || 0) && x.num < p.num));
        const pos = after < 0 ? l.items.length : after;
        const previous = l.items[pos - 1];
        const next = l.items[at >= 0 ? pos + 1 : pos];

        const lines = [...infoLines(p), ...Object.entries(p.extra || {}).slice(0, 8).map(([h, v]) => `${esc(h.replace(/_/g, ' '), 80)} : ${esc(v, 200)}`)];
        lines.push(`Reçu : ${p.receivedAt ? moment(p.receivedAt) : 'date inconnue'}`);
        lines.push(`Origine : feuille « ${esc(p.origin?.sourceName, 80)} »${p.origin?.row ? `, ligne ${p.origin.row}` : ''}`);
        const notes = (p.notes || []).slice(-3).map(n => `• ${day(n.at)} : ${esc(n.text, 300)}`);
        const history = (p.history || []).slice(-3).map(h => `• ${moment(h.at)} · ${esc(h.text, 120)} (${esc(h.by, 30)})`);
        const text = `📇 <b>${p.id} · ${esc(label(p), 80)}</b>\n${STATUS_ICONS[p.status]} <b>${STATUSES[p.status]}</b>\n\n${lines.join('\n')}`
            + (notes.length ? `\n\n<b>Notes (${p.notes.length})</b>\n${notes.join('\n')}` : '')
            + (history.length ? `\n\n<b>Derniers suivis</b>\n${history.join('\n')}` : '');

        const nav = [];
        if (previous) nav.push(button('◀ Précédent', `pc|${previous.num}|${filter}`));
        if (next) nav.push(button('Suivant ▶', `pc|${next.num}|${filter}`));
        const keyboard = [[button('🔄 Changer le statut', `ps|${p.num}|${filter}`)], [button('📋 Retour à la liste', `pl|${filter}|${Math.floor(Math.min(pos, Math.max(0, l.items.length - 1)) / PAGE)}`)]];
        if (nav.length) keyboard.unshift(nav);
        return { text: text.slice(0, 4000), keyboard };
    }

    function statusView(ref, filter = 'all') {
        const p = service.get(ref);
        if (!p) return { text: 'Prospect introuvable.' };
        const choices = STATUS_KEYS.map((s, i) => button(`${p.status === s ? '● ' : ''}${STATUS_ICONS[s]} ${STATUSES[s]}`, `pu|${p.num}|${i}|${filter}`));
        const keyboard = [];
        for (let i = 0; i < choices.length; i += 2) keyboard.push(choices.slice(i, i + 2));
        keyboard.push([button('↩ Retour à la fiche', `pc|${p.num}|${filter}`)]);
        return { text: `🔄 <b>${p.id} · ${esc(label(p), 80)}</b>\nStatut actuel : <b>${STATUSES[p.status]}</b>\n\nChoisissez le nouveau statut.`, keyboard };
    }

    function statsText() {
        const s = service.stats();
        const lines = STATUS_KEYS.map(k => `${STATUS_ICONS[k]} ${STATUSES[k]} : <b>${s.byStatus[k]}</b>`);
        return `📊 <b>STATISTIQUES PROSPECTS</b>\n\nTotal : <b>${s.total}</b>\nAujourd'hui : <b>${s.today}</b> · Hier : <b>${s.yesterday}</b>\nCette semaine : <b>${s.week}</b> · Ce mois-ci : <b>${s.month}</b>\n\n${lines.join('\n')}\n\n`
            + `Taux de conversion : <b>${String(s.conversionRate).replace('.', ',')} %</b> (convertis / total)\n`
            + `Clients : <b>${s.byProfile.client}</b> · Professionnels : <b>${s.byProfile.prestataire}</b> · Non précisé : <b>${s.byProfile.inconnu}</b>`
            + (s.undated ? `\n\n<i>${s.undated} ancien(s) prospect(s) sans date : comptés dans le total seulement.</i>` : '');
    }

    function distribution(title, rows) {
        if (!rows.length) return `${title}\n\nAucun prospect.`;
        return `${title}\n\n${rows.slice(0, 25).map(r => `• ${esc(r.label, 80)} : <b>${r.count}</b>`).join('\n')}${rows.length > 25 ? `\n… et ${rows.length - 25} autre(s)` : ''}`;
    }

    const MENU = `📇 <b>PROSPECTS Mini Lead Center</b>

<b>Vue d'ensemble</b>
/stats — Statistiques générales
/leads — Tous les prospects
/dernier — Dernier prospect reçu

<b>Par période</b>
/aujourdhui · /hier · /semaine · /mois

<b>Par statut</b>
/nouveaux — À contacter
/contactes · /interesses · /arelancer
/convertis · /noninteresses

<b>Par profil et origine</b>
/clients · /pros
/villes · /campagnes

<b>Trouver</b>
/lead 42 — Fiche du prospect 42
/recherche Karim — Nom, numéro, e-mail, ville, métier ou identifiant

<b>Intégrations</b>
/sync — Synchroniser maintenant
/status — État des intégrations

Commandes de Thomas : /help`;

    async function onCommand(command, arg = '') {
        if (command === 'menu') return { text: MENU };
        if (command === 'stats') return { text: statsText() };
        if (command in LIST_COMMANDS) return listView(LIST_COMMANDS[command]);
        if (command === 'dernier') {
            const last = service.filter('all')[0];
            return last ? cardView(last.num) : { text: 'Aucun prospect pour le moment.' };
        }
        if (command === 'lead') {
            if (!arg) return { text: 'Usage : <code>/lead 42</code>' };
            return service.get(arg) ? cardView(arg) : { text: `Aucun prospect « ${esc(arg, 40)} ».` };
        }
        if (command === 'recherche') {
            if (!arg) return { text: 'Usage : <code>/recherche Karim</code> (nom, numéro, e-mail, ville, métier ou identifiant)' };
            const token = `s${++searchSeq}`;
            searches.set(token, arg.slice(0, 80));
            if (searches.size > 50) searches.delete(searches.keys().next().value);
            return listView(token);
        }
        if (command === 'villes') return { text: distribution('🗺️ <b>PROSPECTS PAR VILLE</b>', service.stats().byCity) };
        if (command === 'campagnes') return { text: distribution('📣 <b>PROSPECTS PAR CAMPAGNE</b>', service.stats().byCampaign) };
        if (command === 'sync') {
            const r = await service.sync('telegram');
            if (!r.results.length) return { text: `⚠️ ${esc(r.error || 'Aucune feuille active à synchroniser.')}` };
            const lines = r.results.map(x => x.error ? `❌ ${esc(x.name, 80)} : ${esc(x.error, 250)}` : `✅ ${esc(x.name, 80)} : ${x.created} nouveau(x), ${x.updated} mis à jour`);
            return { text: `🔄 <b>SYNCHRONISATION</b>\n\n${lines.join('\n')}` };
        }
        return null;
    }

    // Boutons : « edit » remplace le message, « send » en ajoute un (la notification d'origine reste lisible)
    function onCallback(data) {
        const [kind, a, b, c] = String(data || '').split('|');
        if (kind === 'pl') return { ...listView(a, Number(b) || 0), mode: 'edit' };
        if (kind === 'pc') return { ...cardView(a, b), mode: 'edit' };
        if (kind === 'ps') return { ...statusView(a, b), mode: 'edit' };
        if (kind === 'pn') return { ...cardView(a), mode: 'send' };
        if (kind === 'pm') return { ...statusView(a), mode: 'send' };
        if (kind === 'pu') {
            const status = STATUS_KEYS[Number(b)];
            const r = service.setStatus(a, status, 'Telegram');
            if (r.error) return { toast: r.error };
            return { ...cardView(a, c), mode: 'edit', toast: `Statut : ${STATUSES[status]}` };
        }
        return null;
    }

    function statusBlock() {
        const s = service.status();
        let sheets;
        if (!s.hasKey || !s.sources) sheets = '⚪ non configuré (VuePro → Telegram & Coûts)';
        else if (s.error) sheets = `❌ ${esc(s.error, 250)}`;
        else sheets = `✅ ${s.activeSources} feuille(s) active(s)${s.lastOkAt ? ` · synchro ${ago(s.lastOkAt, now())}` : ''}`;
        const pending = s.pendingNotifications ? ` · ${s.pendingNotifications} en attente` : '';
        const failed = s.failedNotifications ? ` · ${s.failedNotifications} non envoyée(s)` : '';
        return `\n\n<b>INTÉGRATIONS</b>\n📗 Google Sheets : ${sheets}\n⏱️ Synchro automatique : ${s.syncEnabled ? `toutes les ${s.intervalMinutes} min` : 'désactivée'}\n🔔 Notifications prospects : ${s.notificationsEnabled ? 'activées' : 'désactivées'}${pending}${failed}`;
    }

    return {
        commands: COMMANDS,
        onCommand,
        onCallback,
        statusBlock,
        helpBlock: () => '\n\n<b>PROSPECTS (Google Sheets)</b>\n/menu — Toutes les commandes prospects'
    };
}

module.exports = { createProspectCommands, formatNotification, formatDigest, COMMANDS };
