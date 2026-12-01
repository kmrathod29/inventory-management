import { randomUUID } from "node:crypto";
import {
  validateBillPayload,
  validateExpensePayload,
  validateImportItems,
  validateProduct,
} from "./validation.js";

function nextProductSku(db) {
  const rows = db.prepare("SELECT sku_code FROM products WHERE sku_code LIKE 'SKU%' ").all();
  const nextNumber = rows.reduce((max, row) => {
    const number = Number(String(row.sku_code || "").slice(3));
    return Number.isInteger(number) ? Math.max(max, number) : max;
  }, 0) + 1;
  return `SKU${nextNumber}`;
}

export function addInventoryProduct(db, product) {
  const validatedProduct = validateProduct(product);
  const productId = validatedProduct.id || randomUUID();
  const skuCode = validatedProduct.skuCode || nextProductSku(db);
  const hasDuplicate = db
    .prepare("SELECT 1 FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE")
    .get(validatedProduct.name);

  if (hasDuplicate) {
    throw new Error(`Product "${validatedProduct.name}" already exists.`);
  }

  const run = db.transaction(() => {
    db.prepare("INSERT INTO products (id, name, images, category, low_stock_threshold, sku_code) VALUES (?, ?, ?, ?, ?, ?)").run(
      productId,
      validatedProduct.name,
      validatedProduct.images,
      validatedProduct.category,
      validatedProduct.lowStockThreshold,
      skuCode,
    );

    for (const variant of validatedProduct.variants) {
      db.prepare(
        "INSERT INTO variants (product_id, bucket_size, landing, sales, mp) VALUES (?, ?, ?, ?, ?)",
      ).run(
        productId,
        variant.bucket_size,
        variant.landing,
        variant.sales,
        variant.mp,
      );
    }

    for (const base of validatedProduct.bases) {
      const baseId = db
        .prepare("INSERT INTO bases (product_id, name) VALUES (?, ?)")
        .run(productId, base.name).lastInsertRowid;

      for (let index = 0; index < base.stocks.length; index += 1) {
        const variant = db
          .prepare("SELECT id FROM variants WHERE product_id = ? LIMIT 1 OFFSET ?")
          .get(productId, index);

        if (!variant) {
          throw new Error(`Variant lookup failed while saving base "${base.name}".`);
        }

        db.prepare(
          "INSERT INTO base_stock (base_id, variant_id, stock) VALUES (?, ?, ?)",
        ).run(baseId, variant.id, base.stocks[index]);
      }
    }
  });

  run();
  const initialStock = validatedProduct.bases.reduce(
    (total, base) => total + base.stocks.reduce((sum, stock) => sum + stock, 0), 0,
  );
  db.prepare(`INSERT INTO inventory_stock_history (product_id, action, quantity, previous_stock, new_stock) VALUES (?, ?, ?, ?, ?)`)
    .run(productId, "Product created", initialStock, 0, initialStock);
  return productId;
}

