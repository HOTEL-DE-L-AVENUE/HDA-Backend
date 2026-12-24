// controllers/barController.js
const { BarTables, tablesStats, ensureDefaultBarTables, reconcileBarTableStatuses } = require('../models/barTables.model');
const { BarCashiers, openCashierSession, closeCashierSession, getCurrentSession } = require('../models/barCashier.model');
const { BarSessions, sessionStats } = require('../models/barSession.model');
const barProductModel = require('../models/barProduct.model');
const { addTransaction } = require('../models/barTransaction.model');
const { getBarReport, saveBarReport, getActiveBarReport } = require('../models/barReport.model');
const {
  listBarOrders,
  listBarHistory,
  listBarHistoryExclusions,
  hideBarHistoryEntry,
  createBarOrder,
  getActiveBarOrderByTable,
  appendItemsToActiveBarOrder,
  updateBarOrder,
  deleteBarOrder,
  deleteBarOrderItem,
  mergeBarOrders,
  updateBarOrderStatus,
  updateBarOrderItemStatus,
  closeAllBarOrders,
} = require('../models/barOrder.model');
const {
  listBarOrderPayments,
  getBarOrderPaymentHistory,
  recordBarOrderPayments,
  correctBarOrderPayment,
} = require('../models/barOrderPayment.model');
const { getProductHistory, getMonthlyProductSales, hideProductHistoryEntry, ensureProductHistoryExclusions } = require('../models/barProductHistory.model');
const barEquipmentModel = require('../models/barEquipment.model');
const { createCrudController } = require('./controllerFactory');
const ApiError = require('../utils/ApiError');
const { ok, created } = require('../utils/apiResponse');
const { buildWhere } = require('../utils/queryHelpers');
const { canViewBarOrder, canAppendToBarOrderByUser } = require('../utils/barOrderAccess');
const { canCorrectBarOrderPayment } = require('../utils/barPaymentRules');

const tablesCrud = {
  ...createCrudController(BarTables, { filterable: ['statut'] }),
  list: async (req, res) => {
    await ensureDefaultBarTables();
    await reconcileBarTableStatuses();
    const { sql: whereSql, values: whereValues } = buildWhere(req.query, ['statut']);
    const tables = await BarTables.findAll({ whereSql, whereValues, orderBy: '`id` ASC' });
    return ok(res, tables, {
      page: 1,
      limit: Math.max(tables.length, 1),
      total: tables.length,
      totalPages: 1,
    });
  },
};
const cashiersCrud = createCrudController(BarCashiers, { filterable: ['statut'] });
const sessionsCrud = createCrudController(BarSessions, { filterable: ['cashier_id', 'user_id'] });
const barEquipmentsBaseCrud = createCrudController(barEquipmentModel);

function normalizeBarEquipment(body = {}, partial = false) {
  const data = {};
  if (!partial || body.nom !== undefined) {
    data.nom = String(body.nom || '').trim();
    if (!data.nom) throw ApiError.badRequest('Le nom de l’équipement est requis');
  }
  if (!partial || body.categorie !== undefined) data.categorie = String(body.categorie || 'Divers').trim() || 'Divers';
  if (!partial || body.description !== undefined) data.description = String(body.description || '').trim();
  if (!partial || body.quantite !== undefined) {
    data.quantite = Number(body.quantite ?? 1);
    if (!Number.isInteger(data.quantite) || data.quantite < 0) {
      throw ApiError.badRequest('La quantité doit être un entier positif ou nul');
    }
  }
  if (!partial || body.etat !== undefined) {
    data.etat = String(body.etat || 'EN_SERVICE');
    if (!['EN_SERVICE', 'A_REPARER', 'HORS_SERVICE'].includes(data.etat)) {
      throw ApiError.badRequest('État d’équipement invalide');
    }
  }
  return data;
}

const barEquipmentsCrud = {
  ...barEquipmentsBaseCrud,
  list: async (req, res) => ok(res, await barEquipmentModel.findAll({ orderBy: '`nom` ASC' })),
  create: async (req, res) => created(res, await barEquipmentModel.create(normalizeBarEquipment(req.body))),
  update: async (req, res) => {
    const { id } = req.params;
    if (!await barEquipmentModel.findById(id)) throw ApiError.notFound(`Équipement bar #${id} introuvable`);
    return ok(res, await barEquipmentModel.update(id, normalizeBarEquipment(req.body, true)));
  },
};

