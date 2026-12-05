import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  jsonb,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { customers } from "./customers";

// ── Bitácora de toda invocación de herramientas de agentes ──────────
export const agentActivity = pgTable("agent_activity", {
  id: uuid("id").defaultRandom().primaryKey(),
  actorUserId: text("actor_user_id")
    .notNull()
    .references(() => user.id),
  actorName: text("actor_name").notNull(),
  clientId: text("client_id").notNull(),
  clientName: text("client_name").notNull(),
  channel: text("channel").notNull().default("mcp"), // 'mcp' | 'openapi'
  toolName: text("tool_name").notNull(),
  status: text("status").notNull(), // 'ok' | 'blocked' | 'needs_info' | 'error'
  durationMs: integer("duration_ms").notNull().default(0),
  inputRedacted: jsonb("input_redacted").notNull().default({}),
  outputSummary: text("output_summary"),
  draftId: uuid("draft_id"),
  entityType: text("entity_type"),
  entityId: text("entity_id"),
  errorMessage: text("error_message"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ── Hechos propios de cada negocio (NovaTech vs Masterplay) ─────────
export const agentKnowledge = pgTable("agent_knowledge", {
  id: uuid("id").defaultRandom().primaryKey(),
  topic: text("topic").notNull().default("general"),
  title: text("title").notNull(),
  content: text("content").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  updatedBy: text("updated_by").references(() => user.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ── Borradores de operaciones con doble verificación ────────────────
export const agentDrafts = pgTable("agent_drafts", {
  id: uuid("id").defaultRandom().primaryKey(),
  // 'incoming_payment' | 'outgoing_payment' | 'purchase' | 'sale' | 'layaway' | 'expense' | 'cash_transfer' | 'purchase_and_sell'
  kind: text("kind").notNull(),
  // 'needs_info' | 'ready' | 'committing' | 'committed' | 'failed' | 'cancelled' | 'expired' | 'stale'
  status: text("status").notNull(),
  actorUserId: text("actor_user_id")
    .notNull()
    .references(() => user.id),
  actorName: text("actor_name").notNull(),
  clientId: text("client_id").notNull(),
  clientName: text("client_name").notNull(),
  inputPayload: jsonb("input_payload").notNull().default({}),
  resolvedPayload: jsonb("resolved_payload").notNull().default({}),
  previewPayload: jsonb("preview_payload").notNull().default({}),
  checksPayload: jsonb("checks_payload").notNull().default([]),
  missingPayload: jsonb("missing_payload").notNull().default([]),
  // Fingerprint del estado del objetivo al preparar (saldo, cronograma, stock)
  targetFingerprint: text("target_fingerprint"),
  // Resumen esperado para verificación del modelo en commit_draft
  expectedSummary: jsonb("expected_summary").notNull().default({}),
  requiresUserConfirmation: boolean("requires_user_confirmation")
    .notNull()
    .default(false),
  confirmationReasons: jsonb("confirmation_reasons").notNull().default([]),
  resultEntityType: text("result_entity_type"),
  resultEntityId: text("result_entity_id"),
  resultReceipt: text("result_receipt"),
  errorMessage: text("error_message"),
  expiresAt: timestamp("expires_at").notNull(),
  committedAt: timestamp("committed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ── Alias aprendidos de pagadores (ej. titular de Nequi → cliente) ──
export const payerAliases = pgTable(
  "payer_aliases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    normalizedName: text("normalized_name").notNull(),
    rawName: text("raw_name").notNull(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    phone: text("phone"),
    confidence: integer("confidence").notNull().default(90),
    hitCount: integer("hit_count").notNull().default(1),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("payer_aliases_name_customer_idx").on(
      table.normalizedName,
      table.customerId,
    ),
  ],
);

export type AgentActivityRow = typeof agentActivity.$inferSelect;
export type AgentKnowledgeRow = typeof agentKnowledge.$inferSelect;
export type AgentDraftRow = typeof agentDrafts.$inferSelect;
export type PayerAliasRow = typeof payerAliases.$inferSelect;