export function updateInventoryProduct(db, id, product) {
  if (!id) {
    throw new Error("Product id is required.");
  }

  const existingProduct = db.prepare("SELECT id, sku_code FROM products WHERE id = ?").get(id);
  if (!existingProduct) {
    throw new Error("Product not found.");
  }

  const validatedProduct = validateProduct(product);
  const normalizedName = validatedProduct.name;
  const duplicateFromAnotherRecord = db
    .prepare("SELECT id FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE AND id != ?")
    .get(normalizedName, id);
  const previousStock = db.prepare("SELECT COALESCE(SUM(stock), 0) AS total FROM base_stock WHERE base_id IN (SELECT id FROM bases WHERE product_id = ?)").get(id).total;

  if (duplicateFromAnotherRecord) {
    throw new Error(`Another product already uses the name "${normalizedName}".`);
  }

  const run = db.transaction(() => {
    db.prepare("UPDATE products SET name = ?, images = ?, category = ?, low_stock_threshold = ?, sku_code = ? WHERE id = ?").run(
      normalizedName,
      validatedProduct.images,
      validatedProduct.category,
      validatedProduct.lowStockThreshold,
      existingProduct.sku_code || validatedProduct.skuCode || nextProductSku(db),
      id,
    );

    const existingVariants = db
      .prepare("SELECT id FROM variants WHERE product_id = ?")
      .all(id);
    for (const variant of existingVariants) {
      db.prepare("DELETE FROM base_stock WHERE variant_id = ?").run(variant.id);
    }
    db.prepare("DELETE FROM variants WHERE product_id = ?").run(id);

    const oldBases = db.prepare("SELECT id FROM bases WHERE product_id = ?").all(id);
    for (const base of oldBases) {
      db.prepare("DELETE FROM base_stock WHERE base_id = ?").run(base.id);
    }
    db.prepare("DELETE FROM bases WHERE product_id = ?").run(id);

    for (const variant of validatedProduct.variants) {
      db.prepare(
        "INSERT INTO variants (product_id, bucket_size, landing, sales, mp) VALUES (?, ?, ?, ?, ?)",
      ).run(id, variant.bucket_size, variant.landing, variant.sales, variant.mp);
    }

    for (const base of validatedProduct.bases) {
      const baseId = db
        .prepare("INSERT INTO bases (product_id, name) VALUES (?, ?)")
        .run(id, base.name).lastInsertRowid;

      for (let index = 0; index < base.stocks.length; index += 1) {
        const variant = db
          .prepare("SELECT id FROM variants WHERE product_id = ? LIMIT 1 OFFSET ?")
          .get(id, index);

        if (!variant) {
          throw new Error(`Variant lookup failed while updating base "${base.name}".`);
        }

        db.prepare(
          "INSERT INTO base_stock (base_id, variant_id, stock) VALUES (?, ?, ?)",
        ).run(baseId, variant.id, base.stocks[index]);
      }
    }
  });

  run();
  const nextStock = validatedProduct.bases.reduce(
    (total, base) => total + base.stocks.reduce((sum, stock) => sum + stock, 0), 0,
  );
  if (nextStock !== Number(previousStock)) {
    db.prepare(`INSERT INTO inventory_stock_history (product_id, action, quantity, previous_stock, new_stock) VALUES (?, ?, ?, ?, ?)`)
      .run(id, "Stock adjusted", nextStock - Number(previousStock), previousStock, nextStock);
  }
}

export function deleteInventoryProduct(db, id) {
  if (!id) {
    throw new Error("Product id is required.");
  }

  const product = db.prepare("SELECT 1 FROM products WHERE id = ?").get(id);
  if (!product) {
    throw new Error("Product not found.");
  }

  const run = db.transaction(() => {
    const variants = db.prepare("SELECT id FROM variants WHERE product_id = ?").all(id);
    const bases = db.prepare("SELECT id FROM bases WHERE product_id = ?").all(id);

    for (const variant of variants) {
      db.prepare("DELETE FROM base_stock WHERE variant_id = ?").run(variant.id);
    }
    for (const base of bases) {
      db.prepare("DELETE FROM base_stock WHERE base_id = ?").run(base.id);
    }

    db.prepare("DELETE FROM variants WHERE product_id = ?").run(id);
    db.prepare("DELETE FROM bases WHERE product_id = ?").run(id);
    db.prepare("DELETE FROM products WHERE id = ?").run(id);
  });

  run();
}

function normalizeBatchProductIds(productIds) {
  if (!Array.isArray(productIds) || productIds.length === 0) {
    throw new Error("Select at least one product.");
  }

  const ids = [...new Set(productIds)];
  if (ids.some((id) => typeof id !== "string" || id.trim() === "")) {
    throw new Error("Selected product ids are invalid.");
  }
  return ids;
}

function getBatchProducts(db, productIds) {
  const products = productIds.map((id) =>
    db.prepare("SELECT id, name FROM products WHERE id = ?").get(id),
  );
  const missing = productIds.filter(
    (id, index) => !products[index] || products[index].id !== id,
  );
  if (missing.length > 0) throw new Error("One or more selected products no longer exist.");
  return products;
}

