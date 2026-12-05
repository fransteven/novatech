import { createHash } from "crypto";
import { db } from "@/db";
import {
  agentActivity,
  agentKnowledge,
  apikey,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  user,
} from "@/db/schema";
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { auth } from "@/lib/auth";
import { BRAND } from "@/config/brand";
import type { DbExecutor } from "./service-context";

export interface RecordAgentActivityInput {
  actorUserId: string;
  actorName: string;
  clientId: string;
  clientName: string;
  channel?: "mcp" | "openapi";
  toolName: string;
  status: "ok" | "blocked" | "needs_info" | "error";
  durationMs: number;
  inputRedacted: Record<string, unknown>;
  outputSummary?: string | null;
  draftId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  errorMessage?: string | null;
}

export async function recordAgentActivity(
  input: RecordAgentActivityInput,
  dbOrTx: DbExecutor = db,
) {
  const [row] = await dbOrTx
    .insert(agentActivity)
    .values({
      actorUserId: input.actorUserId,
      actorName: input.actorName,
      clientId: input.clientId,
      clientName: input.clientName,
      channel: input.channel ?? "mcp",
      toolName: input.toolName,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      inputRedacted: input.inputRedacted,
      outputSummary: input.outputSummary ?? null,
      draftId: input.draftId ?? null,
      entityType: input.entityType ?? null,
      entityId: input.entityId ?? null,
      errorMessage: input.errorMessage ?? null,
    })
    .returning();
  return row;
}

export interface ListAgentActivityFilters {
  toolName?: string;
  status?: string;
  clientId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
}

export async function listAgentActivity(filters: ListAgentActivityFilters = {}) {
  const conditions = [];
  if (filters.toolName) {
    conditions.push(eq(agentActivity.toolName, filters.toolName));
  }
  if (filters.status) {
    conditions.push(eq(agentActivity.status, filters.status));
  }
  if (filters.clientId) {
    conditions.push(eq(agentActivity.clientId, filters.clientId));
  }
  if (filters.from) {
    conditions.push(gte(agentActivity.createdAt, filters.from));
  }
  if (filters.to) {
    conditions.push(lt(agentActivity.createdAt, filters.to));
  }

  return await db
    .select()
    .from(agentActivity)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(agentActivity.createdAt))
    .limit(Math.min(filters.limit ?? 50, 200));
}

/**
 * Resumen de operaciones de agentes (commits exitosos y actividad relevante) en un rango de fechas.
 * Usado por el digest diario de correo (Etapa 8) y métricas del panel.
 */
export async function getAgentOperationsInRange(from: Date, toExclusive: Date) {
  const rows = await db
    .select()
    .from(agentActivity)
    .where(
      and(
        gte(agentActivity.createdAt, from),
        lt(agentActivity.createdAt, toExclusive),
      ),
    )
    .orderBy(desc(agentActivity.createdAt))
    .limit(200);

  const commits = rows.filter(
    (r) => r.toolName === "commit_draft" && r.status === "ok",
  );
  const blockedCount = rows.filter((r) => r.status === "blocked").length;
  const errorCount = rows.filter((r) => r.status === "error").length;

  return {
    totalCalls: rows.length,
    commits,
    blockedCount,
    errorCount,
  };
}

// ── Conocimiento del negocio (agent_knowledge) ──────────────────────

export async function listAgentKnowledge(onlyActive = true) {
  try {
    return await db
      .select()
      .from(agentKnowledge)
      .where(onlyActive ? eq(agentKnowledge.isActive, true) : undefined)
      .orderBy(agentKnowledge.topic, agentKnowledge.title);
  } catch {
    return [];
  }
}

export async function upsertAgentKnowledge(input: {
  id?: string;
  topic: string;
  title: string;
  content: string;
  isActive?: boolean;
  updatedBy?: string;
}) {
  if (input.id) {
    const [updated] = await db
      .update(agentKnowledge)
      .set({
        topic: input.topic,
        title: input.title,
        content: input.content,
        isActive: input.isActive ?? true,
        updatedBy: input.updatedBy ?? null,
        updatedAt: new Date(),
      })
      .where(eq(agentKnowledge.id, input.id))
      .returning();
    return updated;
  }

  const [created] = await db
    .insert(agentKnowledge)
    .values({
      topic: input.topic,
      title: input.title,
      content: input.content,
      isActive: input.isActive ?? true,
      updatedBy: input.updatedBy ?? null,
    })
    .returning();
  return created;
}

export async function deleteAgentKnowledge(id: string) {
  await db.delete(agentKnowledge).where(eq(agentKnowledge.id, id));
}

// ── Gestión de API Keys (solo admin) ────────────────────────────────

export interface CreateAdminApiKeyInput {
  userId: string;
  name: string;
  clientName: string;
  permission: "read" | "write";
  expiresInDays?: number | null;
}

export async function createAdminApiKey(input: CreateAdminApiKeyInput) {
  const expiresIn =
    input.expiresInDays && input.expiresInDays > 0
      ? Math.round(input.expiresInDays * 24 * 60 * 60)
      : undefined;

  const created = await auth.api.createApiKey({
    body: {
      name: input.name,
      prefix: `${BRAND.slug}_`,
      userId: input.userId,
      expiresIn,
      rateLimitEnabled: true,
      rateLimitTimeWindow: 60 * 1000,
      rateLimitMax: 120,
      metadata: {
        clientName: input.clientName,
        permission: input.permission,
      },
    },
  });

  return created;
}

