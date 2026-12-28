const { AsyncLocalStorage } = require('async_hooks');

const businessModuleStorage = new AsyncLocalStorage();

function runWithBusinessModule(module, callback) {
  return businessModuleStorage.run(String(module || 'bar').trim().toLowerCase(), callback);
}

function getBusinessModule() {
  return businessModuleStorage.getStore() || 'bar';
}

function getFinanceModule() {
  return getBusinessModule() === 'vip' ? 'VIP' : 'BAR';
}

function rewriteVipSql(sql) {
  if (getBusinessModule() !== 'vip' || typeof sql !== 'string') return sql;

  const rewriteIdentifier = (identifier) => {
    const normalized = identifier.toLowerCase();
    if (/^bar_/.test(normalized) && normalized !== 'bar_products') return `vip_${identifier}`;
    if (/^fk_bar_/.test(normalized)) return `vip_${identifier}`;
    if (['stocks', 'stock_movements', 'restaurant_ingredient_stocks', 'restaurant_ingredient_stock_movements'].includes(normalized)) {
      return `vip_${identifier}`;
    }
    return identifier;
  };

  let rewritten = sql.replace(/`(?:``|[^`])*`|'(?:\\.|''|[^'])*'|"(?:\\.|""|[^"])*"|[A-Za-z_][A-Za-z0-9_$]*/g, (token) => {
    if (token.startsWith('`')) {
      const identifier = token.slice(1, -1).replace(/``/g, '`');
      const mapped = rewriteIdentifier(identifier);
      return `\`${mapped.replace(/`/g, '``')}\``;
    }
    if (token.startsWith("'") || token.startsWith('"')) return token;
    return rewriteIdentifier(token);
  });

  // Financial rows use a module discriminator in a shared ledger. Change only
  // the exact BAR discriminator in statements that touch that ledger.
  if (/\bfinancial_transactions\b/i.test(rewritten)) {
    rewritten = rewritten.replace(/(['"])BAR\1/g, '$1VIP$1');
  }
  return rewritten;
}

module.exports = { runWithBusinessModule, getBusinessModule, getFinanceModule, rewriteVipSql };
