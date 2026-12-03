'use strict';
// Accès à l'espace équipe (console, VuePro, documentation, API, temps réel) :
// page de connexion avec code + captcha local, sessions côté serveur, tout le reste fermé.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { createCodeReader, verifyCode, MAX_LENGTH } = require('./password');
const { createCaptcha } = require('./captcha');
const { createShield, createCounter } = require('./shield');

const COOKIE = 'thomas_session';   // nom propre à Thomas : le domaine peut héberger d'autres applications
const IDLE_MS = 60 * 60000;          // fermeture après 1 h sans action
const MAX_MS = 12 * 3600000;         // et au plus tard 12 h après la connexion
const MAX_SESSIONS = 20;

const ATTEMPT_WINDOW = 15 * 60000;
const MAX_WRONG_CODES = 5;           // puis blocage 15 min, doublé à chaque récidive
const MAX_WRONG_CAPTCHAS = 15;
const LOCK_BASE = 15 * 60000;
const LOCK_MAX = 24 * 3600000;
const GLOBAL_WRONG_CODES = 30;       // toutes adresses confondues : pause générale
const GLOBAL_LOCK = 5 * 60000;
const CAPTCHAS_PER_MINUTE = 30;

const PAGES = ['/', '/index.html', '/vuepro.html', '/documentation.html', '/guide-telephonie.html'];
const LOGIN_DIR = path.join(__dirname, 'login');
const LOGIN_POLICY = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const socketClient = () => path.join(path.dirname(require.resolve('socket.io')), '..', 'client-dist', 'socket.io.min.js');

