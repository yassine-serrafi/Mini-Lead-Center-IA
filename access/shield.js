'use strict';
// Bouclier : en-têtes de sécurité, non-indexation, robots de scan bloqués, débit limité pour les inconnus.

const ROBOTS = 'noindex, nofollow, noarchive, nosnippet, noimageindex';

// Outils de scan et d'attaque connus
const SCANNER_AGENT = /sqlmap|nikto|nmap|masscan|zgrab|nuclei|gobuster|dirbuster|dirsearch|feroxbuster|wfuzz|ffuf|wpscan|acunetix|netsparker|nessus|openvas|censys|shodan|expanse|zmeu|havij|arachni|w3af/i;
// Adresses que seuls les scanners demandent : aucune n'existe dans cette application
const TRAP_PATH = /\/\.(env|git|svn|hg|aws|ssh|htaccess|htpasswd|vscode|idea)|\/(wp-admin|wp-login|wp-content|wp-includes|wordpress|phpmyadmin|pma|adminer|cgi-bin|actuator|boaform|hnap1|solr|jenkins|node_modules|vendor\/phpunit)(\/|\.|$)|xmlrpc|\.(php\d?|asp|aspx|jsp|cgi|sql|bak|old|ya?ml|ini|conf|pem|key)$|\/(package(-lock)?|composer|credentials|secrets?)\.json$|\.\.(\/|\\|%2f|%5c)|%2e%2e/i;

const BAN_MS = 60 * 60000;
const WINDOW_MS = 10 * 60000;
const TRAPS_BEFORE_BAN = 3;
const UNKNOWN_BEFORE_BAN = 25;
const ANONYMOUS_PER_MINUTE = 120;
const MAX_TRACKED = 5000;

const isLoopback = (ip) => ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
const printable = (s) => String(s || '').replace(/[^\x20-\x7e]/g, '?').slice(0, 80);

// Compteur sur fenêtre glissante
function createCounter(windowMs, now) {
    const hits = new Map();
    return {
        add(key) {
            const t = now();
            const list = (hits.get(key) || []).filter((x) => t - x < windowMs);
            list.push(t);
            hits.delete(key);
            hits.set(key, list);
            if (hits.size > MAX_TRACKED) hits.delete(hits.keys().next().value);
            return list.length;
        },
        clear(key) { hits.delete(key); }
    };
}

// Une politique par type de page. documentation.html est la seule page avec un script intégré.
function contentPolicy(pathname) {
    const inline = pathname === '/documentation.html' ? " 'unsafe-inline'" : '';
    return [
        "default-src 'self'",
        `script-src 'self'${inline}`,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com",
        "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com",
        "img-src 'self' data: blob: https://user-images.githubusercontent.com",
        "media-src 'self' data: blob:",
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'"
    ].join('; ');
}

function securityHeaders(req, res) {
    res.setHeader('X-Robots-Tag', ROBOTS);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', contentPolicy(req.path));
}

function createShield({ logger, isKnown, now = Date.now }) {
    const bans = new Map();
    const traps = createCounter(WINDOW_MS, now);
    const unknown = createCounter(WINDOW_MS, now);
    const rate = createCounter(60000, now);

    // La machine elle-même n'est jamais bannie : l'équipe ne peut pas s'enfermer dehors
    function ban(ip, reason) {
        if (isLoopback(ip)) return;
        bans.set(ip, now() + BAN_MS);
        if (bans.size > MAX_TRACKED) bans.delete(bans.keys().next().value);
        logger.warn(`🛡️ [SCAN] ${printable(ip)} bloqué pendant 1 h (${reason}).`);
    }

    const isBanned = (ip) => {
        const until = bans.get(ip);
        if (until && until <= now()) bans.delete(ip);
        return !!until && until > now();
    };

    const refuse = (res, status, text) => res.status(status).type('text/plain; charset=utf-8').send(text);

    function middleware(req, res, next) {
        securityHeaders(req, res);
        if (isKnown(req)) return next(); // session ouverte : aucune restriction
        const ip = req.ip || req.socket.remoteAddress || '?';
        if (isBanned(ip)) return refuse(res, 403, 'Forbidden');
        if (SCANNER_AGENT.test(req.headers['user-agent'] || '')) {
            ban(ip, 'outil de scan');
            return refuse(res, 403, 'Forbidden');
        }
        if (TRAP_PATH.test(req.originalUrl.split('?')[0])) {
            if (traps.add(ip) >= TRAPS_BEFORE_BAN) ban(ip, `recherche de failles : ${printable(req.originalUrl)}`);
            return refuse(res, 404, 'Not found');
        }
        const count = rate.add(ip);
        if (count > ANONYMOUS_PER_MINUTE) {
            if (count === ANONYMOUS_PER_MINUTE + 1) logger.warn(`🛡️ [SCAN] Trop de requêtes sans session depuis ${printable(ip)} : ralenti.`);
            res.setHeader('Retry-After', '60');
            return refuse(res, 429, 'Too many requests');
        }
        next();
    }

    // Adresse inconnue demandée sans session : à force, c'est un scan
    function unknownPath(req, res) {
        const ip = req.ip || req.socket.remoteAddress || '?';
        if (unknown.add(ip) >= UNKNOWN_BEFORE_BAN) ban(ip, 'exploration d\'adresses inconnues');
        return refuse(res, 404, 'Not found');
    }

    return { middleware, unknownPath, isBanned };
}

module.exports = { createShield, createCounter, contentPolicy, ROBOTS };
