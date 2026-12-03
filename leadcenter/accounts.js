// P6 — Accès de Thomas aux comptes Mini Lead Center : EXCLUSIVEMENT EN LOCAL.
//
// Modes :
//   - "off"  (défaut) : Thomas n'a accès à aucune donnée de compte.
//   - "mock"          : comptes de TEST lus dans data/mock_accounts.json, pour développer et tester
//                       l'intégration en local. Refusé si le serveur n'est pas lancé en mode local.
//
// Aucune connexion à l'API ou à la base de production n'existe dans ce module.
// Le branchement sur un backend Mini Lead Center local se fera ici, en respectant le même contrat :
//   lookup(phone) -> null | { role, prenom, ville, statut, services[], dossier, disponible, mission_en_cours }
const fs = require('fs');

const DOSSIER_LABELS = {
    en_cours: 'dossier pas encore envoyé',
    en_attente: 'dossier envoyé, en attente de validation',
    correction_demandee: "correction demandée par l'équipe",
    valide: 'dossier validé'
};

function digits(s) { return String(s || '').replace(/\D/g, ''); }

function createAccounts({ mode = 'off', localMode = false, file, logger = console }) {
    let effective = 'off';
    if (mode === 'mock') {
        if (localMode) effective = 'mock';
        else logger.warn('[COMPTES] Mode "mock" refusé : il n\'est autorisé qu\'en mode local (npm run local).');
    }

    function readMock() {
        try {
            if (!file || !fs.existsSync(file)) return [];
            const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
            return Array.isArray(data.accounts) ? data.accounts : [];
        } catch (e) {
            logger.error(`[COMPTES] Lecture du fichier de test impossible : ${e.message}`);
            return [];
        }
    }

    function lookup(phone) {
        if (effective !== 'mock') return null;
        const d = digits(phone);
        if (!d) return null;
        return readMock().find(a => digits(a.phone).slice(-9) === d.slice(-9)) || null;
    }

    return { mode: effective, lookup };
}

// Bloc [COMPTE CLIENT] injecté dans le prompt quand un compte est trouvé.
function formatAccountBlock(account, mode) {
    if (!account) return '';
    const lines = [`# [COMPTE Mini Lead Center — ${mode === 'mock' ? 'DONNÉES DE TEST LOCALES' : 'données du compte'}]`];
    lines.push(`- Compte trouvé pour ce numéro : ${account.role || 'rôle inconnu'}${account.prenom ? `, ${account.prenom}` : ''}${account.ville ? `, ${account.ville}` : ''}`);
    if (account.statut) lines.push(`- Statut : ${account.statut}`);
    if (Array.isArray(account.services) && account.services.length) lines.push(`- Services : ${account.services.join(', ')}`);
    if (account.dossier) lines.push(`- Dossier : ${DOSSIER_LABELS[account.dossier] || account.dossier}`);
    if (typeof account.disponible === 'boolean') lines.push(`- Statut : ${account.disponible ? 'En ligne' : 'Hors ligne'}`);
    if (account.mission_en_cours) {
        const m = account.mission_en_cours;
        lines.push(`- Mission en cours : ${[m.service, m.etape].filter(Boolean).join(' — ') || 'oui'}`);
    }
    lines.push('Tu peux t\'appuyer sur ces informations, sans en inventer d\'autres.');
    return lines.join('\n');
}

module.exports = { createAccounts, formatAccountBlock, DOSSIER_LABELS };
