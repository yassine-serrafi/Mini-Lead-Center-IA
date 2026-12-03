// Données métier Mini Lead Center collectées par Thomas, persistées en JSON dans data/.
// - leads_pro.json        : leads (prospects des publicités) et leur étape (entonnoir), une fiche par contact
// - client_requests.json  : prospects orientés vers le lien de commande
// - support_cases.json    : problèmes rencontrés (log local, sans escalade)
// - waitlist.json         : demandes venant de zones de livraison pas encore couvertes
const fs = require('fs');
const path = require('path');
const S = require('../brain/schema');
const { nextLeadStage } = require('../brain/contact');
const { applyEscalation, ticketNumber, hideContacts } = require('./escalade');

const FILES = {
    leads: 'leads_pro.json',
    requests: 'client_requests.json',
    cases: 'support_cases.json',
    waitlist: 'waitlist.json'
};

const HOUR = 3600000;

function makeId(prefix) {
    return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

function sameDay(ts, ref = Date.now()) {
    const fmt = d => new Date(d).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' });
    return fmt(ts) === fmt(ref);
}

// Ajoute un cas ou complète celui du même problème (identifiant donné, sinon même catégorie ouverte).
// Fonction partagée avec le simulateur : même comportement à blanc et en réel.
function mergeCase(list, jid, { phone = '', cas, now = Date.now(), nextNumber = () => 'SUP-0000' }) {
    const rank = g => S.CASE_SEVERITIES.indexOf(g);
    const { cas_id: casId, a_enregistrer: _ignored, remontee, priorite, titre, action, annonce: _annonce, aggravation, ...data } = cas;
    const escalation = { remontee, priorite, titre, action, aggravation };
    // Les nouvelles coordonnées d'un compte ne sont jamais recopiées dans un cas
    if (['compte_connexion', 'suppression_compte'].includes(data.categorie) && data.resume) data.resume = hideContacts(data.resume);
    const open = list.filter(c => c.jid === jid && c.status === 'ouvert');
    // L'identifiant n'est suivi que pour le même problème : une plainte peut compléter n'importe quel cas,
    // mais un impayé ne doit pas disparaître dans un cas de validation de dossier.
    const byId = open.find(c => c.id === casId && (c.categorie === data.categorie || ['reclamation', 'autre'].includes(data.categorie)));
    const existing = byId || open.find(c => c.categorie === data.categorie);
    if (existing) {
        if (data.resume && data.resume !== existing.resume) {
            existing.historique = [...(existing.historique || []), { at: existing.updatedAt, resume: existing.resume }].slice(-10);
            existing.resume = data.resume;
        }
        if (rank(data.gravite) > rank(existing.gravite)) existing.gravite = data.gravite;
        if (data.contradiction) existing.contradiction = data.contradiction; // une contradiction signalée reste visible
        existing.updatedAt = now;
        applyEscalation(existing, escalation, nextNumber, now);
        return { entry: existing, created: false };
    }
    const entry = { id: makeId('C'), jid, phone, ...data, status: 'ouvert', createdAt: now, updatedAt: now };
    applyEscalation(entry, escalation, nextNumber, now);
    list.unshift(entry);
    return { entry, created: true };
}

const RESOLVED_NOTE = 'La personne déclare maintenant être validée.';
// Complète un cas de validation ouvert quand la personne annonce sa validation (information déclarée)
function noteDeclaredValidation(list, jid, now = Date.now()) {
    const c = list.find(x => x.jid === jid && x.status === 'ouvert' && x.categorie === 'dossier_validation');
    if (!c || String(c.resume).includes(RESOLVED_NOTE)) return false;
    c.historique = [...(c.historique || []), { at: c.updatedAt, resume: c.resume }].slice(-10);
    c.resume = `${c.resume} ${RESOLVED_NOTE}`;
    c.updatedAt = now;
    return true;
}

function createLeadCenterStore({ dataDir, writeJSON, logger = console }) {
    const state = { leads: {}, requests: [], cases: [], waitlist: [] };
    const filePath = name => path.join(dataDir, FILES[name]);

    function load() {
        for (const name of Object.keys(FILES)) {
            const fp = filePath(name);
            if (!fs.existsSync(fp)) continue;
            try {
                const raw = JSON.parse(fs.readFileSync(fp, 'utf-8'));
                if (name === 'leads' ? (raw && typeof raw === 'object' && !Array.isArray(raw)) : Array.isArray(raw)) state[name] = raw;
            } catch (e) {
                logger.error(`[Mini Lead Center] Lecture ${FILES[name]} impossible : ${e.message}`);
            }
        }
    }
    function save(name) { writeJSON(filePath(name), state[name]); }

    // --- LEADS (prospects des publicités) ---
    function upsertLead(jid, { phone = '', profile = {}, source = null, stage = null, objection = '', by = 'thomas', now = Date.now() } = {}) {
        const existing = state.leads[jid];
        const lead = existing || {
            jid, phone, source, stage: null, stageHistory: [], objections: [], createdAt: now
        };
        if (phone && !lead.phone) lead.phone = phone;
        if (source && !lead.source) lead.source = source;
        for (const f of ['prenom', 'ville', 'statut', 'telephone_type']) {
            if (profile[f] && profile[f] !== 'inconnu') lead[f] = profile[f];
        }
        if (Array.isArray(profile.services) && profile.services.length) lead.services = [...profile.services];
        if (profile.role) lead.role = profile.role;

        const target = stage || (existing ? null : 'decouverte');
        const newStage = nextLeadStage(lead.stage, target);
        if (newStage && newStage !== lead.stage) {
            lead.stage = newStage;
            lead.stageHistory.push({ stage: newStage, at: now, by });
        }
        const obj = String(objection || '').trim();
        if (obj && !lead.objections.some(o => o.text.toLowerCase() === obj.toLowerCase())) {
            lead.objections.push({ text: obj.slice(0, 200), at: now });
        }
        lead.updatedAt = now;
        state.leads[jid] = lead;
        save('leads');
        return lead;
    }

    // Étape posée par l'équipe (dashboard / Telegram) : elle peut tout corriger, y compris revenir en arrière.
    function setLeadStage(jid, stage, by = 'equipe') {
        const lead = state.leads[jid];
        if (!lead) return null;
        if (![...S.LEAD_STAGES, S.LEAD_STAGE_LOST].includes(stage)) return null;
        lead.stage = stage;
        lead.stageHistory.push({ stage, at: Date.now(), by });
        lead.updatedAt = Date.now();
        save('leads');
        return lead;
    }

    function findLeadByPhone(phoneDigits) {
        const d = String(phoneDigits || '').replace(/\D/g, '');
        if (!d) return null;
        return Object.values(state.leads).find(l => String(l.phone || '').replace(/\D/g, '').endsWith(d.slice(-9))) || null;
    }

    function removeLead(jid) {
        if (!state.leads[jid]) return false;
        delete state.leads[jid];
        save('leads');
        return true;
    }

    // --- DEMANDES CLIENTS --- (une même demande dans les 6 h est mise à jour, pas dupliquée)
    function addRequest(jid, { phone = '', demande, now = Date.now() }) {
        const recent = state.requests.find(r => r.jid === jid && now - r.createdAt < 6 * HOUR
            && (!demande.service || !r.service || r.service === demande.service));
        if (recent) {
            Object.assign(recent, Object.fromEntries(Object.entries(demande).filter(([, v]) => v)), { updatedAt: now });
            save('requests');
            return { entry: recent, created: false };
        }
        const entry = { id: makeId('D'), jid, phone, ...demande, createdAt: now, updatedAt: now };
        state.requests.unshift(entry);
        save('requests');
        return { entry, created: true };
    }

    // --- CAS SUPPORT --- (un problème = un cas, complété tant qu'il est ouvert ; rien n'est transmis)
    const seqFile = path.join(dataDir, 'ticket_seq.json');
    function nextNumber() {
        let n = 0;
        try { n = JSON.parse(fs.readFileSync(seqFile, 'utf-8')).n || 0; } catch (e) { /* premier ticket */ }
        writeJSON(seqFile, { n: n + 1 });
        return ticketNumber(n + 1);
    }

    function addCase(jid, { phone = '', cas, now = Date.now() }) {
        const { entry, created } = mergeCase(state.cases, jid, { phone, cas, now, nextNumber });
        save('cases');
        return { entry, created };
    }

    function markDeclaredValidation(jid, now = Date.now()) {
        const done = noteDeclaredValidation(state.cases, jid, now);
        if (done) save('cases');
        return done;
    }

    function setCaseStatus(id, status) {
        const c = state.cases.find(x => x.id === id);
        if (!c || !['ouvert', 'clos'].includes(status)) return null;
        c.status = status;
        c.updatedAt = Date.now();
        save('cases');
        return c;
    }

    // --- LISTE D'ATTENTE --- (une entrée par contact et par ville)
    function addWaitlist(jid, { phone = '', attente, now = Date.now() }) {
        const key = S.normalizeKey(attente.ville);
        const existing = state.waitlist.find(w => w.jid === jid && S.normalizeKey(w.ville) === key);
        if (existing) {
            Object.assign(existing, Object.fromEntries(Object.entries(attente).filter(([, v]) => v)), { updatedAt: now });
            save('waitlist');
            return { entry: existing, created: false };
        }
        const entry = { id: makeId('W'), jid, phone, ...attente, createdAt: now, updatedAt: now };
        state.waitlist.unshift(entry);
        save('waitlist');
        return { entry, created: true };
    }

    function removeFrom(name, id) {
        const idx = state[name].findIndex(x => x.id === id);
        if (idx === -1) return null;
        const [removed] = state[name].splice(idx, 1);
        save(name);
        return removed;
    }

    function removeContact(jid) {
        let changed = false;
        if (state.leads[jid]) { delete state.leads[jid]; save('leads'); changed = true; }
        for (const name of ['requests', 'cases', 'waitlist']) {
            const before = state[name].length;
            state[name] = state[name].filter(x => x.jid !== jid);
            if (state[name].length !== before) { save(name); changed = true; }
        }
        return changed;
    }

    function reset() {
        state.leads = {}; state.requests = []; state.cases = []; state.waitlist = [];
        Object.keys(FILES).forEach(save);
    }

    // --- LECTURE ---
    function listLeads() {
        return Object.values(state.leads).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }

    // Libellé de ville lisible : "marseille" → "Marseille", "saint-étienne" → "Saint-Étienne"
    function displayCity(s) {
        const v = String(s || '').trim();
        return v === v.toLowerCase() ? v.replace(/(^|[\s-])(\p{L})/gu, (m, sep, c) => sep + c.toUpperCase()) : v;
    }

    function waitlistByCity() {
        const byCity = {};
        // Du plus ancien au plus récent : la première orthographe saisie sert de libellé
        for (const w of [...state.waitlist].reverse()) {
            const key = S.normalizeKey(w.ville);
            if (!key) continue;
            const row = byCity[key] || (byCity[key] = { ville: displayCity(w.ville), total: 0, clients: 0, prestataires: 0, services: {} });
            row.total++;
            if (w.role === 'client') row.clients++; else row.prestataires++; // « prestataires » = leads (code stable)
            if (w.service) row.services[w.service] = (row.services[w.service] || 0) + 1;
        }
        return Object.values(byCity).sort((a, b) => b.total - a.total);
    }

    function stats(now = Date.now()) {
        const leads = listLeads();
        const byStage = Object.fromEntries([...S.LEAD_STAGES, S.LEAD_STAGE_LOST].map(s => [s, 0]));
        leads.forEach(l => { if (byStage[l.stage] !== undefined) byStage[l.stage]++; });
        const objections = {};
        leads.forEach(l => (l.objections || []).forEach(o => {
            const k = o.text.toLowerCase();
            objections[k] = (objections[k] || 0) + 1;
        }));
        const requestsByZone = Object.fromEntries(S.ZONES.map(z => [z, 0]));
        const requestsByService = {};
        state.requests.forEach(r => {
            if (requestsByZone[r.zone] !== undefined) requestsByZone[r.zone]++;
            if (r.service) requestsByService[r.service] = (requestsByService[r.service] || 0) + 1;
        });
        const casesByCategory = {};
        state.cases.filter(c => c.status === 'ouvert').forEach(c => { casesByCategory[c.categorie] = (casesByCategory[c.categorie] || 0) + 1; });
        const top = (obj, n = 5) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n).map(([label, count]) => ({ label, count }));

        return {
            leads: {
                total: leads.length,
                today: leads.filter(l => sameDay(l.createdAt, now)).length,
                byStage,
                topObjections: top(objections)
            },
            requests: {
                total: state.requests.length,
                today: state.requests.filter(r => sameDay(r.createdAt, now)).length,
                byZone: requestsByZone,
                topServices: top(requestsByService)
            },
            cases: {
                open: state.cases.filter(c => c.status === 'ouvert').length,
                total: state.cases.length,
                today: state.cases.filter(c => sameDay(c.createdAt, now)).length,
                safetyToday: state.cases.filter(c => c.categorie === 'securite' && sameDay(c.createdAt, now)).length,
                byCategory: casesByCategory
            },
            waitlist: {
                total: state.waitlist.length,
                topCities: waitlistByCity().slice(0, 5)
            }
        };
    }

    load();

    return {
        upsertLead, setLeadStage, findLeadByPhone, removeLead,
        addRequest, addCase, saveCases: () => save('cases'), markDeclaredValidation, setCaseStatus, addWaitlist,
        removeFrom, removeContact, reset,
        listLeads, getLead: jid => state.leads[jid] || null,
        listRequests: () => state.requests,
        listCases: () => state.cases,
        listWaitlist: () => state.waitlist,
        waitlistByCity, stats
    };
}

module.exports = { createLeadCenterStore, mergeCase, noteDeclaredValidation, FILES };
