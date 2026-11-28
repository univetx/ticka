'use strict';

/**
 * Ticka : serveur de messagerie instantanée.
 * Express (API REST) + WebSocket (temps réel) + SQLite (stockage).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');
const { WebSocketServer } = require('ws');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function loadDotEnv() {
  const file = path.join(__dirname, '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadDotEnv();

const APP_NAME = process.env.APP_NAME || 'Ticka';
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });

function resolveSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET !== 'changez-moi') {
    return process.env.JWT_SECRET;
  }
  // Pas de secret fourni : on en génère un et on le garde sur disque
  // pour que les sessions survivent aux redémarrages.
  const file = path.join(DATA_DIR, '.jwt_secret');
  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  const secret = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  console.warn('[Ticka] JWT_SECRET absent : un secret local a été généré dans data/.jwt_secret');
  return secret;
}
const JWT_SECRET = resolveSecret();

const LIMITS = {
  messageMax: 4000,
  nameMax: 40,
  aboutMax: 140,
  passwordMin: 6,
  passwordMax: 100,
  pageSize: 50,
};

// ---------------------------------------------------------------------------
// Base de données
// ---------------------------------------------------------------------------

const db = new Database(process.env.DB_FILE || path.join(DATA_DIR, 'ticka.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    phone         TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    about         TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL,
    last_seen     INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_a     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    user_b     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at INTEGER NOT NULL,
    UNIQUE (user_a, user_b),
    CHECK (user_a < user_b)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body            TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    delivered_at    INTEGER,
    read_at         INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages (conversation_id, id);
  CREATE INDEX IF NOT EXISTS idx_messages_unread ON messages (conversation_id, sender_id, read_at);
`);

const q = {
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  userByPhone: db.prepare('SELECT * FROM users WHERE phone = ?'),
  insertUser: db.prepare(
    'INSERT INTO users (phone, name, password_hash, created_at, last_seen) VALUES (?, ?, ?, ?, ?)'
  ),
  updateProfile: db.prepare('UPDATE users SET name = ?, about = ? WHERE id = ?'),
  touchLastSeen: db.prepare('UPDATE users SET last_seen = ? WHERE id = ?'),

  convById: db.prepare('SELECT * FROM conversations WHERE id = ?'),
  convByPair: db.prepare('SELECT * FROM conversations WHERE user_a = ? AND user_b = ?'),
  insertConv: db.prepare('INSERT INTO conversations (user_a, user_b, created_at) VALUES (?, ?, ?)'),
  convsOfUser: db.prepare('SELECT * FROM conversations WHERE user_a = ? OR user_b = ?'),
  contactsOfUser: db.prepare(
    `SELECT CASE WHEN user_a = ? THEN user_b ELSE user_a END AS other
     FROM conversations WHERE user_a = ? OR user_b = ?`
  ),

  insertMessage: db.prepare(
    'INSERT INTO messages (conversation_id, sender_id, body, created_at) VALUES (?, ?, ?, ?)'
  ),
  messageById: db.prepare('SELECT * FROM messages WHERE id = ?'),
  lastMessage: db.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1'),
  unreadCount: db.prepare(
    'SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL'
  ),
  messagesPage: db.prepare(
    'SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?'
  ),
  pendingDelivery: db.prepare(
    `SELECT m.* FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE (c.user_a = ? OR c.user_b = ?) AND m.sender_id != ? AND m.delivered_at IS NULL`
  ),
  markDelivered: db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL'),
  unreadIds: db.prepare(
    'SELECT id FROM messages WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL'
  ),
  markRead: db.prepare(
    `UPDATE messages SET read_at = ?, delivered_at = COALESCE(delivered_at, ?)
     WHERE conversation_id = ? AND sender_id != ? AND read_at IS NULL`
  ),
};

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

/** Normalise un numéro : garde le "+" initial et les chiffres. */
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().replace(/[\s().-]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  if (!/^\+?\d{8,15}$/.test(s)) return null;
  return s.startsWith('+') ? s : '+' + s;
}

function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  // supprime les caractères de contrôle (sauf retour à la ligne)
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function publicUser(u) {
  return {
    id: u.id,
    phone: u.phone,
    name: u.name,
    about: u.about,
    online: online.has(u.id),
    lastSeen: u.last_seen,
  };
}

function publicMessage(m) {
  return {
    id: m.id,
    conversationId: m.conversation_id,
    senderId: m.sender_id,
    body: m.body,
    createdAt: m.created_at,
    deliveredAt: m.delivered_at,
    readAt: m.read_at,
  };
}

function signToken(userId) {
  return jwt.sign({ uid: userId }, JWT_SECRET, { expiresIn: '30d' });
}

function verifyToken(token) {
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return q.userById.get(payload.uid) || null;
  } catch {
    return null;
  }
}

/** Limiteur simple en mémoire : max `limit` appels par `windowMs` et par clé. */
function makeLimiter(limit, windowMs) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, windowMs).unref();
  return (key) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.reset <= now) {
      h = { count: 0, reset: now + windowMs };
      hits.set(key, h);
    }
    h.count += 1;
    return h.count <= limit;
  };
}

