'use strict';
// Modèles WhatsApp (premier message) : ce qu'il faut remplir, le texte tel que la personne le lira,
// et la demande d'envoi attendue par Meta. Le modèle lui-même vient de Meta : rien n'est écrit en dur.

const VARIABLE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;
const variablesIn = (text) => [...new Set([...String(text || '').matchAll(VARIABLE)].map((m) => m[1]))]
    .sort((a, b) => (/^\d+$/.test(a) && /^\d+$/.test(b) ? Number(a) - Number(b) : 0));
const MEDIA = { IMAGE: ['image', 'de l\'image'], VIDEO: ['video', 'de la vidéo'], DOCUMENT: ['document', 'du document'] };

// Numéro au format international. « 06… » sans indicatif est refusé : on ne devine pas le pays.
function toPhone(input) {
    let value = String(input || '').replace(/[\s.\-()  ]/g, '');
    if (value.startsWith('00')) value = `+${value.slice(2)}`;
    if (!/^\+\d{8,15}$/.test(value)) throw new Error('Numéro avec indicatif du pays, par exemple +33 6 12 34 56 78.');
    return value.replace(/^\+330/, '+33'); // « +33 06… » : le zéro est en trop
}

// Ce que le modèle contient, et les cases à remplir
function describeTemplate(template) {
    const components = template?.components || [];
    const part = (type) => components.find((c) => String(c.type).toUpperCase() === type);
    const header = part('HEADER'), body = part('BODY'), footer = part('FOOTER');
    const buttons = part('BUTTONS')?.buttons || [];
    const format = String(header?.format || '').toUpperCase();
    const named = String(template?.parameter_format || '').toUpperCase() === 'NAMED';
    const category = String(template?.category || '').toUpperCase();
    const status = String(template?.status || '').toUpperCase();

    const variables = [];
    if (format === 'TEXT') for (const name of variablesIn(header.text)) variables.push({ key: `header_${name}`, where: 'header', name, label: `En-tête {{${name}}}` });
    if (MEDIA[format]) variables.push({ key: 'header_media', where: 'media', kind: MEDIA[format][0], label: `Lien https ${MEDIA[format][1]}` });
    for (const name of variablesIn(body?.text)) variables.push({ key: `body_${name}`, where: 'body', name, label: `Texte {{${name}}}` });
    buttons.forEach((button, index) => {
        const name = variablesIn(button.url)[0];
        if (String(button.type).toUpperCase() === 'URL' && name) variables.push({ key: `button_${index}`, where: 'button', index, name, label: `Fin de l'adresse du bouton « ${button.text} »` });
    });

    const state = { PENDING: 'en attente d\'approbation', REJECTED: 'refusé', PAUSED: 'mis en pause', DISABLED: 'désactivé' }[status] || status || 'inconnu';
    let problem = '';
    if (status !== 'APPROVED') problem = `Modèle « ${template?.name} » ${state} chez Meta : l'envoi sera possible dès qu'il sera approuvé.`;
    else if (category === 'AUTHENTICATION') problem = 'Les modèles d\'authentification (codes) ne sont pas pris en charge.';
    else if (format === 'LOCATION' || format === 'GIF') problem = `En-tête de type ${format} non pris en charge.`;
    else if (buttons.some((b) => ['COPY_CODE', 'FLOW', 'CATALOG', 'MPM', 'SPM', 'OTP'].includes(String(b.type).toUpperCase()))) problem = 'Ce type de bouton n\'est pas pris en charge.';

    return {
        name: template?.name || '', language: template?.language || '', status, category, named, problem, variables,
        header: format === 'TEXT' ? header.text : '', media: MEDIA[format] ? MEDIA[format][0] : '',
        body: body?.text || '', footer: footer?.text || '', buttons: buttons.map((b) => b.text).filter(Boolean)
    };
}

// Meta refuse les retours à la ligne, tabulations et longues suites d'espaces dans une variable
const clean = (value) => String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim();

function valueOf(variable, values) {
    const value = clean(values?.[variable.key]);
    if (!value) throw new Error(`Renseignez : ${variable.label}.`);
    if (value.length > 1000) throw new Error(`Trop long : ${variable.label}.`);
    if (variable.where === 'media' && !/^https:\/\/\S+$/.test(value)) throw new Error(`${variable.label} : une adresse qui commence par https://.`);
    return value;
}

// La partie « components » de la demande d'envoi
function buildComponents(description, values) {
    const parameter = (v) => ({ type: 'text', ...(description.named ? { parameter_name: v.name } : {}), text: valueOf(v, values) });
    const of = (where) => description.variables.filter((v) => v.where === where);
    const components = [];
    if (of('header').length) components.push({ type: 'header', parameters: of('header').map(parameter) });
    for (const v of of('media')) components.push({ type: 'header', parameters: [{ type: v.kind, [v.kind]: { link: valueOf(v, values) } }] });
    if (of('body').length) components.push({ type: 'body', parameters: of('body').map(parameter) });
    for (const v of of('button')) components.push({ type: 'button', sub_type: 'url', index: String(v.index), parameters: [parameter(v)] });
    return components;
}

// Le message tel que la personne le lit : c'est ce qui est noté dans la conversation, pour Thomas aussi
function renderText(description, values = {}) {
    const fill = (text, where) => String(text || '').replace(VARIABLE, (whole, name) => clean(values[`${where}_${name}`]) || whole);
    return [
        description.media ? `[${description.media === 'image' ? 'Image' : description.media === 'video' ? 'Vidéo' : 'Document'}]` : '',
        fill(description.header, 'header'),
        fill(description.body, 'body'),
        description.footer,
        description.buttons.length ? description.buttons.map((b) => `[Bouton : ${b}]`).join(' ') : ''
    ].filter(Boolean).join('\n');
}

module.exports = { toPhone, describeTemplate, buildComponents, renderText };
