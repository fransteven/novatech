"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getSessionUser, requireAdmin } from "@/lib/auth-guard";
import * as agentService from "@/services/agent-service";
import * as policyService from "@/services/policy-service";
import { BUSINESS_CONTEXT_TOPICS } from "@/lib/business-rules/catalog";

const createApiKeySchema = z.object({
  name: z.string().min(2, "Nombre requerido (mín. 2 caracteres)").max(32),
  clientName: z.string().min(2, "Nombre del cliente requerido").max(60),
  permission: z.enum(["read", "write"]).default("read"),
  expiresInDays: z.coerce.number().int().min(1).max(365).optional().nullable(),
});

export async function createAgentApiKeyAction(input: unknown) {
  try {
    const admin = await requireAdmin();
    const parsed = createApiKeySchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false as const,
        error: parsed.error.issues[0]?.message ?? "Datos inválidos",
      };
    }

    const created = await agentService.createAdminApiKey({
      userId: admin.id,
      name: parsed.data.name,
      clientName: parsed.data.clientName,
      permission: parsed.data.permission,
      expiresInDays: parsed.data.expiresInDays ?? null,
    });

    revalidatePath("/settings/agentes");
    return {
      success: true as const,
      data: {
        id: created.id,
        key: created.key,
        name: created.name,
        start: created.start,
      },
    };
  } catch (error) {
    console.error("Error creating agent API key:", error);
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error creando API Key",
    };
  }
}

export async function revokeAgentApiKeyAction(keyId: string) {
  try {
    await requireAdmin();
    await agentService.revokeAdminApiKey(keyId);
    revalidatePath("/settings/agentes");
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error revocando API Key",
    };
  }
}

export async function deleteAgentApiKeyAction(keyId: string) {
  try {
    await requireAdmin();
    await agentService.deleteAdminApiKey(keyId);
    revalidatePath("/settings/agentes");
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error eliminando API Key",
    };
  }
}

const knowledgeSchema = z.object({
  id: z.string().uuid().optional(),
  topic: z
    .enum(["general", ...BUSINESS_CONTEXT_TOPICS] as [string, ...string[]])
    .default("general"),
  title: z.string().min(2, "Título requerido").max(120),
  content: z.string().min(3, "Contenido requerido").max(4000),
  isActive: z.boolean().optional().default(true),
});

export async function upsertAgentKnowledgeAction(input: unknown) {
  try {
    const admin = await requireAdmin();
    const parsed = knowledgeSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false as const,
        error: parsed.error.issues[0]?.message ?? "Datos inválidos",
      };
    }

    const row = await agentService.upsertAgentKnowledge({
      ...parsed.data,
      updatedBy: admin.id,
    });
    revalidatePath("/settings/agentes");
    return { success: true as const, data: row };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error guardando conocimiento",
    };
  }
}

export async function deleteAgentKnowledgeAction(id: string) {
  try {
    await requireAdmin();
    await agentService.deleteAgentKnowledge(id);
    revalidatePath("/settings/agentes");
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error eliminando conocimiento",
    };
  }
}

export async function revokeOAuthClientAction(clientId: string) {
  try {
    await requireAdmin();
    await agentService.revokeOAuthClient(clientId);
    revalidatePath("/settings/agentes");
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error revocando cliente OAuth",
    };
  }
}

export async function revokeOAuthConsentAction(consentId: string) {
  try {
    await requireAdmin();
    await agentService.revokeOAuthConsent(consentId);
    revalidatePath("/settings/agentes");
    return { success: true as const };
  } catch (error) {
    return {
      success: false as const,
      error: error instanceof Error ? error.message : "Error revocando consentimiento",
    };
  }
}

const oauthClientIdSchema = z.string().min(1).max(255);

/**
 * Nombre y estado del cliente OAuth para la pantalla de consentimiento.
 * Requiere sesión; devuelve null si no hay sesión o el cliente no existe.
 */
export async function getOAuthConsentClientInfoAction(clientId: unknown) {
  const user = await getSessionUser();
  if (!user) return null;
  const parsed = oauthClientIdSchema.safeParse(clientId);
  if (!parsed.success) return null;
  try {
    return await agentService.getOAuthClientDisplayInfo(parsed.data);
  } catch (error) {
    console.error("getOAuthConsentClientInfoAction failed:", error);
    return null;
  }
}

export async function getAgentSettingsDashboardData() {
  await requireAdmin();
  const [apiKeys, oauth, policies, knowledge, activity] = await Promise.all([
    agentService.listAdminApiKeys().catch(() => []),
    agentService
      .listOAuthClientsAndConsents()
      .catch(() => ({ clients: [], consents: [] })),
    policyService.getAllPolicies(),
    agentService.listAgentKnowledge(false),
    agentService.listAgentActivity({ limit: 80 }).catch(() => []),
  ]);

  return {
    apiKeys,
    oauthClients: oauth.clients,
    oauthConsents: oauth.consents,
    policies,
    knowledge,
    activity,
  };
}
