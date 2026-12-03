/* ============================================================
   Règles des SMS, partagées entre la page et le serveur (aucune dépendance) :
   découpage en SMS, caractères coûteux, variables, mots STOP et horaires
   autorisés en France pour un message commercial.
   ============================================================ */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.SmsText = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    // Alphabet GSM 03.38 : tout autre caractère fait passer le message en Unicode (70 caractères par SMS)
    const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
    const GSM_DOUBLE = '^{}\\[~]|€\f';
    const MAX_LENGTH = 1600;

    // Remplacements qui gardent le sens (l'accent grave et aigu usuels existent en GSM : é è à ù)
    const SIMPLER = {
        '’': "'", '‘': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '«': '"', '»': '"', '–': '-', '—': '-', '…': '...',
        ' ': ' ', ' ': ' ', 'œ': 'oe', 'Œ': 'OE', 'ç': 'c', 'ê': 'e', 'ë': 'e', 'â': 'a', 'î': 'i', 'ï': 'i',
        'ô': 'o', 'û': 'u', 'À': 'A', 'Â': 'A', 'È': 'E', 'Ê': 'E', 'Î': 'I', 'Ô': 'O', 'Ù': 'U', 'Û': 'U', '\t': ' '
    };

    function measure(text) {
        const body = String(text || '');
        const costly = [];
        let units = 0, unicode = false;
        for (const ch of body) {
            if (GSM.includes(ch)) units += 1;
            else if (GSM_DOUBLE.includes(ch)) units += 2;
            else { unicode = true; if (!costly.includes(ch)) costly.push(ch); }
        }
        if (unicode) units = body.length;
        const [single, part] = unicode ? [70, 67] : [160, 153];
        const segments = !units ? 0 : units <= single ? 1 : Math.ceil(units / part);
        return { length: [...body].length, units, unicode, costly, segments, perSegment: segments > 1 ? part : single };
    }

    const simplify = (text) => [...String(text || '')].map((ch) => (SIMPLER[ch] !== undefined ? SIMPLER[ch] : ch)).join('');

    // {prenom} : retiré proprement quand il est vide (« Bonjour {prenom}, » devient « Bonjour, »)
    function render(template, { prenom = '' } = {}) {
        const name = String(prenom || '').trim();
        const text = String(template || '');
        return name ? text.replace(/\{pr[ée]nom\}/gi, name) : text.replace(/[  ]*\{pr[ée]nom\}/gi, '');
    }
    const leftoverVariable = (text) => (String(text || '').match(/\{[^{}\n]{1,30}\}/) || [''])[0];

    // Nom affiché à la place du numéro : 11 caractères au plus, au moins une lettre
    const validSenderName = (name) => /^(?=.*[A-Za-z])[A-Za-z0-9 ]{2,11}$/.test(String(name || '')) && String(name).trim() === String(name);

    const countryOfNumber = (phone) => {
        const s = String(phone || '');
        if (/^\+33/.test(s)) return 'FR';
        if (/^\+1/.test(s)) return 'US';
        return s.startsWith('+') ? 'AUTRE' : '';
    };

    const STOP_WORDS = ['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'arret', 'arretez', 'desabonner', 'desinscription', 'stop sms'];
    const START_WORDS = ['start', 'unstop', 'reprendre'];
    const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z ]+/g, ' ').replace(/\s+/g, ' ').trim();
    // Seulement un message qui ne dit QUE cela : « stop, rappelez-moi » reste un message normal
    const keyword = (body) => (STOP_WORDS.includes(fold(body)) ? 'stop' : START_WORDS.includes(fold(body)) ? 'start' : '');

    // ---------- Horaires des messages commerciaux vers la France ----------
    function easter(year) { // dimanche de Pâques (calendrier grégorien)
        const a = year % 19, b = Math.floor(year / 100), c = year % 100;
        const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
        const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
        const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
        const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
        return Date.UTC(year, month - 1, day);
    }
    function isFrenchHoliday(year, month, day) {
        const fixed = ['1-1', '5-1', '5-8', '7-14', '8-15', '11-1', '11-11', '12-25'];
        if (fixed.includes(`${month}-${day}`)) return true;
        const offset = Math.round((Date.UTC(year, month - 1, day) - easter(year)) / 86400000);
        return offset === 1 || offset === 39 || offset === 50; // lundi de Pâques, Ascension, lundi de Pentecôte
    }
    function parisParts(timestamp) {
        const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).formatToParts(new Date(timestamp));
        const get = (type) => parts.find((p) => p.type === type).value;
        return { year: +get('year'), month: +get('month'), day: +get('day'), minutes: +get('hour') * 60 + +get('minute'), weekday: get('weekday') };
    }
    // Du lundi au samedi, de 8 h à 21 h 30, hors jours fériés. Renvoie '' si autorisé, sinon la raison.
    function marketingBlocked(timestamp = Date.now()) {
        const p = parisParts(timestamp);
        if (p.weekday === 'Sun') return 'le dimanche';
        if (isFrenchHoliday(p.year, p.month, p.day)) return 'un jour férié';
        if (p.minutes < 8 * 60 || p.minutes >= 21 * 60 + 30) return 'avant 8 h ou après 21 h 30 (heure de Paris)';
        return '';
    }
    const hasLink = (body) => /https?:\/\/\S+\.\S+/i.test(String(body || ''));

    return { MAX_LENGTH, measure, simplify, render, leftoverVariable, validSenderName, countryOfNumber, keyword, isFrenchHoliday, marketingBlocked, hasLink };
});
