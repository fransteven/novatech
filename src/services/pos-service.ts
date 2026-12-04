import { db } from "@/db";
import {
  products,
  productItems,
  inventoryMovements,
  sales,
  saleDetails,
  cashMovements,
} from "@/db/schema";
import { eq, sql, and } from "drizzle-orm";
import type {
  ProductSearchResult,
  ProcessSaleInput,
} from "@/lib/validators/pos-validator";
import {
  calculateProductWAC,
  resolveItemCost,
} from "@/services/inventory-service";
import { formatCurrency } from "@/lib/formatters";
import { findProductByBarcode } from "@/services/product-barcode-service";
import type { ItemCondition } from "@/lib/validators/inventory-validator";
import {
  runInTx,
  resolveOccurredAt,
  type ServiceContext,
} from "./service-context";

/**
 * Search for a product by barcode (SKU or serial number)
 * Returns product details including available quantity and average unit cost
 */
/**
 * Search for a product by barcode (SKU or serial number) or Name
 */
export const searchProduct = async (
  query: string,
): Promise<ProductSearchResult | null> => {
  // Limpiamos el query de posibles saltos de línea o espacios del escáner
  const cleanQuery = query.trim();

  // 1. INTENTO SERIALIZADO (Precisión Absoluta)
  // Buscamos si el input corresponde al QR (ID) o al IMEI escrito a mano.
  const itemResult = await db
    .select({
      productItem: productItems,
      product: products,
    })
    .from(productItems)
    .innerJoin(products, eq(productItems.productId, products.id))
    .where(
      // Se castea productItems.id a texto para poder compararlo con el string del escáner
      sql`${productItems.id}::text = ${cleanQuery} OR ${productItems.serialNumber} = ${cleanQuery}`,
    )
    .limit(1);

  if (itemResult.length > 0) {
    const { productItem, product } = itemResult[0];

    // Buscamos el costo real de este item específico en sus movimientos de entrada
    const costMovement = await db
      .select({
        unitCost: inventoryMovements.unitCost,
      })
      .from(inventoryMovements)
      .where(
        and(
          eq(inventoryMovements.productItemId, productItem.id),
          eq(inventoryMovements.type, "IN"),
        ),
      )
      .limit(1);

    const itemCost = Number(costMovement[0]?.unitCost || productItem.unitCost || 0);

    return {
      productId: product.id,
      productItemId: productItem.id,
      name: product.name,
      suggestedPrice: product.price,
      availableQty: productItem.status === "available" ? 1 : 0,
      avgUnitCost: itemCost,
      isSerialized: true,
      condition: productItem.condition as ItemCondition,
      itemWarrantyMonths: productItem.warrantyMonths,
      sku: product.sku, // El SKU de la tabla padre
    };
  }

  // 2. CÓDIGO DE BARRAS ALTERNATIVO (serial de caja / UPC)
  // Los no serializados no tienen product_items: el escáner lee el serial o el
  // UPC de la caja, que se asocia al producto en product_barcodes.
  const barcodeProduct = await findProductByBarcode(cleanQuery);
  if (barcodeProduct) {
    return await buildProductResult(barcodeProduct);
  }

  // 3. INTENTO NO SERIALIZADO / BÚSQUEDA GENERAL (Precisión Alta -> Precisión Baja)
  // Buscamos coincidencia exacta de Código de Barras (SKU) o búsqueda manual por Nombre
  const productResult = await db
    .select()
    .from(products)
    .where(
      sql`${products.sku} = ${cleanQuery} OR ${products.name} ILIKE ${`%${cleanQuery}%`}`,
    )
    .limit(1);

  if (productResult.length === 0) {
    return null; // El producto no existe
  }

  return await buildProductResult(productResult[0]);
};

/**
 * Resultado de búsqueda a nivel de producto (sin unidad específica): stock
 * disponible y costo de referencia según sea serializado o no.
 */
