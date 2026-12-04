import { db } from "@/db";
import { customers } from "@/db/schema";
import { eq, or, ilike, and, sql, type SQL } from "drizzle-orm";
import { CustomerInput } from "@/lib/validators/customer-validator";
import {
  extractDigits,
  normalizeSearchText,
  normalizedPhoneSql,
  tokenizeSearchQuery,
  unaccentLowerSql,
} from "@/lib/search-sql";
import type { ServiceContext } from "./service-context";

export const createCustomer = async (
  data: CustomerInput,
  ctx?: ServiceContext,
) => {
  const executor = ctx?.tx ?? db;
  const [newCustomer] = await executor
    .insert(customers)
    .values({
      documentId: data.documentId,
      name: data.name,
      phone: data.phone || null,
      email: data.email || null,
    })
    .returning();

  return newCustomer;
};

/**
 * Puntaje determinístico en memoria para rankear coincidencias de clientes
 * sin tildes, por tokens ("Lina Paz" → "Lina María Paz"), cédula o dígitos de teléfono.
 */
export function scoreCustomerCandidate(
  candidate: {
    name: string;
    documentId: string | null;
    phone: string | null;
  },
  rawQuery: string,
): number {
  const cleanQuery = rawQuery.trim();
  if (!cleanQuery) return 0;

  const normQuery = normalizeSearchText(cleanQuery);
  const normName = normalizeSearchText(candidate.name);
  const normDoc = normalizeSearchText(candidate.documentId ?? "");
  const queryDigits = extractDigits(cleanQuery);
  const phoneDigits = extractDigits(candidate.phone ?? "");
  const docDigits = extractDigits(candidate.documentId ?? "");

  if (normDoc === normQuery || (queryDigits.length >= 4 && docDigits === queryDigits)) {
    return 100;
  }
  if (queryDigits.length >= 7 && phoneDigits.endsWith(queryDigits)) {
    return 95;
  }
  if (normName === normQuery) {
    return 92;
  }

  const tokens = tokenizeSearchQuery(cleanQuery);
  if (tokens.length === 0) return 0;

  const nameTokens = tokenizeSearchQuery(candidate.name);
  let matchedTokens = 0;
  let exactTokenMatches = 0;
  for (const tok of tokens) {
    if (nameTokens.includes(tok)) {
      matchedTokens++;
      exactTokenMatches++;
    } else if (
      nameTokens.some((nt) => nt.startsWith(tok) || nt.includes(tok)) ||
      normDoc.includes(tok) ||
      (tok.length >= 4 && phoneDigits.includes(tok))
    ) {
      matchedTokens++;
    }
  }

  if (matchedTokens === tokens.length) {
    // Todos los tokens coinciden (ej. "Lina Paz" → "Lina María Paz")
    return 75 + Math.min(15, exactTokenMatches * 5);
  }
  if (matchedTokens > 0) {
    return Math.round((matchedTokens / tokens.length) * 60);
  }
  return 0;
}

/**
 * Búsqueda inteligente de clientes: soporta tokens sin tildes ("Lina Paz" → "Lina María Paz"),
 * cédula parcial/exacta y teléfono normalizado (solo dígitos).
 * Intenta usar `unaccent` + `pg_trgm` en PostgreSQL y cae graciosamente a búsqueda
 * por tokens + ranking en JS si las extensiones no estuvieran habilitadas.
 */
export const searchCustomers = async (query: string, limit = 10) => {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    return await db.select().from(customers).limit(limit);
  }

  const tokens = tokenizeSearchQuery(cleanQuery);
  const queryDigits = extractDigits(cleanQuery);
  const phoneCol = normalizedPhoneSql(customers.phone);

  try {
    const branches: SQL[] = [];

    // 1. Todos los tokens deben coincidir en nombre (sin acentos)
    if (tokens.length > 0) {
      const nameExpr = unaccentLowerSql(customers.name);
      const tokenAnds = tokens.map((tok) => sql`${nameExpr} LIKE ${`%${tok}%`}`);
      branches.push(and(...tokenAnds)!);
    }

    // 2. Coincidencia por documento (cédula / FIC-)
    branches.push(ilike(customers.documentId, `%${cleanQuery}%`));

    // 3. Coincidencia por dígitos de teléfono
    if (queryDigits.length >= 4) {
      branches.push(sql`${phoneCol} LIKE ${`%${queryDigits}%`}`);
    }

    // 4. Similaridad trigram en nombre (tolera typos leves)
    const normQ = normalizeSearchText(cleanQuery);
    if (normQ.length >= 3) {
      branches.push(sql`similarity(${unaccentLowerSql(customers.name)}, ${normQ}) >= 0.3`);
    }

    const candidates = await db
      .select()
      .from(customers)
      .where(or(...branches))
      .limit(Math.max(limit * 3, 30));

    return candidates
      .map((c) => ({ c, score: scoreCustomerCandidate(c, cleanQuery) }))
      .sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name))
      .slice(0, limit)
      .map((x) => x.c);
  } catch {
    // Fallback sin extensiones unaccent/pg_trgm: tokenización por ILIKE + ranking en JS
    const fallbackBranches: SQL[] = [
      ilike(customers.documentId, `%${cleanQuery}%`),
    ];
    if (queryDigits.length >= 4) {
      fallbackBranches.push(sql`${phoneCol} LIKE ${`%${queryDigits}%`}`);
    }
    for (const tok of tokens) {
      fallbackBranches.push(ilike(customers.name, `%${tok}%`));
    }

    const candidates = await db
      .select()
      .from(customers)
      .where(or(...fallbackBranches))
      .limit(100);

    return candidates
      .map((c) => ({ c, score: scoreCustomerCandidate(c, cleanQuery) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.c.name.localeCompare(b.c.name))
      .slice(0, limit)
      .map((x) => x.c);
  }
};

export const getCustomerById = async (id: string) => {
  const result = await db
    .select()
    .from(customers)
    .where(eq(customers.id, id))
    .limit(1);

  return result[0] || null;
};

export const updateCustomer = async (
  id: string,
  data: Partial<CustomerInput>,
  ctx?: ServiceContext,
) => {
  const executor = ctx?.tx ?? db;
  const [updated] = await executor
    .update(customers)
    .set({
      ...(data.documentId !== undefined && { documentId: data.documentId }),
      ...(data.name !== undefined && { name: data.name }),
      ...(data.phone !== undefined && { phone: data.phone || null }),
      ...(data.email !== undefined && { email: data.email || null }),
    })
    .where(eq(customers.id, id))
    .returning();

  return updated || null;
};