const productsCrud = {
  ...createCrudController(barProductModel.barProducts, { filterable: ['categorie', 'alcool'] }),
  list: async (req, res) => {
    const products = await barProductModel.getBarProductsWithStock();
    return ok(res, products);
  },
  create: async (req, res) => {
    const product = await barProductModel.addBarProductWithStock(req.body);
    return created(res, product);
  },
  update: async (req, res) => {
    const { id } = req.params;
    const product = await barProductModel.updateBarProductWithStock(id, req.body);
    return ok(res, product);
  },
  archive: async (req, res) => ok(res, await barProductModel.archiveBarProduct(req.params.id)),
  delete: async (req, res) => {
    const { id } = req.params;
    const result = await barProductModel.deleteBarProductWithStock(id);
    return ok(res, result.archived
      ? { message: 'Article archivé : historique conservé', ...result }
      : { message: 'Supprimé', ...result });
  },
  remove: async (req, res) => {
    const { id } = req.params;
    await barProductModel.deleteBarProductWithStock(id);
    return ok(res, { message: 'Supprimé' });
  }
};

async function tablesStatsHandler(req, res) {
  const stats = await tablesStats();
  return ok(res, stats);
}

async function openCashierHandler(req, res) {
  const { cashier_id, user_id, fond_initial } = req.body;
  if (cashier_id === undefined || user_id === undefined || fond_initial === undefined) {
    throw ApiError.badRequest('cashier_id, user_id et fond_initial sont requis');
  }
  const sessionId = await openCashierSession({ cashier_id, user_id, fond_initial });
  const session = await BarSessions.findById(sessionId);
  return created(res, { session_id: sessionId, session });
}

async function closeCashierHandler(req, res) {
  const { session_id, fond_final } = req.body;
  if (session_id === undefined || fond_final === undefined) {
    throw ApiError.badRequest('session_id et fond_final sont requis');
  }
  const closed = await closeCashierSession(session_id, fond_final);
  if (!closed) throw ApiError.notFound('Session non trouvée ou déjà fermée');
  return ok(res, { message: 'Session fermée' });
}

async function cashierStatusHandler(req, res) {
  const cashiers = await BarCashiers.findAll();
  for (const cashier of cashiers) {
    cashier.current_session = await getCurrentSession(cashier.id);
  }
  return ok(res, cashiers);
}

async function openSessionsHandler(req, res) {
  const { cashier_id } = req.query;
  let sessions;
  if (cashier_id) {
    sessions = await BarSessions.findAll({ whereSql: 'WHERE cashier_id = ? AND fermeture_at IS NULL', whereValues: [cashier_id] });
  } else {
    const allSessions = await BarSessions.findAll({ whereSql: 'WHERE fermeture_at IS NULL' });
    sessions = allSessions;
  }
  return ok(res, sessions);
}

async function sessionStatsHandler(req, res) {
  const stats = await sessionStats();
  return ok(res, stats);
}

async function currentSessionHandler(req, res) {
  const session = await BarSessions.findById(req.params.id);
  if (!session) throw ApiError.notFound(`Session #${req.params.id} introuvable`);
  return ok(res, session);
}

async function getBarStockHandler(req, res) {
  const stock = await barProductModel.getBarProductsWithStock();
  return ok(res, stock);
}

async function addBarStockHandler(req, res) {
  const product = await barProductModel.addBarProductWithStock(req.body);
  return created(res, product);
}

async function updateBarStockHandler(req, res) {
  const { id } = req.params;
  const product = await barProductModel.updateBarProductWithStock(id, req.body);
  return ok(res, product);
}

async function deleteBarStockHandler(req, res) {
  const { id } = req.params;
  await barProductModel.deleteBarProductWithStock(id);
  return ok(res, { message: 'Supprimé' });
}

async function addTransactionHandler(req, res) {
  const { session_id, product_id, quantite, prix_unitaire } = req.body;
  if (product_id === undefined || quantite === undefined || prix_unitaire === undefined) {
    throw ApiError.badRequest('product_id, quantite et prix_unitaire sont requis');
  }
  const transaction = await addTransaction({ session_id, product_id, quantite, prix_unitaire });
  return created(res, transaction);
}

