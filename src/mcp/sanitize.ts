const SENSITIVE_KEY_PATTERN =
  /(password|secret|token|authorization|apikey|api_key|cookie|credential)/i;

const MAX_STRING_LEN = 500;
const MAX_DEPTH = 6;

/**
 * Redacta claves sensibles y trunca cadenas largas antes de guardar
 * `inputRedacted` en `agent_activity`.
 */
export function redactSensitiveInput(
  value: unknown,
  depth = 0,
): Record<string, unknown> {
  const sanitized = sanitizeValue(value, depth);
  if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
    return sanitized as Record<string, unknown>;
  }
  return { value: sanitized };
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_DEPTH) return "[truncated]";

  if (typeof value === "string") {
    if (value.length > MAX_STRING_LEN) {
      return `${value.slice(0, MAX_STRING_LEN)}…[+${value.length - MAX_STRING_LEN} chars]`;
    }
    return value;
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Formatea una fecha YYYY-MM-DD o Date en texto humano Bogotá (ej. "jue 3 dic 2026")
 * conforme a R-GEN-01 para que el modelo y el socio nunca confundan día/mes.
 */
export function formatBogotaHumanDate(date: Date | string): string {
  const d =
    typeof date === "string"
      ? /^\d{4}-\d{2}-\d{2}$/.test(date.trim())
        ? new Date(`${date.trim()}T12:00:00-05:00`)
        : new Date(date)
      : date;

  if (Number.isNaN(d.getTime())) return String(date);

  return new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(d);
}

/** Parsea una fecha ISO string (YYYY-MM-DD o ISO completo) anclada a mediodía Bogotá si es solo fecha. */
export function parseBogotaIsoDate(value: string): Date | null {
  const clean = value.trim();
  if (!clean) return null;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(clean)
    ? new Date(`${clean}T12:00:00-05:00`)
    : new Date(clean);
  return Number.isNaN(d.getTime()) ? null : d;
}
