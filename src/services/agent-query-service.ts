import { db } from "@/db";
import {
  customers,
  layaways,
  layawaySchedule,
  loans,
  loanSchedule,
  sales,
  saleDetails,
  products,
  productItems,
  inventoryMovements,
  cashMovements,
  cashAccounts,
  expenses,
  expenseCategories,
  providers,
  creditors,
  creditorMovements,
} from "@/db/schema";
import { and, asc, desc, eq, gte, ilike, lt, or, sql } from "drizzle-orm";
import { getCustomerById, searchCustomers } from "./customer-service";
import { getCashAccountsWithBalance, getCashFlowSummary } from "./cash-service";
import { getProfitsKPIs } from "./profits-service";
import { PurchaseService } from "./purchase-service";
import { getReceivablesBoard } from "./receivables-service";
import { searchWarranties } from "./warranty-service";
import { listAgentActivity } from "./agent-service";
import { normalizeSearchText, tokenizeSearchQuery } from "@/lib/search-sql";
import { bogotaDateKey } from "@/lib/credit/daily-board";

export interface Customer360View {
  customer: {
    id: string;
    name: string;
    documentId: string | null;
    phone: string | null;
    email: string | null;
  };
  layaways: Array<{
    id: string;
    type: string;
    status: string;
    subStatus: string | null;
    totalAmount: number;
    outstandingPrincipal: number | null;
    installmentAmount: number | null;
    interestRate: number | null;
    termMonths: number | null;
    riskLevel: string | null;
    createdAt: string;
    expiresAt: string;
    openSchedule: Array<{
      number: number;
      dueDate: string;
      totalAmount: number;
      paidAmount: number;
      remainingAmount: number;
      principal: number;
      interest: number;
      status: string;
    }>;
  }>;
  loans: Array<{
    id: string;
    status: string;
    subStatus: string | null;
    principalAmount: number;
    outstandingPrincipal: number;
    installmentAmount: number;
    interestRate: number;
    termMonths: number;
    riskLevel: string | null;
    disbursedAt: string;
    openSchedule: Array<{
      number: number;
      dueDate: string;
      totalAmount: number;
      paidAmount: number;
      remainingAmount: number;
      principal: number;
      interest: number;
      status: string;
    }>;
  }>;
  recentSales: Array<{
    id: string;
    totalAmount: number;
    status: string;
    createdAt: string;
  }>;
  warranties: Array<{
    sourceType: string;
    sourceId: string;
    productName: string;
    serialNumber: string | null;
    status: string;
    expiryDate: string;
    daysRemaining: number;
  }>;
}