async function latestTransactionsByProductHandler(req, res) {
  const { product_id } = req.query;
  const { pool } = require('../config/db');
  const [rows] = await pool.query(
    `SELECT t.*, bp.nom, bp.prix FROM bar_transactions t
     JOIN bar_products bp ON bp.id = t.product_id
     WHERE t.product_id = ? AND t.statut = 'PAYEE'
     ORDER BY t.created_at DESC LIMIT 1`,
    [product_id]
  );
  return ok(res, rows[0] || null);
}

async function listTransactionsHandler(req, res) {
  const { pool } = require('../config/db');
  await ensureProductHistoryExclusions();
  // Les lignes de commande sont la source fiable pour les commandes récentes :
  // bar_transactions ne contient que les articles Bar et son statut PAYEE peut
  // manquer sur d'anciennes données, même si la commande a bien été encaissée.
  const [orderItems] = await pool.query(
    `SELECT -i.id AS id, i.order_id, i.source_product_id AS product_id,
            i.quantite, i.prix AS prix_unitaire, COALESCE(bo.paid_at, bo.created_at) AS created_at,
            i.nom, COALESCE(i.source_module, 'BAR') AS categorie,
            bo.client_name, bo.moyen_paiement, bt.numero AS table_numero,
            u.nom AS creator_nom, u.prenom AS creator_prenom
       FROM bar_order_items i
       JOIN bar_orders bo ON bo.id = i.order_id
       LEFT JOIN bar_tables bt ON bt.id = bo.table_id
       LEFT JOIN users u ON u.id_admin = bo.created_by
      WHERE UPPER(bo.statut) IN ('ENCAISSEE', 'PAYEE')
        AND NOT EXISTS (
          SELECT 1 FROM bar_history_exclusions hidden
           WHERE hidden.entry_type = 'cash_order'
             AND hidden.entry_key = CAST(bo.id AS CHAR)
        )
      ORDER BY bo.created_at DESC LIMIT 50`
  );
  // Même si une ancienne commande n'a plus ses lignes d'articles, son
  // encaissement doit rester visible dans le journal à partir du total payé.
  const [ordersWithoutItems] = await pool.query(
    `SELECT -bo.id AS id, bo.id AS order_id, NULL AS product_id,
            1 AS quantite, bo.montant_total AS prix_unitaire,
            COALESCE(bo.paid_at, bo.created_at) AS created_at,
            CONCAT('Commande Bar #', bo.id) AS nom, 'COMMANDE' AS categorie,
            bo.client_name, bo.moyen_paiement, bt.numero AS table_numero,
            u.nom AS creator_nom, u.prenom AS creator_prenom
       FROM bar_orders bo
       LEFT JOIN bar_tables bt ON bt.id = bo.table_id
       LEFT JOIN users u ON u.id_admin = bo.created_by
      WHERE UPPER(bo.statut) IN ('ENCAISSEE', 'PAYEE')
        AND NOT EXISTS (SELECT 1 FROM bar_order_items i WHERE i.order_id = bo.id)
        AND NOT EXISTS (
          SELECT 1 FROM bar_transactions t
           WHERE t.order_id = bo.id AND t.statut <> 'ANNULEE'
        )
        AND NOT EXISTS (
          SELECT 1 FROM bar_history_exclusions hidden
           WHERE hidden.entry_type = 'cash_order'
             AND hidden.entry_key = CAST(bo.id AS CHAR)
        )
      ORDER BY COALESCE(bo.paid_at, bo.created_at) DESC LIMIT 50`
  );
  // Conserver aussi les anciennes ventes qui n'ont pas de snapshot dans
  // bar_order_items, sans dupliquer celles qui en ont un.
  const [legacyRows] = await pool.query(
    `SELECT t.*, t.created_at AS transaction_created_at,
            COALESCE(bo.paid_at, t.created_at) AS created_at, bp.nom, bp.prix, bp.categorie,
            bo.client_name, bo.moyen_paiement, bt.numero AS table_numero,
            u.nom AS creator_nom, u.prenom AS creator_prenom
       FROM bar_transactions t
       JOIN bar_products bp ON bp.id = t.product_id
       LEFT JOIN bar_orders bo ON bo.id = t.order_id
       LEFT JOIN bar_tables bt ON bt.id = bo.table_id
       LEFT JOIN users u ON u.id_admin = bo.created_by
      WHERE (
        (t.order_id IS NULL AND t.statut <> 'ANNULEE')
        OR (t.statut = 'PAYEE' AND NOT EXISTS (
          SELECT 1 FROM bar_order_items i WHERE i.order_id = t.order_id
        ))
      )
        AND (t.order_id IS NULL OR UPPER(bo.statut) IN ('ENCAISSEE', 'PAYEE'))
        AND (t.order_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM bar_history_exclusions hidden
           WHERE hidden.entry_type = 'cash_order'
             AND hidden.entry_key = CAST(t.order_id AS CHAR)
        ))
      ORDER BY t.created_at DESC LIMIT 50`
  );
  const transactionRows = [...orderItems, ...ordersWithoutItems, ...legacyRows]
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
    .slice(0, 50);
  const orderIds = [...new Set(transactionRows.map((row) => Number(row.order_id)).filter((id) => id > 0))];
  const paymentsByOrder = await listBarOrderPayments(orderIds);
  return ok(res, transactionRows.map((row) => ({
    ...row,
    payments: paymentsByOrder.get(Number(row.order_id)) || [],
  })));
}

