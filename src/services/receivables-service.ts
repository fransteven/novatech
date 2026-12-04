import { db } from "@/db";
import {
  layaways,
  layawaySchedule,
  loans,
  loanSchedule,
  customers,
  cashMovements,
} from "@/db/schema";
import { eq, and, or, sql } from "drizzle-orm";
import { bogotaDateKey, bogotaDayDiff, UPCOMING_DAYS } from "@/lib/credit/daily-board";
import { roundCOP } from "@/lib/money";

export type ReceivableKind = "credito" | "apartado" | "prestamo";
export type ReceivableBucket = "mora" | "hoy" | "porVencer" | "fuera";

export interface ReceivableItem {
  sourceType: ReceivableKind;
  sourceId: string;
  customerId: string;
  customerName: string;
  customerDocument: string | null;
  customerPhone: string | null;
  scheduleNumber: number | null;
  originalAmount: number;
  paidAmount: number;
  remainingAmount: number;
  dueDate: Date;
  dueDateBogota: string;
  diasMora: number;
  daysToDue: number;
  bucket: Exclude<ReceivableBucket, "fuera">;
}

export interface ReceivablesBoard {
  dateKey: string;
  upcomingDays: number;
  vencenHoy: ReceivableItem[];
  enMora: ReceivableItem[];
  porVencer: ReceivableItem[];
  totals: {
    hoyCOP: number;
    moraCOP: number;
    porVencerCOP: number;
  };
}

/**
 * Clasifica una fecha de vencimiento respecto a `refDate` en calendario America/Bogota.
 */
export function classifyReceivableDate(
  dueDate: Date,
  refDate: Date,
  upcomingDays: number = UPCOMING_DAYS,
): { bucket: ReceivableBucket; daysToDue: number; diasMora: number } {
  const daysToDue = bogotaDayDiff(refDate, dueDate);
  if (daysToDue < 0) {
    return { bucket: "mora", daysToDue, diasMora: -daysToDue };
  }
  if (daysToDue === 0) {
    return { bucket: "hoy", daysToDue: 0, diasMora: 0 };
  }
  if (daysToDue <= upcomingDays) {
    return { bucket: "porVencer", daysToDue, diasMora: 0 };
  }
  return { bucket: "fuera", daysToDue, diasMora: 0 };
}

export function buildReceivablesBoardFromItems(
  items: ReceivableItem[],
  refDate: Date,
  upcomingDays: number = UPCOMING_DAYS,
): ReceivablesBoard {
  const vencenHoy = items
    .filter((i) => i.bucket === "hoy")
    .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());
  const enMora = items
    .filter((i) => i.bucket === "mora")
    .sort((a, b) => b.diasMora - a.diasMora);
  const porVencer = items
    .filter((i) => i.bucket === "porVencer")
    .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime());

  return {
    dateKey: bogotaDateKey(refDate),
    upcomingDays,
    vencenHoy,
    enMora,
    porVencer,
    totals: {
      hoyCOP: vencenHoy.reduce((s, r) => s + r.remainingAmount, 0),
      moraCOP: enMora.reduce((s, r) => s + r.remainingAmount, 0),
      porVencerCOP: porVencer.reduce((s, r) => s + r.remainingAmount, 0),
    },
  };
}

/**
 * Obtiene el tablero unificado de cuentas por cobrar (créditos, apartados y préstamos)
 * usando saldo restante real (descontando abonos parciales) y calendario America/Bogota.
 */
