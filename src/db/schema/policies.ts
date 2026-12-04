import { pgTable, text, jsonb, timestamp } from "drizzle-orm/pg-core";

export const businessPolicies = pgTable("business_policies", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  description: text("description").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type BusinessPolicyRow = typeof businessPolicies.$inferSelect;
export type NewBusinessPolicyRow = typeof businessPolicies.$inferInsert;