async function listBarOrdersHandler(req, res) {
  const orders = await listBarOrders({ user: req.user });
  return ok(res, orders);
}

async function listBarHistoryHandler(req, res) {
  return ok(res, await listBarHistory({ includeClosed: req.query.includeClosed === 'true', user: req.user }));
}

async function listBarHistoryExclusionsHandler(req, res) {
  return ok(res, await listBarHistoryExclusions());
}

async function hideBarHistoryEntryHandler(req, res) {
  return ok(res, await hideBarHistoryEntry({
    entryType: req.body?.entry_type,
    entryKey: req.body?.entry_key,
    userId: req.user?.id_admin || req.user?.id || null,
  }));
}

async function getBarReportHandler(req, res) {
  return ok(res, await getBarReport(req.params.date));
}

async function getActiveBarReportHandler(req, res) {
  return ok(res, await getActiveBarReport());
}

async function saveBarReportHandler(req, res) {
  const { reportDate, personnel, manual, metrics } = req.body || {};
  const report = await saveBarReport({
    reportDate,
    personnel,
    manual,
    metrics,
    createdBy: req.user?.id_admin ?? null,
  }); 
  return ok(res, report);
}

async function getProductHistoryHandler(req, res) {
  const { dateFrom, dateTo, productName, paymentMethod } = req.query;
  const history = await getProductHistory({ dateFrom, dateTo, productName, paymentMethod });
  return ok(res, history);
}

async function deleteProductHistoryEntryHandler(req, res) {
  return ok(res, await hideProductHistoryEntry({
    productId: req.body?.product_id,
    saleDate: req.body?.date_vente,
    userId: req.user?.id_admin || req.user?.id || null,
  }));
}

async function getMonthlySalesReportHandler(req, res) {
  const year = Number(req.params.year);
  if (!/^\d{4}$/.test(req.params.year) || !Number.isInteger(year) || year < 2000 || year > 9998) {
    throw ApiError.badRequest('Année de rapport invalide.');
  }
  return ok(res, await getMonthlyProductSales(year));
}