// ---------------------------------------------------------------------------
// Présence et diffusion temps réel
// ---------------------------------------------------------------------------

/** userId -> Set<WebSocket> */
const online = new Map();

function sendTo(userId, payload) {
  const sockets = online.get(userId);
  if (!sockets) return;
  const data = JSON.stringify(payload);
  for (const ws of sockets) if (ws.readyState === ws.OPEN) ws.send(data);
}

function broadcastPresence(user) {
  const payload = {
    type: 'presence',
    userId: user.id,
    online: online.has(user.id),
    lastSeen: user.last_seen,
  };
  for (const { other } of q.contactsOfUser.all(user.id, user.id, user.id)) sendTo(other, payload);
}

/** Marque comme « reçus » tous les messages en attente pour cet utilisateur. */
function deliverPending(userId) {
  const now = Date.now();
  const bySender = new Map();
  for (const m of q.pendingDelivery.all(userId, userId, userId)) {
    q.markDelivered.run(now, m.id);
    if (!bySender.has(m.sender_id)) bySender.set(m.sender_id, []);
    bySender.get(m.sender_id).push(m.id);
  }
  for (const [senderId, ids] of bySender) {
    sendTo(senderId, { type: 'status', status: 'delivered', messageIds: ids, at: now });
  }
}

function getConversationFor(userId, convId) {
  const conv = q.convById.get(convId);
  if (!conv || (conv.user_a !== userId && conv.user_b !== userId)) return null;
  return conv;
}

function otherUserId(conv, me) {
  return conv.user_a === me ? conv.user_b : conv.user_a;
}

function handleSend(user, msg, ws) {
  const conv = getConversationFor(user.id, Number(msg.conversationId));
  const body = cleanText(msg.body, LIMITS.messageMax);
  if (!conv || !body) {
    return ws.send(JSON.stringify({ type: 'error', tempId: msg.tempId, error: 'Message invalide' }));
  }
  const now = Date.now();
  const info = q.insertMessage.run(conv.id, user.id, body, now);
  let message = q.messageById.get(info.lastInsertRowid);

  const recipientId = otherUserId(conv, user.id);
  if (online.has(recipientId)) {
    q.markDelivered.run(now, message.id);
    message = q.messageById.get(message.id);
  }

  // Confirmation à l'expéditeur (toutes ses sessions) + livraison au destinataire
  sendTo(user.id, { type: 'ack', tempId: msg.tempId, message: publicMessage(message) });
  sendTo(recipientId, { type: 'message', message: publicMessage(message) });
}

function handleRead(user, msg) {
  const conv = getConversationFor(user.id, Number(msg.conversationId));
  if (!conv) return;
  const ids = q.unreadIds.all(conv.id, user.id).map((r) => r.id);
  if (!ids.length) return;
  const now = Date.now();
  q.markRead.run(now, now, conv.id, user.id);
  sendTo(otherUserId(conv, user.id), { type: 'status', status: 'read', messageIds: ids, at: now });
}

function handleTyping(user, msg) {
  const conv = getConversationFor(user.id, Number(msg.conversationId));
  if (!conv) return;
  sendTo(otherUserId(conv, user.id), { type: 'typing', conversationId: conv.id, userId: user.id });
}

// ---------------------------------------------------------------------------
// API REST
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'"
  );
  next();
});

const authLimiter = makeLimiter(15, 15 * 60 * 1000);
function limitAuth(req, res, next) {
  if (!authLimiter(req.ip)) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans quelques minutes.' });
  }
  next();
}

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const user = header.startsWith('Bearer ') ? verifyToken(header.slice(7)) : null;
  if (!user) return res.status(401).json({ error: 'Non connecté' });
  req.user = user;
  next();
}

app.get('/api/config', (req, res) => res.json({ name: APP_NAME }));

app.post('/api/register', limitAuth, (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const name = cleanText(req.body.name, LIMITS.nameMax);
  const password = typeof req.body.password === 'string' ? req.body.password : '';

  if (!phone) return res.status(400).json({ error: 'Numéro de téléphone invalide (ex. +22668884814)' });
  if (!name) return res.status(400).json({ error: 'Le nom est obligatoire' });
  if (password.length < LIMITS.passwordMin || password.length > LIMITS.passwordMax) {
    return res.status(400).json({ error: `Mot de passe : ${LIMITS.passwordMin} caractères minimum` });
  }
  if (q.userByPhone.get(phone)) {
    return res.status(409).json({ error: 'Ce numéro est déjà inscrit' });
  }

  const now = Date.now();
  const hash = bcrypt.hashSync(password, 10);
  const info = q.insertUser.run(phone, name, hash, now, now);
  const user = q.userById.get(info.lastInsertRowid);
  res.status(201).json({ token: signToken(user.id), user: publicUser(user) });
});

