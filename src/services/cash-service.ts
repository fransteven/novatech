import { db } from "@/db";
import {
  cashAccounts,
  cashMovements,
  cashTransfers,
  cashReconciliations,
} from "@/db/schema";
import { eq, sql, and, desc } from "drizzle-orm";
import {
  runInTx,
  resolveOccurredAt,
  type DbExecutor,
  type ServiceContext,
} from "./service-context";

type CreateCashAccountInput = {
  name: string;
  type: "cash" | "bank" | "wallet" | "card_processor";
  bank?: string | null;
  holderName?: string | null;
  aliases?: string[];
  currency?: string;
  openingBalance?: number;
};

type UpdateCashAccountInput = {
  name?: string;
  type?: "cash" | "bank" | "wallet" | "card_processor";
  bank?: string | null;
  holderName?: string | null;
  aliases?: string[];
  isActive?: boolean;
};

export const createCashAccount = async (data: CreateCashAccountInput) => {
  const result = await db
    .insert(cashAccounts)
    .values({
      name: data.name,
      type: data.type,
      bank: data.bank?.trim() || null,
      holderName: data.holderName?.trim() || null,
      aliases: (data.aliases ?? []).map((a) => a.trim()).filter(Boolean),
      currency: data.currency ?? "COP",
      openingBalance: (data.openingBalance ?? 0).toString(),
    })
    .returning();
  return result[0];
};