export async function getCustomer360(
  customerId: string,
): Promise<Customer360View | null> {
  const customer = await getCustomerById(customerId);
  if (!customer) return null;

  const [customerLayaways, customerLoans, customerSales, warranties] =
    await Promise.all([
      db
        .select()
        .from(layaways)
        .where(eq(layaways.customerId, customerId))
        .orderBy(desc(layaways.createdAt))
        .limit(20),
      db
        .select()
        .from(loans)
        .where(eq(loans.customerId, customerId))
        .orderBy(desc(loans.disbursedAt))
        .limit(20),
      db
        .select({
          id: sales.id,
          totalAmount: sales.totalAmount,
          status: sales.status,
          createdAt: sales.createdAt,
        })
        .from(sales)
        .where(eq(sales.customerId, customerId))
        .orderBy(desc(sales.createdAt))
        .limit(10),
      searchWarranties({
        q: customer.documentId || customer.name,
        status: "todas",
        sourceType: "todas",
      })
        .then((res) => res.rows)
        .catch(() => []),
    ]);

  const layawayViews = await Promise.all(
    customerLayaways.map(async (l) => {
      const sched =
        l.type === "credito"
          ? await db
              .select()
              .from(layawaySchedule)
              .where(
                and(
                  eq(layawaySchedule.layawayId, l.id),
                  sql`${layawaySchedule.status} <> 'pagada'`,
                ),
              )
              .orderBy(asc(layawaySchedule.number))
          : [];

      return {
        id: l.id,
        type: l.type,
        status: l.status,
        subStatus: l.subStatus,
        totalAmount: Number(l.totalAmount),
        outstandingPrincipal: l.outstandingPrincipal
          ? Number(l.outstandingPrincipal)
          : null,
        installmentAmount: l.installmentAmount
          ? Number(l.installmentAmount)
          : null,
        interestRate: l.interestRate ? Number(l.interestRate) : null,
        termMonths: l.termMonths,
        riskLevel: l.riskLevel,
        createdAt: bogotaDateKey(new Date(l.createdAt)),
        expiresAt: bogotaDateKey(new Date(l.expiresAt)),
        openSchedule: sched.map((s) => {
          const total = Number(s.totalAmount);
          const paid = Number(s.paidAmount ?? 0);
          return {
            number: s.number,
            dueDate: bogotaDateKey(new Date(s.dueDate)),
            totalAmount: total,
            paidAmount: paid,
            remainingAmount: Math.max(0, total - paid),
            principal: Number(s.principal),
            interest: Number(s.interest),
            status: s.status,
          };
        }),
      };
    }),
  );

  const loanViews = await Promise.all(
    customerLoans.map(async (loan) => {
      const sched = await db
        .select()
        .from(loanSchedule)
        .where(
          and(
            eq(loanSchedule.loanId, loan.id),
            sql`${loanSchedule.status} <> 'pagada'`,
          ),
        )
        .orderBy(asc(loanSchedule.number));

      return {
        id: loan.id,
        status: loan.status,
        subStatus: loan.subStatus,
        principalAmount: Number(loan.principalAmount),
        outstandingPrincipal: Number(loan.outstandingPrincipal),
        installmentAmount: Number(loan.installmentAmount),
        interestRate: Number(loan.interestRate),
        termMonths: loan.termMonths,
        riskLevel: loan.riskLevel,
        disbursedAt: bogotaDateKey(new Date(loan.disbursedAt)),
        openSchedule: sched.map((s) => {
          const total = Number(s.totalAmount);
          const paid = Number(s.paidAmount ?? 0);
          return {
            number: s.number,
            dueDate: bogotaDateKey(new Date(s.dueDate)),
            totalAmount: total,
            paidAmount: paid,
            remainingAmount: Math.max(0, total - paid),
            principal: Number(s.principal),
            interest: Number(s.interest),
            status: s.status,
          };
        }),
      };
    }),
  );

  return {
    customer: {
      id: customer.id,
      name: customer.name,
      documentId: customer.documentId,
      phone: customer.phone,
      email: customer.email,
    },
    layaways: layawayViews,
    loans: loanViews,
    recentSales: customerSales.map((s) => ({
      id: s.id,
      totalAmount: Number(s.totalAmount),
      status: s.status,
      createdAt: bogotaDateKey(new Date(s.createdAt)),
    })),
    warranties: warranties
      .filter((w) => w.customerId === customerId)
      .slice(0, 10)
      .map((w) => ({
        sourceType: w.sourceType,
        sourceId: w.sourceId,
        productName: w.productName,
        serialNumber: w.serialNumber,
        status: w.status,
        expiryDate: bogotaDateKey(new Date(w.expiryDate)),
        daysRemaining: w.daysRemaining,
      })),
  };
}

export async function findCustomersForAgent(params: {
  query?: string;
  customerId?: string;
  limit?: number;
}) {
  if (params.customerId) {
    const view = await getCustomer360(params.customerId);
    if (!view) return { count: 0, customers: [], view360: null };
    return { count: 1, customers: [view.customer], view360: view };
  }

  const found = await searchCustomers(params.query ?? "", params.limit ?? 10);
  if (found.length === 1) {
    const view = await getCustomer360(found[0].id);
    return {
      count: 1,
      customers: found.map((c) => ({
        id: c.id,
        name: c.name,
        documentId: c.documentId,
        phone: c.phone,
        email: c.email,
      })),
      view360: view,
    };
  }

  return {
    count: found.length,
    customers: found.map((c) => ({
      id: c.id,
      name: c.name,
      documentId: c.documentId,
      phone: c.phone,
      email: c.email,
    })),
    view360: null,
  };
}

