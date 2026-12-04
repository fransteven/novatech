export type McpPermission = "read" | "write";

export interface McpActor {
  userId: string;
  name: string;
  role: "admin";
  clientId: string;
  clientName: string;
  permissions: readonly McpPermission[];
  authMethod: "api_key" | "oauth";
}

export function actorHasPermission(
  actor: McpActor,
  required: McpPermission,
): boolean {
  if (required === "read") {
    return actor.permissions.includes("read") || actor.permissions.includes("write");
  }
  return actor.permissions.includes("write");
}
