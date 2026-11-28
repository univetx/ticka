# Ticka

Application de messagerie instantanée : comptes par numéro de téléphone, discussions à deux en temps réel, accusés de réception et de lecture (✓ / ✓✓), « en ligne », « écrit… », historique, notifications, installation sur l'écran d'accueil du téléphone (PWA).

- **Serveur** : Node.js, Express, WebSocket (`ws`), SQLite (`better-sqlite3`)
- **Interface** : web mobile (HTML, CSS, JavaScript sans framework), clair/sombre automatique
- **Sécurité de base** : mots de passe chiffrés (bcrypt), sessions signées (JWT, 30 jours), limitation des tentatives de connexion, messages affichés en texte (pas d'injection HTML), accès aux conversations réservé à leurs deux participants

## Lancer en local

Il faut Node.js 18 ou plus récent.

```bash
npm install
cp .env.example .env     # puis changez JWT_SECRET
npm start
```

Ouvrez http://localhost:3000, créez deux comptes (par exemple dans deux navigateurs) et discutez.

Tests automatiques : `npm test`

## Mettre en ligne

Ticka a besoin d'un hébergeur qui garde un processus Node.js actif (pas d'hébergement statique seul) et un **disque persistant** pour la base de données.

1. Hébergez le dossier chez Render, Railway, Fly.io ou sur un VPS.
2. Commande de démarrage : `npm start`
3. Variables d'environnement :
   - `JWT_SECRET` : longue chaîne aléatoire et privée
   - `DATA_DIR` : dossier du disque persistant (ex. `/data`)
   - `PORT` : fourni par l'hébergeur dans la plupart des cas
4. Utilisez **HTTPS** (fourni automatiquement par les hébergeurs cités). Les notifications et l'installation sur le téléphone l'exigent.

Le nom affiché se change avec la variable `APP_NAME`.

## Organisation du code

```
server.js            API REST, WebSocket, base de données
index.html           pages (connexion, discussions, conversation)
app.js               logique de l'interface
style.css            design
sw.js                service worker (installation sur le téléphone)
smoke.test.js        test de bout en bout
```

Tous les fichiers sont à la racine, sans sous-dossier : le projet peut ainsi être envoyé sur GitHub depuis un téléphone.

## Limites actuelles et prochaines étapes

- **Pas de code SMS** à l'inscription : n'importe qui peut s'inscrire avec n'importe quel numéro. Avant un vrai lancement public, ajoutez une vérification par SMS ou WhatsApp (Twilio, Vonage, Orange SMS API).
- **Discussions à deux uniquement** : pas de groupes.
- **Texte seulement** : pas d'images, de notes vocales ni d'appels.
- **Un seul serveur** : la présence « en ligne » est gardée en mémoire. Pour plusieurs serveurs, il faudra Redis (ou équivalent) et une base PostgreSQL.
- **Notifications** : elles s'affichent quand l'application est ouverte en arrière-plan. Pour les recevoir application fermée, il faut ajouter Web Push.
- **Messages non chiffrés de bout en bout** : ils sont lisibles par l'administrateur du serveur. Ne promettez pas de confidentialité totale à vos utilisateurs.
