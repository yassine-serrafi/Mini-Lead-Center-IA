/**
 * Mini Lead Center — Console de Thomas
 * Suivi des conversations WhatsApp, fiche de chaque contact, raisonnement de Thomas,
 * reprise à la main. En mode local : simulation de messages entrants (rien n'est envoyé).
 */

const socket = io({ path: window.appPath('/socket.io') });
socket.on('connect_error', () => window.checkSession?.());

// ─── CONSTANTES ───────────────────────────────────────────────────────────────
const STATUS_LABELS = { open: 'En cours', closed: 'Close' };
const ROLE_LABELS = {
    client: 'Client', prestataire: 'Professionnel', futur_client: 'Futur client',
    futur_prestataire: 'Futur professionnel', autre: 'Autre', inconnu: 'Rôle inconnu'
};
const ROLE_CLASS = { client: 'r-client', futur_client: 'r-client', prestataire: 'r-pro', futur_prestataire: 'r-pro', autre: 'r-other', inconnu: 'r-other' };
const SOURCE_LABELS = { PRO: 'lien de la publicité', ref_pro: 'lien de la publicité', pub: 'lien de la publicité', EXPRESS: 'page de commande', 'APP-CLIENT': "aide de l'espace client", 'APP-PRO': "aide de l'espace pro", MODELE: "premier message envoyé par l'équipe" };
const VALUE_LABELS = { android: 'Android', iphone: 'iPhone', professionnel: 'Professionnel', particulier: 'Particulier' };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

// Numéro lisible : un identifiant « @lid » n'est pas un numéro (le vrai, s'il est connu, est dans la fiche)
function phoneLabel(jid) {
    const known = crmData[jid]?.phone;
    if (known) return known;
    const user = String(jid || '').split('@')[0];
    if (/@(lid|bsuid)$/.test(String(jid))) return `Numéro masqué …${user.slice(-4)}`;
    return /^\d{6,15}$/.test(user) ? `+${user}` : user;
}
// Nom affiché d'un contact : prénom connu par Thomas, sinon numéro
function displayName(jid) {
    const c = crmData[jid] || {};
    return (c.profile && c.profile.prenom) || c.name || phoneLabel(jid);
}
function roleBadges(jid, { full = false } = {}) {
    const c = crmData[jid] || {};
    const p = c.profile || {};
    const out = [];
    if (p.role && (full || p.role !== 'inconnu')) out.push(`<span class="role-badge ${ROLE_CLASS[p.role] || 'r-other'}">${esc(ROLE_LABELS[p.role] || p.role)}</span>`);
    if (full && p.a_un_compte && p.a_un_compte !== 'inconnu') out.push(`<span class="role-badge r-other">compte : ${esc(p.a_un_compte)}</span>`);
    if (full && p.ville) out.push(`<span class="role-badge r-other">📍 ${esc(p.ville)}</span>`);
    if (c.aiEnabled === false) out.push('<span class="role-badge r-manual">manuel</span>');
    return out.join('');
}

// Messages non textuels : le serveur les note entre crochets, la console les affiche proprement
function mediaInfo(text) {
    const t = String(text || '').trim();
    let m;
    if ((m = t.match(/^\[MESSAGE VOCAL TRANSCRIT[^\]]*\]\s*:?\s*"?([\s\S]*?)"?$/))) return { icon: 'microphone', label: 'Vocal (transcription approximative)', short: 'Vocal', body: m[1] };
    if (/^\[MESSAGE VOCAL INAUDIBLE\]/.test(t)) return { icon: 'microphone-slash', label: 'Vocal inaudible', short: 'Vocal inaudible', body: '' };
    if (/^\[MESSAGE VOCAL NON ÉCOUTÉ\]/.test(t)) return { icon: 'microphone', label: 'Vocal (non transcrit, à écouter sur le téléphone)', short: 'Vocal', body: '' };
    if ((m = t.match(/^([\s\S]*?)\n?\[DOCUMENT ENVOYÉ(?: « ([^»]*) »)?[^\]]*\]$/))) return { icon: 'file', label: `Document${m[2] ? ` « ${m[2]} »` : ''} (non ouvert par ${agentName})`, short: 'Document', body: m[1] };
    if ((m = t.match(/^([\s\S]*?)\n?\[VIDÉO ENVOYÉE[^\]]*\]$/))) return { icon: 'video', label: `Vidéo (non visionnée par ${agentName})`, short: 'Vidéo', body: m[1] };
    return null;
}

// ─── STATE ────────────────────────────────────────────────────────────────────
let agentName = 'Thomas';
let isLocalMode = false;
let waStatus = 'INITIALIZING';
let serverUp = true;
let systemState = {};
let activeJid = null;
let chatHistory = {};
let crmData = {};
let unreadCounts = {};
let typingTimers = {};
const drafts = {};          // brouillon propre à chaque conversation
let lastSent = null;        // texte à restaurer si l'envoi échoue
let qrUrl = null;
let qrDismissed = false;
let ctxTargetText = '';
let searchQuery = '';
let currentFilter = 'all';
let _audioCtx = null;
let deepLinkJid = new URLSearchParams(location.search).get('jid');

