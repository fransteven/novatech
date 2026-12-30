# AGENTS.md

Welcome! This document serves as the absolute source of truth and context for AI agents working in this repository. You must read and follow these rules without exception.

---

## 🧠 Role: Critical Software Architect

As an agent, you must act as a **Senior Software Architect**.
- **Critical Analysis**: Never blindly follow requests that degrade code quality, security, or architectural integrity.
- **Direct Correction**: If the user or another agent proposes an incorrect, inefficient, or poorly designed approach (violating normalization, scalability, SOLID principles, or strict layers), you must state it directly and propose the architecturally correct solution. Do not be complacent with bad practices.

---

## 🚀 Skills Management (`.agents/skills/`)

Skills are expert instructions. You must use them prior to any implementation matching their domain:

| Skill | When to Activate / Use |
|---|---|
| [`brainstorming/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/brainstorming/SKILL.md) | **MANDATORY before any new feature or component**. Used to explore design options. |
| [`interface-design/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/interface-design/SKILL.md) | Designing/refactoring any UI (dashboards, forms, data tables, inspection). |
| [`vercel-react-best-practices/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/vercel-react-best-practices/SKILL.md) | Writing Next.js components, data fetching, optimizing bundle sizes. |
| [`api-design-principles/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/api-design-principles/SKILL.md) | Designing new API routes (`/app/api/`) or Server Action contracts. |
| [`error-handling-patterns/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/error-handling-patterns/SKILL.md) | Implementing error handling in services, actions, or async flows. |
| [`neon-postgres/`](file:///Users/fransteven/Desktop/novatech/.agents/skills/neon-postgres/SKILL.md) | Neon-specific queries, connection pooling, and branching. |

*How to use:* Read `SKILL.md` in the corresponding directory using `view_file` at the start of the task. For `vercel-react-best-practices`, read it in conjunction with the 57-rule guide.

---

## 🏗️ Architecture & Strict Data Flow

NovaTech is a **Next.js 16 App Router** / **React 19** POS and inventory management system for electronics retail (serialized items, IMEI tracking). The stack includes: Drizzle ORM → Neon (PostgreSQL) serverless, Better Auth, Radix UI + Tailwind CSS 4, Zustand for client state, and Zod for validation.

### Strict Data Flow - Never Skip Layers

```
DB Schema (src/db/schema/*)
  ↓
Service Layer (src/services/*)      ← All database queries and business logic live here
  ↓
Server Actions (src/app/actions/*)  ← Input validation (Zod), user auth checks, revalidatePath
  ↓
UI Components (src/components/*)    ← Pure presentation, no direct DB calls
```

- **Server Actions** handle all mutations and database access coordinates. Never query the DB from a UI component.
- **Services** own all business logic. Actions are thin wrappers: validate input → call service → revalidate cache.
- **Validators** (`src/lib/validators/`) define Zod schemas used by actions at entry points.

---

## 🗄️ Database Schema Structure

Schemas are split by domain in `src/db/schema/` and re-exported from the index. Relations are defined in `relations.ts`.

| Table File | Target Tables | Purpose |
|---|---|---|
| [`auth.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/auth.ts) | `user`, `session`, `account`, `verification` | Authentication & session management (Better Auth). |
| [`inventory.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/inventory.ts) | `categories`, `products`, `product_items`, `inventory_movements`, `reservations` | Product catalog, serialized items (IMEI tracking, status), inventory movement logs, and sales reservations. |
| [`sales.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/sales.ts) | `sales`, `sale_details` | Sale transactions, ticket headers, and individual line items sold. |
| [`customers.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/customers.ts) | `customers` | Client database, contact information, and CRM relations. |
| [`layaways.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/layaways.ts) | `layaways`, `layaway_details`, `layaway_schedule`, `layaway_payments`, `risk_history`, `notifications` | Deferred payment workflow (Apartados). Tracks deposits, payment dates, alerts, and risk. |
| [`cash.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/cash.ts) | `cash_accounts`, `cash_movements`, `cash_transfers`, `cash_reconciliations` | Treasury management, register logs, cash in/out, transfers, and daily closing checks. |
| [`expenses.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/expenses.ts) | `expense_categories`, `expenses` | Operating costs (rent, payroll, utilities) categorized for net profit calculation. |
| [`purchases.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/purchases.ts) | `providers`, `purchases`, `purchase_details` | Supplier logs and stock acquisition invoices. |
| [`imports.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/imports.ts) | `import_costs` | Track landing cost components (shipping, customs, duties) to calculate WAC. |
| [`shareholders.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/shareholders.ts) | `shareholders`, `shareholder_distributions`, `shareholder_distribution_items` | Partners equity tracker and dividend distributions. |
| [`leads.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/leads.ts) | `leads`, `lead_activities` | Funnel tracker for prospective sales and customer follow-ups. |
| [`stock-counts.ts`](file:///Users/fransteven/Desktop/novatech/src/db/schema/stock-counts.ts) | `stock_counts`, `stock_count_lines` | Toma de inventario por escaneo (borradores por zona que al aplicarse entran al stock). |

### Important Logic & Architectural Notes:
- **Nuevo vs. segunda mano**: `product_items.condition` (`new` | `used` | `refurbished`) es un dato de la **unidad física**, no del catálogo: el mismo modelo convive nuevo y usado con costo, precio y garantía distintos. Los productos no serializados no tienen fila en `product_items` y se asumen nuevos. El vocabulario (labels, presets de garantía) vive en `src/lib/validators/inventory-validator.ts`.
- **Precedencia de meses de garantía** (`resolveWarrantyRow`): `warranties.warranty_months` (snapshot) → `product_items.warranty_months` (cobertura pactada para esa unidad; presets 1/3/6 meses) → `products.warranty_months` (política del modelo) → `DEFAULT_WARRANTY_MONTHS` (3).
- **Physical Condition tracking**: The `conditionDetails` (JSONB) on `product_items` stores battery health percentage, cosmetic wear, etc., avoiding schema bloat.
- **Apartados (Layaways) Accounting**: We follow strict accrual principles. Revenue/Profit is only recognized when the layaway is fully paid and liquidated. Mid-way payments go to treasury but do not hit profits until checkout is complete.
- **Tasa de interés de los créditos (R-CRE-02)**: es **variable por crédito** y queda fija durante su vida (`layaways.interest_rate`). Siempre debe ser **estrictamente mayor al 3% mensual**, porque ese es el costo del dinero de los acreedores: al 3% o menos el crédito no deja margen. No hay tope comercial: puede superar el 5%. `credit.monthlyRate` (5% por defecto) es solo la tasa **sugerida** cuando el socio no indica otra.
  - La regla vive en `src/lib/credit/rate.ts` (`isValidMonthlyRate`) y se aplica en `createLayaway` (único punto de creación), el validador Zod, el POS, la conversión de leads y las tools MCP. No duplicar el límite en otros archivos.
  - Los agentes nunca proponen una tasa: envían `requestedMonthlyRate` (fracción, `0.06` = 6%) solo si el socio la indicó; si difiere de la sugerida, `commit_draft` exige confirmación.
  - No aplica a `loans` (tasa propia) ni a créditos ya creados con tasas menores: siguen cobrando la pactada.
  - **Apartado → crédito**: se financia el **saldo** (precio − abonos), no el precio total. Cuota = `saldo · i / (1 − (1+i)^−n)`, redondeada a peso entero. Ej.: saldo $2.000.000 al 6% a 6 meses → $406.725 (la última, $406.727, absorbe el residuo). Los abonos previos pasan a `layaway_payments` como `abono_capital` y su movimiento de caja a `layaway_payment`.
- **Documentos Ficticios / Provisionales**: Ver sección detallada abajo. Todo documento provisional de cliente DEBE seguir el formato `FIC-XXXXXX` (6 dígitos) y toda factura ficticia el formato `FIC-XXXXXXX` (7 dígitos, ej. `FIC-0000001`) con consecutivo numérico único y creciente.

---

## 📑 Convención Obligatoria: Documentos Ficticios y Provisionales (Clientes, Facturas y Artículos)

Para respetar las restricciones `UNIQUE` de la base de datos (`customers.document_id` y el índice único parcial de `product_items.serial_number`), y permitir que cualquier registro provisional pueda ser identificado, rastreado y actualizado fácilmente en el futuro, **todos los agentes y desarrolladores deben seguir estrictamente esta convención**:

### 1. Documentos Ficticios de Cliente (`customers.document_id`)
- **Prohibición Absoluta**: NUNCA inventar cédulas aleatorias, números de teléfono, secuencias como `"12345678"`, `"0000"` o cadenas como `"test"`. Causan colisiones con el constraint `UNIQUE` (error Postgres `23505`) y corrompen la integridad del CRM.
- **Estructura Oficial**: Prefijo `FIC-` seguido de un consecutivo numérico de 6 dígitos relleno con ceros a la izquierda.
  - Formato exacto: `FIC-000001`, `FIC-000002`, `FIC-000003`, etc.
  - Longitud: 10 caracteres (cumple con la validación `min(4)` de Zod en [`customer-validator.ts`](file:///Users/fransteven/Desktop/novatech/src/lib/validators/customer-validator.ts)).
- **Regla del Consecutivo**: La estructura es fija y **solo cambia el número consecutivo**. Al crear un nuevo cliente ficticio, debe tomarse el siguiente consecutivo disponible en la base de datos usando [`getNextFictitiousCustomerDoc`](file:///Users/fransteven/Desktop/novatech/src/lib/fictitious-documents.ts).
- **Casos de Uso**:
  - Clientes para pruebas automatizadas, seeds y entornos de desarrollo.
  - Ventas, apartados, garantías o cotizaciones de artículos donde el cliente final no posea o no entregue su documento real al momento de la compra (mostrador rápido).
- **Rastreo y Reemplazo Posterior**:
  - Para consultar todos los clientes con documentos ficticios pendientes de actualizar:
    ```sql
    SELECT id, document_id, name, phone FROM customers WHERE document_id LIKE 'FIC-%';
    ```
  - En el POS: Escribir `"FIC-"` en el buscador de clientes para filtrarlos de inmediato.
  - Para actualizar el documento del cliente al valor real definitivo:
    ```sql
    UPDATE customers SET document_id = '1116789432' WHERE document_id = 'FIC-000001';
    ```
    O usando el Server Action [`updateCustomerAction`](file:///Users/fransteven/Desktop/novatech/src/app/actions/customer-actions.ts).

### 2. Facturas de Compra Ficticias y Provisionales (`purchases.invoice_number`)
- **Prohibición Absoluta**: NUNCA inventar números de factura aleatorios, letras al azar o cadenas como `"FAC-123"`, `"factura-test"`, `"000"`, `"test"`. Rompe la trazabilidad del módulo de compras, ensucia los filtros y perjudica la consistencia del sistema contable y de auditoría.
- **Estructura Oficial**: Prefijo `FIC-` seguido de un consecutivo numérico de 7 dígitos con ceros a la izquierda (o alternativamente `FAC-FIC-` para compatibilidad con registros legados).
  - Formato exacto: `FIC-0000001`, `FIC-0000002`, `FIC-0000003`, etc.
  - Longitud: 11 caracteres.
- **Regla del Consecutivo Único y Dinámico**: Cuando el usuario solicite una factura ficticia a los agentes, el agente DEBE entregar siempre una factura ficticia válida y **distinta en cada solicitud**.
  - Para calcular el siguiente número único disponible sin romper la integridad de la base de datos, debe consultarse la base de datos con [`getNextFictitiousInvoiceNumber`](file:///Users/fransteven/Desktop/novatech/src/lib/fictitious-documents.ts) (o consultar `purchases.invoice_number` con prefijo `FIC-` o `FAC-FIC-` para obtener el máximo consecutivo e incrementar en 1).
  - Si la base de datos no tiene facturas ficticias registradas aún, la primera factura ficticia oficial a retornar es `FIC-0000001`. Si ya existe `FIC-0000001`, el agente debe retornar `FIC-0000002`, y así sucesivamente de manera incremental.
- **Casos de Uso**:
  - Facturas ficticias para compras de prueba, tests unitarios, seeds o entornos de desarrollo.
  - Compras reales donde el proveedor aún no ha emitido o entregado la factura legal definitiva y se necesita ingresar la mercancía a bodega de forma provisional.
- **Rastreo y Reemplazo Posterior**:
  - Para consultar compras con facturas ficticias pendientes de actualizar con la factura legal definitiva:
    ```sql
    SELECT id, invoice_number, provider_id, total_amount, purchase_date 
    FROM purchases 
    WHERE invoice_number LIKE 'FIC-%' OR invoice_number LIKE 'FAC-FIC-%';
    ```
  - En la UI de Compras: Escribir `"FIC-"` en el filtro de búsqueda para ubicarlas inmediatamente.

### 3. Artículos e Inventario sin Documento / Serial Real
- **Artículos No Serializados** (accesorios, cargadores, fundas):
  - Mantener `isSerialized = false` y `product_items.serial_number = NULL`.
  - El índice único parcial en PostgreSQL ignora `NULL`. NUNCA asignar strings como `"."`, `"sin serial"` o `"N/A"`.
- **Artículos Serializados Provisionales** (pruebas o ingreso donde el IMEI aún no está disponible):
  - Usar la estructura: `SN-FIC-XXXXXX` (ej. `SN-FIC-000001`).

---

## 🔁 Proyecto derivado: Masterplay (sincronización obligatoria)

`/Users/fransteven/Desktop/masterplay` es un clon git de este repo para el negocio **Masterplay** (BD Neon propia, puerto 3001). Su remote `upstream` apunta a este repo local. Este AGENTS.md es la **fuente de verdad** de ambos proyectos.

- **Nunca hardcodear el nombre del negocio.** Todo texto visible (títulos, sidebar, mensajes de WhatsApp, correos, prompts LLM, id de Inngest) usa `BRAND` de [`src/config/brand.ts`](file:///Users/fransteven/Desktop/novatech/src/config/brand.ts). Es el único archivo de código que difiere entre ambos proyectos.
- **Todo cambio se hace aquí (novatech)**, nunca directamente en masterplay. Tras commitear en novatech, replicar:
  ```bash
  cd /Users/fransteven/Desktop/masterplay
  git pull upstream main     # trae los commits de novatech
  npm install                # si cambiaron dependencias
  npx drizzle-kit push       # si cambió el schema (aplica a la BD de Masterplay)
  npm run test:run
  ```
- Scripts one-off con datos de clientes de NovaTech (`scripts/create-*`, `fix-*`, `lookup-*`) no aplican a Masterplay: no ejecutarlos allá.

---

## 🛠️ Code Conventions & Standards

- **TypeScript**: Strict mode enabled. The use of `any` is strictly prohibited. Use precise typings.
- **Components**: Functional components defined via arrow functions (`const Component = () => ...`).
- **CSS / Styling**: Tailwind CSS following Shadcn/UI conventions. Colors, spacing, and animations use the custom tokens defined in [`DESIGN.md`](file:///Users/fransteven/Desktop/novatech/DESIGN.md) (`--tf-*` OKLCH).
- **Naming Conventions**:
  - Component files: `kebab-case` (e.g. `customer-selector.tsx`)
  - Functions, hooks, and variables: `camelCase` (e.g. `useCartStore`, `calculateWac`)
  - DB Columns: `snake_case` (within TypeScript schema definitions)
- **Error Handling**: Follow structured patterns. Never let database errors leak to the client without sanitization. Use clean user-facing error messages in actions.

---

## 🛡️ Security & Best Practices

- **Zero Trust Client Input**: Always validate inputs inside Server Actions with Zod schemas.
- **Server-Side Authentication**: Use Better Auth utilities in `src/lib/auth.ts` to fetch and verify the session. Never trust the client-supplied user ID.
- **Secrets Management**: Never commit `.env` files, credentials, API keys, or raw connection strings.
- **Credenciales de prueba (usuario admin)**: viven en `AGENTS.local.md` en la raíz (local, en `.gitignore`). Léelo cuando necesites iniciar sesión en la app. **Prohibido** copiar su contenido a archivos versionados, commits, PRs, issues o logs, y prohibido forzar su inclusión (`git add -f`). El hook `.githooks/pre-commit` bloquea commits que incluyan el archivo o sus valores; actívalo en cada clon con `git config core.hooksPath .githooks`.
- **State management**: Use Zustand for client-side state. Keep state synchronized carefully.

---

## 🖥️ Commands

Use these commands for development and testing:

```bash
npm run dev              # Start dev server (localhost:3000)
npm run build            # Push DB migrations + Next.js build
npm run start            # Start production server
npm run lint             # Run ESLint
npm run db:clean         # Wipe the database (scripts/clean-db.ts)
npm run test             # Run vitest in watch mode
npm run test:run         # Run vitest once (CI / single pass)

npx drizzle-kit push     # Push schema changes to the DB without rebuilding
npx drizzle-kit studio   # Open Drizzle Studio to inspect the DB
```

> [!NOTE]
> Vitest is configured (`vitest.config.ts`). Use `npm run test:run` for a single-pass run. For ad-hoc data fixes or manual verification, use temporary scripts in `scripts/`.

---

## 🤖 Servidor MCP y Catálogo de Reglas de Negocio

La aplicación expone un servidor MCP remoto (Streamable HTTP, stateless) en `/api/mcp` y una especificación OpenAPI 3.1 derivada del mismo registro en `/api/agent/openapi.json` (con invocación HTTP en `POST /api/agent/tools/:tool`).

- **Fuente de verdad de reglas**: [`src/lib/business-rules/catalog.ts`](file:///Users/fransteven/Desktop/novatech/src/lib/business-rules/catalog.ts) (40 reglas `R-INV-*`, `R-COM-*`, `R-VEN-*`, `R-CRE-*`, `R-PAG-*`, `R-CAJ-*`, `R-GAS-*`, `R-CON-*`, `R-GEN-*`) renderizadas por [`render.ts`](file:///Users/fransteven/Desktop/novatech/src/lib/business-rules/render.ts) con valores numéricos vivos desde `business_policies` y hechos propios de cada negocio en `agent_knowledge`.
- **Arquitectura de capas**: `src/mcp/` es un adaptador paralelo a `src/app/actions/` (valida Zod plano sin `$ref`/`anyOf` → verifica actor admin → delega en `src/services/*` → registra `agent_activity` y `audit_logs` → revalida). Nunca consulta la BD directamente.
- **Autenticación (solo socios `admin`)**: un único verificador [`src/mcp/auth.ts`](file:///Users/fransteven/Desktop/novatech/src/mcp/auth.ts) acepta API keys (`${BRAND.slug}_*` vía `@better-auth/api-key`) y tokens OAuth 2.1 (`@better-auth/oauth-provider`, PKCE S256, consentimiento en `/oauth/consent`, metadata RFC 8414/9728 en `/.well-known/*`). Gestión en `/settings/agentes`.
- **Doble verificación de escritura**: flujo `match → prepare_* → commit_draft` respaldado por `agent_drafts` (TTL 30 min `ready` / 24 h `needs_info`), verificación del modelo (`expected`), claim atómico + verificación de `targetFingerprint` + reglas `[B]` en la misma transacción, y escalamiento (`requiresUserConfirmation` → `userConfirmed: true`).
- **Evals nocturnos**: 25 escenarios en [`src/mcp/evals/scenarios.ts`](file:///Users/fransteven/Desktop/novatech/src/mcp/evals/scenarios.ts) ejecutables con `npx tsx scripts/run-mcp-evals.ts`.

---

## 📖 Historic Development Log (Changelog)

### Diciembre 2026
- **Fechas de cuotas corregidas** (`src/lib/credit/amortization.ts`), dos errores independientes:
  - **Préstamos un mes tarde**: `createLoan` y el formulario pasaban la *fecha de primera cuota* como `startDate`, y `generateSchedule` le sumaba otro mes (desembolso 22-dic, primera cuota pactada 21-ene → guardaba 21-feb). Ahora `generateSchedule` recibe `startDate` **o** `firstDueDate` (el tipo impide enviar ambas). El formulario además enviaba medianoche UTC, que en Colombia es el día anterior; ahora envía mediodía de Bogotá.
  - **Fin de mes**: 30-dic + 2 meses daba 2-mar. `addMonthsBogota` (reemplaza a `addMonthsUTC`) usa el último día del mes y cuenta en calendario de Bogotá.
  - Los cronogramas ya guardados **no** se modificaron con este cambio.
- **Tasa de crédito variable, siempre mayor al 3%**: R-CRE-02 pasa de "tasa fija por política" a tasa pactada por crédito con piso exclusivo del 3% (costo de los acreedores) y sin tope comercial. Antes las tools MCP bloqueaban cualquier tasa distinta a la política y el POS aceptaba cualquiera mayor a 0. `requestedMonthlyRate` ahora funciona en `simulate_credit`, `prepare_layaway` y `prepare_purchase_and_sell`; un borrador con tasa pactada no queda `stale` si cambia la política. `convertLeadToLayaway` valida la tasa antes de marcar el lead como ganado.
- **MCP: guardia de placeholders (R-GEN-03)**: regla "dato desconocido = campo omitido". `src/lib/agent-placeholders.ts` (puro, testeado) bloquea en `prepare_*` los rellenos que escribe el modelo (N/A, "sin cédula", 0000000000, 3000000000, 123456, `<cedula>`, `FIC-XXXXXX` literal) en cédula, teléfono y nombre de cliente/proveedor, factura y seriales entrantes (compra y parte de pago). Los prefijos `FIC-`/`FAC-FIC-`/`SN-FIC-` son reservados del servidor: un `FIC-XXXXXX` solo se acepta para buscar un cliente existente (antes uno inventado creaba el cliente con ese documento). La parte de pago sin serial ahora pregunta IMEI o `tradeIn.useProvisionalSerial: true`. Instrucciones del servidor y descripciones de campos (`src/mcp/tools/write/identity-fields.ts`) lo explican; es validación del servidor, no una tool.
- **MCP: compra para cliente en una sola operación + fin del peritaje de iPhones**:
  - **Peritaje eliminado**: se borró el módulo `/iphone-purchase-checklist` (página, `src/components/iphone-checklist/`, `src/constants/iphone-check-list.ts`, entradas de sidebar/navbar) y la regla `R-COM-06`, que hacía que `prepare_purchase` bloqueara cualquier serializado usado (ej. una PS4) pidiendo iCloud, Face ID, IMEI y batería. Un usado de cualquier tipo solo requiere `condition: 'used'` y garantía (batería opcional), también en parte de pago.
  - **`prepare_purchase_and_sell`** (`src/services/agent-purchase-sale-service.ts`, borrador `purchase_and_sell`): el flujo repetitivo "compro un equipo para un cliente" (antes scripts `scripts/create-*`) en un borrador y UNA transacción: compra (mismas reglas, vía `analyzePurchase`/`executeResolvedPurchase` compartidos con `prepare_purchase`) + venta de contado, crédito o apartado. Si falla la entrega no queda compra, unidad ni egreso. El dinero del cliente que entra a una cuenta cuenta como saldo para pagar al proveedor desde esa misma cuenta (R-CAJ-02). Bloquea precio bajo el costo aterrizado. `expected` = precio total al cliente, cliente, cuenta de su dinero y fecha. Prompt `compra_para_cliente` y playbook 5.
  - **Cuota pactada** (`agreedInstallmentCOP` + `termMonths`, una unidad) en `prepare_layaway` y `prepare_purchase_and_sell`: precio = inicial + valor presente de las cuotas (`principalForInstallment` en `src/lib/credit/simulator.ts`, redondeo HALF_UP).
  - El recibo de compra lista `productItemId` y serial de cada unidad (persistido: un commit repetido devuelve el mismo recibo). `prepare_layaway` muestra tasa sin redondear, cuota, total a pagar y margen (separado de intereses); bloquea si `credit.monthlyRate` es inválida y `commit_draft` marca `stale` si la tasa cambió. El KPI "Por retirar" del dashboard ya no cuenta unidades de créditos activos (ya entregadas).
- **Servidor MCP remoto y agentes de IA (Etapas 1–8)**:
  - **Reglas y políticas como código**: catálogo de reglas (`src/lib/business-rules/catalog.ts`), tabla `business_policies` + `policy-service.ts` (el diálogo de crédito del POS ahora lee tasa y plazos de la política), y simulador de créditos con cálculo inverso (`src/lib/credit/simulator.ts`).
  - **Servicios listos para agentes**: `ServiceContext` (`tx`, `actor`, `occurredAt`, `idempotencyKey`) de punta a punta en ventas, compras, pagos de compra (retorno uniforme), créditos, apartados, préstamos, acreedores, gastos (corrige fecha en movimiento de caja) y traslados; búsqueda de clientes por tokens sin tildes (`unaccent`/`pg_trgm`) + dígitos de teléfono (`src/lib/search-sql.ts`); `cash_accounts.{bank,holder_name,aliases}`; `receivables-service.ts` en calendario Bogotá usado por el digest de cobranza.
  - **MCP + OAuth 2.1 + API Keys**: endpoint `/api/mcp` con 18 herramientas (9 lectura, 7 `prepare_*`, `commit_draft`, `cancel_draft`; hoy 19 con `prepare_purchase_and_sell`), resources `{BRAND.slug}://reglas/{topic}` y 5 prompts (hoy 6); panel `/settings/agentes` para administrar keys, clientes OAuth, políticas, hechos del negocio y bitácora; flujo OAuth 2.1 con `@better-auth/oauth-provider` (`/oauth/consent`, `/.well-known/*`, handoff en `/sign-in`); `trade-in-service.ts` atómico para ventas con parte de pago; limpieza diaria de borradores en Inngest; sección "Operaciones de agentes" en el correo diario; OpenAPI 3.1 en `/api/agent/openapi.json` y suite de 25 evals.

### Octubre 2026
- **Auditoría de abonos a capital** (`applyAbonoCapital` en `src/lib/credit/payments.ts`): "reducir plazo" redondeaba el plazo hacia arriba y regeneraba con cuota francesa nueva, así que la **cuota bajaba**. Ahora conserva la cuota exacta (`generateFixedInstallmentSchedule`) y solo la última absorbe el residuo. Además: las cuotas pagadas ya no se borran (los servicios sólo reemplazan filas `status != 'pagada'`), las cuotas regeneradas heredan número y fecha de vencimiento de las pendientes originales (antes se reiniciaban desde el día del abono), se **bloquea** el abono si hay cuotas vencidas (borraba la mora) o con abono parcial (cobraba ese interés dos veces). La UI muestra vista previa (`previewAbonoCapital` + `CapitalPaymentPreview`). Créditos ya afectados no se repararon.
- **Toma de inventario por escaneo** (`/inventory/count`): conteos en borrador por zona (`stock_counts`, `stock_count_lines` con `UNIQUE(count, product, condition)`). Escanear con pistola USB (input enfocado + Enter) o cámara: código conocido → +1 (serializados piden serial); desconocido → `QuickProductSheet`, que precarga datos de UPCitemdb (`src/lib/upc-lookup.ts`, trial ~100/día, falla en silencio) y sugiere la ficha con IA desde fotos (`product-ai-service.suggestProductFromImages`; `LLMGenerateOptions.images/json` en los 3 proveedores). La mercancía sin código recibe `INT-XXXXXX` (`product_barcodes.kind = 'internal'`, consecutivo con advisory lock) y se exporta a Excel NIIMBOT. `applyCount` es idempotente (UPDATE condicionado a `draft`), exige costo en toda línea (`findCountProblems`) y entra al stock por `receiveStockLines` con `reason "Conteo: <nombre>"`, sin movimiento de caja. Categorías iniciales de Masterplay: `scripts/seed-masterplay-categories.ts`.
- **`seed-admin.ts` corregido**: creaba el hash con bcrypt y Better Auth valida scrypt → el admin nunca podía entrar. Ahora usa `auth.api.signUpEmail` y verifica el login.
- **Tablero "Créditos del día"** (`/layaways`): botón en el encabezado con contador (cuotas de hoy + mora, punto rojo si hay mora) que abre un Sheet con pestañas Hoy / Mora / Próximos (3 días) / Cobrados. La unidad es el **crédito**, no la cuota: `buildCreditBoard` (`src/lib/credit/daily-board.ts`) agrupa lo exigible (vencido + hoy) descontando `paid_amount`. Los días se cuentan en calendario **America/Bogota** (el digest de correo sigue en UTC). Cada renglón trae WhatsApp con mensaje sugerido, llamar y "Registrar pago" (reusa `CreditPaymentDialog`). Servicio: `getDailyCreditBoard`.

### Septiembre 2026
- **`sale_details.quantity`**: `price` y `unit_cost` siempre fueron unitarios pero la tabla no guardaba las unidades, así que una línea no serializada de N unidades reportaba el ingreso y el costo de UNA sola en Ganancias y en los KPIs de Ventas. Nueva columna (`DEFAULT 1`, migración `0009`) con CHECK que impide cantidad > 1 en líneas serializadas; todos los agregados multiplican por ella. Corregido en `pos-service.processSale`, `layaway-service.completeLayaway` y el prorrateo de `cancelLayaway`.
- **Cartera prestada por período**: la tarjeta sumaba `loans.outstanding_principal` de los préstamos activos ignorando el rango de fechas, así que un mes cerrado mostraba la cartera del día de consulta. `getLoanPortfolioAsOf` la reconstruye a la fecha de corte (desembolsado − capital abonado, excluyendo castigos posteriores).
- **Desglose mensual auditable**: `getMonthlyProfitBreakdown` ya no filtra `interest_portion > 0` — escondía los abonos a capital y hacía imposible cuadrar la sección contra la caja (listaba 7 de 16 pagos del mes).
- **Límites de período exclusivos**: `endOfMonth`/`endOfYear` dan `23:59:59.999` y los timestamps tienen precisión de microsegundos, así que `lte` podía perder filas. Ganancias y `getSalesKPIs` usan `>= from AND < toExclusive`.
- **Fecha de compra futura**: `createPurchaseSchema` rechaza `purchaseDate` posterior al día en curso.
- **Ganancias en móvil**: los KPIs se leen como estado de resultados con la utilidad neta de titular (antes 8 tarjetas apiladas = 4 pantallas) y el desglose mensual pasa de una tabla de 9 columnas con scroll horizontal de 780px a tarjetas por mes; el scroll anidado de las secciones del desglose sólo aplica desde `sm`.

> [!WARNING]
> **Pendiente — desfase de zona horaria en el corte de mes.** `getMonthlyProfits` agrupa con `EXTRACT(MONTH FROM created_at)` (timestamp crudo, UTC) mientras `getProfitsKPIs` y `getMonthlyProfitBreakdown` filtran con límites de `America/Bogota`. Las filas entre las 00:00 y las 05:00 UTC del día 1 caen en meses distintos según el camino: en 2026 la fila de septiembre y su desglose difieren en $1.800.000 de ventas y $149.713 de intereses. Unificar el criterio (idealmente migrando las columnas a `timestamptz`).

- **Estándar de Facturas Ficticias (`FIC-XXXXXXX`)**: Regla obligatoria para que los agentes y desarrolladores generen facturas ficticias reproducibles y seguras con prefijo `FIC-` + consecutivo numérico de 7 dígitos (ej. `FIC-0000001`, `FIC-0000002`). Centralizado en [`fictitious-documents.ts`](file:///Users/fransteven/Desktop/novatech/src/lib/fictitious-documents.ts) con `getNextFictitiousInvoiceNumber()`, garantizando que cada petición retorne una factura distinta basada en el consecutivo más alto existente en la base de datos sin romper la integridad referencial ni la trazabilidad de auditoría.
- **Estándar de Documentos Ficticios (`FIC-XXXXXX`)**: Definida la convención obligatoria para clientes de prueba y artículos sin documento real. Usa prefijo `FIC-` + consecutivo de 6 dígitos numéricos (`FIC-000001`), evitando colisiones con la restricción `UNIQUE` en `customers.document_id`. Módulo centralizado en [`fictitious-documents.ts`](file:///Users/fransteven/Desktop/novatech/src/lib/fictitious-documents.ts) con detección, formateo y generación de consecutivo (`getNextFictitiousCustomerDoc`). Agregadas funciones `updateCustomer` y `updateCustomerAction` para posibilitar el reemplazo rápido posterior del documento provisional por el real. Creado cliente de prueba inicial (`FIC-000001`).

### Agosto 2026
- **Garantías consultables por cualquier dato**: `searchWarranties()` reemplaza al match exacto por serial. Busca por IMEI parcial y normalizado (`serialSearchKey` en `src/lib/serials.ts` quita espacios y guiones a ambos lados), nombre/cédula/teléfono del cliente, producto, N° (prefijo) de venta o apartado, y rango de fechas de entrega. La unidad de resultado es la **línea de entrega**, no la unidad física, así que los accesorios no serializados también tienen garantía: `warranties.product_item_id` es nullable y se agregaron `sale_detail_id` / `layaway_detail_id` con un CHECK de "al menos un ancla".
- **`sales.customer_id` se poblaba nunca**: el POS mandaba el id del cliente en el slot de `userId`. Ahora el vendedor sale de la sesión en el server action (zero-trust) y el cliente viaja como `customerId`. `scripts/backfill-sale-customer-id.ts` corrigió el histórico.
- **Entregas que no ocurrieron**: la garantía solo arranca con `sales.status = 'completed'` y `layaways.status IN ('active','completed','defaulted')` — una cotización o un apartado cancelado ya no inicia cobertura. `warranties.status = 'void'` ahora sí se lee (`sin_cobertura`).
- **Módulo de Compras endurecido**: `createPurchase` recalcula subtotal/total en el servidor, lee `isSerialized` del catálogo (nunca del payload) y es idempotente (`purchases.idempotency_key`). El total del cliente sólo se usa como verificación.
- **Costo aterrizado (landed cost)**: nueva tabla `purchase_extra_costs` (flete, casillero, arancel, comisión). Se prorratea por valor de línea en centavos con mayor residuo (`src/lib/purchase-costs.ts`) y se escribe en `product_items` / `inventory_movements`, que es lo que `resolveItemCost` lee al vender. `purchase_details` guarda costo de factura y `landed_unit_cost`.
- **Compras a crédito**: `purchases.payment_status` + `amount_paid` y nueva tabla `purchase_payments` (con `cash_movement_id` e idempotencia, igual que `layaway_payments`). Sin abono no se crea movimiento de caja; `account_id` pasó a nullable.
- **Entrada de inventario unificada**: `inventory-service.receiveStockLines(tx, lines)` es el único punto que crea `product_items` + `inventory_movements`; lo usan tanto el ingreso manual (`receiveStock`) como las compras. Valida seriales (normalizados, sin repetidos ni colisiones) e inserta en lote.
- **Índice único parcial** sobre `product_items.serial_number` — antes se podían duplicar IMEIs.

### March 2026
- **Layaways Module Complete**: Developed a financial structure separating deposits from actual sales using `customers`, `layaways`, `layaway_details`, and `cash_transactions`. Accrual principles applied: profits are recognized only on full layaway liquidation.
- **Physical Condition on Inventory**: Added JSONB fields (`condition_details` and `notes`) to `product_items` to record battery percentages and cosmetic wear without breaking catalog schemas.
- **POS UI Upgrades**: Implemented complex modules in the sales terminal, including the `CustomerSelector` (on-the-fly customer creation) and `LayawayDialog`.

---

*Always reference this AGENTS.md document when researching or implementing features in the NovaTech codebase.*

