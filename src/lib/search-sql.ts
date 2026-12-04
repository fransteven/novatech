import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/**
 * Quita tildes/diacríticos, normaliza espacios y convierte a minúsculas en JS.
 * Espejo determinístico de `unaccent(lower(...))` en PostgreSQL.
 */
export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Divide una consulta en tokens alfanuméricos normalizados (sin tildes). */
export function tokenizeSearchQuery(query: string): string[] {
  return normalizeSearchText(query)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

/** Extrae solo dígitos de un teléfono o documento. */
export function extractDigits(value: string): string {
  return value.replace(/[^0-9]/g, "");
}

/** Teléfono sin separadores en SQL: solo dígitos 0-9. */
export function normalizedPhoneSql(column: AnyColumn): SQL {
  return sql`REGEXP_REPLACE(COALESCE(${column}, ''), '[^0-9]', '', 'g')`;
}

/** Serial sin espacios ni guiones, en mayúsculas (espejo de `serialSearchKey`). */
export function normalizedSerialSql(column: AnyColumn): SQL {
  return sql`UPPER(REPLACE(REPLACE(COALESCE(${column}, ''), ' ', ''), '-', ''))`;
}

/** Texto en minúsculas sin acentos usando la extensión PostgreSQL `unaccent`. */
export function unaccentLowerSql(column: AnyColumn): SQL {
  return sql`LOWER(unaccent(COALESCE(${column}, '')))`;
}
