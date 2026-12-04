import { z } from "zod";
import { BRAND } from "@/config/brand";
import { AUTH_BASE_URL } from "@/lib/auth";
import { getRegisteredTools } from "./registry";
import { ensureAllMcpToolsRegistered } from "./server";

/**
 * Emite una especificación OpenAPI 3.1 completa directamente desde el registro
 * único de herramientas MCP (`src/mcp/registry.ts`) para agentes sin MCP nativo
 * (Custom GPT Actions, runners HTTP, etc.).
 */
export function buildAgentOpenApiSpec(baseUrl: string = AUTH_BASE_URL) {
  ensureAllMcpToolsRegistered();
  const origin = baseUrl.replace(/\/+$/, "");
  const paths: Record<string, unknown> = {};

  for (const tool of getRegisteredTools()) {
    const jsonSchema = z.toJSONSchema(tool.inputSchema);
    paths[`/api/agent/tools/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        description: tool.description,
        tags: [tool.category],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: jsonSchema,
            },
          },
        },
        responses: {
          "200": {
            description: "Resultado estructurado de la herramienta",
            content: {
              "application/json": {
                schema: { type: "object", additionalProperties: true },
              },
            },
          },
          "401": { description: "No autenticado" },
          "403": { description: "Permiso insuficiente o usuario no admin" },
          "422": { description: "Regla de negocio bloqueada o argumentos inválidos" },
        },
      },
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${BRAND.name} Agent Tools API`,
      version: "1.0.0",
      description: `Especificación OpenAPI generada automáticamente desde el registro único MCP de ${BRAND.name}.`,
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: `API Key (${BRAND.slug}_*) u OAuth 2.1 access token`,
        },
      },
    },
    paths,
  };
}
