'use strict';
// Importation de contacts : CSV, Excel (.xlsx/.xls), texte brut et copier-coller.
// Détection automatique de l'encodage, du séparateur, des en-têtes et des colonnes,
// normalisation des numéros, doublons (fichier + base) et rapport détaillé.
const XLSX = require('xlsx');
const { parseImportText, rowsToContacts, decodeBuffer, mapColumns, looksLikeHeader, normalizePhone } = require('./util');

const MAX_ROWS = 20000;

// Analyse un fichier ou un texte et renvoie un aperçu complet (sans rien enregistrer).
// input : { kind: 'text'|'file', text?, buffer?, filename?, defaultCountry?, columnMapping? }
function preview(input, store) {
    const country = input.defaultCountry || 'FR';
    let parsed;

    if (input.kind === 'file' && /\.(xlsx?|xls)$/i.test(input.filename || '')) {
        const wb = XLSX.read(input.buffer, { type: 'buffer', cellDates: false });
        const sheetName = wb.SheetNames[0];
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, defval: '', raw: false })
            .map(r => r.map(c => String(c ?? '').trim()))
            .filter(r => r.some(c => c !== ''))
            .slice(0, MAX_ROWS);
        if (!rows.length) return { error: 'Feuille vide ou illisible.' };
        const hasHeader = rows[0].length > 1 ? looksLikeHeader(rows[0]) : false;
        const mapping = input.columnMapping || (hasHeader ? mapColumns(rows[0]) : {});
        const result = rowsToContacts(rows, { country, headerMapping: mapping, hasHeader });
        parsed = { ...result, hasHeader, mapping, columns: hasHeader ? rows[0] : [], delimiter: null, sheets: wb.SheetNames, sheet: sheetName };
    } else {
        const text = input.kind === 'file' ? decodeBuffer(input.buffer) : String(input.text || '');
        parsed = parseImportText(text.slice(0, 5 * 1024 * 1024), { country });
        if (input.columnMapping) {
            const result = rowsToContacts(parsed.rows || [], { country, headerMapping: input.columnMapping, hasHeader: parsed.hasHeader });
            parsed = { ...parsed, ...result, mapping: input.columnMapping };
        }
    }

    if (!parsed.contacts.length && parsed.stats.total === 0) return { error: 'Aucune ligne exploitable détectée.' };

    // Croisement avec la base existante et la liste d'exclusion
    let alreadyKnown = 0, excluded = 0, noConsent = parsed.stats.noConsent || 0;
    for (const c of parsed.contacts) {
        if (store.findContactByPhone(c.phone)) { c.alreadyKnown = true; alreadyKnown++; }
        if (store.isExcluded(c.phone)) { c.excluded = true; excluded++; }
    }

    return {
        contacts: parsed.contacts,
        columns: parsed.columns || [],
        mapping: parsed.mapping || {},
        hasHeader: !!parsed.hasHeader,
        delimiter: parsed.delimiter,
        stats: {
            total: parsed.stats.total,
            valid: parsed.stats.valid,
            invalid: parsed.stats.invalid,
            duplicatesInFile: parsed.stats.duplicates,
            alreadyKnown, excluded, noConsent
        },
        sampleInvalid: parsed.sampleInvalid || []
    };
}

// Importe définitivement les contacts validés dans une liste
function commit(store, listId, contacts, { skipKnown = true, skipExcluded = true } = {}) {
    const usable = contacts.filter(c => {
        if (skipExcluded && (c.excluded || store.isExcluded(c.phone))) return false;
        if (skipKnown && c.alreadyKnown) return false;
        return true;
    }).map(c => {
        const { alreadyKnown, excluded, ...clean } = c;
        return clean;
    });
    const result = store.addContacts(listId, usable);
    return { ...result, skipped: contacts.length - usable.length };
}

// Un seul numéro saisi à la main
function normalizeSingle(phone, country = 'FR') {
    return normalizePhone(phone, country);
}

// Export d'une liste en CSV ou TXT
function exportContacts(contacts, format = 'csv') {
    if (format === 'txt') return contacts.map(c => c.phone).join('\n');
    const header = 'nom;telephone;email;ville;pays;metier;entreprise;type;source;consentement;notes';
    const esc = (v) => {
        const s = String(v ?? '');
        return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = contacts.map(c => [
        esc(c.name), esc(c.phone), esc(c.email), esc(c.city), esc(c.country), esc(c.job),
        esc(c.company), esc(c.type), esc(c.source),
        c.consent === true ? 'oui' : c.consent === false ? 'non' : '', esc(c.notes)
    ].join(';'));
    return [header, ...lines].join('\r\n');
}

module.exports = { preview, commit, normalizeSingle, exportContacts };