export function findProductsReferencedByBills(db, productIds) {
  const ids = normalizeBatchProductIds(productIds);
  const products = getBatchProducts(db, ids);
  const findReference = db.prepare(`
    SELECT 1
    FROM bill_items
    WHERE TRIM(product_name) = TRIM(?) COLLATE NOCASE
    LIMIT 1
  `);
  return products
    .filter((product) => findReference.get(product.name))
    .map((product) => ({ id: product.id, name: product.name }));
}

export function deleteInventoryProducts(db, productIds) {
  const ids = normalizeBatchProductIds(productIds);
  const products = getBatchProducts(db, ids);
  const references = findProductsReferencedByBills(db, ids);
  if (references.length > 0) {
    throw new Error(
      `Cannot delete products referenced by existing bills: ${references.map((product) => product.name).join(", ")}.`,
    );
  }

  db.transaction(() => {
    for (const product of products) {
      const variants = db
        .prepare("SELECT id FROM variants WHERE product_id = ?")
        .all(product.id);
      const bases = db
        .prepare("SELECT id FROM bases WHERE product_id = ?")
        .all(product.id);
      for (const variant of variants) {
        db.prepare("DELETE FROM base_stock WHERE variant_id = ?").run(variant.id);
      }
      for (const base of bases) {
        db.prepare("DELETE FROM base_stock WHERE base_id = ?").run(base.id);
      }
      db.prepare("DELETE FROM variants WHERE product_id = ?").run(product.id);
      db.prepare("DELETE FROM bases WHERE product_id = ?").run(product.id);
      db.prepare("DELETE FROM products WHERE id = ?").run(product.id);
    }
  })();

  return { count: products.length };
}

export function deleteInventoryRows(db, targets) {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("Select at least one inventory item.");
  }

  const uniqueTargets = [];
  const seen = new Set();
  for (const target of targets) {
    if (!target || !["product", "base", "size"].includes(target.type)) {
      throw new Error("Selected inventory targets are invalid.");
    }
    const key = `${target.type}:${target.id}:${target.baseId ?? ""}:${target.variantId ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueTargets.push(target);
    }
  }

  const productIds = uniqueTargets
    .filter((target) => target.type === "product")
    .map((target) => target.id);
  if (productIds.length > 0 && findProductsReferencedByBills(db, productIds).length > 0) {
    throw new Error("Cannot delete products referenced by existing bills.");
  }

  db.transaction(() => {
    for (const target of uniqueTargets) {
      if (target.type === "product") {
        const variants = db.prepare("SELECT id FROM variants WHERE product_id = ?").all(target.id);
        const bases = db.prepare("SELECT id FROM bases WHERE product_id = ?").all(target.id);
        for (const variant of variants) {
          db.prepare("DELETE FROM base_stock WHERE variant_id = ?").run(variant.id);
        }
        for (const base of bases) {
          db.prepare("DELETE FROM base_stock WHERE base_id = ?").run(base.id);
        }
        db.prepare("DELETE FROM variants WHERE product_id = ?").run(target.id);
        db.prepare("DELETE FROM bases WHERE product_id = ?").run(target.id);
        db.prepare("DELETE FROM products WHERE id = ?").run(target.id);
      } else if (target.type === "base") {
        db.prepare("DELETE FROM base_stock WHERE base_id = ?").run(target.id);
        db.prepare("DELETE FROM bases WHERE id = ?").run(target.id);
      } else if (target.baseId) {
        db.prepare("DELETE FROM base_stock WHERE base_id = ? AND variant_id = ?").run(
          target.baseId,
          target.variantId,
        );
      } else {
        db.prepare("DELETE FROM base_stock WHERE variant_id = ?").run(target.variantId);
        db.prepare("DELETE FROM variants WHERE id = ?").run(target.variantId);
      }
    }
  })();
}

function validateOptionalBatchNumber(value, label) {
  if (value === undefined || value === null || value === "") return null;
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return number;
}

export function updateInventoryProducts(db, productIds, changes) {
  const ids = normalizeBatchProductIds(productIds);
  const sellingPrice = validateOptionalBatchNumber(
    changes?.sellingPrice,
    "Selling price",
  );
  const baseStock = validateOptionalBatchNumber(
    changes?.baseStock,
    "Base stock quantity",
  );
  if (sellingPrice === null && baseStock === null) {
    throw new Error("Enter a selling price or base stock quantity to update.");
  }

  const products = getBatchProducts(db, ids);
  db.transaction(() => {
    for (const product of products) {
      if (sellingPrice !== null) {
        db.prepare("UPDATE variants SET sales = ? WHERE product_id = ?").run(
          sellingPrice,
          product.id,
        );
      }
      if (baseStock !== null) {
        db.prepare(`
          UPDATE base_stock
          SET stock = ?
          WHERE base_id IN (SELECT id FROM bases WHERE product_id = ?)
        `).run(baseStock, product.id);
      }
    }
  })();

  return { count: products.length };
}

function validateInlineValue(value, label) {
  const number = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${label} must be a non-negative number.`);
  }
  return number;
}