function normalizeBarOrderRequest(body = {}, { allowMissingTable = false } = {}) {
  const { client, table, nombre_personnes, moyen_paiement, observation, items, remise_globale_pourcentage, hotel_reservation_id, room_id, room_guest_name, room_account_paid } = body;
  const safeTableValue = Number(table);
  const safeGuestCount = Number(nombre_personnes || 1);
  const safePayment = String(moyen_paiement || 'ESPECES').trim().toUpperCase();
  const safeItems = Array.isArray(items)
    ? items.map((item) => ({
        ...item,
        product_id: Number(item?.product_id ?? item?.id ?? 0),
        quantite: Number(item?.quantite ?? 1),
        prix: Number(item?.prix ?? item?.prix_unitaire ?? 0),
        prix_unitaire: Number(item?.prix_unitaire ?? item?.prix ?? 0),
      }))
    : [];

  if ((!allowMissingTable && table === undefined) || !Array.isArray(items) || safeItems.length === 0) {
    throw ApiError.badRequest('table et items sont requis');
  }
  if (table !== undefined && (!Number.isInteger(safeTableValue) || safeTableValue < 0)) {
    throw ApiError.badRequest('table doit être un entier valide');
  }
  if (!Number.isInteger(safeGuestCount) || safeGuestCount < 1) {
    throw ApiError.badRequest('nombre_personnes doit être un entier positif');
  }
  if (safePayment && !['ESPECES', 'CREDIT', 'TPE', 'ORANGE_MONEY', 'MVOLA', 'GRATUIT'].includes(safePayment)) {
    throw ApiError.badRequest('Mode de paiement invalide');
  }

  return {
    client: typeof client === 'string' ? client : 'Client anonyme',
    table: table === undefined ? undefined : safeTableValue,
    nombre_personnes: safeGuestCount,
    moyen_paiement: safePayment,
    observation: typeof observation === 'string' ? observation.trim() : '',
    remise_globale_pourcentage,
    items: safeItems,
    hotel_reservation_id: hotel_reservation_id ?? null,
    room_id: room_id ?? null,
    room_guest_name: room_guest_name ?? null,
    room_account_paid: Boolean(room_account_paid),
  };
}

async function createBarOrderHandler(req, res) {
  await ensureDefaultBarTables();
  const normalized = normalizeBarOrderRequest(req.body || {});
  const order = await createBarOrder({
    clientName: normalized.client,
    tableId: normalized.table,
    nombrePersonnes: normalized.nombre_personnes,
    moyenPaiement: normalized.moyen_paiement,
    observation: normalized.observation,
    items: normalized.items,
    remiseGlobalePourcentage: normalized.remise_globale_pourcentage,
    createdBy: req.user?.id_admin ?? req.user?.id,
    actorRole: req.user?.role,
    actorUserId: req.user?.id_admin ?? req.user?.id,
    hotelReservationId: normalized.hotel_reservation_id,
    roomId: normalized.room_id,
    roomGuestName: normalized.room_guest_name,
    roomAccountPaid: normalized.room_account_paid,
  });
  return created(res, order);
}

async function appendActiveTableItemsHandler(req, res) {
  const tableId = Number(req.params.tableId);
  if (!Number.isSafeInteger(tableId) || tableId <= 0) {
    throw ApiError.badRequest('Identifiant de table invalide.');
  }
  const normalized = normalizeBarOrderRequest({ table: tableId, items: req.body?.items });
  const order = await appendItemsToActiveBarOrder(tableId, normalized.items, req.user?.role, req.user);
  return ok(res, order);
}

