export class McpDomainError extends Error {
  public readonly code: string;
  public readonly ruleId?: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: string = "DOMAIN_ERROR",
    options?: { ruleId?: string; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "McpDomainError";
    this.code = code;
    this.ruleId = options?.ruleId;
    this.details = options?.details;
  }
}

const PG_ERROR_REGEX =
  /(postgres|drizzle|syntax error|relation "|column "|duplicate key|23505|23503|22P02|ECONNREFUSED|timeout)/i;

/**
 * Sanitiza cualquier error antes de devolverlo al cliente MCP para nunca
 * filtrar detalles internos de SQL, tablas o credenciales.
 */
export function sanitizeMcpError(error: unknown): {
  code: string;
  message: string;
  ruleId?: string;
  details?: Record<string, unknown>;
} {
  if (error instanceof McpDomainError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.ruleId ? { ruleId: error.ruleId } : {}),
      ...(error.details ? { details: error.details } : {}),
    };
  }

  if (error instanceof Error) {
    if (PG_ERROR_REGEX.test(error.message)) {
      return {
        code: "INTERNAL_ERROR",
        message: "Ocurrió un error interno de base de datos al procesar la solicitud.",
      };
    }
    return {
      code: "OPERATION_FAILED",
      message: error.message || "Error al ejecutar la herramienta.",
    };
  }

  return {
    code: "UNKNOWN_ERROR",
    message: "Error inesperado al ejecutar la herramienta.",
  };
}