export async function listAdminApiKeys() {
  const rows = await db
    .select({
      id: apikey.id,
      name: apikey.name,
      start: apikey.start,
      prefix: apikey.prefix,
      referenceId: apikey.referenceId,
      enabled: apikey.enabled,
      expiresAt: apikey.expiresAt,
      lastRequest: apikey.lastRequest,
      requestCount: apikey.requestCount,
      metadata: apikey.metadata,
      createdAt: apikey.createdAt,
      userName: user.name,
      userEmail: user.email,
    })
    .from(apikey)
    .leftJoin(user, eq(apikey.referenceId, user.id))
    .orderBy(desc(apikey.createdAt));

  return rows.map((r) => {
    let parsedMeta: { clientName?: string; permission?: string } = {};
    if (r.metadata) {
      try {
        parsedMeta = JSON.parse(r.metadata);
      } catch {
        parsedMeta = {};
      }
    }
    return {
      ...r,
      clientName: parsedMeta.clientName ?? r.name ?? "API Key",
      permission: parsedMeta.permission === "write" ? "write" : "read",
    };
  });
}

export async function revokeAdminApiKey(keyId: string) {
  await db
    .update(apikey)
    .set({ enabled: false, updatedAt: new Date() })
    .where(eq(apikey.id, keyId));
}

export async function deleteAdminApiKey(keyId: string) {
  await db.delete(apikey).where(eq(apikey.id, keyId));
}

// ── Gestión de Clientes y Consentimientos OAuth ─────────────────────

export async function listOAuthClientsAndConsents() {
  const [clients, consents] = await Promise.all([
    db.select().from(oauthClient).orderBy(desc(oauthClient.createdAt)),
    db
      .select({
        id: oauthConsent.id,
        clientId: oauthConsent.clientId,
        userId: oauthConsent.userId,
        scopes: oauthConsent.scopes,
        createdAt: oauthConsent.createdAt,
        updatedAt: oauthConsent.updatedAt,
        clientName: oauthClient.name,
        userName: user.name,
      })
      .from(oauthConsent)
      .leftJoin(oauthClient, eq(oauthConsent.clientId, oauthClient.clientId))
      .leftJoin(user, eq(oauthConsent.userId, user.id))
      .orderBy(desc(oauthConsent.updatedAt)),
  ]);

  return { clients, consents };
}

/** Datos públicos de un cliente OAuth para mostrarlos en la pantalla de consentimiento. */
export async function getOAuthClientDisplayInfo(
  clientId: string,
): Promise<{ name: string | null; disabled: boolean } | null> {
  const [row] = await db
    .select({ name: oauthClient.name, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!row) return null;
  return { name: row.name, disabled: Boolean(row.disabled) };
}

export async function revokeOAuthClient(clientId: string) {
  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(oauthClient)
      .set({ disabled: true, updatedAt: now })
      .where(eq(oauthClient.clientId, clientId));
    await tx
      .update(oauthAccessToken)
      .set({ revoked: now })
      .where(eq(oauthAccessToken.clientId, clientId));
    await tx
      .update(oauthRefreshToken)
      .set({ revoked: now })
      .where(eq(oauthRefreshToken.clientId, clientId));
  });
}

export async function revokeOAuthConsent(consentId: string) {
  const now = new Date();
  await db.transaction(async (tx) => {
    const [consent] = await tx
      .select()
      .from(oauthConsent)
      .where(eq(oauthConsent.id, consentId))
      .limit(1);
    if (!consent) return;

    await tx.delete(oauthConsent).where(eq(oauthConsent.id, consentId));
    if (consent.userId) {
      await tx
        .update(oauthAccessToken)
        .set({ revoked: now })
        .where(
          and(
            eq(oauthAccessToken.clientId, consent.clientId),
            eq(oauthAccessToken.userId, consent.userId),
          ),
        );
      await tx
        .update(oauthRefreshToken)
        .set({ revoked: now })
        .where(
          and(
            eq(oauthRefreshToken.clientId, consent.clientId),
            eq(oauthRefreshToken.userId, consent.userId),
          ),
        );
    }
  });
}

// ── Verificación de token opaco OAuth 2.1 (SHA-256 base64url) ───────

export function hashOAuthToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("base64url");
}

export interface OAuthAccessTokenRecord {
  tokenId: string;
  clientId: string;
  userId: string | null;
  scopes: string[];
  expiresAt: Date | null;
  revoked: Date | null;
  clientName: string | null;
  clientDisabled: boolean | null;
  userName: string | null;
  userRole: string | null;
}

export async function lookupOAuthAccessToken(
  rawToken: string,
): Promise<OAuthAccessTokenRecord | null> {
  const hashed = hashOAuthToken(rawToken);
  const [row] = await db
    .select({
      tokenId: oauthAccessToken.id,
      clientId: oauthAccessToken.clientId,
      userId: oauthAccessToken.userId,
      scopes: oauthAccessToken.scopes,
      expiresAt: oauthAccessToken.expiresAt,
      revoked: oauthAccessToken.revoked,
      clientName: oauthClient.name,
      clientDisabled: oauthClient.disabled,
      userName: user.name,
      userRole: user.role,
    })
    .from(oauthAccessToken)
    .innerJoin(oauthClient, eq(oauthAccessToken.clientId, oauthClient.clientId))
    .leftJoin(user, eq(oauthAccessToken.userId, user.id))
    .where(eq(oauthAccessToken.token, hashed))
    .limit(1);

  return row ?? null;
}

export async function getUserById(userId: string): Promise<{
  id: string;
  name: string;
  email: string;
  role: string;
} | null> {
  const [row] = await db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row ?? null;
}