export function updateVariantPrice(db, productId, baseId, sizeId, field, value) {
  if (!productId || !baseId || !sizeId) {
    throw new Error("Product, base, and size are required.");
  }
  if (!["landing", "mp", "sales"].includes(field)) {
    throw new Error("Unsupported variant price field.");
  }
  const number = validateInlineValue(value, "Price");
  const variant = db.prepare(`
    SELECT v.id
    FROM variants v
    JOIN bases b ON b.product_id = v.product_id
    WHERE v.id = ? AND v.product_id = ? AND b.id = ?
  `).get(sizeId, productId, baseId);
  if (!variant) throw new Error("The selected product row was not found.");

  const result = db
    .prepare(`UPDATE variants SET ${field} = ? WHERE id = ? AND product_id = ?`)
    .run(number, sizeId, productId);
  if (result.changes !== 1) throw new Error("The selected price could not be updated.");
  return number;
}

export function updateBaseStock(db, productId, baseId, sizeId, value) {
  if (!productId || !baseId || !sizeId) {
    throw new Error("Product, base, and size are required.");
  }
  const number = validateInlineValue(value, "Stock");
  const result = db.prepare(`
    UPDATE base_stock
    SET stock = ?
    WHERE base_id = ? AND variant_id = ?
      AND EXISTS (
        SELECT 1 FROM bases
        WHERE bases.id = base_stock.base_id AND bases.product_id = ?
      )
      AND EXISTS (
        SELECT 1 FROM variants
        WHERE variants.id = base_stock.variant_id AND variants.product_id = ?
      )
  `).run(number, baseId, sizeId, productId, productId);
  if (result.changes !== 1) throw new Error("The selected stock could not be updated.");
  return number;
}

export function addStockToProduct(db, productId, quantity) {
  const amount = validateInlineValue(quantity, "Stock quantity");
  if (amount <= 0) throw new Error("Stock quantity must be greater than zero.");
  const stockRow = db.prepare(`
    SELECT bs.base_id, bs.variant_id
    FROM base_stock bs
    JOIN bases b ON b.id = bs.base_id
    WHERE b.product_id = ?
    ORDER BY bs.base_id, bs.variant_id
    LIMIT 1
  `).get(productId);
  if (!stockRow) throw new Error("Product has no stock record.");
  const currentStock = db.prepare("SELECT COALESCE(SUM(stock), 0) AS total FROM base_stock WHERE base_id IN (SELECT id FROM bases WHERE product_id = ?)").get(productId).total;
  db.prepare("UPDATE base_stock SET stock = stock + ? WHERE base_id = ? AND variant_id = ?")
    .run(amount, stockRow.base_id, stockRow.variant_id);
  db.prepare(`INSERT INTO inventory_stock_history (product_id, action, quantity, previous_stock, new_stock) VALUES (?, ?, ?, ?, ?)`)
    .run(productId, "Stock added", amount, currentStock, Number(currentStock) + amount);
  return amount;
}

