(() => {
  'use strict';

  // ------------------------------------------------------------------
  // Utilitaires
  // ------------------------------------------------------------------
  const $ = (sel, root = document) => root.querySelector(sel);

  /** Crée un élément DOM. Le texte est toujours inséré comme texte (jamais en HTML). */
  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const COLORS = ['#b45309', '#9d174d', '#6d28d9', '#1d4ed8', '#0f766e', '#4d7c0f', '#be123c', '#475569'];
  const colorFor = (id) => COLORS[Math.abs(Number(id) || 0) % COLORS.length];
  const initials = (name) =>
    (name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

  const pad = (n) => String(n).padStart(2, '0');
  const timeOf = (ts) => {
    const d = new Date(ts);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const startOfDay = (ts) => {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const DAY = 86400000;

  function dayLabel(ts) {
    const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY);
    if (diff === 0) return "Aujourd'hui";
    if (diff === 1) return 'Hier';
    return new Date(ts).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  }
  function listTime(ts) {
    const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY);
    if (diff === 0) return timeOf(ts);
    if (diff === 1) return 'Hier';
    return new Date(ts).toLocaleDateString('fr-FR');
  }
  function seenLabel(ts) {
    const diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / DAY);
    if (diff === 0) return `vu aujourd'hui à ${timeOf(ts)}`;
    if (diff === 1) return `vu hier à ${timeOf(ts)}`;
    return `vu le ${new Date(ts).toLocaleDateString('fr-FR')}`;
  }

  let toastTimer;
  function toast(text) {
    const el = $('#toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), 3200);
  }

  // ------------------------------------------------------------------
  // État
  // ------------------------------------------------------------------
  const state = {
    token: localStorage.getItem('ticka_token') || null,
    me: null,
    convs: new Map(), // id -> conversation
    msgs: new Map(), // id -> { list: [], hasMore, loaded }
    activeId: null,
    ws: null,
    retry: 0,
    reconnectTimer: null,
    typingTimers: new Map(),
    lastTypingSent: 0,
    mode: 'login',
    appName: 'Ticka',
  };

  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* réponse vide */
    }
    if (res.status === 401 && state.token && !path.startsWith('/api/login')) {
      logout();
      throw new Error('Session expirée');
    }
    if (!res.ok) throw new Error(data.error || 'Une erreur est survenue');
    return data;
  }

  // ------------------------------------------------------------------
  // Authentification
  // ------------------------------------------------------------------
  function showAuth() {
    $('#app').hidden = true;
    $('#auth').hidden = false;
    setMode(state.mode);
  }

  function setMode(mode) {
    state.mode = mode;
    const register = mode === 'register';
    $('#name-field').hidden = !register;
    $('#auth-submit').textContent = register ? 'Créer mon compte' : 'Se connecter';
    $('#auth-toggle').textContent = register ? 'Déjà un compte ? Se connecter' : 'Pas de compte ? Créer un compte';
    $('#auth-password').autocomplete = register ? 'new-password' : 'current-password';
    $('#auth-error').hidden = true;
  }

  $('#auth-toggle').addEventListener('click', () => setMode(state.mode === 'login' ? 'register' : 'login'));

  $('#auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#auth-error');
    const btn = $('#auth-submit');
    err.hidden = true;
    btn.disabled = true;
    try {
      const payload = { phone: $('#auth-phone').value, password: $('#auth-password').value };
      if (state.mode === 'register') payload.name = $('#auth-name').value;
      const data = await api(state.mode === 'register' ? '/api/register' : '/api/login', {
        method: 'POST',
        body: payload,
      });
      state.token = data.token;
      localStorage.setItem('ticka_token', data.token);
      state.me = data.user;
      $('#auth-password').value = '';
      await showApp();
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  function logout() {
    localStorage.removeItem('ticka_token');
    state.token = null;
    state.me = null;
    state.convs.clear();
    state.msgs.clear();
    state.activeId = null;
    clearTimeout(state.reconnectTimer);
    if (state.ws) {
      state.ws.onclose = null;
      state.ws.close();
      state.ws = null;
    }
    closeChat();
    $('#dlg-profile').open && $('#dlg-profile').close();
    showAuth();
  }

  // ------------------------------------------------------------------
  // Application
  // ------------------------------------------------------------------
  async function showApp() {
    $('#auth').hidden = true;
    $('#app').hidden = false;
    await loadConversations();
    connect();
  }

  async function loadConversations() {
    const { conversations } = await api('/api/conversations');
    state.convs = new Map(conversations.map((c) => [c.id, c]));
    renderList();
    updateTitle();
  }

  function sortedConvs() {
    return [...state.convs.values()].sort(
      (a, b) => (b.lastMessage?.createdAt ?? b.createdAt) - (a.lastMessage?.createdAt ?? a.createdAt)
    );
  }

  function avatar(user, extra = '') {
    const el = h('div', { class: `avatar ${user.online ? 'on' : ''} ${extra}`, 'aria-hidden': 'true' }, initials(user.name));
    el.style.background = colorFor(user.id);
    return el;
  }

  function tickFor(m) {
    if (m.failed) return h('span', { class: 'tick failed', title: 'Échec de l\'envoi' }, '!');
    if (m.pending) return h('span', { class: 'tick', title: 'Envoi…' }, '…');
    if (m.readAt) return h('span', { class: 'tick read', title: 'Lu' }, '✓✓');
    if (m.deliveredAt) return h('span', { class: 'tick', title: 'Reçu' }, '✓✓');
    return h('span', { class: 'tick', title: 'Envoyé' }, '✓');
  }

  function renderList() {
    const ul = $('#conv-list');
    ul.replaceChildren();
    const convs = sortedConvs();
    $('#conv-empty').hidden = convs.length > 0;
    for (const c of convs) {
      const last = c.lastMessage;
      const typing = state.typingTimers.has(c.id);
      const mine = last && last.senderId === state.me.id;
      const preview = typing
        ? h('span', { class: 'conv-preview', style: 'color:var(--primary)' }, 'écrit…')
        : h('span', { class: 'conv-preview' }, mine ? tickFor(last) : null, mine ? ' ' : '', last ? last.body : 'Nouvelle discussion');
      ul.append(
        h(
          'li',
          {},
          h(
            'button',
            { class: `conv ${c.id === state.activeId ? 'active' : ''}`, onclick: () => openConversation(c.id) },
            avatar(c.user),
            h(
              'div',
              { class: 'conv-body' },
              h('div', { class: 'conv-top' }, h('span', { class: 'conv-name' }, c.user.name), h('span', { class: 'conv-time' }, last ? listTime(last.createdAt) : '')),
              h('div', { class: 'conv-bottom' }, preview, c.unread > 0 ? h('span', { class: 'badge' }, c.unread > 99 ? '99+' : c.unread) : null)
            )
          )
        )
      );
    }
  }

  function updateTitle() {
    const total = [...state.convs.values()].reduce((n, c) => n + c.unread, 0);
    document.title = total > 0 ? `(${total}) ${state.appName}` : state.appName;
  }

  // ------------------------------------------------------------------
  // Conversation ouverte
  // ------------------------------------------------------------------
  const isMobile = () => window.matchMedia('(max-width: 760px)').matches;

  async function openConversation(id) {
    state.activeId = id;
    const conv = state.convs.get(id);
    $('#chat-placeholder').hidden = true;
    $('#chat-view').hidden = false;
    $('#app').classList.add('in-chat');
    if (isMobile() && !(history.state && history.state.chat)) history.pushState({ chat: id }, '');
    renderHeader();
    conv.unread = 0;

    let store = state.msgs.get(id);
    if (!store) {
      store = { list: [], hasMore: false, loaded: false };
      state.msgs.set(id, store);
    }
    renderMessages({ bottom: true });
    if (!store.loaded) await fetchLatest(id);
    renderMessages({ bottom: true });
    markRead(id);
    renderList();
    updateTitle();
    if (!isMobile()) $('#composer-input').focus();
  }

  function closeChat() {
    state.activeId = null;
    $('#app').classList.remove('in-chat');
    $('#chat-view').hidden = true;
    $('#chat-placeholder').hidden = false;
    renderList();
  }

  $('#btn-back').addEventListener('click', () => {
    if (history.state && history.state.chat) history.back();
    else closeChat();
  });
  window.addEventListener('popstate', () => {
    if (state.activeId) closeChat();
  });

  async function fetchLatest(id) {
    try {
      const { messages, hasMore } = await api(`/api/conversations/${id}/messages`);
      const store = state.msgs.get(id);
      const pending = store.list.filter((m) => m.pending || m.failed);
      store.list = [...messages, ...pending];
      store.hasMore = hasMore;
      store.loaded = true;
    } catch (ex) {
      toast(ex.message);
    }
  }

  async function loadOlder() {
    const id = state.activeId;
    const store = state.msgs.get(id);
    const firstId = store.list.find((m) => m.id)?.id;
    if (!firstId) return;
    try {
      const { messages, hasMore } = await api(`/api/conversations/${id}/messages?before=${firstId}`);
      store.list = [...messages, ...store.list];
      store.hasMore = hasMore;
      renderMessages({ keepOffset: true });
    } catch (ex) {
      toast(ex.message);
    }
  }

  function statusText(conv) {
    if (state.typingTimers.has(conv.id)) return 'écrit…';
    if (conv.user.online) return 'en ligne';
    return seenLabel(conv.user.lastSeen);
  }

  function renderHeader() {
    const conv = state.convs.get(state.activeId);
    if (!conv) return;
    const av = $('#chat-avatar');
    av.textContent = initials(conv.user.name);
    av.style.background = colorFor(conv.user.id);
    av.classList.toggle('on', !!conv.user.online);
    $('#chat-name').textContent = conv.user.name;
    $('#chat-status').textContent = statusText(conv);
  }

  function renderMessages({ bottom = false, keepOffset = false } = {}) {
    const box = $('#messages');
    const store = state.msgs.get(state.activeId);
    if (!store) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    const prevHeight = box.scrollHeight;

    const nodes = [];
    if (store.hasMore) nodes.push(h('button', { class: 'more', type: 'button', onclick: loadOlder }, 'Charger les messages précédents'));
    let lastDay = null;
    for (const m of store.list) {
      const day = startOfDay(m.createdAt);
      if (day !== lastDay) {
        nodes.push(h('div', { class: 'day' }, dayLabel(m.createdAt)));
        lastDay = day;
      }
      const mine = m.senderId === state.me.id;
      nodes.push(
        h('div', { class: `msg ${mine ? 'out' : 'in'}` }, m.body, h('div', { class: 'meta' }, timeOf(m.createdAt), mine ? tickFor(m) : null))
      );
    }
    box.replaceChildren(...nodes);

    if (keepOffset) box.scrollTop = box.scrollHeight - prevHeight;
    else if (bottom || nearBottom) box.scrollTop = box.scrollHeight;
  }

  // ------------------------------------------------------------------
  // Envoi
  // ------------------------------------------------------------------
  const input = $('#composer-input');

  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }
  input.addEventListener('input', () => {
    autosize();
    const now = Date.now();
    if (state.ws?.readyState === WebSocket.OPEN && now - state.lastTypingSent > 2500 && input.value.trim()) {
      state.lastTypingSent = now;
      state.ws.send(JSON.stringify({ type: 'typing', conversationId: state.activeId }));
    }
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !isMobile()) {
      e.preventDefault();
      $('#composer').requestSubmit();
    }
  });

  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const body = input.value.trim();
    const id = state.activeId;
    if (!body || !id) return;
    if (state.ws?.readyState !== WebSocket.OPEN) {
      toast('Hors connexion : réessayez dans un instant.');
      return;
    }
    const tempId = `t${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
    const msg = { id: null, tempId, conversationId: id, senderId: state.me.id, body, createdAt: Date.now(), pending: true };
    state.msgs.get(id).list.push(msg);
    const conv = state.convs.get(id);
    conv.lastMessage = msg;
    state.ws.send(JSON.stringify({ type: 'send', conversationId: id, body, tempId }));
    input.value = '';
    autosize();
    renderMessages({ bottom: true });
    renderList();
  });

  function markRead(id) {
    if (state.ws?.readyState === WebSocket.OPEN && document.visibilityState === 'visible') {
      state.ws.send(JSON.stringify({ type: 'read', conversationId: id }));
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.activeId) {
      const conv = state.convs.get(state.activeId);
      if (conv) conv.unread = 0;
      markRead(state.activeId);
      renderList();
      updateTitle();
    }
  });

  // ------------------------------------------------------------------
  // Temps réel (WebSocket)
  // ------------------------------------------------------------------
  function setBanner(text) {
    const b = $('#conn-banner');
    b.hidden = !text;
    if (text) b.textContent = text;
  }

  function connect() {
    if (!state.token) return;
    clearTimeout(state.reconnectTimer);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(state.token)}`);
    state.ws = ws;

    ws.onopen = async () => {
      state.retry = 0;
      setBanner('');
      // Rattrape ce qui a pu arriver pendant la coupure
      try {
        await loadConversations();
        if (state.activeId && state.convs.has(state.activeId)) {
          await fetchLatest(state.activeId);
          renderHeader();
          renderMessages({ bottom: true });
          markRead(state.activeId);
        }
      } catch {
        /* sera retenté à la prochaine connexion */
      }
    };

    ws.onmessage = (ev) => {
      let data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleEvent(data);
    };

    ws.onclose = async () => {
      if (state.ws !== ws) return;
      setBanner('Reconnexion…');
      state.retry += 1;
      const delay = Math.min(1000 * 2 ** Math.min(state.retry, 4), 15000);
      state.reconnectTimer = setTimeout(connect, delay);
      // Si le jeton a expiré, api() déconnecte proprement
      api('/api/me').catch(() => {});
    };
  }

  async function handleEvent(ev) {
    switch (ev.type) {
      case 'ack': return onAck(ev);
      case 'message': return onIncoming(ev.message);
      case 'status': return onStatus(ev);
      case 'typing': return onTyping(ev);
      case 'presence': return onPresence(ev);
      case 'error': return onSendError(ev);
    }
  }

  function onAck({ tempId, message }) {
    const store = state.msgs.get(message.conversationId);
    if (store) {
      const i = store.list.findIndex((m) => m.tempId === tempId);
      if (i >= 0) store.list[i] = message;
      else if (!store.list.some((m) => m.id === message.id)) store.list.push(message); // envoyé depuis un autre appareil
    }
    const conv = state.convs.get(message.conversationId);
    if (conv) conv.lastMessage = message;
    refreshActive(message.conversationId);
  }

  async function onIncoming(message) {
    if (!state.convs.has(message.conversationId)) await loadConversations();
    const conv = state.convs.get(message.conversationId);
    if (!conv) return;
    const store = state.msgs.get(message.conversationId);
    if (store && !store.list.some((m) => m.id === message.id)) store.list.push(message);
    conv.lastMessage = message;
    clearTyping(conv.id);

    const viewing = state.activeId === conv.id && document.visibilityState === 'visible';
    if (viewing) {
      markRead(conv.id);
    } else {
      conv.unread += 1;
      notify(conv, message);
    }
    refreshActive(conv.id);
    updateTitle();
  }

  function onStatus({ status, messageIds, at }) {
    const ids = new Set(messageIds);
    const apply = (m) => {
      if (!m || !ids.has(m.id)) return;
      if (status === 'read') {
        m.readAt = at;
        m.deliveredAt = m.deliveredAt || at;
      } else {
        m.deliveredAt = m.deliveredAt || at;
      }
    };
    for (const store of state.msgs.values()) store.list.forEach(apply);
    for (const conv of state.convs.values()) apply(conv.lastMessage);
    if (state.activeId) renderMessages();
    renderList();
  }

  function clearTyping(convId) {
    clearTimeout(state.typingTimers.get(convId));
    state.typingTimers.delete(convId);
  }

  function onTyping({ conversationId }) {
    clearTimeout(state.typingTimers.get(conversationId));
    state.typingTimers.set(
      conversationId,
      setTimeout(() => {
        state.typingTimers.delete(conversationId);
        if (state.activeId === conversationId) renderHeader();
        renderList();
      }, 3500)
    );
    if (state.activeId === conversationId) renderHeader();
    renderList();
  }

  function onPresence({ userId, online, lastSeen }) {
    for (const conv of state.convs.values()) {
      if (conv.user.id === userId) {
        conv.user.online = online;
        conv.user.lastSeen = lastSeen;
      }
    }
    if (state.activeId) renderHeader();
    renderList();
  }

  function onSendError({ tempId }) {
    for (const store of state.msgs.values()) {
      const m = store.list.find((x) => x.tempId === tempId);
      if (m) {
        m.pending = false;
        m.failed = true;
      }
    }
    if (state.activeId) renderMessages();
    toast("Le message n'a pas pu être envoyé.");
  }

  function refreshActive(convId) {
    if (state.activeId === convId) {
      renderHeader();
      renderMessages();
    }
    renderList();
  }

  // ------------------------------------------------------------------
  // Notifications
  // ------------------------------------------------------------------
  function notify(conv, message) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    if (document.visibilityState === 'visible') return;
    try {
      const n = new Notification(conv.user.name, { body: message.body.slice(0, 120), tag: `conv-${conv.id}`, icon: '/icon-192.png' });
      n.onclick = () => {
        window.focus();
        openConversation(conv.id);
        n.close();
      };
    } catch {
      /* notifications indisponibles sur cet appareil */
    }
  }

  // ------------------------------------------------------------------
  // Dialogues
  // ------------------------------------------------------------------
  document.querySelectorAll('dialog [data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  $('#btn-new').addEventListener('click', () => {
    $('#new-phone').value = '';
    $('#new-error').hidden = true;
    $('#dlg-new').showModal();
    $('#new-phone').focus();
  });

  $('#form-new').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#new-error');
    err.hidden = true;
    try {
      const { conversation } = await api('/api/conversations', { method: 'POST', body: { phone: $('#new-phone').value } });
      if (!state.convs.has(conversation.id)) state.convs.set(conversation.id, conversation);
      else state.convs.get(conversation.id).user = conversation.user;
      $('#dlg-new').close();
      renderList();
      openConversation(conversation.id);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });

  $('#btn-profile').addEventListener('click', () => {
    $('#profile-phone').textContent = state.me.phone;
    $('#profile-name').value = state.me.name;
    $('#profile-about').value = state.me.about || '';
    $('#profile-error').hidden = true;
    $('#btn-notif').hidden = !('Notification' in window) || Notification.permission !== 'default';
    $('#dlg-profile').showModal();
  });

  $('#btn-notif').addEventListener('click', async () => {
    const result = await Notification.requestPermission();
    $('#btn-notif').hidden = true;
    toast(result === 'granted' ? 'Notifications activées' : 'Notifications refusées');
  });

  $('#form-profile').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#profile-error');
    err.hidden = true;
    try {
      const { user } = await api('/api/me', { method: 'PATCH', body: { name: $('#profile-name').value, about: $('#profile-about').value } });
      state.me = user;
      $('#dlg-profile').close();
      toast('Profil enregistré');
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    }
  });

  $('#btn-logout').addEventListener('click', logout);

  // Rafraîchit les libellés « vu à… » et les heures
  setInterval(() => {
    if (state.activeId) renderHeader();
  }, 60000);

  // ------------------------------------------------------------------
  // Démarrage
  // ------------------------------------------------------------------
  async function boot() {
    try {
      const cfg = await (await fetch('/api/config')).json();
      state.appName = cfg.name || state.appName;
      document.title = state.appName;
      document.querySelectorAll('.brand').forEach((el) => (el.textContent = state.appName));
    } catch {
      /* nom par défaut */
    }
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

    if (state.token) {
      try {
        state.me = (await api('/api/me')).user;
        await showApp();
        return;
      } catch {
        /* jeton invalide : retour à la connexion */
      }
    }
    showAuth();
  }
  boot();
})();
