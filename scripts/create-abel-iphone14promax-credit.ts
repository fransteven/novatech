/**
 * scripts/create-abel-iphone14promax-credit.ts
 *
 * Crédito de Abel (cliente 0ccfa495, FIC-000011): iPhone 14 Pro Max usado, IMEI 355086755996972,
 * 6 cuotas fijas de $370.000 al 5% mensual, sin cuota inicial.
 *
 * Valor de venta despejado de la cuota francesa: P = C · (1 − (1+i)^−n) / i
 *   370.000 · (1 − 1,05^−6) / 0,05 = 1.878.006,06
 * Se usa 1.878.007 porque, con el redondeo de interés por cuota de
 * generateSchedule, es el único valor entero que deja las 6 cuotas en 370.000
 * exactos (1.878.006 dejaría la última en 369.999).
 *
 * El cliente no entregó cédula: se creó con documento ficticio FIC-000011
 * (ver AGENTS.md) para reemplazarlo luego por el real.
 *
 * APLICADO 2026-12-03 (crédito 7b17b83b, cliente FIC-000011) vía SQL en una
 * transacción equivalente a createLayaway, con el cronograma de
 * generateSchedule, porque el entorno no alcanzaba el host de Neon. Re-ejecutar
 * es seguro: la guarda de estado de la unidad aborta sin escribir.
 *
 * Run: npx tsx scripts/create-abel-iphone14promax-credit.ts
 */

import "dotenv/config";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../src/db";
import { customers, layawayDetails, layaways, layawaySchedule, productItems } from "../src/db/schema";
import { createLayaway } from "../src/services/layaway-service";
import { createLayawaySchema } from "../src/lib/validators/layaway-validator";
import { addMonthsUTC } from "../src/lib/credit/amortization";

const SERIAL = "355086755996972";
const CUSTOMER_ID = "0ccfa495-5330-48fb-95e7-aeb66b250382"; // Abel (FIC-000011)

const SALE_PRICE = 1_878_007;
const MONTHLY_RATE = 0.05;
const TERM_MONTHS = 6;
const INSTALLMENT = 370_000;

async function findCustomer() {
  const [customer] = await db.select().from(customers).where(eq(customers.id, CUSTOMER_ID)).limit(1);
  if (!customer) throw new Error(`Cliente ${CUSTOMER_ID} no encontrado`);
  return customer;
}

async function main() {
  // --- Guardas de la unidad (antes de escribir nada) ---
  const [item] = await db.select().from(productItems).where(eq(productItems.serialNumber, SERIAL)).limit(1);
  if (!item) throw new Error(`IMEI ${SERIAL} no encontrado`);
  if (item.status !== "available") throw new Error(`La unidad está en estado ${item.status}; abortando`);

  const openDeal = await db
    .select({ id: layaways.id })
    .from(layawayDetails)
    .innerJoin(layaways, eq(layaways.id, layawayDetails.layawayId))
    .where(and(eq(layawayDetails.productItemId, item.id), inArray(layaways.status, ["active", "completed"])));
  if (openDeal.length > 0) throw new Error(`La unidad ya está en el crédito ${openDeal[0].id}; abortando`);

  const customer = await findCustomer();

  const input = createLayawaySchema.parse({
    customerId: customer.id,
    type: "credito",
    items: [
      {
        productItemId: item.id,
        productId: item.productId,
        price: SALE_PRICE,
        quantity: 1,
        isSerialized: true,
      },
    ],
    totalAmount: SALE_PRICE,
    initialDeposit: 0,
    termMonths: TERM_MONTHS,
    interestRate: MONTHLY_RATE,
    expiresAt: addMonthsUTC(new Date(), TERM_MONTHS),
  });

  const layaway = await createLayaway(input);

  const schedule = await db
    .select()
    .from(layawaySchedule)
    .where(eq(layawaySchedule.layawayId, layaway.id))
    .orderBy(layawaySchedule.number);
  console.table(
    schedule.map((s) => ({
      n: s.number,
      vence: s.dueDate.toISOString().slice(0, 10),
      capital: s.principal,
      interes: s.interest,
      cuota: s.totalAmount,
      saldo: s.remainingBalance,
    }))
  );

  const wrong = schedule.filter((s) => Number(s.totalAmount) !== INSTALLMENT);
  if (schedule.length !== TERM_MONTHS || wrong.length > 0) {
    console.warn("⚠️ Cronograma distinto al esperado:", wrong.map((s) => `#${s.number}=${s.totalAmount}`));
  }

  console.log(`✅ Crédito ${layaway.id} creado: ${SALE_PRICE} al 5% · ${TERM_MONTHS} cuotas de ${INSTALLMENT}`);
  process.exit(0);
}

main().catch((err) => {
  console.error("❌ Error:", err);
  process.exit(1);
});