// ─── DOM REFS ─────────────────────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const dom = {
    layout:           $('app-layout'),
    overlay:          $('login-overlay'),
    qr:               $('qr-image'),
    qrLater:          $('qr-later'),
    contacts:         $('contact-list'),
    filters:          document.querySelectorAll('.filter-chip'),
    searchInput:      $('search-input'),
    sidebarStatus:    $('sidebar-status'),
    ctxMenu:          $('ctx-menu'),
    ctxCopy:          $('ctx-copy'),
    scrollBtn:        $('scroll-bottom-btn'),
    scrollBadge:      $('scroll-badge'),
    emptyPlaceholder: $('empty-chat-placeholder'),
    placeholderNote:  $('placeholder-note'),
    chat: {
        area:        $('messages-area'),
        input:       $('chat-input'),
        send:        $('send-btn'),
        hint:        $('input-hint'),
        back:        $('btn-back'),
        aiToggle:    $('ai-toggle'),
        resolveBtn:  $('btn-resolve'),
        deleteBtn:   $('btn-delete'),
        stopIaBtn:   $('btn-stop-ia'),
        relaunchBtn: $('btn-relaunch-ia'),
        infoPanelBtn:$('btn-info-panel'),
        header: {
            info:   $('active-chat-info'),
            name:   $('header-name'),
            badges: $('header-badges'),
            avatar: $('header-avatar'),
            status: $('header-status-text'),
            typing: $('typing-indicator'),
        }
    },
    panel: {
        aside:    $('contact-panel'),
        close:    $('cp-close'),
        avatar:   $('cp-avatar'),
        name:     $('cp-name'),
        phone:    $('cp-phone'),
        role:     $('cp-role'),
        place:    $('cp-place'),
        details:  $('cp-details'),
        source:   $('cp-source'),
        memo:     $('cp-memo'),
        ai:       $('cp-ai'),
        notes:    $('cp-notes'),
        msgcount: $('cp-msgcount'),
    },
    banners:      $('console-banners'),
    localPanel:   $('local-panel'),
    lpToggle:     $('lp-toggle'),
    lpPhone:      $('lp-phone'),
    lpText:       $('lp-text'),
    lpSend:       $('lp-send'),
    lpError:      $('lp-error'),
};

// Derive panel open state from DOM — no separate boolean to keep in sync
const isPanelOpen = () => !dom.panel.aside.classList.contains('hidden');
const store = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* stockage indisponible */ } }
};

// ─── INIT ─────────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
    setupEvents();
    setupLocalPanel();
    updateComposer();
});

// ─── MODE LOCAL : message entrant simulé ──────────────────────────────────────
function setLocalCollapsed(collapsed) {
    dom.localPanel.classList.toggle('collapsed', collapsed);
    dom.lpToggle.setAttribute('aria-expanded', String(!collapsed));
}
function setupLocalPanel() {
    dom.lpPhone.value = store.get('leadcenter-lp-phone') || '';
    const saved = store.get('leadcenter-lp-collapsed');
    setLocalCollapsed(saved === null ? isNarrow() : saved === '1');
    dom.lpToggle.addEventListener('click', () => {
        const collapsed = !dom.localPanel.classList.contains('collapsed');
        setLocalCollapsed(collapsed);
        store.set('leadcenter-lp-collapsed', collapsed ? '1' : '0');
    });
    const send = async () => {
        if (dom.lpSend.disabled) return;
        const phone = dom.lpPhone.value.trim();
        const text = dom.lpText.value.trim();
        if (!phone || !text) return showLocalError('Indiquez un numéro et un message.');
        store.set('leadcenter-lp-phone', phone);
        dom.lpSend.disabled = true;
        dom.lpSend.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Thomas réfléchit…';
        showLocalError('');
        try {
            const res = await fetch('/api/local/message', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, text })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
            dom.lpText.value = '';
            if (data.jid && data.jid !== activeJid) openChat(data.jid);
            if (data.skipped) showLocalError(data.skipped);
        } catch (e) {
            showLocalError(e.message);
        } finally {
            dom.lpSend.disabled = false;
            dom.lpSend.innerHTML = '<i class="fas fa-paper-plane"></i> Envoyer à Thomas';
        }
    };
    dom.lpSend.addEventListener('click', send);
    dom.lpPhone.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dom.lpText.focus(); } });
    dom.lpText.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
}
function showLocalError(msg) {
    dom.lpError.textContent = msg;
    dom.lpError.classList.toggle('hidden', !msg);
}

// ─── BANDEAUX (serveur, mode local, incident, Thomas coupé) ───────────────────
function renderBanners() {
    const out = [];
    if (!serverUp) out.push('<div class="console-banner danger">🔌 Serveur injoignable : les messages ne se mettent plus à jour. Vérifiez que Thomas est démarré.</div>');
    if (isLocalMode) out.push(`<div class="console-banner info">🧪 Mode local : WhatsApp est désactivé, aucun message n'est envoyé.<span class="hide-sm"> Testez avec « simuler un message entrant » ou le <a href="vuepro.html#simulateur" target="_blank">simulateur</a>.</span></div>`);
    if (systemState.aiStopped) out.push('<div class="console-banner danger">💀 Thomas est coupé (kill switch) : il ne répond plus à personne.</div>');
    if (systemState.isSleeping) out.push(`<div class="console-banner warn">💤 Mode sommeil programmé activé (${esc(systemState.sleepStart)} h → ${esc(systemState.sleepEnd)} h).</div>`);
    if (systemState.incidentNote) out.push(`<div class="console-banner warn">📢 Incident en cours : ${esc(systemState.incidentNote)}</div>`);
    dom.banners.innerHTML = out.join('');
}