export function getInventoryStockHistory(db, productId) {
  return db.prepare(`SELECT id, action, quantity, previous_stock, new_stock, created_at FROM inventory_stock_history WHERE product_id = ? ORDER BY created_at DESC, id DESC`).all(productId);
}

export function getInventoryActivityHistory(db, action) {
  if (!["Product created", "Stock added"].includes(action)) {
    throw new Error("Unsupported inventory history action.");
  }
  return db.prepare(`
    SELECT history.id, history.action, history.quantity, history.previous_stock,
      history.new_stock, history.created_at, products.name AS product_name
    FROM inventory_stock_history history
    JOIN products ON products.id = history.product_id
    WHERE history.action = ?
    ORDER BY history.created_at DESC, history.id DESC
  `).all(action);
}

export function adjustStock(db, productName, baseName, bucketSize, deltaQty, productSkuCode = "") {
  const pName = productName ? String(productName).trim() : "";
  const bName = baseName ? String(baseName).trim() : "";
  const bSize = parseFloat(bucketSize) || 0;

  const product = productSkuCode
    ? db.prepare("SELECT * FROM products WHERE sku_code = ?").get(productSkuCode)
    : db.prepare("SELECT * FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE").get(pName);
  if (!product) return;

  const variant = db
    .prepare("SELECT * FROM variants WHERE product_id = ? AND ABS(bucket_size - ?) < 0.001")
    .get(product.id, bSize);
  if (!variant) return;

  const base = db
    .prepare("SELECT * FROM bases WHERE product_id = ? AND TRIM(name) = TRIM(?) COLLATE NOCASE")
    .get(product.id, bName);
  if (!base) return;

  db.prepare("UPDATE base_stock SET stock = stock + ? WHERE base_id = ? AND variant_id = ?")
    .run(deltaQty, base.id, variant.id);
}

export function assertStockAvailable(db, items) {
  const requestedByStock = new Map();
  for (const item of items) {
    const product = item.skuCode
      ? db.prepare("SELECT * FROM products WHERE sku_code = ?").get(item.skuCode)
      : db.prepare("SELECT * FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE").get(item.productName);
    if (!product) continue;

    const variant = db
      .prepare("SELECT * FROM variants WHERE product_id = ? AND ABS(bucket_size - ?) < 0.001")
      .get(product.id, Number(item.bucketSize));
    if (!variant) continue;

    const base = db
      .prepare("SELECT * FROM bases WHERE product_id = ? AND TRIM(name) = TRIM(?) COLLATE NOCASE")
      .get(product.id, item.base);
    if (!base) continue;

    const stockRow = db
      .prepare("SELECT stock FROM base_stock WHERE base_id = ? AND variant_id = ?")
      .get(base.id, variant.id);
    if (!stockRow) continue;

    const key = `${base.id}:${variant.id}`;
    const request = requestedByStock.get(key) || {
      productName: product.name,
      baseName: base.name,
      bucketSize: variant.bucket_size,
      quantity: 0,
      baseId: base.id,
      variantId: variant.id,
    };
    request.quantity += Number(item.quantity);
    requestedByStock.set(key, request);
  }

  for (const request of requestedByStock.values()) {
    const { stock } = db
      .prepare("SELECT stock FROM base_stock WHERE base_id = ? AND variant_id = ?")
      .get(request.baseId, request.variantId);
    if (Number(stock) < request.quantity) {
      throw new Error(
        `Insufficient stock for "${request.productName}" (${request.baseName}, ${request.bucketSize}). Available: ${stock}; requested: ${request.quantity}.`,
      );
    }
  }
}