const buildProductResult = async (
  product: typeof products.$inferSelect,
): Promise<ProductSearchResult> => {
  let availableQty = 0;
  let avgUnitCost = 0;

  if (product.isSerialized) {
    // Si buscó "iPhone" por nombre, contamos el stock global de la familia
    const availableItems = await db
      .select({ count: sql<string>`COUNT(*)` })
      .from(productItems)
      .where(
        and(
          eq(productItems.productId, product.id),
          eq(productItems.status, "available"),
        ),
      );
    availableQty = Number(availableItems[0]?.count || 0);

    // Calculamos un costo promedio aproximado de los items disponibles
    const avgCostQuery = await db
      .select({ avgCost: sql<string>`AVG(${productItems.unitCost})` })
      .from(productItems)
      .where(
        and(
          eq(productItems.productId, product.id),
          eq(productItems.status, "available"),
        ),
      );
    avgUnitCost = Number(avgCostQuery[0]?.avgCost || 0);
  } else {
    // Cálculo de stock FIFO para No Serializados
    const movements = await db
      .select({
        total: sql<string>`SUM(CASE WHEN ${inventoryMovements.type} = 'IN' THEN ${inventoryMovements.quantity} ELSE -${inventoryMovements.quantity} END)`,
      })
      .from(inventoryMovements)
      .where(eq(inventoryMovements.productId, product.id));

    availableQty = Number(movements[0]?.total || 0);

    avgUnitCost = await calculateProductWAC(product.id, db);
  }

  return {
    productId: product.id,
    productItemId: null,
    name: product.name,
    suggestedPrice: product.price,
    availableQty,
    avgUnitCost,
    isSerialized: product.isSerialized,
    sku: product.sku,
  };
};

/**
 * Entrada del servicio: el payload validado del cliente MÁS el vendedor, que
 * el server action resuelve desde la sesión y nunca acepta del cliente.
 */
export type ProcessSaleServiceInput = ProcessSaleInput & {
  userId: string | null;
};

/**
 * Process a sale transaction
 */