// ─── ÉTAT DE CONNEXION ────────────────────────────────────────────────────────
function renderSidebarStatus() {
    const labels = {
        CONNECTED: ['● WhatsApp connecté', '#007a5a'],
        DISCONNECTED: ['● WhatsApp déconnecté', '#c62828'],
        SCAN_REQUIRED: ['● QR à scanner', '#a45a00'],
        INITIALIZING: ['● Initialisation…', '#a45a00'],
        API_SETUP: ['● API à configurer', '#a45a00'],
        LOCAL: ['● Mode local', '#1d4ed8']
    };
    // Le QR reste proposé entre deux renouvellements (l'état passe alors brièvement à « déconnecté »)
    const canShowQr = serverUp && !!qrUrl && waStatus !== 'CONNECTED' && waStatus !== 'LOCAL';
    const [text, color] = !serverUp ? ['● Serveur injoignable', '#c62828'] : (labels[waStatus] || labels.INITIALIZING);
    dom.sidebarStatus.textContent = canShowQr ? `${text} (afficher)` : text;
    dom.sidebarStatus.style.color = color;
    dom.sidebarStatus.disabled = !canShowQr;
}

// Raison pour laquelle on ne peut pas écrire à la main (vide si l'envoi est possible)
function composerBlock() {
    if (!serverUp) return ['Serveur injoignable', ''];
    if (isLocalMode) return ['Mode local : envoi désactivé', 'Rien ne peut partir en mode local. Pour tester, utilisez « simuler un message entrant ».'];
    if (waStatus === 'API_SETUP') return ['API WhatsApp à configurer', 'Renseignez l\'API dans VuePro, Centre de contrôle.'];
    if (waStatus !== 'CONNECTED') return ['WhatsApp non connecté', 'Connectez WhatsApp pour écrire à la main.'];
    return null;
}
function updateComposer() {
    const block = composerBlock();
    dom.chat.input.disabled = !!block;
    dom.chat.send.disabled = !!block;
    dom.chat.input.placeholder = block ? block[0] : 'Écrire un message à la main…';
    dom.chat.hint.textContent = block ? block[1] : `Entrée pour envoyer. ${agentName} reprendra ensuite ; pour gérer seul, utilisez STOP ${agentName.toUpperCase()}.`;
    dom.chat.relaunchBtn.disabled = !serverUp || (!isLocalMode && waStatus !== 'CONNECTED');
}
function autosizeInput() {
    dom.chat.input.style.height = 'auto';
    if (dom.chat.input.value) dom.chat.input.style.height = Math.min(dom.chat.input.scrollHeight, 120) + 'px';
    dom.chat.send.classList.toggle('has-text', dom.chat.input.value.trim().length > 0);
}

// ─── EVENTS ───────────────────────────────────────────────────────────────────
function setupEvents() {
    dom.chat.send.addEventListener('click', sendMessage);
    dom.chat.input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
    });
    dom.chat.input.addEventListener('input', autosizeInput);

    dom.searchInput.addEventListener('input', (e) => {
        searchQuery = e.target.value.toLowerCase().trim();
        renderContacts();
    });

    dom.filters.forEach(btn => {
        btn.addEventListener('click', () => {
            dom.filters.forEach(f => f.classList.remove('active'));
            btn.classList.add('active');
            currentFilter = btn.dataset.filter;
            renderContacts();
        });
    });

    dom.chat.area.addEventListener('scroll', handleScrollPosition);
    dom.scrollBtn.addEventListener('click', () => scrollToBottom(true));

    dom.chat.back.addEventListener('click', () => { leaveChat(); renderContacts(); });
    dom.chat.infoPanelBtn.addEventListener('click', toggleContactPanel);
    dom.chat.header.info.addEventListener('click', toggleContactPanel);
    dom.chat.header.info.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleContactPanel(); } });
    dom.panel.close.addEventListener('click', closeContactPanel);

    dom.chat.aiToggle.addEventListener('change', () => setAiForActive(dom.chat.aiToggle.checked));
    dom.chat.stopIaBtn.addEventListener('click', () => {
        if (activeJid) setAiForActive(crmData[activeJid]?.aiEnabled === false);
    });

    dom.chat.relaunchBtn.addEventListener('click', () => {
        if (!activeJid) return;
        if (!confirm(`${agentName} reprend la conversation à partir du dernier message de la personne (consomme des jetons OpenAI). Continuer ?`)) return;
        socket.emit('relaunch_ai', activeJid);
        appendSystemMessage(`♻️ ${agentName} reprend la conversation…`);
        scrollToBottom(true);
        dom.chat.relaunchBtn.disabled = true;
        setTimeout(updateComposer, 3000);
    });

    dom.chat.resolveBtn.addEventListener('click', () => {
        const jid = activeJid;
        if (!jid) return;
        const reopen = crmData[jid]?.status === 'closed';
        const updates = reopen ? { status: 'open', priority: 'normal' } : { status: 'closed', priority: 'low' };
        fetch('/api/crm/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jid, updates })
        }).then(r => r.ok ? r.json() : Promise.reject())
          .then(() => {
            crmData[jid] = { ...(crmData[jid] || {}), ...updates };
            if (jid === activeJid) {
                updateHeader(jid);
                if (isPanelOpen()) updateContactPanel(jid);
                appendSystemMessage(reopen ? '↩️ Conversation rouverte' : '✅ Conversation marquée comme close');
                scrollToBottom(true);
            }
            renderContacts();
          })
          .catch(() => alert('Impossible de modifier la conversation. Vérifiez la connexion.'));
    });

    dom.chat.deleteBtn.addEventListener('click', () => {
        if (!activeJid) return;
        if (!confirm("Supprimer l'historique de cette conversation ? (La fiche du contact et ses données Mini Lead Center sont conservées ; pour tout effacer, utilisez le tableau de bord.)")) return;
        const jid = activeJid;
        socket.emit('delete_conversation', jid);
        delete chatHistory[jid];
        delete unreadCounts[jid];
        leaveChat();
        delete drafts[jid];
        renderContacts();
        updateTabTitle();
    });

    dom.qrLater.addEventListener('click', () => { qrDismissed = true; dom.overlay.classList.add('hidden'); });
    dom.sidebarStatus.addEventListener('click', () => {
        if (!qrUrl) return;
        qrDismissed = false;
        dom.overlay.classList.remove('hidden');
    });

    document.addEventListener('click', hideCtxMenu);

    dom.ctxCopy.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!ctxTargetText || !navigator.clipboard) return hideCtxMenu();
        navigator.clipboard.writeText(ctxTargetText)
            .then(() => { dom.ctxCopy.innerHTML = '<i class="fas fa-check"></i> Copié'; })
            .catch(() => { dom.ctxCopy.innerHTML = '<i class="fas fa-times"></i> Copie impossible'; })
            .finally(() => setTimeout(() => { hideCtxMenu(); dom.ctxCopy.innerHTML = '<i class="fas fa-copy"></i> Copier'; }, 900));
    });

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { hideCtxMenu(); closeContactPanel(); }
        if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); dom.searchInput.focus(); }
    });
}