export async function searchInventoryForAgent(query: string, limit = 15) {
  const clean = query.trim();
  const term = `%${clean}%`;

  const [matchedUnits, matchedProducts] = await Promise.all([
    db
      .select({
        productItemId: productItems.id,
        productId: products.id,
        productName: products.name,
        sku: products.sku,
        serialNumber: productItems.serialNumber,
        status: productItems.status,
        condition: productItems.condition,
        warrantyMonths: productItems.warrantyMonths,
        unitCost: productItems.unitCost,
        price: products.price,
        conditionDetails: productItems.conditionDetails,
      })
      .from(productItems)
      .innerJoin(products, eq(productItems.productId, products.id))
      .where(
        clean
          ? or(
              ilike(productItems.serialNumber, term),
              ilike(productItems.sku, term),
              ilike(products.name, term),
              ilike(products.sku, term),
            )
          : eq(productItems.status, "available"),
      )
      .orderBy(desc(productItems.createdAt))
      .limit(limit),

    db
      .select({
        id: products.id,
        name: products.name,
        sku: products.sku,
        price: products.price,
        isSerialized: products.isSerialized,
        warrantyMonths: products.warrantyMonths,
        availableSerialized: sql<number>`(
          SELECT COUNT(*)::int FROM ${productItems}
          WHERE ${productItems.productId} = ${products.id} AND ${productItems.status} = 'available'
        )`.mapWith(Number),
        genericStock: sql<number>`(
          SELECT COALESCE(SUM(CASE WHEN ${inventoryMovements.type} = 'IN' THEN ${inventoryMovements.quantity} ELSE -${inventoryMovements.quantity} END), 0)::int
          FROM ${inventoryMovements}
          WHERE ${inventoryMovements.productId} = ${products.id}
        )`.mapWith(Number),
        avgCost: sql<number>`COALESCE((
          SELECT AVG(CAST(${inventoryMovements.unitCost} AS DECIMAL))
          FROM ${inventoryMovements}
          WHERE ${inventoryMovements.productId} = ${products.id} AND ${inventoryMovements.type} = 'IN' AND ${inventoryMovements.unitCost} IS NOT NULL
        ), 0)`.mapWith(Number),
      })
      .from(products)
      .where(
        clean
          ? or(ilike(products.name, term), ilike(products.sku, term))
          : undefined,
      )
      .orderBy(products.name)
      .limit(limit),
  ]);

  return {
    units: matchedUnits.map((u) => ({
      productItemId: u.productItemId,
      productId: u.productId,
      productName: u.productName,
      sku: u.sku,
      serialNumber: u.serialNumber,
      status: u.status,
      condition: u.condition,
      warrantyMonths: u.warrantyMonths,
      unitCostCOP: u.unitCost ? Math.round(Number(u.unitCost)) : null,
      suggestedPriceCOP: Math.round(Number(u.price)),
      conditionDetails: u.conditionDetails,
    })),
    products: matchedProducts.map((p) => ({
      productId: p.id,
      name: p.name,
      sku: p.sku,
      isSerialized: p.isSerialized,
      availableQty: p.isSerialized ? p.availableSerialized : p.genericStock,
      suggestedPriceCOP: Math.round(Number(p.price)),
      avgUnitCostCOP: Math.round(p.avgCost),
      warrantyMonths: p.warrantyMonths,
    })),
  };
}

