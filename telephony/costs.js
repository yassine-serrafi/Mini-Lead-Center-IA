'use strict';
// Coûts téléphonie : calcul par appel à partir des tarifs configurables, agrégats
// jour/semaine/mois, plafonds budgétaires et simulateur de campagne.
// Les tarifs sont des ESTIMATIONS tant que le fournisseur ne remonte pas ses propres montants.
const DAY = 86400000;

function dayKey(ts, tz = 'Europe/Paris') {
    return new Date(ts).toLocaleDateString('fr-CA', { timeZone: tz }); // AAAA-MM-JJ
}
function weekKey(ts, tz = 'Europe/Paris') {
    const d = new Date(new Date(ts).toLocaleString('en-US', { timeZone: tz }));
    const day = (d.getDay() + 6) % 7; // lundi = 0
    const monday = new Date(d); monday.setDate(d.getDate() - day);
    return dayKey(monday.getTime(), tz);
}
function monthKey(ts, tz = 'Europe/Paris') {
    return new Date(ts).toLocaleDateString('fr-CA', { timeZone: tz }).slice(0, 7); // AAAA-MM
}

// Tarif de reconnaissance vocale selon le fournisseur actif (€/minute)
function sttRatePerMin(provider, t) {
    return provider === 'deepgram' ? (t.deepgramPerMin || 0) : (t.inworldSttPerHour || 0) / 60;
}

// Décomposition du coût d'un appel. minutes facturables arrondies à la seconde.
function callCost({ durationSec = 0, direction = 'sortant', sttSec = 0, ttsChars = 0, llmIn = 0, llmOut = 0, sttProvider = 'inworld' }, tariffs) {
    const t = tariffs || {};
    const mins = durationSec / 60;
    const telephony = mins * (direction === 'entrant' ? (t.inboundPerMin || 0) : (t.outboundPerMin || 0));
    const stt = (sttSec / 60) * sttRatePerMin(sttProvider, t);
    const tts = (ttsChars / 1e6) * (t.inworldPerMillionChars || 0);
    const llm = (llmIn / 1e6) * (t.llmInPerMillion || 0) + (llmOut / 1e6) * (t.llmOutPerMillion || 0);
    const r = (n) => Math.round(n * 100000) / 100000;
    return { telephony: r(telephony), stt: r(stt), tts: r(tts), llm: r(llm), total: r(telephony + stt + tts + llm), estimated: true };
}

// Agrégats sur le journal des coûts
function summarize(entries, { now = Date.now(), tz = 'Europe/Paris' } = {}) {
    const today = dayKey(now, tz), week = weekKey(now, tz), month = monthKey(now, tz);
    const out = { today: 0, week: 0, month: 0, total: 0, byKind: {}, estimated: 0, reported: 0 };
    for (const e of entries) {
        out.total += e.amount;
        if (e.estimated) out.estimated += e.amount; else out.reported += e.amount;
        out.byKind[e.kind] = (out.byKind[e.kind] || 0) + e.amount;
        if (dayKey(e.at, tz) === today) out.today += e.amount;
        if (weekKey(e.at, tz) === week) out.week += e.amount;
        if (monthKey(e.at, tz) === month) out.month += e.amount;
    }
    const r = (n) => Math.round(n * 100) / 100;
    return {
        today: r(out.today), week: r(out.week), month: r(out.month), total: r(out.total),
        estimated: r(out.estimated), reported: r(out.reported),
        byKind: Object.fromEntries(Object.entries(out.byKind).map(([k, v]) => [k, r(v)]))
    };
}

// Série quotidienne pour le graphique des 30 derniers jours
function dailySeries(entries, { days = 30, now = Date.now(), tz = 'Europe/Paris' } = {}) {
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
        const key = dayKey(now - i * DAY, tz);
        series.push({ day: key, amount: 0 });
    }
    const idx = new Map(series.map((s, i) => [s.day, i]));
    for (const e of entries) {
        const k = dayKey(e.at, tz);
        if (idx.has(k)) series[idx.get(k)].amount += e.amount;
    }
    for (const s of series) s.amount = Math.round(s.amount * 100) / 100;
    return series;
}

// État des plafonds : renvoie { blocked, reasons[], ratios }
function budgetStatus(summary, limits, campaignSpend = 0, campaignBudget = 0) {
    const reasons = [];
    const ratios = {};
    if (limits?.budgetPerDay > 0) {
        ratios.day = summary.today / limits.budgetPerDay;
        if (summary.today >= limits.budgetPerDay) reasons.push(`budget journalier atteint (${summary.today.toFixed(2)} / ${limits.budgetPerDay} €)`);
    }
    if (limits?.budgetPerMonth > 0) {
        ratios.month = summary.month / limits.budgetPerMonth;
        if (summary.month >= limits.budgetPerMonth) reasons.push(`budget mensuel atteint (${summary.month.toFixed(2)} / ${limits.budgetPerMonth} €)`);
    }
    if (campaignBudget > 0) {
        ratios.campaign = campaignSpend / campaignBudget;
        if (campaignSpend >= campaignBudget) reasons.push(`budget de la campagne atteint (${campaignSpend.toFixed(2)} / ${campaignBudget} €)`);
    }
    return { blocked: reasons.length > 0, reasons, ratios };
}

// Alerte à 80 % d'un plafond (une seule fois par palier)
function budgetWarnings(summary, limits) {
    const warnings = [];
    if (limits?.budgetPerDay > 0 && summary.today >= 0.8 * limits.budgetPerDay && summary.today < limits.budgetPerDay) {
        warnings.push({ scope: 'jour', value: summary.today, cap: limits.budgetPerDay });
    }
    if (limits?.budgetPerMonth > 0 && summary.month >= 0.8 * limits.budgetPerMonth && summary.month < limits.budgetPerMonth) {
        warnings.push({ scope: 'mois', value: summary.month, cap: limits.budgetPerMonth });
    }
    return warnings;
}

// Simulateur : estime le coût d'une campagne avant lancement
function simulateCampaign({ contacts = 0, avgDurationSec = 120, answerRate = 0.6, avgReplyChars = 450, avgTurns = 6, sttProvider = 'inworld' }, tariffs) {
    const t = tariffs || {};
    const answered = Math.round(contacts * Math.min(1, Math.max(0, answerRate)));
    const totalMin = (answered * avgDurationSec) / 60;
    const telephony = totalMin * (t.outboundPerMin || 0);
    const stt = totalMin * sttRatePerMin(sttProvider, t);
    const ttsChars = answered * avgTurns * avgReplyChars;
    const tts = (ttsChars / 1e6) * (t.inworldPerMillionChars || 0);
    // Ordre de grandeur LLM : contexte ~1500 jetons en entrée par tour, ~80 en sortie
    const llmIn = answered * avgTurns * 1500, llmOut = answered * avgTurns * 80;
    const llm = (llmIn / 1e6) * (t.llmInPerMillion || 0) + (llmOut / 1e6) * (t.llmOutPerMillion || 0);
    const r = (n) => Math.round(n * 100) / 100;
    const total = telephony + stt + tts + llm;
    return {
        contacts, answered, totalMinutes: Math.round(totalMin),
        breakdown: { telephony: r(telephony), stt: r(stt), tts: r(tts), llm: r(llm) },
        total: r(total),
        perContactAnswered: answered ? r(total / answered) : 0,
        perMinute: totalMin ? r(total / totalMin) : 0,
        estimated: true
    };
}

module.exports = { dayKey, weekKey, monthKey, callCost, summarize, dailySeries, budgetStatus, budgetWarnings, simulateCampaign, sttRatePerMin };