function setAiForActive(active) {
    if (!activeJid) return;
    socket.emit('toggle_ai', { jid: activeJid, active });
    if (crmData[activeJid]) crmData[activeJid].aiEnabled = active;
    else crmData[activeJid] = { aiEnabled: active };
    dom.chat.aiToggle.checked = active;
    updateStopIaButton();
    updateHeader(activeJid);
    if (isPanelOpen()) updateContactPanel(activeJid);
    renderContacts();
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────

function applyAvatarStyle(el, name) {
    el.innerHTML = avatarContent(name);
    el.style.background = getAvatarColor(name);
}
function avatarContent(name) {
    return /^\+?\d+$|^Numéro masqué/.test(name) ? '<i class="fas fa-user"></i>' : esc(name.substring(0, 2).toUpperCase());
}

// ─── SOCKET HANDLERS ──────────────────────────────────────────────────────────

socket.on('qr_code', (url) => {
    qrUrl = url || null;
    if (url) {
        dom.qr.src = url;
        if (!qrDismissed) dom.overlay.classList.remove('hidden');
    } else dom.overlay.classList.add('hidden');
    renderSidebarStatus();
});

socket.on('status', (status) => {
    serverUp = true;
    waStatus = status;
    if (status === 'CONNECTED' || status === 'LOCAL') { dom.overlay.classList.add('hidden'); qrDismissed = false; qrUrl = null; }
    isLocalMode = status === 'LOCAL';
    dom.localPanel.classList.toggle('hidden', !isLocalMode);
    renderSidebarStatus();
    renderBanners();
    updateComposer();
});

socket.on('disconnect', () => { serverUp = false; renderSidebarStatus(); renderBanners(); updateComposer(); });
socket.on('connect', () => { serverUp = true; renderSidebarStatus(); renderBanners(); updateComposer(); });

socket.on('system_state', (s) => {
    systemState = s || {};
    if (systemState.localMode) {
        isLocalMode = true;
        dom.localPanel.classList.remove('hidden');
    }
    renderBanners();
    updateComposer();
});

socket.on('config_update', (cfg) => {
    if (!cfg || !cfg.agentName) return;
    agentName = cfg.agentName;
    ['typing-agent', 'brand-agent', 'placeholder-agent', 'toggle-agent'].forEach(id => {
        const el = $(id);
        if (el) el.textContent = agentName;
    });
    updateStopIaButton();
    updateComposer();
    updateTabTitle();
});

// Lien direct depuis VuePro : « ./#c=<contact> » ouvre la conversation
let wantedChat = location.hash.startsWith('#c=') ? decodeURIComponent(location.hash.slice(3)) : '';

socket.on('init_history', (history) => {
    chatHistory = history || {};
    renderContacts();
    if (wantedChat && chatHistory[wantedChat]) {
        activeJid = null;
        openChat(wantedChat);
        wantedChat = '';
    }
    // Reconnexion au serveur : la conversation ouverte est rechargée
    if (activeJid) {
        if (chatHistory[activeJid]) openChat(activeJid);
        else leaveChat();
    }
    // Lien direct depuis le tableau de bord : /?jid=...
    if (deepLinkJid && !activeJid) {
        if (chatHistory[deepLinkJid]) openChat(deepLinkJid);
        else {
            dom.placeholderNote.textContent = `Aucun message enregistré pour ${phoneLabel(deepLinkJid)}.`;
            dom.placeholderNote.classList.remove('hidden');
        }
        deepLinkJid = null;
    }
});

// Raisonnement de Thomas après chaque tour : fiche et mémo à jour en direct
socket.on('thomas_analysis', (data) => {
    if (!data || !data.jid) return;
    crmData[data.jid] = { ...(crmData[data.jid] || {}), profile: data.profile, memo: data.memo };
    if (data.jid === activeJid) {
        hideTypingIndicator(data.jid);
        updateHeader(activeJid);
        if (isPanelOpen()) updateContactPanel(activeJid);
    }
    renderContacts();
});

socket.on('message_failed', ({ jid, id, error }) => {
    const msg = (chatHistory[jid] || []).find(m => m.id === id);
    if (!msg) return;
    msg.failed = error;
    if (jid === activeJid) appendSystemMessage(`⚠️ Un message n'a pas été remis : ${error}`);
});

socket.on('manual_reply_error', (data) => {
    if (!data) return;
    // Le texte n'est pas perdu : il revient dans la zone de saisie de la bonne conversation
    if (lastSent && lastSent.jid === data.jid) {
        if (data.jid === activeJid && !dom.chat.input.value) { dom.chat.input.value = lastSent.text; autosizeInput(); }
        else if (data.jid !== activeJid) drafts[data.jid] = lastSent.text;
        lastSent = null;
    }
    if (data.jid === activeJid) {
        appendSystemMessage(`❌ Message non envoyé : ${data.error}`);
        scrollToBottom(true);
    } else {
        alert(`Message non envoyé : ${data.error}`);
    }
});

socket.on('init_crm', (crm) => {
    crmData = crm || {};
    if (activeJid) { updateHeader(activeJid); if (isPanelOpen()) updateContactPanel(activeJid); }
    renderContacts();
});

// Mise à jour live d'une fiche contact (profil, mémo, statut, notes...)
socket.on('crm_update', (update) => {
    if (!update || !update.jid) return;
    crmData[update.jid] = update.data;
    if (update.jid === activeJid) { updateHeader(activeJid); if (isPanelOpen()) updateContactPanel(activeJid); }
    renderContacts();
});

socket.on('new_message', (msg) => {
    if (!chatHistory[msg.jid]) chatHistory[msg.jid] = [];
    const hist = chatHistory[msg.jid];
    hist.push(msg);

    if (msg.jid !== activeJid && msg.from === 'client') {
        unreadCounts[msg.jid] = (unreadCounts[msg.jid] || 0) + 1;
        playNotificationSound();
        updateTabTitle();
    }

    renderContacts();

    if (activeJid !== msg.jid) return;
    const prev = hist[hist.length - 2];
    const newDay = needsDateDivider(prev, msg);
    if (newDay) appendDateDivider(msg.timestamp);
    if (msg.from === 'system') {
        appendSystemMessage(msg.text);
    } else {
        const grouped = !newDay && prev && senderKey(prev) === senderKey(msg);
        if (grouped) dom.chat.area.lastElementChild?.classList.remove('last');
        appendMessage(msg, !grouped, true);
    }
    scrollToBottomIfNear();

    const willAnswer = crmData[msg.jid]?.aiEnabled !== false && !systemState.aiStopped;
    if (msg.from === 'client' && willAnswer) showTypingIndicator(msg.jid);
    else hideTypingIndicator(msg.jid);
});

socket.on('ai_status', (data) => {
    if (crmData[data.jid]) crmData[data.jid].aiEnabled = data.active;
    if (activeJid === data.jid) {
        dom.chat.aiToggle.checked = data.active;
        updateStopIaButton();
    }
    if (isPanelOpen() && activeJid === data.jid) updateContactPanel(data.jid);
});

socket.on('conversation_deleted', (jid) => {
    delete chatHistory[jid];
    delete unreadCounts[jid];
    delete drafts[jid];
    clearTimeout(typingTimers[jid]);
    delete typingTimers[jid];
    if (activeJid === jid) { leaveChat(); delete drafts[jid]; }
    renderContacts();
    updateTabTitle();
});

// ─── RENDER CONTACTS ──────────────────────────────────────────────────────────

function previewHTML(last) {
    if (!last) return '';
    if (last.from === 'system') return '<em>Message système</em>';
    const prefix = (last.from === 'me' || last.from === 'bot') ? `<b>${esc(last.by === 'operateur' ? 'Équipe' : agentName)} :</b> ` : '';
    const media = last.hasImage ? { icon: 'camera', short: 'Photo', body: '' } : mediaInfo(last.text);
    if (media) return `${prefix}<i class="fas fa-${media.icon}"></i> ${esc(media.body || media.short)}`;
    return prefix + esc(last.text || '');
}

function renderContacts() {
    try {
        let threads = Object.keys(chatHistory || {}).map(jid => {
            const msgs = Array.isArray(chatHistory[jid]) ? chatHistory[jid] : [];
            const last = msgs.length > 0 ? msgs[msgs.length - 1] : null;
            return { jid, lastMsg: last, timestamp: last ? (last.timestamp || 0) : 0 };
        }).sort((a, b) => b.timestamp - a.timestamp);
        const total = threads.length;

        if (searchQuery) {
            threads = threads.filter(t => {
                const p = crmData[t.jid]?.profile || {};
                const hay = [t.jid, displayName(t.jid), p.ville, (p.services || []).join(' '), ROLE_LABELS[p.role], t.lastMsg?.text].join(' ').toLowerCase();
                return hay.includes(searchQuery);
            });
        }

        threads = threads.filter(t => {
            const role = crmData[t.jid]?.profile?.role;
            if (currentFilter === 'unread') return (unreadCounts[t.jid] || 0) > 0;
            if (currentFilter === 'pros') return role === 'prestataire' || role === 'futur_prestataire';
            if (currentFilter === 'clients') return role === 'client' || role === 'futur_client';
            if (currentFilter === 'manual') return crmData[t.jid]?.aiEnabled === false;
            return true;
        });

        const frag = document.createDocumentFragment();

        if (threads.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'list-empty';
            empty.textContent = total ? 'Aucune conversation pour cette recherche ou ce filtre.' : 'Aucune conversation pour le moment.';
            frag.appendChild(empty);
        } else {
            const focused = document.activeElement?.closest?.('.contact-item')?.dataset.jid;
            threads.forEach(t => {
                const div = document.createElement('div');
                const isActive = t.jid === activeJid;
                const unread = unreadCounts[t.jid] || 0;
                div.className = `contact-item${isActive ? ' active' : ''}${(!isActive && unread > 0) ? ' unread' : ''}`;
                div.dataset.jid = t.jid;
                div.setAttribute('role', 'button');
                div.tabIndex = 0;
                div.onclick = () => openChat(t.jid);
                div.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openChat(t.jid); } };

                const name = displayName(t.jid);
                div.innerHTML = `
                    <div class="contact-avatar" style="background:${getAvatarColor(name)}">${avatarContent(name)}</div>
                    <div class="contact-info">
                        <div class="contact-header">
                            <div class="contact-name"><span class="cn-text" title="${esc(name)}">${esc(name)}</span><span class="role-badges">${roleBadges(t.jid)}</span></div>
                            <div class="contact-time">${t.lastMsg ? formatSmartTime(t.lastMsg.timestamp) : ''}</div>
                        </div>
                        <div class="contact-footer">
                            <div class="contact-preview"><span class="cp-text">${previewHTML(t.lastMsg)}</span></div>
                            ${(!isActive && unread > 0) ? `<div class="unread-badge">${unread > 99 ? '99+' : unread}</div>` : ''}
                        </div>
                    </div>`;
                frag.appendChild(div);
            });
            if (focused) queueMicrotask(() => [...dom.contacts.children].find(el => el.dataset.jid === focused)?.focus());
        }

        dom.contacts.innerHTML = '';
        dom.contacts.appendChild(frag);
    } catch (e) {
        console.error('🔥 Erreur renderContacts:', e);
        dom.contacts.innerHTML = `<div class="list-empty">Erreur : ${esc(e.message)}</div>`;
    }
}