export const updateCashAccount = async (
  id: string,
  data: UpdateCashAccountInput,
) => {
  const [updated] = await db
    .update(cashAccounts)
    .set({
      ...(data.name !== undefined && { name: data.name }),
      ...(data.type !== undefined && { type: data.type }),
      ...(data.bank !== undefined && { bank: data.bank?.trim() || null }),
      ...(data.holderName !== undefined && {
        holderName: data.holderName?.trim() || null,
      }),
      ...(data.aliases !== undefined && {
        aliases: data.aliases.map((a) => a.trim()).filter(Boolean),
      }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
    })
    .where(eq(cashAccounts.id, id))
    .returning();
  return updated ?? null;
};

export const getCashAccounts = async () => {
  return await db
    .select()
    .from(cashAccounts)
    .where(eq(cashAccounts.isActive, true))
    .orderBy(cashAccounts.name);
};

export const getCashAccountBalance = async (
  accountId: string,
  dbOrTx: DbExecutor = db,
) => {
  const account = await dbOrTx
    .select({
      name: cashAccounts.name,
      type: cashAccounts.type,
      bank: cashAccounts.bank,
      holderName: cashAccounts.holderName,
      aliases: cashAccounts.aliases,
      currency: cashAccounts.currency,
      openingBalance: cashAccounts.openingBalance,
    })
    .from(cashAccounts)
    .where(eq(cashAccounts.id, accountId))
    .then((rows) => rows[0]);

  if (!account) {
    throw new Error("Cuenta de caja no encontrada");
  }

  const movementsResult = await dbOrTx
    .select({
      totalIn: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'in' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
      totalOut: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'out' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
    })
    .from(cashMovements)
    .where(
      and(
        eq(cashMovements.accountId, accountId),
        eq(cashMovements.status, "posted"),
      ),
    )
    .then((rows) => rows[0]);

  const balance =
    parseFloat(account.openingBalance ?? "0") +
    parseFloat(movementsResult.totalIn) -
    parseFloat(movementsResult.totalOut);

  return {
    accountId,
    balance,
    account: {
      name: account.name,
      type: account.type,
      bank: account.bank,
      holderName: account.holderName,
      aliases: account.aliases,
      currency: account.currency,
    },
  };
};

type CreateCashMovementInput = {
  accountId: string;
  direction: "in" | "out";
  amount: number;
  sourceType: string;
  sourceId?: string;
  paymentMethod?: string;
  referenceCode?: string;
  notes?: string;
  createdBy?: string;
  occurredAt?: Date;
  idempotencyKey?: string;
};

export const createCashMovement = async (
  data: CreateCashMovementInput,
  dbOrTx: DbExecutor = db,
) => {
  if (data.idempotencyKey) {
    const [existing] = await dbOrTx
      .select()
      .from(cashMovements)
      .where(eq(cashMovements.idempotencyKey, data.idempotencyKey))
      .limit(1);
    if (existing) return existing;
  }

  const result = await dbOrTx
    .insert(cashMovements)
    .values({
      accountId: data.accountId,
      direction: data.direction,
      amount: data.amount.toString(),
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      paymentMethod: data.paymentMethod ?? "cash",
      referenceCode: data.referenceCode,
      notes: data.notes,
      createdBy: data.createdBy,
      occurredAt: data.occurredAt ?? new Date(),
      idempotencyKey: data.idempotencyKey ?? null,
      status: "posted",
    })
    .returning();
  return result[0];
};

type CreateCashTransferInput = {
  fromAccountId: string;
  toAccountId: string;
  amount: number;
  feeAmount?: number;
  notes?: string;
  createdBy?: string;
  occurredAt?: Date;
};

export const createCashTransfer = async (
  data: CreateCashTransferInput,
  ctx?: ServiceContext,
) => {
  const occurredAt = resolveOccurredAt(data.occurredAt, ctx);
  const createdBy = data.createdBy ?? ctx?.actor?.userId;
  const idempotencyBase = ctx?.idempotencyKey;

  return await runInTx(ctx, async (tx) => {
    if (idempotencyBase) {
      const [existingOut] = await tx
        .select()
        .from(cashMovements)
        .where(eq(cashMovements.idempotencyKey, `${idempotencyBase}:out`))
        .limit(1);
      if (existingOut?.sourceId) {
        const [existingTransfer] = await tx
          .select()
          .from(cashTransfers)
          .where(eq(cashTransfers.id, existingOut.sourceId))
          .limit(1);
        const [existingIn] = await tx
          .select()
          .from(cashMovements)
          .where(eq(cashMovements.idempotencyKey, `${idempotencyBase}:in`))
          .limit(1);
        if (existingTransfer && existingIn) {
          return {
            transfer: existingTransfer,
            outMovement: existingOut,
            inMovement: existingIn,
            duplicate: true,
          };
        }
      }
    }

    const transferResult = await tx
      .insert(cashTransfers)
      .values({
        fromAccountId: data.fromAccountId,
        toAccountId: data.toAccountId,
        amount: data.amount.toString(),
        feeAmount: (data.feeAmount ?? 0).toString(),
        occurredAt,
        notes: data.notes,
        createdBy,
        status: "posted",
      })
      .returning();
    const transfer = transferResult[0];

    const outMovement = await createCashMovement(
      {
        accountId: data.fromAccountId,
        direction: "out",
        amount: data.amount,
        sourceType: "transfer",
        sourceId: transfer.id,
        occurredAt,
        notes: data.notes,
        createdBy,
        idempotencyKey: idempotencyBase ? `${idempotencyBase}:out` : undefined,
      },
      tx,
    );

    const inMovement = await createCashMovement(
      {
        accountId: data.toAccountId,
        direction: "in",
        amount: data.amount,
        sourceType: "transfer",
        sourceId: transfer.id,
        occurredAt,
        notes: data.notes,
        createdBy,
        idempotencyKey: idempotencyBase ? `${idempotencyBase}:in` : undefined,
      },
      tx,
    );

    return { transfer, outMovement, inMovement, duplicate: false };
  });
};

type CreateCashReconciliationInput = {
  accountId: string;
  periodStart: Date;
  periodEnd: Date;
  countedBalance: number;
  notes?: string;
  createdBy?: string;
};

export const createCashReconciliation = async (
  data: CreateCashReconciliationInput,
) => {
  const { balance: expectedBalance } = await getCashAccountBalance(
    data.accountId,
  );
  const difference = data.countedBalance - expectedBalance;

  const result = await db
    .insert(cashReconciliations)
    .values({
      accountId: data.accountId,
      periodStart: data.periodStart,
      periodEnd: data.periodEnd,
      expectedBalance: expectedBalance.toString(),
      countedBalance: data.countedBalance.toString(),
      difference: difference.toString(),
      status: "open",
      notes: data.notes,
    })
    .returning();
  return result[0];
};

export const getCashMovements = async (accountId: string, limit = 50) => {
  return await db
    .select({
      id: cashMovements.id,
      accountId: cashMovements.accountId,
      direction: cashMovements.direction,
      amount: cashMovements.amount,
      sourceType: cashMovements.sourceType,
      sourceId: cashMovements.sourceId,
      paymentMethod: cashMovements.paymentMethod,
      occurredAt: cashMovements.occurredAt,
      referenceCode: cashMovements.referenceCode,
      notes: cashMovements.notes,
      createdBy: cashMovements.createdBy,
      status: cashMovements.status,
      createdAt: cashMovements.createdAt,
      accountName: cashAccounts.name,
    })
    .from(cashMovements)
    .innerJoin(cashAccounts, eq(cashMovements.accountId, cashAccounts.id))
    .where(
      and(
        eq(cashMovements.accountId, accountId),
        eq(cashMovements.status, "posted"),
      ),
    )
    .orderBy(desc(cashMovements.occurredAt))
    .limit(limit);
};

export type CashAccountWithBalance = {
  id: string;
  name: string;
  type: string;
  bank: string | null;
  holderName: string | null;
  aliases: string[];
  currency: string;
  openingBalance: string;
  balance: number;
  isActive: boolean;
};

export const getCashAccountsWithBalance = async (): Promise<{
  accounts: CashAccountWithBalance[];
  totalBalance: number;
}> => {
  const accounts = await db
    .select({
      id: cashAccounts.id,
      name: cashAccounts.name,
      type: cashAccounts.type,
      bank: cashAccounts.bank,
      holderName: cashAccounts.holderName,
      aliases: cashAccounts.aliases,
      currency: cashAccounts.currency,
      openingBalance: cashAccounts.openingBalance,
      isActive: cashAccounts.isActive,
      totalIn: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'in' AND ${cashMovements.status} = 'posted' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
      totalOut: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'out' AND ${cashMovements.status} = 'posted' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
    })
    .from(cashAccounts)
    .leftJoin(cashMovements, eq(cashMovements.accountId, cashAccounts.id))
    .where(eq(cashAccounts.isActive, true))
    .groupBy(cashAccounts.id)
    .orderBy(cashAccounts.name);

  const result: CashAccountWithBalance[] = accounts.map((a) => ({
    id: a.id,
    name: a.name,
    type: a.type,
    bank: a.bank ?? null,
    holderName: a.holderName ?? null,
    aliases: a.aliases ?? [],
    currency: a.currency ?? "COP",
    openingBalance: a.openingBalance ?? "0",
    balance:
      parseFloat(a.openingBalance ?? "0") +
      parseFloat(a.totalIn) -
      parseFloat(a.totalOut),
    isActive: a.isActive ?? true,
  }));

  const totalBalance = result.reduce((sum, a) => sum + a.balance, 0);
  return { accounts: result, totalBalance };
};

export const getCashFlowSummary = async (
  periodStart: Date,
  periodEnd: Date,
): Promise<{
  totalIn: number;
  totalOut: number;
  netFlow: number;
  movementCount: number;
}> => {
  const result = await db
    .select({
      totalIn: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'in' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
      totalOut: sql<string>`COALESCE(SUM(CASE WHEN ${cashMovements.direction} = 'out' THEN ${cashMovements.amount}::numeric ELSE 0 END), 0)`,
      movementCount: sql<string>`COUNT(*)`,
    })
    .from(cashMovements)
    .where(
      and(
        eq(cashMovements.status, "posted"),
        sql`${cashMovements.occurredAt} >= ${periodStart}`,
        sql`${cashMovements.occurredAt} <= ${periodEnd}`,
      ),
    )
    .then((rows) => rows[0]);

  const totalIn = parseFloat(result.totalIn);
  const totalOut = parseFloat(result.totalOut);
  return {
    totalIn,
    totalOut,
    netFlow: totalIn - totalOut,
    movementCount: parseInt(result.movementCount, 10),
  };
};