async function activeOrderByTableHandler(req, res) {
  const tableId = Number(req.params.tableId);
  if (!Number.isSafeInteger(tableId) || tableId <= 0) {
    throw ApiError.badRequest('Identifiant de table invalide.');
  }
  const order = await getActiveBarOrderByTable(tableId);
  if (!order || Number(order.table) !== tableId) return ok(res, null);
  const currentUserId = Number(req.user?.id_admin ?? req.user?.id);
  const isOrderOwner = Number.isSafeInteger(currentUserId) && currentUserId > 0
    && Number(order.created_by) === currentUserId;
  const canView = canViewBarOrder(order, req.user);
  const isAdmin = ['admin', 'super_admin', 'superadmin', 'super admin'].includes(String(req.user?.role || '').toLowerCase());
  const detailsAvailable = (isAdmin || isOrderOwner)
    && canView;
  const canAdd = canAppendToBarOrderByUser(order, req.user);
  return ok(res, {
    id: Number(order.id),
    table_id: Number(order.table),
    statut: order.statut,
    created_by: order.created_by ?? null,
    creator_nom: order.creator_nom ?? null,
    creator_prenom: order.creator_prenom ?? null,
    creator_role: order.creator_role ?? null,
    can_add: canAdd,
    details_available: detailsAvailable,
    ...(canAdd ? {
      client: order.client || 'Client anonyme',
      nombre_personnes: Number(order.nombre_personnes) || 1,
      moyen_paiement: order.moyen_paiement || 'ESPECES',
      observation: order.observation || '',
      created_at: order.created_at,
      montant_total: Number(order.total) || 0,
      montant_paye: Number(order.montant_paye) || 0,
      solde_restant: Number(order.solde_restant ?? order.total) || 0,
      payments: order.payments || [],
      hotel_reservation_id: order.hotel_reservation_id ?? null,
      room_id: order.room_id ?? null,
      room_numero: order.room_numero ?? null,
      room_guest_name: order.room_guest_name ?? null,
      room_account_paid: Boolean(order.room_account_paid),
      items: (order.items || []).map((item) => ({
        product_id: item.product_id,
        source_module: item.source_module || 'BAR',
        nom: item.nom || `Article #${item.product_id}`,
        product_nom: item.nom || `Article #${item.product_id}`,
        quantite: Number(item.quantite) || 0,
        prix: Number(item.prix) || 0,
        consommation: item.consommation || null,
        unite_consommation: item.unite_consommation || null,
      })),
    } : {
      ...(canView ? {
        client: order.client || 'Client anonyme',
        room_numero: order.room_numero ?? null,
        room_guest_name: order.room_guest_name ?? null,
      } : {}),
      ...(detailsAvailable ? {
        created_at: order.created_at,
        montant_total: Number(order.total) || 0,
        items: (order.items || []).map((item) => ({
          product_nom: item.nom || `Article #${item.product_id}`,
          quantite: Number(item.quantite) || 0,
          consommation: item.consommation || null,
          unite_consommation: item.unite_consommation || null,
        })),
      } : {}),
    }),
  });
}

async function updateBarOrderHandler(req, res) {
  const normalized = normalizeBarOrderRequest(req.body || {}, { allowMissingTable: true });
  const order = await updateBarOrder(req.params.id, {
    clientName: normalized.client,
    tableId: normalized.table,
    nombrePersonnes: normalized.nombre_personnes,
    moyenPaiement: normalized.moyen_paiement,
    observation: normalized.observation,
    items: normalized.items,
    remiseGlobalePourcentage: normalized.remise_globale_pourcentage,
    actorRole: req.user?.role,
    actorUserId: req.user?.id_admin ?? req.user?.id,
    hotelReservationId: normalized.hotel_reservation_id,
    roomId: normalized.room_id,
    roomGuestName: normalized.room_guest_name,
    roomAccountPaid: normalized.room_account_paid,
  });

  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  return ok(res, order);
}

async function deleteBarOrderHandler(req, res) {
  const deleted = await deleteBarOrder(req.params.id);
  if (!deleted) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  return ok(res, { message: 'Commande supprimée' });
}

async function deleteBarOrderItemHandler(req, res) {
  const orderId = Number(req.params.id);
  const itemId = Number(req.params.itemId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !Number.isSafeInteger(itemId) || itemId <= 0) {
    throw ApiError.badRequest('Identifiant de commande ou d’article invalide.');
  }
  return ok(res, await deleteBarOrderItem(orderId, itemId));
}

async function mergeBarOrdersHandler(req, res) {
  const result = await mergeBarOrders({
    sourceOrderId: req.body?.source_order_id,
    targetOrderId: req.body?.target_order_id,
    user: req.user,
  });
  return ok(res, result);
}

async function updateBarOrderStatusHandler(req, res) {
  const { statut, moyen_paiement } = req.body || {};
  const allowedPayments = ['ESPECES', 'CREDIT', 'TPE', 'ORANGE_MONEY', 'MVOLA', 'GRATUIT'];
  if (moyen_paiement && !allowedPayments.includes(moyen_paiement)) {
    throw ApiError.badRequest('Mode de paiement invalide');
  }
  if (!['EN_ATTENTE', 'EN_PREPARATION', 'PRETE', 'SERVIE', 'ENCAISSEE', 'ANNULEE'].includes(statut)) {
    throw ApiError.badRequest('Statut de commande invalide');
  }
  if (['PRETE', 'SERVIE'].includes(statut)) {
    throw ApiError.badRequest('Mettez à jour chaque article depuis le détail de la commande.');
  }
  const order = await updateBarOrderStatus(req.params.id, statut, moyen_paiement, req.user);
  if (!order) throw ApiError.notFound(`Commande #${req.params.id} introuvable`);
  return ok(res, order);
}