function getLandingPrice(db, productName, bucketSize, productSkuCode = "") {
  const product = productSkuCode
    ? db.prepare("SELECT * FROM products WHERE sku_code = ?").get(productSkuCode)
    : db.prepare("SELECT * FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE").get(productName);
  if (!product) return 0;

  const variant = db
    .prepare("SELECT * FROM variants WHERE product_id = ? AND bucket_size = ?")
    .get(product.id, bucketSize);
  return variant ? variant.landing : 0;
}

function insertBillActivity(db, billId, activity) {
  db.prepare(
    "INSERT INTO bill_activity (bill_id, type, date, amount, payment_method, note) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    billId,
    activity.type,
    activity.date,
    activity.amount,
    activity.paymentMethod,
    activity.note,
  );
}

export function addBill(db, customerId, bill) {
  const normalizedBill = validateBillPayload(customerId, bill);
  const customer = db
    .prepare("SELECT id FROM customers WHERE id = ?")
    .get(normalizedBill.customerId);
  if (!customer) {
    throw new Error("Customer not found.");
  }

  for (const item of normalizedBill.products) {
    const productBySku = item.skuCode
      ? db.prepare("SELECT is_active FROM products WHERE sku_code = ?").get(item.skuCode)
      : null;
    const product = productBySku
      ?? db.prepare("SELECT is_active FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE").get(item.productName);
    if (product && Number(product.is_active) === 0) {
      throw new Error(`Product "${item.productName}" is deactivated and cannot be added to a bill.`);
    }
  }

  const run = db.transaction(() => {
    assertStockAvailable(db, normalizedBill.products);
    const result = db
      .prepare(`
      INSERT INTO bills (
        customer_id, date, payment_method, total_purchased, amount_paid, amount_due,
        status, bill_type, pan_number, bill_number, invoice_data
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(
        normalizedBill.customerId,
        normalizedBill.date,
        normalizedBill.paymentMethod,
        normalizedBill.totalPurchased,
        normalizedBill.amountPaid,
        normalizedBill.amountDue,
        normalizedBill.status,
        normalizedBill.billType,
        normalizedBill.panNumber,
        normalizedBill.billNumber,
        normalizedBill.invoiceData ? JSON.stringify(normalizedBill.invoiceData) : null,
      );
    const billId = result.lastInsertRowid;

    insertBillActivity(db, billId, {
      type: "sale",
      date: normalizedBill.date,
      amount: normalizedBill.totalPurchased,
      paymentMethod: normalizedBill.paymentMethod,
      note: "Initial bill entry",
    });

    for (const item of normalizedBill.products) {
      const costPrice = getLandingPrice(db, item.productName, item.bucketSize, item.skuCode);
      db.prepare(`
        INSERT INTO bill_items (bill_id, product_name, product_sku_code, base, bucket_size, quantity, price_at_sale, cost_price)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        billId,
        item.productName,
        item.skuCode,
        item.base,
        item.bucketSize,
        item.quantity,
        item.priceAtSale,
        costPrice,
      );
      adjustStock(db, item.productName, item.base, item.bucketSize, -item.quantity, item.skuCode);
    }

    if (normalizedBill.amountPaid > 0) {
      insertBillActivity(db, billId, {
        type: "payment",
        date: normalizedBill.date,
        amount: normalizedBill.amountPaid,
        paymentMethod: normalizedBill.paymentMethod,
        note: "Payment recorded on bill creation",
      });
    }

    return billId;
  });

  return run();
}

