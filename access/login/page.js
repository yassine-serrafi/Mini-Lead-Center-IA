// Page de connexion : captcha, envoi du code, messages et compte à rebours en cas de blocage.
(() => {
    'use strict';
    const $ = (id) => document.getElementById(id);
    const form = $('form');
    const code = $('code');
    const answer = $('captcha');
    const image = $('captcha-img');
    const submit = $('submit');
    const label = $('submit-label');
    const message = $('message');
    const card = $('card');
    const refresh = $('refresh');

    const PAGES = ['/', '/index.html', '/vuepro.html', '/documentation.html', '/guide-telephonie.html'];
    const wanted = new URLSearchParams(location.search).get('suite');
    // Adresses relatives : la page marche à la racine comme sous un dossier (votre-site.fr/minileadcenter/)
    // Page d'accueil après connexion : le tableau de bord (la console s'ouvre depuis lui)
    const destination = `.${PAGES.includes(wanted) && wanted !== '/' && wanted !== '/index.html' ? wanted : '/vuepro.html'}${location.hash}`;

    let captchaId = '';
    let busy = false;
    let lockedUntil = 0;
    let renewTimer = null;
    let lockTimer = null;

    function show(text, kind = 'error') {
        message.textContent = text;
        message.className = `message ${kind}`;
        message.hidden = !text;
    }

    function mark(field) {
        [code, answer].forEach((input) => input.parentElement.classList.toggle('bad', input === field));
        if (!field) return;
        card.classList.remove('shake');
        void card.offsetWidth; // relance l'animation
        card.classList.add('shake');
    }

    async function loadCaptcha() {
        clearTimeout(renewTimer);
        captchaId = '';
        answer.value = '';
        image.classList.add('loading');
        try {
            const res = await fetch('connexion/captcha', { cache: 'no-store' });
            const data = await res.json();
            if (!res.ok) throw new Error(data.error);
            captchaId = data.id;
            image.src = data.image;
            image.classList.remove('loading');
            renewTimer = setTimeout(loadCaptcha, 170000); // renouvelé avant qu'il n'expire
        } catch (e) {
            show(e.message && !/fetch|JSON/i.test(e.message) ? e.message : 'Serveur injoignable. Réessayez avec le bouton ↻.');
        }
    }

    function countdown() {
        const left = Math.ceil((lockedUntil - Date.now()) / 1000);
        if (left <= 0) {
            clearInterval(lockTimer);
            lockedUntil = 0;
            submit.disabled = false;
            label.textContent = 'Se connecter';
            show('');
            loadCaptcha();
            return;
        }
        const minutes = Math.floor(left / 60);
        label.textContent = `Réessayez dans ${minutes}:${String(left % 60).padStart(2, '0')}`;
    }

    function lockFor(seconds) {
        lockedUntil = Date.now() + seconds * 1000;
        submit.disabled = true;
        clearInterval(lockTimer);
        lockTimer = setInterval(countdown, 1000);
        countdown();
    }

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        if (busy || lockedUntil) return;
        if (!code.value) { show("Saisissez le code d'accès."); mark(code); return code.focus(); }
        if (!answer.value.trim()) { show('Recopiez le captcha.'); mark(answer); return answer.focus(); }

        busy = true;
        submit.disabled = true;
        submit.classList.add('busy');
        label.textContent = 'Vérification…';
        show('');
        mark(null);
        try {
            const res = await fetch('connexion', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: code.value, captchaId, captcha: answer.value })
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                clearTimeout(renewTimer);
                code.value = '';
                label.textContent = 'Accès autorisé';
                show('Ouverture de votre espace…', 'ok');
                card.classList.add('done');
                location.replace(destination);
                return;
            }
            show(data.error || `Erreur ${res.status}`);
            const field = data.field === 'captcha' ? answer : code;
            mark(field);
            label.textContent = 'Se connecter';
            submit.disabled = false;
            if (data.retryAfter) lockFor(data.retryAfter);
            await loadCaptcha(); // un captcha ne sert qu'une fois
            if (field === code) code.select();
            field.focus();
        } catch (e) {
            show('Serveur injoignable. Vérifiez que Thomas est bien lancé.');
            label.textContent = 'Se connecter';
            submit.disabled = false;
        } finally {
            busy = false;
            submit.classList.remove('busy');
        }
    });

    $('eye').addEventListener('click', () => {
        const reveal = code.type === 'password';
        code.type = reveal ? 'text' : 'password';
        $('eye').setAttribute('aria-pressed', String(reveal));
        $('eye').setAttribute('aria-label', reveal ? 'Masquer le code' : 'Afficher le code');
        code.focus();
    });

    ['keydown', 'keyup'].forEach((type) => code.addEventListener(type, (e) => {
        if (e.getModifierState) $('caps').hidden = !e.getModifierState('CapsLock');
    }));

    refresh.addEventListener('click', () => {
        refresh.classList.remove('spin');
        void refresh.offsetWidth;
        refresh.classList.add('spin');
        if (!lockedUntil) show('');
        loadCaptcha();
        answer.focus();
    });

    // Retour arrière du navigateur : on repart d'un captcha neuf
    addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

    loadCaptcha();
})();
