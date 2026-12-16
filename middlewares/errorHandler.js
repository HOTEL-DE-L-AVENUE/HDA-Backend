// middlewares/errorHandler.js
const ApiError = require('../utils/ApiError');
const { fail } = require('../utils/apiResponse');

function notFoundHandler(req, res) {
  return fail(res, 404, `Route ${req.method} ${req.originalUrl} introuvable`);
}

function logDatabaseError(err, req) {
  console.error('[db] Échec de requête', {
    method: req.method,
    path: req.originalUrl,
    code: err.code,
    message: err.sqlMessage || err.message,
  });
}

function internalErrorMessage(err) {
  if (process.env.NODE_ENV === 'production') return 'Erreur interne du serveur.';
  const reason = err.sqlMessage || err.message || 'Erreur inconnue';
  return `Erreur interne du serveur (${err.code || err.name || 'ERROR'}) : ${reason}`;
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof ApiError) {
    return fail(res, err.status, err.message, err.details);
  }

  // Erreurs MySQL connues
  if (err && err.code === 'ER_DUP_ENTRY') {
    logDatabaseError(err, req);
    return fail(res, 409, 'Cette ressource existe déjà.');
  }
  if (err && err.code === 'ER_NO_REFERENCED_ROW_2') {
    logDatabaseError(err, req);
    return fail(res, 400, 'Référence invalide : la ressource liée n\'existe pas.');
  }
  if (err && err.code === 'ER_ROW_IS_REFERENCED_2') {
    logDatabaseError(err, req);
    return fail(res, 409, 'Suppression impossible : la ressource est référencée ailleurs.');
  }
  if (err && err.code === 'ER_BAD_FIELD_ERROR') {
    logDatabaseError(err, req);
    return fail(res, 500, internalErrorMessage(err));
  }
  if (err && err.code === 'ER_NO_SUCH_TABLE') {
    logDatabaseError(err, req);
    return fail(res, 500, internalErrorMessage(err));
  }
  if (err && err.code === 'ER_NO_DEFAULT_FOR_FIELD') {
    logDatabaseError(err, req);
    return fail(res, 400, 'Un champ obligatoire est manquant.');
  }
  if (err && err.code === 'ER_DATA_TOO_LONG') {
    logDatabaseError(err, req);
    return fail(res, 400, 'Une valeur dépasse la longueur autorisée.');
  }
  if (err && err.code === 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD') {
    logDatabaseError(err, req);
    return fail(res, 400, 'Une valeur fournie est invalide.');
  }

  console.error('[error]', err);
  return fail(res, 500, internalErrorMessage(err));
}

module.exports = { notFoundHandler, errorHandler };