export const processSale = async (
  {
    items,
    totalAmount,
    userId,
    customerId,
    payments,
  }: ProcessSaleServiceInput,
  ctx?: ServiceContext,
) => {
  const occurredAt = resolveOccurredAt(undefined, ctx);
  const actorUserId = userId ?? ctx?.actor?.userId ?? null;
  const idempotencyKey = ctx?.idempotencyKey;

  return await runInTx(ctx, async (tx) => {
    if (idempotencyKey) {
      const [existing] = await tx
        .select({ id: sales.id })
        .from(sales)
        .where(eq(sales.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existing) {
        return { success: true, saleId: existing.id, duplicate: true };
      }
    }

    // 1. Create the sale record
    // userId = vendedor (sesión). customerId = cliente del directorio CRM.
    // Confundirlos rompe la garantía por cliente y viola el FK de cash_movements.
    const [sale] = await tx
      .insert(sales)
      .values({
        userId: actorUserId,
        customerId: customerId ?? null,
        totalAmount: totalAmount.toString(),
        status: "completed",
        idempotencyKey: idempotencyKey ?? null,
        createdAt: occurredAt,
      })
      .returning({ id: sales.id });

    if (!sale) {
      throw new Error("Failed to create sale record");
    }

    // 2. Process each sale item
    for (const item of items) {
      if (item.isSerialized && !item.productItemId) {
        throw new Error(
          `Cannot sell serialized product "${item.productId}" without serial number (productItemId)`,
        );
      }

      // Una unidad serializada es una unidad física: con cantidad > 1 el
      // movimiento de inventario sacaría stock que no existe.
      if (item.isSerialized && item.quantity !== 1) {
        throw new Error(
          `Un producto serializado sólo puede venderse de a una unidad (recibido: ${item.quantity}).`,
        );
      }

      let itemCost = 0;
      let avgUnitCost = 0;

      // STOCK VALIDATION
      if (item.isSerialized && item.productItemId) {
        // Validate serialized item exists and is available
        const [productItem] = await tx
          .select()
          .from(productItems)
          .where(eq(productItems.id, item.productItemId))
          .limit(1);

        if (!productItem) {
          throw new Error(
            `Product item with ID ${item.productItemId} not found`,
          );
        }

        if (productItem.status !== "available") {
          throw new Error(
            `Product item "${productItem.sku || productItem.serialNumber}" is not available (status: ${productItem.status})`,
          );
        }

        // MINIMUM PRICE VALIDATION for serialized items (price >= cost)
        itemCost = await resolveItemCost(item.productItemId, item.productId, tx);
        if (item.price < itemCost) {
          throw new Error(
            `El precio de venta no puede ser menor al costo del producto. Costo: ${formatCurrency(itemCost)}, Precio ingresado: ${formatCurrency(item.price)}`,
          );
        }
      } else {
        // Validate non-serialized item has sufficient stock
        const movements = await tx
          .select({
            total: sql<string>`SUM(CASE WHEN ${inventoryMovements.type} = 'IN' THEN ${inventoryMovements.quantity} ELSE -${inventoryMovements.quantity} END)`,
          })
          .from(inventoryMovements)
          .where(eq(inventoryMovements.productId, item.productId));

        const currentStock = Number(movements[0]?.total || 0);

        if (currentStock < item.quantity) {
          // Get product name for better error message
          const [product] = await tx
            .select({ name: products.name })
            .from(products)
            .where(eq(products.id, item.productId))
            .limit(1);

          throw new Error(
            `Insufficient stock for "${product?.name || item.productId}". Available: ${currentStock}, Requested: ${item.quantity}`,
          );
        }

        // MINIMUM PRICE VALIDATION for non-serialized items (price >= cost)
        // Calculate Weighted Average Cost (WAC) from inventory movements
        avgUnitCost = await resolveItemCost(null, item.productId, tx);
        if (item.price < avgUnitCost) {
          // Get product name for better error message
          const [product] = await tx
            .select({ name: products.name })
            .from(products)
            .where(eq(products.id, item.productId))
            .limit(1);

          throw new Error(
            `El precio de venta no puede ser menor al costo del producto "${product?.name || item.productId}". Costo promedio: ${formatCurrency(avgUnitCost)}, Precio ingresado: ${formatCurrency(item.price)}`,
          );
        }
      }

      // Insert sale detail
      // `price` y `unitCost` son unitarios; las unidades van en `quantity`, o el
      // reporte de ganancias sólo contaría una unidad por línea. Las líneas
      // serializadas son siempre 1 (una fila por unidad física).
      await tx.insert(saleDetails).values({
        saleId: sale.id,
        productId: item.productId,
        productItemId: item.productItemId || null,
        unitCost: item.isSerialized
          ? itemCost!.toString()
          : avgUnitCost!.toString(),
        price: item.price.toString(),
        quantity: item.isSerialized ? 1 : item.quantity,
      });

      // If product is serialized, update the product item status to 'sold'
      if (item.isSerialized && item.productItemId) {
        await tx
          .update(productItems)
          .set({ status: "sold" })
          .where(eq(productItems.id, item.productItemId));
      }

      // Create inventory OUT movement
      await tx.insert(inventoryMovements).values({
        productItemId: item.productItemId || null,
        productId: item.productId,
        type: "OUT",
        quantity: item.isSerialized ? 1 : item.quantity,
        unitCost: item.isSerialized
          ? itemCost!.toString()
          : avgUnitCost!.toString(), // Using actual cost instead of sale price
        reason: `Sale #${sale.id}`,
        createdAt: occurredAt,
      });
    }

    // Insert cash movements for each payment (if provided)
    if (payments && payments.length > 0) {
      for (const [idx, payment] of payments.entries()) {
        await tx.insert(cashMovements).values({
          direction: "in",
          sourceType: "sale_payment",
          sourceId: sale.id,
          accountId: payment.accountId,
          paymentMethod: payment.method,
          amount: payment.amount.toString(),
          occurredAt,
          referenceCode: payment.referenceCode ?? null,
          notes: payment.notes ?? null,
          createdBy: actorUserId,
          idempotencyKey: idempotencyKey ? `${idempotencyKey}:p${idx}` : null,
          status: "posted",
        });
      }
    }

    return { success: true, saleId: sale.id, duplicate: false };
  });
};