export async function searchTransactionsForAgent(params: {
  kind: "sales" | "purchases" | "cash_movements" | "expenses" | "agent_activity";
  from?: Date;
  to?: Date;
  accountId?: string;
  customerId?: string;
  text?: string;
  limit?: number;
}) {
  const limit = Math.min(params.limit ?? 25, 100);

  if (params.kind === "agent_activity") {
    const rows = await listAgentActivity({
      from: params.from,
      to: params.to,
      limit,
    });
    const filtered = params.text
      ? rows.filter((r) =>
          `${r.toolName} ${r.outputSummary ?? ""} ${r.clientName}`
            .toLowerCase()
            .includes(params.text!.toLowerCase()),
        )
      : rows;
    return { kind: params.kind, count: filtered.length, items: filtered };
  }

  if (params.kind === "sales") {
    const conds = [];
    if (params.from) conds.push(gte(sales.createdAt, params.from));
    if (params.to) conds.push(lt(sales.createdAt, params.to));
    if (params.customerId) conds.push(eq(sales.customerId, params.customerId));
    if (params.text) {
      conds.push(ilike(customers.name, `%${params.text.trim()}%`));
    }

    const rows = await db
      .select({
        id: sales.id,
        totalAmount: sales.totalAmount,
        status: sales.status,
        createdAt: sales.createdAt,
        customerId: sales.customerId,
        customerName: customers.name,
        products: sql<string | null>`string_agg(${products.name}, ', ')`,
      })
      .from(sales)
      .leftJoin(customers, eq(sales.customerId, customers.id))
      .leftJoin(saleDetails, eq(saleDetails.saleId, sales.id))
      .leftJoin(products, eq(saleDetails.productId, products.id))
      .where(conds.length ? and(...conds) : undefined)
      .groupBy(sales.id, customers.name)
      .orderBy(desc(sales.createdAt))
      .limit(limit);

    return {
      kind: params.kind,
      count: rows.length,
      items: rows.map((r) => ({
        ...r,
        totalAmountCOP: Math.round(Number(r.totalAmount)),
        dateBogota: bogotaDateKey(new Date(r.createdAt)),
      })),
    };
  }

  if (params.kind === "purchases") {
    const rows = await PurchaseService.getPurchases({
      from: params.from,
      to: params.to,
      search: params.text,
    });
    const sliced = rows.slice(0, limit);
    return {
      kind: params.kind,
      count: sliced.length,
      items: sliced.map((p) => ({
        id: p.id,
        invoiceNumber: p.invoiceNumber,
        providerId: p.providerId,
        providerName: p.provider?.name ?? null,
        totalAmountCOP: Math.round(Number(p.totalAmount)),
        amountPaidCOP: Math.round(Number(p.amountPaid)),
        pendingAmountCOP: Math.round(p.pendingAmount),
        paymentStatus: p.paymentStatus,
        dateBogota: bogotaDateKey(new Date(p.purchaseDate)),
      })),
    };
  }

  if (params.kind === "expenses") {
    const conds = [];
    if (params.from) conds.push(gte(expenses.date, params.from));
    if (params.to) conds.push(lt(expenses.date, params.to));
    if (params.text) {
      conds.push(
        or(
          ilike(expenses.description, `%${params.text.trim()}%`),
          ilike(expenseCategories.name, `%${params.text.trim()}%`),
        ),
      );
    }

    const rows = await db
      .select({
        id: expenses.id,
        amount: expenses.amount,
        description: expenses.description,
        paymentMethod: expenses.paymentMethod,
        date: expenses.date,
        categoryName: expenseCategories.name,
      })
      .from(expenses)
      .leftJoin(expenseCategories, eq(expenses.categoryId, expenseCategories.id))
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(expenses.date))
      .limit(limit);

    return {
      kind: params.kind,
      count: rows.length,
      items: rows.map((r) => ({
        ...r,
        amountCOP: Math.round(Number(r.amount)),
        dateBogota: bogotaDateKey(new Date(r.date)),
      })),
    };
  }

  // cash_movements
  const conds = [eq(cashMovements.status, "posted")];
  if (params.from) conds.push(gte(cashMovements.occurredAt, params.from));
  if (params.to) conds.push(lt(cashMovements.occurredAt, params.to));
  if (params.accountId) conds.push(eq(cashMovements.accountId, params.accountId));
  if (params.text) {
    const term = `%${params.text.trim()}%`;
    conds.push(
      or(
        ilike(cashMovements.notes, term),
        ilike(cashMovements.referenceCode, term),
        ilike(cashAccounts.name, term),
      )!,
    );
  }

  const rows = await db
    .select({
      id: cashMovements.id,
      accountId: cashMovements.accountId,
      accountName: cashAccounts.name,
      direction: cashMovements.direction,
      amount: cashMovements.amount,
      sourceType: cashMovements.sourceType,
      sourceId: cashMovements.sourceId,
      paymentMethod: cashMovements.paymentMethod,
      referenceCode: cashMovements.referenceCode,
      notes: cashMovements.notes,
      occurredAt: cashMovements.occurredAt,
    })
    .from(cashMovements)
    .innerJoin(cashAccounts, eq(cashMovements.accountId, cashAccounts.id))
    .where(and(...conds))
    .orderBy(desc(cashMovements.occurredAt))
    .limit(limit);

  return {
    kind: params.kind,
    count: rows.length,
    items: rows.map((r) => ({
      ...r,
      amountCOP: Math.round(Number(r.amount)),
      dateBogota: bogotaDateKey(new Date(r.occurredAt)),
    })),
  };
}

