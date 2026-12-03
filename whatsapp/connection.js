'use strict';
// Liaison WhatsApp : une seule connexion à la fois, QR code, reconnexion, session fermée depuis le téléphone,
// mode sommeil et alertes. La connexion elle-même (Baileys) est fournie par le serveur : tout se teste sans réseau.

const LOGGED_OUT = 401, FORBIDDEN = 403, REFUSED = 405, TIMED_OUT = 408, MISMATCH = 411, REPLACED = 440, RESTART = 515;
const MINUTE = 60000;
const DOWN_ALERT_MS = MINUTE;

// Délai avant la prochaine tentative (attempts : échecs consécutifs déjà subis)
function retryDelay(code, { attempts = 0, scanning = false } = {}) {
    const backoff = (first, max) => Math.min(first * 2 ** Math.min(attempts, 10), max);
    if (code === RESTART) return 1000;
    if (code === TIMED_OUT && scanning) return 1000;          // QR non scanné : on en redemande un
    if (code === LOGGED_OUT) return backoff(1000, 10 * MINUTE);
    if (code === REFUSED) return backoff(15000, 10 * MINUTE); // version refusée : on insiste sans marteler
    if (code === REPLACED) return 5 * MINUTE;                 // ouverte ailleurs : ne pas se disputer la place
    if (code === FORBIDDEN || code === MISMATCH) return 30 * MINUTE;
    return backoff(5000, MINUTE);
}

const newer = (a, b) => {
    for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    return false;
};

// Version de WhatsApp Web à annoncer : la dernière publiée, sinon la dernière connue si elle est plus récente
// que celle de la bibliothèque (undefined = laisser la bibliothèque décider)
function pickVersion({ latest, saved, bundled }) {
    if (latest) return latest;
    if (Array.isArray(saved) && (!bundled || newer(saved, bundled))) return saved;
    return undefined;
}

const withTimeout = (promise, ms) => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('délai dépassé')), ms); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

