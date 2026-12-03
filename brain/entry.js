// Points d'entrée : liens wa.me avec un message pré-rempli contenant une référence.
// La référence est repérée AVANT l'IA et rangée dans la fiche du contact (comme un indice).

const ENTRY_REFS = {
    PRO: {
        label: 'lien WhatsApp d\'une publicité Facebook ou Instagram (leads)',
        text: 'Bonjour, je viens de votre publicité et j\'aimerais des informations (réf PRO)'
    },
    EXPRESS: {
        label: 'lien WhatsApp de la page de commande',
        text: 'Bonjour, je souhaite passer une commande (réf EXPRESS)'
    },
    'APP-CLIENT': {
        label: 'bouton d\'aide de l\'espace client du site',
        text: 'Bonjour, j\'ai besoin d\'aide avec mon compte client (réf APP-CLIENT)'
    },
    'APP-PRO': {
        label: 'bouton d\'aide de l\'espace suivi de commande',
        text: 'Bonjour, je suis client et j\'ai besoin d\'aide avec ma commande (réf APP-PRO)'
    }
};

// "(réf PRO)", "ref: express", "réf. APP-CLIENT", "REF APP PRO"...
const REF_PATTERN = /\br[ée]f\b\.?\s*[:#-]?\s*(app[\s_-]?client|app[\s_-]?pro|express|pro)\b/i;

function detectEntryRef(text) {
    const m = String(text || '').match(REF_PATTERN);
    if (!m) return null;
    const key = m[1].toUpperCase().replace(/[\s_]+/g, '-');
    return ENTRY_REFS[key] ? key : null;
}

function buildEntryLinks(whatsappNumber) {
    const digits = String(whatsappNumber || '').replace(/\D/g, '');
    if (!digits) return null;
    return Object.fromEntries(Object.entries(ENTRY_REFS).map(([key, ref]) => [
        key,
        { label: ref.label, text: ref.text, url: `https://wa.me/${digits}?text=${encodeURIComponent(ref.text)}` }
    ]));
}

module.exports = { ENTRY_REFS, detectEntryRef, buildEntryLinks };