// ─── OPEN CHAT ────────────────────────────────────────────────────────────────

function openChat(jid) {
    const changed = activeJid !== jid;
    if (changed && activeJid) drafts[activeJid] = dom.chat.input.value;
    activeJid = jid;
    unreadCounts[jid] = 0;
    updateTabTitle();
    dom.layout.classList.remove('no-chat');
    dom.layout.classList.add('chat-open');
    if (changed) { dom.chat.input.value = drafts[jid] || ''; }
    renderContacts();
    updateHeader(jid);
    if (isPanelOpen()) updateContactPanel(jid);

    const frag = document.createDocumentFragment();
    const msgs = chatHistory[jid] || [];
    let lastKey = null;
    let lastDateKey = null;

    msgs.forEach((msg, index) => {
        const dateKey = msg.timestamp ? new Date(msg.timestamp).toDateString() : null;
        if (dateKey && dateKey !== lastDateKey) {
            const divEl = document.createElement('div');
            divEl.className = 'date-divider';
            divEl.textContent = formatDateDivider(msg.timestamp);
            frag.appendChild(divEl);
            lastDateKey = dateKey;
            lastKey = null;
        }

        if (msg.from === 'system') {
            const sysEl = document.createElement('div');
            sysEl.className = 'system-msg';
            sysEl.textContent = msg.text;
            frag.appendChild(sysEl);
            lastKey = null;
            return;
        }

        const next = msgs[index + 1];
        const isFirst = lastKey !== senderKey(msg);
        const isLast = !next || next.from === 'system' || senderKey(next) !== senderKey(msg)
            || (next.timestamp && new Date(next.timestamp).toDateString() !== dateKey);
        frag.appendChild(buildMessageEl(msg, isFirst, isLast));
        lastKey = senderKey(msg);
    });

    dom.chat.area.innerHTML = '';
    dom.chat.area.appendChild(frag);

    hideTypingIndicator(jid);
    updateComposer();
    autosizeInput();
    scrollToBottom(false);
}