// basePath : dossier sous lequel l'application est publiée (« /minileadcenter »), vide à la racine
function createAccess({ file, logger, trustProxy = false, basePath = '', now = Date.now, captcha = createCaptcha({ now }) }) {
    const folder = String(basePath || '').replace(/^\/+|\/+$/g, '');
    const cookiePath = folder ? `/${folder}/` : '/';
    const readCode = createCodeReader(file);
    const sessions = new Map();   // empreinte du jeton -> { created, seen, code }
    const failures = new Map();   // adresse -> essais ratés et blocage en cours
    const captchaRate = createCounter(60000, now);
    let globalFailures = [];
    let globalLockedUntil = 0;
    let io = null;

    const digest = (token) => crypto.createHash('sha256').update(token).digest('hex');
    const ipOf = (req) => req.ip || req.socket?.remoteAddress || '?';
    // Redirections relatives : elles restent justes à la racine comme sous un dossier
    // La page d'accueil après connexion est le tableau de bord ; la console reste ouvrable depuis lui
    const destination = (wanted) => `.${PAGES.includes(wanted) && wanted !== '/' && wanted !== '/index.html' ? wanted : '/vuepro.html'}`;
    const cookie = (req, value, extra = '') => `${COOKIE}=${value}; Path=${cookiePath}; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}${extra}`;

    // Les connexions temps réel d'une session terminée sont coupées immédiatement
    function dropSockets() {
        if (!io) return;
        for (const socket of io.of('/').sockets.values()) {
            if (!sessions.has(socket.data.session)) socket.disconnect(true);
        }
    }

    function end(key) {
        if (sessions.delete(key)) dropSockets();
    }

    function isAlive(key) {
        const s = sessions.get(key);
        if (!s) return false;
        const t = now();
        // Un changement de code ferme aussi les sessions ouvertes avec l'ancien
        if (t - s.seen > IDLE_MS || t - s.created > MAX_MS || s.code !== readCode()?.hash) {
            end(key);
            return false;
        }
        return true;
    }

    function sessionOf(cookieHeader) {
        const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})(?:;|$)`).exec(cookieHeader || '');
        if (!m) return null;
        const key = digest(m[1]);
        return isAlive(key) ? key : null;
    }

    const touch = (key) => { const s = sessions.get(key); if (s) s.seen = now(); };

    // Une page d'un autre site ne doit pas pouvoir agir avec la session de l'équipe
    function sameOrigin(req) {
        const origin = req.headers.origin;
        if (!origin) return true;
        try {
            const host = new URL(origin).host;
            return host === req.headers.host || (trustProxy && host === req.headers['x-forwarded-host']);
        } catch (e) {
            return false;
        }
    }

    // ---------- Essais ratés ----------
    const lockLeft = (ip) => Math.max(failures.get(ip)?.lockedUntil || 0, globalLockedUntil) - now();

    function attempts(ip) {
        let entry = failures.get(ip);
        if (!entry) {
            entry = { codes: 0, captchas: 0, since: now(), lockedUntil: 0, locks: 0 };
            failures.set(ip, entry);
            if (failures.size > 5000) failures.delete(failures.keys().next().value);
        }
        if (now() - entry.since > ATTEMPT_WINDOW) Object.assign(entry, { codes: 0, captchas: 0, since: now() });
        return entry;
    }

    function lock(ip, entry) {
        const duration = Math.min(LOCK_BASE * 2 ** entry.locks, LOCK_MAX);
        Object.assign(entry, { locks: entry.locks + 1, lockedUntil: now() + duration, codes: 0, captchas: 0 });
        logger.warn(`🔐 [ACCÈS] Trop d'essais depuis ${ip} : connexion bloquée ${Math.round(duration / 60000)} min.`);
    }

    function noteWrongCode() {
        const t = now();
        globalFailures = [...globalFailures.filter((x) => t - x < ATTEMPT_WINDOW), t];
        if (globalFailures.length >= GLOBAL_WRONG_CODES) {
            globalLockedUntil = t + GLOBAL_LOCK;
            globalFailures = [];
            logger.warn('🔐 [ACCÈS] Beaucoup de codes incorrects : connexion suspendue 5 min pour tout le monde.');
        }
    }

    // ---------- Connexion ----------
    async function login(req, res) {
        const ip = ipOf(req);
        const refuseLocked = () => {
            const retryAfter = Math.max(1, Math.ceil(lockLeft(ip) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({ error: "Trop d'essais. Patientez avant de réessayer.", retryAfter });
        };
        if (!sameOrigin(req)) return res.status(403).json({ error: 'Requête refusée.' });
        if (lockLeft(ip) > 0) return refuseLocked();
        const record = readCode();
        if (!record) return res.status(503).json({ error: "Aucun code d'accès n'est défini sur ce serveur (commande : npm run code)." });

        const { code, captchaId, captcha: answer } = req.body || {};
        const entry = attempts(ip);
        if (!captcha.check(String(captchaId || ''), String(answer || '').slice(0, 20))) {
            if (++entry.captchas >= MAX_WRONG_CAPTCHAS) { lock(ip, entry); return refuseLocked(); }
            return res.status(400).json({ field: 'captcha', error: 'Captcha incorrect ou expiré. Recopiez le nouveau.' });
        }
        if (typeof code !== 'string' || !code || code.length > MAX_LENGTH) {
            return res.status(400).json({ field: 'code', error: "Saisissez le code d'accès." });
        }
        // L'essai est compté avant la vérification : des envois simultanés ne contournent pas la limite
        if (++entry.codes > MAX_WRONG_CODES) { lock(ip, entry); return refuseLocked(); }
        if (!(await verifyCode(code, record))) {
            logger.warn(`🔐 [ACCÈS] Code incorrect depuis ${ip}.`);
            noteWrongCode();
            if (entry.codes >= MAX_WRONG_CODES) lock(ip, entry);
            if (lockLeft(ip) > 0) return refuseLocked();
            const left = MAX_WRONG_CODES - entry.codes;
            return res.status(401).json({ field: 'code', error: `Code incorrect. Encore ${left} essai${left > 1 ? 's' : ''}.` });
        }

        failures.delete(ip);
        // Toujours un jeton neuf : un cookie posé avant la connexion ne sert à rien
        const previous = sessionOf(req.headers.cookie);
        if (previous) end(previous);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(digest(token), { created: now(), seen: now(), code: record.hash });
        while (sessions.size > MAX_SESSIONS) end(sessions.keys().next().value);
        res.setHeader('Set-Cookie', cookie(req, token));
        logger.info(`🔓 [ACCÈS] Session ouverte depuis ${ip}.`);
        return res.json({ success: true });
    }

    // ---------- Branchement sur Express ----------
    // À appeler avant toute autre route : tout ce qui suit exige une session.
    function install(app) {
        app.disable('x-powered-by');
        if (trustProxy) app.set('trust proxy', 1);
        const shield = createShield({ logger, now, isKnown: (req) => !!sessionOf(req.headers.cookie) });
        app.use(shield.middleware);

        app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));

        const loginFile = (name) => (req, res) => {
            res.setHeader('Content-Security-Policy', LOGIN_POLICY);
            res.sendFile(path.join(LOGIN_DIR, name));
        };
        const loginPage = loginFile('index.html');
        app.get('/connexion', (req, res) => {
            // Avec une barre finale, les adresses relatives de la page seraient fausses
            if (req.path.endsWith('/')) return res.redirect(`../connexion${req.originalUrl.replace(/^[^?]*/, '')}`);
            return sessionOf(req.headers.cookie) ? res.redirect(destination(req.query.suite)) : loginPage(req, res);
        });
        app.get('/connexion/style.css', loginFile('style.css'));
        app.get('/connexion/page.js', loginFile('page.js'));
        app.get('/connexion/captcha', (req, res) => {
            if (captchaRate.add(ipOf(req)) > CAPTCHAS_PER_MINUTE) {
                res.setHeader('Retry-After', '60');
                return res.status(429).json({ error: 'Trop de demandes. Patientez une minute.' });
            }
            const { id, svg } = captcha.create();
            res.json({ id, image: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` });
        });
        app.post('/connexion', express.json({ limit: '2kb' }),
            (req, res, next) => { login(req, res).catch(next); },
            (err, req, res, next) => { // eslint-disable-line no-unused-vars
                if (!err.type) logger.error(`🔐 [ACCÈS] Erreur de connexion : ${err.message}`);
                res.status(err.type ? 400 : 500).json({ error: 'Requête illisible.' });
            });

        // ----- À partir d'ici, une session est obligatoire -----
        app.use((req, res, next) => {
            const key = sessionOf(req.headers.cookie);
            const reading = req.method === 'GET' || req.method === 'HEAD';
            if (!key) {
                if (reading && PAGES.includes(req.path)) return res.redirect(`connexion?suite=${encodeURIComponent(req.path)}`);
                if (req.path.startsWith('/api/') || req.path.startsWith('/session/')) {
                    res.setHeader('X-Session', 'expired');
                    return res.status(401).json({ error: 'Session expirée : reconnectez-vous.' });
                }
                if (req.path === '/favicon.ico') return res.status(404).end();
                return shield.unknownPath(req, res);
            }
            if (!reading && !sameOrigin(req)) return res.status(403).json({ error: 'Requête refusée (origine différente).' });
            // L'actualisation automatique des pages ne prolonge pas la session : seules les actions comptent
            if (!reading || PAGES.includes(req.path)) touch(key);
            next();
        });

        app.get('/session/etat', (req, res) => res.json({ ok: true }));
        app.post('/session/ping', (req, res) => res.json({ ok: true }));
        app.post('/session/fin', (req, res) => {
            end(sessionOf(req.headers.cookie));
            res.setHeader('Set-Cookie', cookie(req, '', '; Max-Age=0'));
            res.json({ success: true });
        });
        app.get('/vendor/socket.io.min.js', (req, res) => res.sendFile(socketClient()));
    }

    // ---------- Temps réel ----------
    const socketOptions = {
        serveClient: false,
        allowRequest: (req, callback) => callback(null, !!sessionOf(req.headers.cookie) && sameOrigin(req))
    };

    function protectSockets(server) {
        io = server;
        io.use((socket, next) => {
            const key = sessionOf(socket.handshake.headers.cookie);
            if (!key) return next(new Error('Session requise'));
            socket.data.session = key;
            socket.use((packet, nextPacket) => (isAlive(key) ? nextPacket() : socket.disconnect(true)));
            next();
        });
    }

    const sweep = setInterval(() => { for (const key of [...sessions.keys()]) isAlive(key); }, 30000);
    sweep.unref();

    return {
        install,
        socketOptions,
        protectSockets,
        isConfigured: () => !!readCode(),
        close: () => clearInterval(sweep)
    };
}

module.exports = { createAccess, COOKIE, IDLE_MS, MAX_MS, PAGES };