export async function getReceivablesBoard(
  refDate: Date = new Date(),
  upcomingDays: number = UPCOMING_DAYS,
): Promise<ReceivablesBoard> {
  const [creditRows, layawayRows, loanRows] = await Promise.all([
    // 1. Créditos (cuotas abiertas con paidAmount descontado)
    db
      .select({
        layawayId: layawaySchedule.layawayId,
        customerId: layaways.customerId,
        number: layawaySchedule.number,
        dueDate: layawaySchedule.dueDate,
        totalAmount: layawaySchedule.totalAmount,
        paidAmount: layawaySchedule.paidAmount,
        customerName: customers.name,
        customerDocument: customers.documentId,
        customerPhone: customers.phone,
      })
      .from(layawaySchedule)
      .innerJoin(layaways, eq(layawaySchedule.layawayId, layaways.id))
      .innerJoin(customers, eq(layaways.customerId, customers.id))
      .where(
        and(
          or(
            eq(layawaySchedule.status, "pendiente"),
            eq(layawaySchedule.status, "vencida"),
          ),
          eq(layaways.type, "credito"),
          eq(layaways.status, "active"),
        ),
      ),

    // 2. Apartados sin interés (saldo real = totalAmount - abonos recibidos)
    db
      .select({
        id: layaways.id,
        customerId: layaways.customerId,
        expiresAt: layaways.expiresAt,
        totalAmount: layaways.totalAmount,
        customerName: customers.name,
        customerDocument: customers.documentId,
        customerPhone: customers.phone,
        totalPaid: sql<number>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'in' THEN CAST(${cashMovements.amount} AS DECIMAL) ELSE 0 END), 0)`.mapWith(
          Number,
        ),
      })
      .from(layaways)
      .innerJoin(customers, eq(layaways.customerId, customers.id))
      .leftJoin(
        cashMovements,
        sql`${cashMovements.sourceId} = ${layaways.id} AND ${cashMovements.sourceType} = 'layaway_deposit' AND ${cashMovements.status} = 'posted'`,
      )
      .where(and(eq(layaways.type, "sin_interes"), eq(layaways.status, "active")))
      .groupBy(layaways.id, customers.name, customers.documentId, customers.phone),

    // 3. Préstamos de dinero (cuotas abiertas con paidAmount descontado)
    db
      .select({
        loanId: loanSchedule.loanId,
        customerId: loans.customerId,
        number: loanSchedule.number,
        dueDate: loanSchedule.dueDate,
        totalAmount: loanSchedule.totalAmount,
        paidAmount: loanSchedule.paidAmount,
        customerName: customers.name,
        customerDocument: customers.documentId,
        customerPhone: customers.phone,
      })
      .from(loanSchedule)
      .innerJoin(loans, eq(loanSchedule.loanId, loans.id))
      .innerJoin(customers, eq(loans.customerId, customers.id))
      .where(
        and(
          or(
            eq(loanSchedule.status, "pendiente"),
            eq(loanSchedule.status, "vencida"),
          ),
          eq(loans.status, "active"),
        ),
      ),
  ]);

  const items: ReceivableItem[] = [];

  for (const row of creditRows) {
    const dueDate = new Date(row.dueDate);
    const { bucket, daysToDue, diasMora } = classifyReceivableDate(
      dueDate,
      refDate,
      upcomingDays,
    );
    if (bucket === "fuera") continue;

    const originalAmount = roundCOP(Number(row.totalAmount)).toNumber();
    const paidAmount = roundCOP(Number(row.paidAmount ?? 0)).toNumber();
    const remainingAmount = Math.max(0, originalAmount - paidAmount);
    if (remainingAmount <= 0) continue;

    items.push({
      sourceType: "credito",
      sourceId: row.layawayId,
      customerId: row.customerId,
      customerName: row.customerName,
      customerDocument: row.customerDocument,
      customerPhone: row.customerPhone,
      scheduleNumber: row.number,
      originalAmount,
      paidAmount,
      remainingAmount,
      dueDate,
      dueDateBogota: bogotaDateKey(dueDate),
      diasMora,
      daysToDue,
      bucket,
    });
  }

  for (const row of layawayRows) {
    const dueDate = new Date(row.expiresAt);
    const { bucket, daysToDue, diasMora } = classifyReceivableDate(
      dueDate,
      refDate,
      upcomingDays,
    );
    if (bucket === "fuera") continue;

    const originalAmount = roundCOP(Number(row.totalAmount)).toNumber();
    const paidAmount = roundCOP(Number(row.totalPaid ?? 0)).toNumber();
    const remainingAmount = Math.max(0, originalAmount - paidAmount);
    if (remainingAmount <= 0) continue;

    items.push({
      sourceType: "apartado",
      sourceId: row.id,
      customerId: row.customerId,
      customerName: row.customerName,
      customerDocument: row.customerDocument,
      customerPhone: row.customerPhone,
      scheduleNumber: null,
      originalAmount,
      paidAmount,
      remainingAmount,
      dueDate,
      dueDateBogota: bogotaDateKey(dueDate),
      diasMora,
      daysToDue,
      bucket,
    });
  }

  for (const row of loanRows) {
    const dueDate = new Date(row.dueDate);
    const { bucket, daysToDue, diasMora } = classifyReceivableDate(
      dueDate,
      refDate,
      upcomingDays,
    );
    if (bucket === "fuera") continue;

    const originalAmount = roundCOP(Number(row.totalAmount)).toNumber();
    const paidAmount = roundCOP(Number(row.paidAmount ?? 0)).toNumber();
    const remainingAmount = Math.max(0, originalAmount - paidAmount);
    if (remainingAmount <= 0) continue;

    items.push({
      sourceType: "prestamo",
      sourceId: row.loanId,
      customerId: row.customerId,
      customerName: row.customerName,
      customerDocument: row.customerDocument,
      customerPhone: row.customerPhone,
      scheduleNumber: row.number,
      originalAmount,
      paidAmount,
      remainingAmount,
      dueDate,
      dueDateBogota: bogotaDateKey(dueDate),
      diasMora,
      daysToDue,
      bucket,
    });
  }

  return buildReceivablesBoardFromItems(items, refDate, upcomingDays);
}