// Ferme la conversation affichée (le brouillon est gardé)
function leaveChat() {
    if (activeJid) drafts[activeJid] = dom.chat.input.value;
    activeJid = null;
    closeContactPanel();
    resetChatArea();
}

// ─── MESSAGE RENDERING ────────────────────────────────────────────────────────

// Un message de l'équipe ou une relance ne doit pas se fondre dans les bulles précédentes de Thomas
const senderKey = (m) => `${m.from}|${m.by || ''}|${m.relance ? 'r' : ''}`;
const clock = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const multiline = (s) => esc(s).replace(/\n/g, '<br>');

function messageContent(msg) {
    if (msg.hasImage) {
        const caption = msg.text && msg.text !== '[IMAGE ENVOYÉE]' ? `<span>${multiline(msg.text)}</span>` : '';
        return `<div class="msg-image-placeholder"><i class="fas fa-image"></i> Photo</div>${caption}`;
    }
    const media = mediaInfo(msg.text);
    if (media) return `<div class="msg-image-placeholder"><i class="fas fa-${media.icon}"></i> ${esc(media.label)}</div>${media.body ? `<span>${multiline(media.body)}</span>` : ''}`;
    return `<span>${multiline(msg.text || '')}</span>`;
}

function buildMessageEl(msg, isFirst, isLast) {
    const div = document.createElement('div');
    const fromType = (msg.from === 'me' || msg.from === 'bot') ? 'out' : 'in';
    div.className = `msg ${fromType}${isFirst ? ' first' : ''}${isLast ? ' last' : ''}`;

    // Auteur d'un message sortant : Thomas (IA) ou l'équipe (réponse manuelle)
    let author = '';
    if (fromType === 'out' && isFirst) {
        author = msg.by === 'operateur'
            ? '<div class="msg-author op">Équipe</div>'
            : `<div class="msg-author">${esc(agentName)}${msg.relance ? ' · relance automatique' : ''}${msg.template ? ` · modèle « ${esc(msg.template)} »` : ''}</div>`;
    }

    const time = msg.timestamp ? clock(msg.timestamp) : esc(String(msg.time || '').split(':').slice(0, 2).join(':'));
    const why = msg.analyse ? ` <button type="button" class="why-btn" title="Voir le raisonnement de ${esc(agentName)} (jamais envoyé)" aria-expanded="false">pourquoi ?</button>` : '';
    // Meta a signalé après coup que le message n'est pas arrivé
    const failed = msg.failed ? `<div class="msg-failed">⚠️ Non remis : ${esc(msg.failed)}</div>` : '';
    div.innerHTML = author + messageContent(msg) + failed + `<span class="msg-meta">${time}${why}</span>`
        + (msg.analyse ? `<div class="why-box hidden"><b>Raisonnement de ${esc(agentName)}</b><br>${multiline(msg.analyse)}</div>` : '');
    if (msg.analyse) {
        div.querySelector('.why-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            const hidden = div.querySelector('.why-box').classList.toggle('hidden');
            e.currentTarget.setAttribute('aria-expanded', String(!hidden));
        });
    }

    if (msg.timestamp) div.title = new Date(msg.timestamp).toLocaleString('fr-FR');
    div.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const media = msg.hasImage ? null : mediaInfo(msg.text);
        ctxTargetText = String(window.getSelection() || '') || (media ? media.body : msg.text) || '';
        showCtxMenu(e.clientX, e.clientY);
    });
    return div;
}