app.post('/api/login', limitAuth, (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const user = phone ? q.userByPhone.get(phone) : null;
  // Même réponse pour numéro inconnu ou mauvais mot de passe
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Numéro ou mot de passe incorrect' });
  }
  res.json({ token: signToken(user.id), user: publicUser(user) });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

app.patch('/api/me', requireAuth, (req, res) => {
  const name = cleanText(req.body.name ?? req.user.name, LIMITS.nameMax) || req.user.name;
  const about = cleanText(req.body.about ?? req.user.about, LIMITS.aboutMax);
  q.updateProfile.run(name, about, req.user.id);
  res.json({ user: publicUser(q.userById.get(req.user.id)) });
});

app.get('/api/users/search', requireAuth, (req, res) => {
  const phone = normalizePhone(String(req.query.phone || ''));
  if (!phone) return res.status(400).json({ error: 'Numéro invalide' });
  const user = q.userByPhone.get(phone);
  if (!user || user.id === req.user.id) return res.status(404).json({ error: 'Aucun utilisateur avec ce numéro' });
  res.json({ user: publicUser(user) });
});

function conversationView(conv, me) {
  const other = q.userById.get(otherUserId(conv, me));
  const last = q.lastMessage.get(conv.id);
  return {
    id: conv.id,
    user: publicUser(other),
    lastMessage: last ? publicMessage(last) : null,
    unread: q.unreadCount.get(conv.id, me).n,
    createdAt: conv.created_at,
  };
}

app.get('/api/conversations', requireAuth, (req, res) => {
  const list = q.convsOfUser
    .all(req.user.id, req.user.id)
    .map((c) => conversationView(c, req.user.id))
    .sort((a, b) => (b.lastMessage?.createdAt ?? b.createdAt) - (a.lastMessage?.createdAt ?? a.createdAt));
  res.json({ conversations: list });
});

app.post('/api/conversations', requireAuth, (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const other = phone ? q.userByPhone.get(phone) : null;
  if (!other || other.id === req.user.id) {
    return res.status(404).json({ error: 'Aucun utilisateur avec ce numéro' });
  }
  const [a, b] = req.user.id < other.id ? [req.user.id, other.id] : [other.id, req.user.id];
  let conv = q.convByPair.get(a, b);
  if (!conv) {
    const info = q.insertConv.run(a, b, Date.now());
    conv = q.convById.get(info.lastInsertRowid);
  }
  res.status(201).json({ conversation: conversationView(conv, req.user.id) });
});

app.get('/api/conversations/:id/messages', requireAuth, (req, res) => {
  const conv = getConversationFor(req.user.id, Number(req.params.id));
  if (!conv) return res.status(404).json({ error: 'Conversation introuvable' });
  const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
  const rows = q.messagesPage.all(conv.id, before, LIMITS.pageSize).reverse();
  res.json({ messages: rows.map(publicMessage), hasMore: rows.length === LIMITS.pageSize });
});

// Fichiers de l'interface : liste blanche explicite (le code du serveur,
// .env et la base de données ne sont jamais servis).
const WEB_FILES = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/app.js': 'app.js',
  '/style.css': 'style.css',
  '/sw.js': 'sw.js',
  '/manifest.webmanifest': 'manifest.webmanifest',
  '/icon.svg': 'icon.svg',
  '/icon-192.png': 'icon-192.png',
  '/icon-512.png': 'icon-512.png',
};
for (const [route, file] of Object.entries(WEB_FILES)) {
  app.get(route, (req, res) => res.sendFile(path.join(__dirname, file), { maxAge: '1h' }));
}
app.use('/api', (req, res) => res.status(404).json({ error: 'Introuvable' }));

// ---------------------------------------------------------------------------
// Serveur HTTP + WebSocket
// ---------------------------------------------------------------------------

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
const wsLimiter = makeLimiter(40, 10 * 1000);

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const user = url.pathname === '/ws' ? verifyToken(url.searchParams.get('token') || '') : null;
  if (!user) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.userId = user.id;
    wss.emit('connection', ws, user);
  });
});

wss.on('connection', (ws, user) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));

  const wasOnline = online.has(user.id);
  if (!online.has(user.id)) online.set(user.id, new Set());
  online.get(user.id).add(ws);

  if (!wasOnline) broadcastPresence(q.userById.get(user.id));
  deliverPending(user.id);

  ws.on('message', (raw) => {
    if (!wsLimiter(`${user.id}`)) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'send': return handleSend(user, msg, ws);
      case 'read': return handleRead(user, msg);
      case 'typing': return handleTyping(user, msg);
    }
  });

  ws.on('close', () => {
    const set = online.get(user.id);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) {
      online.delete(user.id);
      q.touchLastSeen.run(Date.now(), user.id);
      broadcastPresence(q.userById.get(user.id));
    }
  });
});

// Coupe les connexions mortes (téléphone sans réseau, etc.)
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

function start(port = PORT) {
  return new Promise((resolve) => {
    server.listen(port, () => {
      console.log(`[${APP_NAME}] en ligne sur http://localhost:${server.address().port}`);
      resolve(server);
    });
  });
}

function shutdown() {
  clearInterval(heartbeat);
  wss.close();
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

if (require.main === module) {
  start();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { start, server, db };
