const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ingredientNeeds,
  consumeRestaurantRecipeIngredients,
  syncOrderIngredients,
} = require('../models/restaurantModel');

function createConnection({
  stockRow = true,
  isRestaurantDish = true,
  stockLocationId = 2,
  categoryKey,
  hasRecipe,
  recipeItems = [],
} = {}) {
  return {
    query: async (sql, params) => {
      if (sql.includes('FROM products p') && sql.includes('LEFT JOIN stocks s')) {
        return [[{
          type_produit: isRestaurantDish ? 'PRODUIT_FINI' : 'MATIERE_PREMIERE',
          source_module: isRestaurantDish ? 'RESTAURANT' : 'STOCK',
          stock_id: stockRow ? 1 : null,
          stock_location_id: stockRow ? stockLocationId : null,
          category_key: categoryKey || (isRestaurantDish && !stockRow ? 'production' : ''),
          has_recipe: Number(hasRecipe ?? recipeItems.length > 0),
        }], []];
      }
      if (sql.includes('SELECT ri.ingredient_id')) {
        const recipeIsPlatDuJour = recipeItems.some((item) => item.category_key === 'plat du jour');
        return [recipeIsPlatDuJour && Number(params[2]) !== 1 ? [] : recipeItems, []];
      }
      throw new Error(`Unexpected query in ingredientNeeds test: ${sql}`);
    },
  };
}

test('le calcul legacy inclut le plat suivi en stock et les quantités converties de sa recette', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'production',
    recipeItems: [{
      ingredient_id: 200,
      quantite: 0.25,
      recipe_unite: 'KG',
      stock_unite: 'G',
    }],
  }), [{ product_id: 100, quantite: 2 }]);

  assert.deepEqual([...needs.entries()], [['product:100', 2], ['recipe:INGREDIENT:200:2', 500]]);
});

test('sale un produit suivi en stock même sans recette', async () => {
  const needs = await ingredientNeeds(createConnection({
    isRestaurantDish: false,
  }), [{ product_id: 100, quantite: 3 }]);

  assert.deepEqual([...needs.entries()], [['product:100', 3]]);
});

test('sale un article transféré au dépôt Alcool & Rooftop (id 2)', async () => {
  const needs = await ingredientNeeds(createConnection({
    isRestaurantDish: false,
    stockLocationId: 2,
  }), [{ product_id: 100, quantite: 2 }]);

  assert.deepEqual([...needs.entries()], [['product:100', 2]]);
});

test('un plat avec recette ne requiert pas de stock de produit fini', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'duo del pasta',
    hasRecipe: true,
    recipeItems: [{
      ingredient_id: 200,
      quantite: 1,
      recipe_unite: 'PIECE',
      stock_unite: 'PIECE',
      stock_location_id: 9,
      stock_item_type: 'INGREDIENT',
      stock_item_id: 200,
    }],
  }), [{ product_id: 100, quantite: 1 }]);

  assert.deepEqual([...needs.entries()], [['recipe:INGREDIENT:200:9', 1]]);
});

test('un plat sans recette ne requiert pas de stock de produit fini', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'plats',
  }), [{ product_id: 100, quantite: 1 }]);

  assert.deepEqual([...needs.entries()], []);
});

test('sale crée aussi la sortie du plat fini si sa ligne de stock est absente', async () => {
  const needs = await ingredientNeeds(createConnection({
    stockRow: false,
    recipeItems: [{
      ingredient_id: 200,
      quantite: 2,
      recipe_unite: 'PIECE',
      stock_unite: 'PIECE',
    }],
  }), [{ product_id: 100, quantite: 1 }]);

  assert.deepEqual([...needs.entries()], [['product:100', 1], ['recipe:INGREDIENT:200:2', 2]]);
});

test('un produit non restaurant non suivi en stock reste exclu des sorties', async () => {
  const needs = await ingredientNeeds(createConnection({
    stockRow: false,
    isRestaurantDish: false,
  }), [{ product_id: 100, quantite: 1 }]);

  assert.deepEqual([...needs.entries()], []);
});

test('identifiants de plat et d’ingrédient identiques restent distincts', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'production',
    recipeItems: [{
      ingredient_id: 100,
      quantite: 0.5,
      recipe_unite: 'KG',
      stock_unite: 'KG',
    }],
  }), [{ product_id: 100, quantite: 1 }]);

  assert.deepEqual([...needs.entries()], [['product:100', 1], ['recipe:INGREDIENT:100:2', 0.5]]);
});