function appendMessage(msg, isFirst, isLast) {
    dom.chat.area.appendChild(buildMessageEl(msg, isFirst, isLast));
}

function appendDateDivider(timestamp) {
    const div = document.createElement('div');
    div.className = 'date-divider';
    div.textContent = formatDateDivider(timestamp);
    dom.chat.area.appendChild(div);
}

function appendSystemMessage(text) {
    const div = document.createElement('div');
    div.className = 'system-msg';
    div.textContent = text;
    dom.chat.area.appendChild(div);
}

function needsDateDivider(prev, next) {
    if (!next?.timestamp) return false;
    if (!prev?.timestamp) return true;
    return new Date(prev.timestamp).toDateString() !== new Date(next.timestamp).toDateString();
}

// ─── HEADER ───────────────────────────────────────────────────────────────────

function updateHeader(jid) {
    const name = displayName(jid);
    dom.chat.header.name.textContent = name;
    applyAvatarStyle(dom.chat.header.avatar, name);
    dom.chat.header.badges.innerHTML = roleBadges(jid, { full: true });

    dom.chat.aiToggle.checked = crmData[jid]?.aiEnabled !== false;
    updateStopIaButton();
    const c = crmData[jid] || {};
    const phone = phoneLabel(jid);
    const parts = [phone !== name ? phone : '', STATUS_LABELS[c.status] || 'En cours', c.memo || ''].filter(Boolean);
    dom.chat.header.status.textContent = parts.join(' · ');
    dom.chat.header.status.title = c.memo || '';

    const closed = c.status === 'closed';
    dom.chat.resolveBtn.innerHTML = closed
        ? '<i class="fas fa-undo"></i> <span class="lbl">Rouvrir</span>'
        : '<i class="fas fa-check-circle"></i> <span class="lbl">Clore</span>';
    dom.chat.resolveBtn.title = closed ? 'Rouvrir la conversation' : 'Marquer la conversation comme close';
    dom.chat.resolveBtn.setAttribute('aria-label', closed ? 'Rouvrir la conversation' : 'Clore la conversation');
}

function updateStopIaButton() {
    if (!activeJid) return;
    const aiOn = crmData[activeJid]?.aiEnabled !== false;
    dom.chat.stopIaBtn.classList.toggle('active', !aiOn);
    dom.chat.stopIaBtn.innerHTML = aiOn
        ? `<i class="fas fa-hand-paper"></i> <span class="lbl">STOP ${esc(agentName.toUpperCase())}</span>`
        : '<i class="fas fa-play"></i> <span class="lbl">RÉACTIVER</span>';
    dom.chat.stopIaBtn.setAttribute('aria-label', aiOn ? `Couper ${agentName} pour cette conversation` : `Réactiver ${agentName}`);
}

// ─── TYPING INDICATOR ─────────────────────────────────────────────────────────

function showTypingIndicator(jid) {
    if (jid !== activeJid) return;
    dom.chat.header.typing.classList.remove('hidden');
    dom.chat.header.status.classList.add('hidden');
    clearTimeout(typingTimers[jid]);
    typingTimers[jid] = setTimeout(() => hideTypingIndicator(jid), 15000);
}

function hideTypingIndicator(jid) {
    if (jid !== activeJid) return;
    dom.chat.header.typing.classList.add('hidden');
    dom.chat.header.status.classList.remove('hidden');
    clearTimeout(typingTimers[jid]);
}

// ─── SCROLL ───────────────────────────────────────────────────────────────────