async function updateBarOrderItemStatusHandler(req, res) {
  const itemId = Number(req.params.itemId);
  if (!Number.isSafeInteger(itemId) || itemId <= 0) throw ApiError.badRequest('Identifiant d’article invalide.');
  const statut = String(req.body?.statut || '').toUpperCase();
  return ok(res, await updateBarOrderItemStatus(itemId, statut, req.user));
}

async function getBarOrderPaymentsHandler(req, res) {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw ApiError.badRequest('Identifiant de commande invalide.');
  }
  const payments = await getBarOrderPaymentHistory(orderId);
  const role = String(req.user?.role || '').toLowerCase();
  let activeSession = null;
  const userId = Number(req.user?.id_admin ?? req.user?.id);
  if (['caisse', 'caissier'].includes(role) && userId > 0) {
    const { pool } = require('../config/db');
    const [[session]] = await pool.query(
      `SELECT id, user_id, fermeture_at FROM bar_sessions
       WHERE user_id = ? AND fermeture_at IS NULL
       ORDER BY ouverture_at DESC LIMIT 1`,
      [userId]
    );
    activeSession = session || null;
  }
  return ok(res, payments.map((payment) => ({
    ...payment,
    can_correct: Number(payment.montant) > 0
      && !payment.is_reversed
      && !payment.reversal_of_payment_id
      && canCorrectBarOrderPayment(payment, req.user, activeSession),
  })));
}

async function recordBarOrderPaymentsHandler(req, res) {
  const orderId = Number(req.params.id);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw ApiError.badRequest('Identifiant de commande invalide.');
  }
  const result = await recordBarOrderPayments({
    orderId,
    payments: req.body?.payments,
    user: req.user,
    remiseGlobalePourcentage: req.body?.remise_globale_pourcentage,
  });
  return created(res, result);
}

async function correctBarOrderPaymentHandler(req, res) {
  const orderId = Number(req.params.id);
  const paymentId = Number(req.params.paymentId);
  if (!Number.isSafeInteger(orderId) || orderId <= 0 || !Number.isSafeInteger(paymentId) || paymentId <= 0) {
    throw ApiError.badRequest('Identifiant de commande ou de paiement invalide.');
  }
  const result = await correctBarOrderPayment({
    orderId,
    paymentId,
    method: req.body?.moyen_paiement,
    reason: req.body?.motif,
    creditPerson: req.body?.credit_person,
    user: req.user,
  });
  return created(res, result);
}

async function closeAllBarOrdersHandler(req, res) {
  const { order_ids } = req.body || {};
  if (order_ids !== undefined && !Array.isArray(order_ids)) {
    throw ApiError.badRequest('order_ids doit être un tableau');
  }
  const result = await closeAllBarOrders(order_ids || []);
  return ok(res, result);
}

module.exports = {
  tablesCrud, cashiersCrud, sessionsCrud, productsCrud, barEquipmentsCrud,
  tablesStatsHandler, openCashierHandler, closeCashierHandler,
  cashierStatusHandler, openSessionsHandler, sessionStatsHandler,
  currentSessionHandler, getBarStockHandler,
  addBarStockHandler, updateBarStockHandler, deleteBarStockHandler,
  addTransactionHandler, latestTransactionsByProductHandler, listTransactionsHandler,
  listBarOrdersHandler, listBarHistoryHandler, listBarHistoryExclusionsHandler, hideBarHistoryEntryHandler, getBarReportHandler, getActiveBarReportHandler, saveBarReportHandler,
  getProductHistoryHandler, deleteProductHistoryEntryHandler, getMonthlySalesReportHandler,
  createBarOrderHandler, activeOrderByTableHandler, appendActiveTableItemsHandler, updateBarOrderHandler, deleteBarOrderHandler, deleteBarOrderItemHandler, mergeBarOrdersHandler, updateBarOrderStatusHandler, updateBarOrderItemStatusHandler,
  getBarOrderPaymentsHandler, recordBarOrderPaymentsHandler, correctBarOrderPaymentHandler, closeAllBarOrdersHandler,
  normalizeBarOrderRequest,
};