function applyImportItemToStock(db, item) {
  const productName = item.productName ? String(item.productName).trim() : "";
  const baseName = item.base ? String(item.base).trim() : "";
  const bucketSize = parseFloat(item.bucketSize) || 0;
  const quantity = parseFloat(item.quantity) || 0;
  const costPrice = parseFloat(item.costPrice) || 0;

  let product = db
    .prepare("SELECT * FROM products WHERE TRIM(name) = TRIM(?) COLLATE NOCASE")
    .get(productName);
  let productId;
  if (!product) {
    productId = randomUUID();
    db.prepare("INSERT INTO products (id, name, images, sku_code) VALUES (?, ?, ?, ?)").run(
      productId,
      productName,
      "",
      nextProductSku(db),
    );
  } else {
    productId = product.id;
  }

  const variant = db
    .prepare("SELECT * FROM variants WHERE product_id = ? AND ABS(bucket_size - ?) < 0.001")
    .get(productId, bucketSize);
  let variantId;
  if (!variant) {
    variantId = db
      .prepare("INSERT INTO variants (product_id, bucket_size, landing, sales, mp) VALUES (?, ?, ?, ?, ?)")
      .run(productId, bucketSize, costPrice, 0, 0).lastInsertRowid;
  } else {
    variantId = variant.id;
    db.prepare("UPDATE variants SET landing = ? WHERE id = ?").run(costPrice, variantId);
  }

  const base = db
    .prepare("SELECT * FROM bases WHERE product_id = ? AND TRIM(name) = TRIM(?) COLLATE NOCASE")
    .get(productId, baseName);
  const baseId = base?.id ?? db
    .prepare("INSERT INTO bases (product_id, name) VALUES (?, ?)")
    .run(productId, baseName).lastInsertRowid;

  const existingStock = db
    .prepare("SELECT * FROM base_stock WHERE base_id = ? AND variant_id = ?")
    .get(baseId, variantId);
  if (existingStock) {
    db.prepare("UPDATE base_stock SET stock = stock + ? WHERE base_id = ? AND variant_id = ?")
      .run(quantity, baseId, variantId);
  } else {
    db.prepare("INSERT INTO base_stock (base_id, variant_id, stock) VALUES (?, ?, ?)")
      .run(baseId, variantId, quantity);
  }
}

function reverseImportItemFromStock(db, item) {
  adjustStock(db, item.product_name, item.base, item.bucket_size, -item.quantity);
}

function serializeInvoiceData(invoiceData) {
  if (invoiceData == null) return null;
  if (typeof invoiceData !== "object" || Array.isArray(invoiceData)) {
    throw new Error("Invoice data must be an object.");
  }
  return JSON.stringify(invoiceData);
}

function storedInvoiceNumbers(db, excludeExpenseId) {
  const expenseNumbers = db.prepare(`
    SELECT id, invoice_data FROM expenses
    WHERE type = 'Import' AND invoice_data IS NOT NULL
  `).all()
    .filter((row) => row.id !== Number(excludeExpenseId))
    .map((row) => {
      try {
        return JSON.parse(row.invoice_data)?.invoiceNumber;
      } catch (error) {
        throw new Error(`Invoice details for import ${row.id} are corrupted.`, { cause: error });
      }
    })
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  const billNumbers = db.prepare(`
    SELECT id, invoice_data FROM bills
    WHERE invoice_data IS NOT NULL
  `).all()
    .filter((row) => row.id !== Number(excludeExpenseId))
    .map((row) => {
      try {
        return JSON.parse(row.invoice_data)?.invoiceNumber;
      } catch (error) {
        throw new Error(`Invoice details for bill ${row.id} are corrupted.`, { cause: error });
      }
    })
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim());
  return [...expenseNumbers, ...billNumbers];
}

export function isInvoiceNumberAvailable(db, invoiceNumber, excludeExpenseId) {
  const normalizedNumber = String(invoiceNumber ?? "").trim().toLocaleLowerCase();
  if (!normalizedNumber) return false;
  return !storedInvoiceNumbers(db, excludeExpenseId)
    .some((value) => value.toLocaleLowerCase() === normalizedNumber);
}