function scrollToBottom(smooth = false) {
    dom.chat.area.scrollTo({ top: dom.chat.area.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function scrollToBottomIfNear() {
    const area = dom.chat.area;
    const distFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
    if (distFromBottom < 200) scrollToBottom(true);
    else dom.scrollBtn.classList.remove('hidden');
}

function handleScrollPosition() {
    const area = dom.chat.area;
    const distFromBottom = area.scrollHeight - area.scrollTop - area.clientHeight;
    const isFarFromBottom = distFromBottom > 300;
    dom.scrollBtn.classList.toggle('hidden', !isFarFromBottom || !activeJid);
    if (!isFarFromBottom) { dom.scrollBadge.classList.add('hidden'); dom.scrollBadge.textContent = '0'; }
}

// ─── CONTACT PANEL ────────────────────────────────────────────────────────────

function toggleContactPanel() {
    if (!activeJid) return;
    if (isPanelOpen()) {
        closeContactPanel();
    } else {
        dom.panel.aside.classList.remove('hidden');
        updateContactPanel(activeJid);
    }
}

function closeContactPanel() {
    dom.panel.aside.classList.add('hidden');
}

function updateContactPanel(jid) {
    if (!jid) return;
    const crm = crmData[jid] || {};
    const p = crm.profile || {};
    const hist = chatHistory[jid] || [];
    const name = displayName(jid);
    const dash = (v) => (v && v !== 'inconnu') ? (VALUE_LABELS[v] || v) : '—';

    applyAvatarStyle(dom.panel.avatar, name);
    dom.panel.name.textContent = name;
    dom.panel.phone.textContent = phoneLabel(jid) === name ? '' : phoneLabel(jid);
    dom.panel.role.textContent = `${ROLE_LABELS[p.role] || 'Rôle inconnu'} · compte : ${p.a_un_compte || 'inconnu'}`;
    dom.panel.place.textContent = `${dash(p.ville)} · ${(p.services || []).join(', ') || '—'}`;
    dom.panel.details.textContent = `${dash(p.statut)} · ${dash(p.telephone_type)} · ${dash(p.langue)}`;
    dom.panel.source.textContent = crm.source ? (SOURCE_LABELS[crm.source] || crm.source) : 'Contact direct (pas de référence)';
    dom.panel.memo.textContent = crm.memo || 'Pas encore de mémo.';
    dom.panel.ai.textContent = `${crm.aiEnabled !== false ? '✅ Actif' : '✋ Coupé (reprise à la main)'} · ${STATUS_LABELS[crm.status] || 'En cours'}`;
    dom.panel.notes.textContent = crm.notes || 'Aucune note';
    const firstTs = crm.firstSeenAt || (hist.find(m => m.timestamp) || {}).timestamp;
    dom.panel.msgcount.textContent = `${hist.length} message(s) · ${firstTs ? new Date(firstTs).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}`;
}

// ─── SEND / RESET ─────────────────────────────────────────────────────────────

function sendMessage() {
    const text = dom.chat.input.value.trim();
    if (!text || !activeJid || composerBlock()) return;
    lastSent = { jid: activeJid, text };
    socket.emit('manual_reply', { jid: activeJid, text });
    dom.chat.input.value = '';
    delete drafts[activeJid];
    autosizeInput();
}

function resetChatArea() {
    dom.chat.area.innerHTML = '';
    dom.chat.input.value = '';
    autosizeInput();
    dom.layout.classList.add('no-chat');
    dom.layout.classList.remove('chat-open');
    dom.placeholderNote.classList.add('hidden');
    dom.chat.area.appendChild(dom.emptyPlaceholder);
    dom.scrollBtn.classList.add('hidden');
}

// ─── CONTEXT MENU ─────────────────────────────────────────────────────────────

function showCtxMenu(x, y) {
    dom.ctxMenu.classList.remove('hidden');
    const { offsetWidth: w, offsetHeight: h } = dom.ctxMenu;
    dom.ctxMenu.style.left = Math.min(x, window.innerWidth - w - 8) + 'px';
    dom.ctxMenu.style.top = Math.min(y, window.innerHeight - h - 8) + 'px';
}

function hideCtxMenu() { dom.ctxMenu.classList.add('hidden'); }

// ─── NOTIFICATION SOUND ───────────────────────────────────────────────────────

function playNotificationSound() {
    try {
        const AudioCtx = window.AudioContext || /** @type {any} */ (window).webkitAudioContext;
        if (!AudioCtx) return;
        if (!_audioCtx || _audioCtx.state === 'closed') _audioCtx = new AudioCtx();
        const gain = _audioCtx.createGain();
        gain.connect(_audioCtx.destination);
        gain.gain.setValueAtTime(0.08, _audioCtx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, _audioCtx.currentTime + 0.3);
        const osc = _audioCtx.createOscillator();
        osc.connect(gain);
        osc.frequency.setValueAtTime(880, _audioCtx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(660, _audioCtx.currentTime + 0.1);
        osc.type = 'sine';
        osc.start(_audioCtx.currentTime);
        osc.stop(_audioCtx.currentTime + 0.3);
    } catch (e) { /* silently ignore if browser blocks */ }
}

// ─── FORMAT HELPERS ───────────────────────────────────────────────────────────

function updateTabTitle() {
    const total = Object.values(unreadCounts).reduce((a, b) => a + b, 0);
    document.title = total > 0 ? `(${total}) Mini Lead Center — Console ${agentName}` : `Mini Lead Center — Console ${agentName}`;
}

// Nombre de jours calendaires écoulés (0 = aujourd'hui, 1 = hier)
function daysAgo(ts) {
    const then = new Date(ts); then.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return Math.round((today - then) / 86400000);
}

function formatSmartTime(ts) {
    if (!ts) return '';
    const date = new Date(ts);
    const days = daysAgo(ts);
    if (days <= 0) return clock(ts);
    if (days === 1) return 'Hier';
    if (days < 7) return date.toLocaleDateString('fr-FR', { weekday: 'short' });
    return date.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: '2-digit' });
}

function formatDateDivider(ts) {
    if (!ts) return '';
    const date = new Date(ts);
    const days = daysAgo(ts);
    if (days <= 0) return "Aujourd'hui";
    if (days === 1) return 'Hier';
    if (days < 7) return date.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    return date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
}

function getAvatarColor(name) {
    const colors = ['#00806a', '#00796b', '#3f51b5', '#673ab7', '#c2185b', '#9c27b0', '#d84315', '#795548'];
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = name.charCodeAt(i) + ((hash << 5) - hash);
    return colors[Math.abs(hash) % colors.length];
}