export async function getFinancialSummaryForAgent(from: Date, to: Date) {
  const [profits, cashFlow, cashBalances, purchaseStats, receivables, creditorRows] =
    await Promise.all([
      getProfitsKPIs({ from, to }),
      getCashFlowSummary(from, to),
      getCashAccountsWithBalance(),
      PurchaseService.getPurchaseStats(),
      getReceivablesBoard(new Date()),
      db
        .select({
          creditorId: creditors.id,
          name: creditors.name,
          balance: sql<number>`COALESCE(
            SUM(CASE WHEN ${creditorMovements.kind} IN ('loan','fee','interest') THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END)
            - SUM(CASE WHEN ${creditorMovements.kind} = 'payment' THEN CAST(${creditorMovements.amount} AS DECIMAL) ELSE 0 END),
            0
          )`.mapWith(Number),
        })
        .from(creditors)
        .leftJoin(creditorMovements, eq(creditorMovements.creditorId, creditors.id))
        .where(eq(creditors.isActive, true))
        .groupBy(creditors.id),
    ]);

  const creditorsPayableCOP = creditorRows.reduce(
    (sum, c) => sum + Math.max(0, Math.round(c.balance)),
    0,
  );

  return {
    period: {
      from: bogotaDateKey(from),
      to: bogotaDateKey(to),
    },
    profits,
    cashFlow,
    cashPosition: {
      totalBalanceCOP: Math.round(cashBalances.totalBalance),
      accountCount: cashBalances.accounts.length,
    },
    receivables: {
      dueTodayCOP: receivables.totals.hoyCOP,
      overdueCOP: receivables.totals.moraCOP,
      upcomingCOP: receivables.totals.porVencerCOP,
    },
    payables: {
      purchasesPendingCOP: Math.round(purchaseStats.pendingAmount),
      purchasesPendingCount: purchaseStats.pendingCount,
      creditorsPayableCOP,
      creditorsActive: creditorRows
        .filter((c) => c.balance > 0)
        .map((c) => ({
          id: c.creditorId,
          name: c.name,
          balanceCOP: Math.round(c.balance),
        })),
    },
  };
}

/**
 * Resuelve un texto libre de cuenta (ej. "Nequi Juan Diego", "Nequi", "Lulo Mireya")
 * contra las cuentas activas. Si hay varias cuentas que coinciden (ej. solo "Nequi"),
 * devuelve `ambiguous: true` con todas las opciones para preguntar al socio (R-CAJ-01).
 */
export function matchCashAccountFromList<
  T extends {
    id: string;
    name: string;
    type: string;
    bank?: string | null;
    holderName?: string | null;
    aliases?: string[];
  },
>(accounts: T[], hint?: string | null): {
  status: "matched" | "ambiguous" | "not_found" | "missing";
  account: T | null;
  candidates: T[];
} {
  const cleanHint = hint?.trim();
  if (!cleanHint) {
    return { status: "missing", account: null, candidates: accounts };
  }

  const normHint = normalizeSearchText(cleanHint);
  // 1. Coincidencia exacta por id, nombre o alias
  const exact = accounts.filter(
    (a) =>
      a.id === cleanHint ||
      normalizeSearchText(a.name) === normHint ||
      (a.aliases ?? []).some((al) => normalizeSearchText(al) === normHint),
  );
  if (exact.length === 1) {
    return { status: "matched", account: exact[0], candidates: exact };
  }

  // 2. Coincidencia por tokens contra name + bank + holderName + aliases
  const tokens = tokenizeSearchQuery(cleanHint);
  if (tokens.length === 0) {
    return { status: "not_found", account: null, candidates: accounts };
  }

  const scored = accounts
    .map((a) => {
      const haystack = normalizeSearchText(
        [a.name, a.bank ?? "", a.holderName ?? "", ...(a.aliases ?? [])].join(" "),
      );
      const matched = tokens.filter((t) => haystack.includes(t)).length;
      return { account: a, matched, ratio: matched / tokens.length };
    })
    .filter((x) => x.matched === tokens.length);

  if (scored.length === 1) {
    return {
      status: "matched",
      account: scored[0].account,
      candidates: [scored[0].account],
    };
  }
  if (scored.length > 1) {
    return {
      status: "ambiguous",
      account: null,
      candidates: scored.map((s) => s.account),
    };
  }

  return { status: "not_found", account: null, candidates: accounts };
}

export async function findOrSuggestProviders(query: string, limit = 10) {
  const clean = query.trim();
  if (!clean) {
    return await db.select().from(providers).orderBy(providers.name).limit(limit);
  }
  return await db
    .select()
    .from(providers)
    .where(ilike(providers.name, `%${clean}%`))
    .orderBy(providers.name)
    .limit(limit);
}
