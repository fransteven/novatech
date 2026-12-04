import { revalidatePath } from "next/cache";

export type RevalidateDomain =
  | "sales"
  | "purchases"
  | "layaways"
  | "loans"
  | "cash"
  | "expenses"
  | "inventory"
  | "customers"
  | "creditors"
  | "policies"
  | "all";

const DOMAIN_PATHS: Record<RevalidateDomain, readonly string[]> = {
  sales: ["/sales", "/pos", "/inventory", "/cash", "/dashboard", "/profits", "/garantias"],
  purchases: ["/purchases", "/inventory", "/catalog", "/cash", "/dashboard"],
  layaways: ["/layaways", "/inventory", "/cash", "/dashboard", "/profits", "/garantias"],
  loans: ["/prestamos", "/cash", "/dashboard", "/profits"],
  cash: ["/cash", "/dashboard", "/profits"],
  expenses: ["/expenses", "/cash", "/dashboard", "/profits"],
  inventory: ["/inventory", "/catalog", "/pos", "/dashboard"],
  customers: ["/pos", "/layaways", "/prestamos", "/sales"],
  creditors: ["/acreedores", "/cash", "/dashboard"],
  policies: ["/settings/agentes", "/pos", "/layaways"],
  all: [
    "/dashboard",
    "/pos",
    "/sales",
    "/purchases",
    "/inventory",
    "/catalog",
    "/layaways",
    "/prestamos",
    "/acreedores",
    "/cash",
    "/expenses",
    "/profits",
    "/garantias",
    "/settings/agentes",
  ],
};

/**
 * Revalida las rutas afectadas por una mutación.
 * Silencia el error cuando se invoca fuera de un request Next.js (tests, scripts CLI).
 */
export function revalidateDomains(...domains: RevalidateDomain[]): void {
  const unique = new Set<string>();
  for (const domain of domains) {
    for (const path of DOMAIN_PATHS[domain]) {
      unique.add(path);
    }
  }
  for (const path of unique) {
    try {
      revalidatePath(path);
    } catch {
      // Fuera del runtime de Next.js (vitest, tsx scripts): ignorar
    }
  }
}
