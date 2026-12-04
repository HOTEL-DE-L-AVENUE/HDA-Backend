// server.js
require('dotenv').config();
require('express-async-errors'); // permet d'utiliser des handlers async sans try/catch manuel

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const { checkConnection } = require('./config/db');
const { runDatabaseMigrations } = require('./services/databaseMigrations');
const apiRoutes = require('./routes');
const { notFoundHandler, errorHandler } = require('./middlewares/errorHandler');
const { startHotelReportDispatcher } = require('./services/hotelReportDispatcher');
const { startRoomReservationStatusSync } = require('./services/roomReservationStatusSync');
const { moduleFromPath, publishChange } = require('./services/realtimeEvents');

const app = express();

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'https://hda-frontend-ecru.vercel.app',
  ...(process.env.CORS_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
];

app.use(helmet());
app.use(cors({
  origin(origin, callback) {
    // Les requêtes sans Origin (Postman, appels serveur à serveur) restent autorisées.
    if (!origin || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }

    return callback(new Error(`Origin CORS non autorisée : ${origin}`));
  },
  credentials: true,
}));
app.use(morgan('dev'));
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

// Fichiers téléversés (photos, contrats, devis...) : servis en dehors de /api,
// avec Cross-Origin-Resource-Policy assoupli pour rester chargeables depuis le
// frontend sur une autre origine (helmet le met à "same-origin" par défaut).
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin'),
}));

app.use('/api', (req, res, next) => {
  res.once('finish', () => {
    if (
      ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
      && req.path !== '/realtime/events'
      && res.statusCode >= 200
      && res.statusCode < 300
    ) {
      publishChange({ module: moduleFromPath(req.path), action: req.method });
    }
  });
  next();
});
app.use('/api', apiRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

const PORT = process.env.PORT || 4000;

async function start() {
  try {
    await checkConnection();
    await runDatabaseMigrations();
    const server = app.listen(PORT, () => console.log(`[server] API HDA démarrée sur http://localhost:${PORT}/api`));
    // Catch asynchronous bind errors such as EADDRINUSE before starting background jobs.
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    // Pas de délai maximal pour recevoir le corps d'une requête : les pièces jointes RH
    // n'ont pas de limite de taille et peuvent prendre plus de 5 min (défaut Node) à envoyer.
    // Le délai de réception des en-têtes (headersTimeout) reste actif.
    server.requestTimeout = 0;

    // Envoi WhatsApp du rapport de nuitée : boucle inactive tant que
    // HOTEL_REPORT_WHATSAPP_ENABLED ne vaut pas "true".
    startHotelReportDispatcher();
    // Actualise le statut des chambres en fonction de la date d'arrivée prévue.
    startRoomReservationStatusSync();
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`[server] Le port ${PORT} est déjà utilisé. Arrête l'autre serveur (Ctrl+C) ou définis PORT dans HDA-Backend/.env.`);
    } else {
      console.error('[server] Échec de démarrage :', err.message);
    }
    process.exit(1);
  }
}

start();

module.exports = app;
