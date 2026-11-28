'use strict';
// Test de bout en bout : inscription, connexion, conversation, messages en direct,
// accusés de réception et de lecture, présence, sécurité de base.
// Lancer : npm test

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const WebSocket = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ticka-test-'));
process.env.DATA_DIR = tmp;
process.env.DB_FILE = path.join(tmp, 'test.db');

const { start, server, db } = require('./server');

let base;
const post = (url, body, token) =>
  fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const get = (url, token) => fetch(base + url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

function openWs(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?token=${encodeURIComponent(token)}`);
    ws.events = [];
    ws.waiters = [];
    ws.on('message', (raw) => {
      const ev = JSON.parse(raw.toString());
      const i = ws.waiters.findIndex((w) => w.test(ev));
      if (i >= 0) ws.waiters.splice(i, 1)[0].resolve(ev);
      else ws.events.push(ev);
    });
    ws.waitFor = (test, ms = 2000) =>
      new Promise((res, rej) => {
        const i = ws.events.findIndex(test);
        if (i >= 0) return res(ws.events.splice(i, 1)[0]);
        const t = setTimeout(() => rej(new Error('Délai dépassé en attendant un événement')), ms);
        ws.waiters.push({ test, resolve: (ev) => (clearTimeout(t), res(ev)) });
      });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function main() {
  await start(0);
  base = `http://localhost:${server.address().port}`;
  let step = 0;
  const ok = (msg) => console.log(`  ✓ ${++step}. ${msg}`);

  // --- Inscription / connexion ---
  let r = await post('/api/register', { phone: '+226 68 88 48 14', name: 'Awa', password: 'secret1' });
  assert.equal(r.status, 201);
  const awa = await r.json();
  assert.equal(awa.user.phone, '+22668884814');
  ok('inscription (numéro normalisé)');

  r = await post('/api/register', { phone: '+22668884814', name: 'Doublon', password: 'secret1' });
  assert.equal(r.status, 409);
  r = await post('/api/register', { phone: '12', name: 'X', password: 'secret1' });
  assert.equal(r.status, 400);
  r = await post('/api/register', { phone: '+22670000000', name: 'X', password: '123' });
  assert.equal(r.status, 400);
  ok('numéro en double, numéro invalide et mot de passe trop court refusés');

  r = await post('/api/register', { phone: '+22670000000', name: 'Issa', password: 'secret2' });
  const issa = await r.json();
  r = await post('/api/login', { phone: '+22670000000', password: 'mauvais' });
  assert.equal(r.status, 401);
  r = await post('/api/login', { phone: '+22670000000', password: 'secret2' });
  assert.equal(r.status, 200);
  ok('connexion correcte et mauvais mot de passe refusé');

  r = await get('/api/me');
  assert.equal(r.status, 401);
  r = await get('/api/me', 'jeton-bidon');
  assert.equal(r.status, 401);
  ok('API protégée sans jeton valide');

  // --- Conversation ---
  r = await post('/api/conversations', { phone: '+22699999999' }, awa.token);
  assert.equal(r.status, 404);
  r = await post('/api/conversations', { phone: '+22668884814' }, awa.token);
  assert.equal(r.status, 404); // pas de discussion avec soi-même
  r = await post('/api/conversations', { phone: '+22670000000' }, awa.token);
  assert.equal(r.status, 201);
  const conv = (await r.json()).conversation;
  r = await post('/api/conversations', { phone: '+22668884814' }, issa.token);
  assert.equal((await r.json()).conversation.id, conv.id);
  ok('conversation créée une seule fois pour les deux utilisateurs');

  // --- WebSocket refusé sans jeton ---
  await assert.rejects(openWs('faux-jeton'));
  ok('WebSocket refusé sans jeton valide');

  // --- Message à un utilisateur hors ligne, reçu à la connexion ---
  const wsAwa = await openWs(awa.token);
  wsAwa.send(JSON.stringify({ type: 'send', conversationId: conv.id, body: 'Salut Issa !', tempId: 't1' }));
  const ack1 = await wsAwa.waitFor((e) => e.type === 'ack');
  assert.equal(ack1.tempId, 't1');
  assert.equal(ack1.message.deliveredAt, null);
  ok('message envoyé à un contact hors ligne : confirmé, non reçu');

  const wsIssa = await openWs(issa.token);
  const delivered = await wsAwa.waitFor((e) => e.type === 'status' && e.status === 'delivered');
  assert.deepEqual(delivered.messageIds, [ack1.message.id]);
  const presence = await wsAwa.waitFor((e) => e.type === 'presence' && e.online);
  assert.equal(presence.userId, issa.user.id);
  ok('à sa connexion, le message est marqué reçu et la présence est diffusée');

  // --- Message en direct ---
  wsAwa.send(JSON.stringify({ type: 'send', conversationId: conv.id, body: 'Tu es là ?', tempId: 't2' }));
  const live = await wsIssa.waitFor((e) => e.type === 'message' && e.message.body === 'Tu es là ?');
  const ack2 = await wsAwa.waitFor((e) => e.type === 'ack' && e.tempId === 't2');
  assert.ok(ack2.message.deliveredAt, 'doit être marqué reçu immédiatement');
  assert.equal(live.message.senderId, awa.user.id);
  ok('message en direct reçu instantanément');

  // --- Écriture en cours + lecture ---
  wsIssa.send(JSON.stringify({ type: 'typing', conversationId: conv.id }));
  await wsAwa.waitFor((e) => e.type === 'typing' && e.userId === issa.user.id);
  wsIssa.send(JSON.stringify({ type: 'read', conversationId: conv.id }));
  const read = await wsAwa.waitFor((e) => e.type === 'status' && e.status === 'read');
  assert.equal(read.messageIds.length, 2);
  ok('indicateur « écrit… » et accusé de lecture');

  // --- Liste et historique ---
  r = await get('/api/conversations', issa.token);
  const list = (await r.json()).conversations;
  assert.equal(list.length, 1);
  assert.equal(list[0].unread, 0);
  assert.equal(list[0].lastMessage.body, 'Tu es là ?');
  r = await get(`/api/conversations/${conv.id}/messages`, issa.token);
  const history = (await r.json()).messages;
  assert.deepEqual(history.map((m) => m.body), ['Salut Issa !', 'Tu es là ?']);
  ok('liste des discussions et historique');

  // --- Sécurité : un tiers ne lit pas la conversation ---
  r = await post('/api/register', { phone: '+22671111111', name: 'Intrus', password: 'secret3' });
  const intrus = await r.json();
  r = await get(`/api/conversations/${conv.id}/messages`, intrus.token);
  assert.equal(r.status, 404);
  const wsIntrus = await openWs(intrus.token);
  wsIntrus.send(JSON.stringify({ type: 'send', conversationId: conv.id, body: 'intrusion', tempId: 'x' }));
  await wsIntrus.waitFor((e) => e.type === 'error');
  r = await get(`/api/conversations/${conv.id}/messages`, issa.token);
  assert.equal((await r.json()).messages.length, 2);
  ok('un tiers ne peut ni lire ni écrire dans la conversation');

  // --- Contenu envoyé tel quel (le client l'affiche en texte, jamais en HTML) ---
  wsAwa.send(JSON.stringify({ type: 'send', conversationId: conv.id, body: '<img src=x onerror=alert(1)>', tempId: 't3' }));
  const xss = await wsIssa.waitFor((e) => e.type === 'message' && e.message.body.startsWith('<img'));
  assert.equal(xss.message.body, '<img src=x onerror=alert(1)>');
  ok('texte conservé tel quel (affichage sécurisé côté client)');

  // --- Déconnexion : dernière présence ---
  wsIssa.close();
  const off = await wsAwa.waitFor((e) => e.type === 'presence' && !e.online);
  assert.ok(off.lastSeen > 0);
  ok('déconnexion : présence hors ligne + dernière connexion');

  // --- Fichiers statiques ---
  r = await get('/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Ticka/);
  r = await get('/api/config');
  assert.equal((await r.json()).name, 'Ticka');
  for (const f of ['/app.js', '/style.css', '/sw.js', '/manifest.webmanifest', '/icon-192.png']) {
    assert.equal((await get(f)).status, 200, f);
  }
  for (const f of ['/server.js', '/package.json', '/.env', '/smoke.test.js']) {
    assert.equal((await get(f)).status, 404, f);
  }
  ok('interface web servie ; code du serveur et fichiers sensibles non exposés');

  [wsAwa, wsIntrus].forEach((w) => w.close());
  console.log(`\nTous les tests sont passés (${step} vérifications).`);
}

main()
  .then(() => {
    server.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((err) => {
    console.error('\nÉCHEC :', err);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(1);
  });