function createConnection({
    connect, clearSession, toQrImage, isSleepTime = () => false, logger = console,
    onSocket = () => { }, onStatus = () => { }, onQr = () => { }, onAlert = () => { },
    setTimer = setTimeout, clearTimer = clearTimeout
}) {
    let sock = null;
    let epoch = 0;         // change à chaque abandon d'une connexion : ses événements tardifs sont ignorés
    let opening = null;    // epoch de la connexion en cours d'ouverture
    let retry = null;
    let downTimer = null;
    let attempts = 0;
    let status = 'INITIALIZING';
    let scanning = false;
    let asleep = false;
    let sleptWhileOnline = false;
    let relinking = false;
    let announced = false; // une panne a été signalée : le retour le sera aussi
    let opened = false;

    const setStatus = (value) => { status = value; onStatus(value); };
    const cancelRetry = () => { if (retry) clearTimer(retry); retry = null; };
    const cancelDownAlert = () => { if (downTimer) clearTimer(downTimer); downTimer = null; };
    const announce = (kind, detail) => {
        cancelDownAlert();
        if (announced) return;
        announced = true;
        onAlert(kind, detail);
    };
    const end = (socket) => { try { socket?.end(undefined); } catch (e) { /* déjà fermée */ } };

    // Abandonne la connexion courante et la renvoie (pour la fermer proprement)
    function detach() {
        const old = sock;
        epoch++;
        sock = null;
        scanning = false;
        onSocket(null);
        onQr(null); // un QR périmé n'est jamais laissé à l'écran
        return old;
    }

    function schedule(ms) {
        cancelRetry();
        retry = setTimer(() => { retry = null; start('Reconnexion'); }, ms);
    }

    async function start(caller = 'Système') {
        if (asleep || relinking || sock || opening === epoch) return;
        cancelRetry();
        const mine = ++epoch;
        opening = mine;
        logger.info(`🚀 [LIFECYCLE] DÉMARRAGE WHATSAPP (Auteur: ${caller})`);
        try {
            const next = await connect();
            if (mine !== epoch) return end(next); // abandonnée entre-temps
            sock = next;
            next.ev.on('connection.update', (update) => { if (mine === epoch) handle(update); });
            onSocket(next);
        } catch (e) {
            logger.error('🔥 Erreur au démarrage de WhatsApp: %O', e);
            if (mine === epoch) schedule(retryDelay(null, { attempts: attempts++ }));
        } finally {
            if (opening === mine) opening = null;
        }
    }

    function handle({ connection, qr, lastDisconnect }) {
        if (qr) {
            scanning = true;
            attempts = 0;
            const mine = epoch;
            Promise.resolve(toQrImage(qr)).then((image) => {
                if (mine !== epoch || !scanning) return;
                onQr(image);
                setStatus('SCAN_REQUIRED');
                logger.info('📱 QR code prêt : à scanner depuis VuePro ou la console.');
            }).catch((e) => logger.error('🔥 QR code illisible: %O', e));
        }
        if (connection === 'open') {
            const firstTime = !opened;
            opened = true;
            scanning = false;
            attempts = 0;
            cancelDownAlert();
            onQr(null);
            setStatus('CONNECTED');
            logger.info('✅ WhatsApp Connecté !');
            if (announced || firstTime) onAlert('CONNECTED');
            announced = false;
        }
        if (connection === 'close') closed(lastDisconnect?.error);
    }

    function closed(error) {
        const code = error?.output?.statusCode;
        const wasScanning = scanning;
        const wasConnected = status === 'CONNECTED';
        end(detach());
        const delay = retryDelay(code, { attempts: attempts++, scanning: wasScanning });

        if (wasScanning && code === TIMED_OUT) {
            logger.info('⌛ QR code non scanné : un nouveau arrive.');
            setStatus('INITIALIZING');
            return schedule(delay);
        }
        logger.error(`❌ [LIFECYCLE] Déconnexion ! Raison: ${code || 'inconnue'} (${error?.message || 'sans détail'}). Nouvel essai dans ${Math.round(delay / 1000)} s.`);
        setStatus(code === RESTART ? 'INITIALIZING' : 'DISCONNECTED');

        if (code === LOGGED_OUT) {
            try {
                clearSession();
                logger.warn('🔓 Session fermée depuis le téléphone : session effacée, un nouveau QR va être proposé.');
            } catch (e) {
                logger.error('🔥 Session impossible à effacer: %O', e);
            }
            announce('LOGGED_OUT');
        } else if (code === FORBIDDEN || code === MISMATCH || code === REPLACED) {
            announce('BLOCKED', code);
        } else if (code !== RESTART && (wasConnected || attempts >= 4) && !downTimer && !announced) {
            // Une coupure brève ne mérite pas d'alerte : seulement si elle dure
            downTimer = setTimer(() => { downTimer = null; announce('DISCONNECTED'); }, DOWN_ALERT_MS);
        }
        schedule(delay);
    }

    // À appeler régulièrement : mode sommeil, et filet si plus rien n'est prévu
    function tick() {
        if (relinking) return;
        if (isSleepTime()) {
            if (asleep) return;
            asleep = true;
            cancelRetry();
            cancelDownAlert();
            const old = detach();
            sleptWhileOnline = !!old;
            end(old);
            setStatus('DISCONNECTED');
            logger.info('💤 Heure de sommeil : WhatsApp est mis en pause.');
            if (sleptWhileOnline) onAlert('SLEEP');
            return;
        }
        if (asleep) {
            asleep = false;
            attempts = 0;
            if (sleptWhileOnline) onAlert('WAKE');
            return start('Réveil');
        }
        if (!sock && !retry && opening !== epoch) return start('Surveillance');
    }

    // Bouton « Déconnecter / nouveau QR » : session fermée et effacée, puis nouveau QR
    async function relink() {
        if (relinking) return;
        relinking = true;
        cancelRetry();
        cancelDownAlert();
        asleep = false;
        announced = false;
        opened = false;
        attempts = 0;
        const old = detach();
        setStatus('INITIALIZING');
        try {
            if (old) {
                try { await withTimeout(old.logout(), 10000); }
                catch (e) { logger.warn(`[RELINK] logout: ${e.message}`); }
                end(old);
            }
            clearSession();
        } finally {
            relinking = false;
        }
        schedule(1500);
    }

    function stop() {
        cancelRetry();
        cancelDownAlert();
        end(detach());
    }

    return { start, relink, tick, stop, status: () => status };
}

module.exports = { createConnection, retryDelay, pickVersion };