test('une commande ne déduit pas une seconde fois les ingrédients déjà sortis à la création de la recette', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'production',
  }), [{ product_id: 100, quantite: 2 }], {
    includeRecipeIngredients: false,
  });

  assert.deepEqual([...needs.entries()], [['product:100', 2]]);
});

test('la vente d’un plat du jour déduit ses ingrédients selon la quantité vendue', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'plat du jour',
    stockLocationId: 9,
    recipeItems: [{
      ingredient_id: 200,
      category_key: 'plat du jour',
      quantite: 2,
      recipe_unite: 'PIECE',
      stock_unite: 'PIECE',
      stock_location_id: 9,
      stock_item_type: 'INGREDIENT',
      stock_item_id: 200,
    }],
  }), [{ product_id: 100, quantite: 3 }]);

  assert.deepEqual([...needs.entries()], [['recipe:INGREDIENT:200:9', 6]]);
});

test('la fabrication d’un plat du jour ne consomme pas la recette avant la vente', async () => {
  const needs = await ingredientNeeds(createConnection({
    categoryKey: 'plat du jour',
    stockLocationId: 9,
    recipeItems: [{
      ingredient_id: 200,
      category_key: 'plat du jour',
      quantite: 0.25,
      recipe_unite: 'KG',
      stock_unite: 'G',
      stock_location_id: 9,
      stock_item_type: 'INGREDIENT',
      stock_item_id: 200,
    }],
  }), [{ product_id: 100, quantite: 2 }], {
    includeProductStock: false,
    includePlatDuJourRecipes: false,
  });

  assert.deepEqual([...needs.entries()], []);
});

