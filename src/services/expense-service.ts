import { db } from "@/db";
import { expenses, expenseCategories, user, cashMovements } from "@/db/schema";
import { desc, eq } from "drizzle-orm";
import {
  CreateExpenseInput,
  CreateExpenseCategoryInput,
} from "@/lib/validators/expense-validator";
import {
  runInTx,
  resolveOccurredAt,
  type ServiceContext,
} from "./service-context";

export type ExpenseWithDetails = Awaited<
  ReturnType<typeof getExpenses>
>[number];

export const getExpenses = async () => {
  return await db
    .select({
      id: expenses.id,
      amount: expenses.amount,
      description: expenses.description,
      date: expenses.date,
      paymentMethod: expenses.paymentMethod,
      categoryName: expenseCategories.name,
      userName: user.name,
    })
    .from(expenses)
    .leftJoin(expenseCategories, eq(expenses.categoryId, expenseCategories.id))
    .leftJoin(user, eq(expenses.userId, user.id))
    .orderBy(desc(expenses.date));
};

export const createExpense = async (
  data: CreateExpenseInput & { userId: string },
  ctx?: ServiceContext,
) => {
  const occurredAt = resolveOccurredAt(data.date, ctx);
  const actorUserId: string = data.userId || ctx?.actor?.userId || "";
  const idempotencyKey = ctx?.idempotencyKey;

  return await runInTx(ctx, async (tx) => {
    if (idempotencyKey && data.accountId) {
      const [existingMov] = await tx
        .select({ sourceId: cashMovements.sourceId })
        .from(cashMovements)
        .where(eq(cashMovements.idempotencyKey, idempotencyKey))
        .limit(1);
      if (existingMov?.sourceId) {
        const [existingExpense] = await tx
          .select()
          .from(expenses)
          .where(eq(expenses.id, existingMov.sourceId))
          .limit(1);
        if (existingExpense) return existingExpense;
      }
    }

    const result = await tx
      .insert(expenses)
      .values({
        amount: data.amount.toString(),
        description: data.description,
        categoryId: data.categoryId,
        paymentMethod: data.paymentMethod,
        date: occurredAt,
        relatedProductItemId: data.relatedProductItemId,
        userId: actorUserId,
      })
      .returning();
    const expense = result[0];

    if (data.accountId) {
      await tx.insert(cashMovements).values({
        accountId: data.accountId,
        direction: "out",
        sourceType: "expense",
        sourceId: expense.id,
        paymentMethod: data.paymentMethod ?? "cash",
        amount: data.amount.toString(),
        occurredAt,
        referenceCode: data.referenceCode ?? null,
        notes: data.description,
        createdBy: actorUserId,
        idempotencyKey: idempotencyKey ?? null,
        status: "posted",
      });
    }

    return expense;
  });
};

export const getExpenseCategories = async () => {
  return await db
    .select()
    .from(expenseCategories)
    .orderBy(expenseCategories.name);
};

export const createExpenseCategory = async (
  data: CreateExpenseCategoryInput,
  ctx?: ServiceContext,
) => {
  const executor = ctx?.tx ?? db;
  const result = await executor
    .insert(expenseCategories)
    .values(data)
    .returning();
  return result[0];
};