export function getNextInvoiceNumber(db, previousNumber = "") {
  const preferred = String(previousNumber ?? "").trim();
  const match = /^(.*?)(\d+)$/.exec(preferred);
  const prefix = match ? match[1] : "INV-";
  const width = match?.[2]?.length ?? 5;
  const previousSequence = match ? Number(match[2]) : 0;
  const matchingSequences = storedInvoiceNumbers(db)
    .map((value) => {
      const numberMatch = /^(.*?)(\d+)$/.exec(value);
      return numberMatch && numberMatch[1].toLocaleLowerCase() === prefix.toLocaleLowerCase()
        ? Number(numberMatch[2])
        : 0;
    });

  let nextSequence = Math.max(previousSequence, ...matchingSequences) + 1;
  let candidate = `${prefix}${String(nextSequence).padStart(width, "0")}`;
  while (!isInvoiceNumberAvailable(db, candidate)) {
    nextSequence += 1;
    candidate = `${prefix}${String(nextSequence).padStart(width, "0")}`;
  }
  return candidate;
}

export function recordImportExpense(db, expenseMeta, items) {
  const validatedItems = validateImportItems(items);
  const totalCost = validatedItems.reduce((sum, item) => sum + item.costPrice * item.quantity, 0);
  const validatedExpenseMeta = validateExpensePayload({
    ...expenseMeta,
    amountOfExpense: totalCost,
    typeOfExpense: "Import",
  });

  const run = db.transaction(() => {
    const invoiceNumber = expenseMeta.invoiceData?.invoiceNumber;
    if (invoiceNumber && !isInvoiceNumberAvailable(db, invoiceNumber)) {
      throw new Error("This invoice number is already in use. Choose another number.");
    }

    for (const item of validatedItems) {
      applyImportItemToStock(db, item);
    }

    const expenseId = db
      .prepare("INSERT INTO expenses (date, label, amount, type, invoice_data) VALUES (?, ?, ?, ?, ?)")
      .run(
        validatedExpenseMeta.date,
        validatedExpenseMeta.nameOfExpense,
        totalCost,
        "Import",
        serializeInvoiceData(expenseMeta.invoiceData),
      )
      .lastInsertRowid;

    for (const item of validatedItems) {
      db.prepare(`
        INSERT INTO expense_items (expense_id, product_name, base, bucket_size, quantity, cost_price)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        expenseId,
        item.productName,
        item.base,
        item.bucketSize,
        item.quantity,
        item.costPrice,
      );
    }

    return expenseId;
  });

  return { id: run(), totalCost };
}

export function editImportExpense(db, expenseId, expenseMeta, newItems) {
  const expenseExists = db.prepare("SELECT id FROM expenses WHERE id = ?").get(expenseId);
  if (!expenseExists) {
    throw new Error("Expense not found.");
  }

  const validatedItems = validateImportItems(newItems);
  const totalCost = validatedItems.reduce((sum, item) => sum + item.costPrice * item.quantity, 0);
  const validatedExpenseMeta = validateExpensePayload({
    ...expenseMeta,
    amountOfExpense: totalCost,
    typeOfExpense: "Import",
  });
  const invoiceData = serializeInvoiceData(expenseMeta.invoiceData);
  const invoiceNumber = expenseMeta.invoiceData?.invoiceNumber;
  const oldItems = db
    .prepare("SELECT * FROM expense_items WHERE expense_id = ?")
    .all(expenseId);

  const run = db.transaction(() => {
    if (invoiceNumber && !isInvoiceNumberAvailable(db, invoiceNumber, expenseId)) {
      throw new Error("This invoice number is already in use. Choose another number.");
    }

    for (const item of oldItems) {
      reverseImportItemFromStock(db, item);
    }
    db.prepare("DELETE FROM expense_items WHERE expense_id = ?").run(expenseId);

    for (const item of validatedItems) {
      applyImportItemToStock(db, item);
      db.prepare(`
        INSERT INTO expense_items (expense_id, product_name, base, bucket_size, quantity, cost_price)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        expenseId,
        item.productName,
        item.base,
        item.bucketSize,
        item.quantity,
        item.costPrice,
      );
    }

    db.prepare("UPDATE expenses SET date = ?, label = ?, amount = ?, invoice_data = ? WHERE id = ?")
      .run(
        validatedExpenseMeta.date,
        validatedExpenseMeta.nameOfExpense,
        totalCost,
        invoiceData,
        expenseId,
      );
  });

  run();
  return totalCost;
}