test('la création de recette déduit les quantités demandées du stock cuisine', async () => {
  let quantity = 10;
  const movements = [];
  const connection = {
    query: async (sql, params) => {
      if (sql.includes('SELECT quantite FROM restaurant_ingredient_stocks')) {
        return [[{ quantite: quantity }], []];
      }
      if (sql.includes('SELECT id, quantite') && sql.includes('restaurant_ingredient_stocks')) {
        return [[{ id: 1, quantite: quantity }], []];
      }
      if (sql.includes('UPDATE restaurant_ingredient_stocks SET quantite')) {
        quantity = Number(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('INSERT INTO restaurant_ingredient_stock_movements')) {
        movements.push(params);
        return [{ insertId: movements.length }, []];
      }
      throw new Error(`Unexpected query in recipe stock test: ${sql}`);
    },
  };

  await consumeRestaurantRecipeIngredients(connection, {
    ingredients: [{
      ingredientId: 200,
      quantity: 5,
      unit: 'KG',
      stockUnit: 'KG',
      name: 'Farine',
    }],
    productId: 100,
    productName: 'Pizza',
    userId: 1,
  });

  assert.equal(quantity, 5);
  assert.equal(movements.length, 1);
  assert.equal(movements[0][2], 'SORTIE');
  assert.equal(movements[0][3], 5);
});

test('la création de recette est refusée si le stock cuisine est insuffisant', async () => {
  let movementCreated = false;
  const connection = {
    query: async (sql) => {
      if (sql.includes('SELECT quantite FROM restaurant_ingredient_stocks')) {
        return [[{ quantite: 4 }], []];
      }
      if (sql.includes('INSERT INTO restaurant_ingredient_stock_movements')) {
        movementCreated = true;
        return [{ insertId: 1 }, []];
      }
      throw new Error(`Unexpected query in insufficient recipe stock test: ${sql}`);
    },
  };

  await assert.rejects(
    consumeRestaurantRecipeIngredients(connection, {
      ingredients: [{
        ingredientId: 200,
        quantity: 5,
        unit: 'KG',
        stockUnit: 'KG',
        name: 'Farine',
      }],
      productId: 100,
      productName: 'Pizza',
    }),
    { status: 409, message: /Stock insuffisant pour Farine/ }
  );
  assert.equal(movementCreated, false);
});

function createOrderStockConnection({ recipeItems, quantities }) {
  const movements = [];
  return {
    movements,
    quantities,
    query: async (sql, params) => {
      if (sql.includes('SELECT ri.ingredient_id')) {
        return [recipeItems, []];
      }
      if (sql.includes('SELECT quantite FROM restaurant_ingredient_stocks')) {
        return [[{ quantite: quantities[Number(params[0])] ?? 0 }], []];
      }
      if (sql.includes('SELECT id, nom FROM restaurant_ingredients')) {
        return [[{ id: Number(params[0]), nom: 'Farine' }], []];
      }
      if (sql.includes('SELECT i.nom AS ingredient_nom')) {
        const ingredientId = Number(params[1]);
        const ingredient = recipeItems.find((item) => Number(item.ingredient_id) === ingredientId);
        return [[{
          ingredient_nom: ingredient.ingredient_nom,
          unite: ingredient.stock_unite,
          quantite: quantities[ingredientId] ?? null,
        }], []];
      }
      if (sql.includes('SELECT id, quantite') && sql.includes('restaurant_ingredient_stocks')) {
        const ingredientId = Number(params[0]);
        return [[{
          id: ingredientId,
          quantite: quantities[ingredientId] ?? 0,
        }], []];
      }
      if (sql.includes('UPDATE restaurant_ingredient_stocks SET quantite')) {
        const ingredientId = Number(params[1]);
        quantities[ingredientId] = Number(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (sql.includes('INSERT INTO restaurant_ingredient_stock_movements')) {
        movements.push(params);
        return [{ insertId: movements.length }, []];
      }
      if (sql.includes('SELECT * FROM restaurant_ingredient_stock_movements')) {
        return [[], []];
      }
      throw new Error(`Unexpected query in order stock test: ${sql}`);
    },
  };
}

test('la création d’une commande déduit les ingrédients selon la quantité commandée', async () => {
  const connection = createOrderStockConnection({
    recipeItems: [{
      ingredient_id: 200,
      quantite: 0.25,
      recipe_unite: 'KG',
      stock_unite: 'KG',
      ingredient_nom: 'Farine',
    }],
    quantities: { 200: 0.5 },
  });

  await syncOrderIngredients(connection, {
    orderId: 10,
    fromItems: [],
    toItems: [{ product_id: 100, quantite: 2 }],
    motif: 'Commande restaurant #10',
    includeProductStock: false,
  });

  assert.equal(connection.movements.length, 1);
  assert.equal(connection.movements[0][2], 'SORTIE');
  assert.equal(connection.movements[0][3], 0.5);
  assert.equal(connection.quantities[200], 0);
});

test('une commande est refusée avec le nom et le stock disponible si un ingrédient manque', async () => {
  const connection = createOrderStockConnection({
    recipeItems: [{
      ingredient_id: 200,
      quantite: 0.25,
      recipe_unite: 'KG',
      stock_unite: 'KG',
      ingredient_nom: 'Farine',
    }],
    quantities: { 200: 0.4 },
  });

  await assert.rejects(
    syncOrderIngredients(connection, {
      orderId: 10,
      fromItems: [],
      toItems: [{ product_id: 100, quantite: 2 }],
      motif: 'Commande restaurant #10',
      includeProductStock: false,
    }),
    { status: 409, message: /Farine.*0\.4 KG disponible\(s\), 0\.5 KG requis/ }
  );
  assert.equal(connection.movements.length, 0);
});

test('la commande ne déduit rien si un seul de plusieurs ingrédients est insuffisant', async () => {
  const connection = createOrderStockConnection({
    recipeItems: [
      {
        ingredient_id: 200,
        quantite: 1,
        recipe_unite: 'PIECE',
        stock_unite: 'PIECE',
        ingredient_nom: 'Œuf',
        product_nom: 'Omelette',
      },
      {
        ingredient_id: 201,
        quantite: 0.5,
        recipe_unite: 'KG',
        stock_unite: 'KG',
        ingredient_nom: 'Farine',
        product_nom: 'Omelette',
      },
    ],
    quantities: { 200: 10, 201: 0.2 },
  });

  await assert.rejects(
    syncOrderIngredients(connection, {
      orderId: 10,
      fromItems: [],
      toItems: [{ product_id: 100, quantite: 1 }],
      motif: 'Commande restaurant #10',
      includeProductStock: false,
    }),
    (error) => {
      assert.equal(error.status, 409);
      assert.match(error.message, /Farine/);
      assert.deepEqual(
        error.details.map(({ nom, disponible, requis, suffisant, articles }) => ({
          nom,
          disponible,
          requis,
          suffisant,
          articles: articles.map(({ nom: productName }) => productName),
        })),
        [
          { nom: 'Œuf', disponible: 10, requis: 1, suffisant: true, articles: ['Omelette'] },
          { nom: 'Farine', disponible: 0.2, requis: 0.5, suffisant: false, articles: ['Omelette'] },
        ]
      );
      return true;
    }
  );
  assert.equal(connection.movements.length, 0);
});
