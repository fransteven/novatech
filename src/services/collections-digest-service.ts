/**
 * collections-digest-service.ts — Digest diario de cobros para trabajadores.
 *
 * Recopila, para apartados y créditos activos, qué se debe cobrar hoy, qué
 * está en mora y qué vence en los próximos días; arma un correo consolidado
 * y lo envía a todos los usuarios de la app (no a los clientes).
 */

import { BRAND } from "@/config/brand";
import { db } from "@/db";
import { user, reminderLog } from "@/db/schema";
import { eq } from "drizzle-orm";
import { sendEmail } from "@/lib/email/send";
import { renderCollectionsDigestEmail } from "@/lib/email/templates/collections-digest";
import { getLLMProvider } from "@/lib/llm";
import { formatCurrency } from "@/lib/formatters";
import {
  getReceivablesBoard,
  type ReceivableItem,
} from "@/services/receivables-service";
import { getAgentOperationsInRange } from "@/services/agent-service";

const POR_VENCER_DAYS = 3;

export type CollectionKind = "credito" | "apartado" | "prestamo";

export interface CollectionRow {
  sourceType: CollectionKind;
  sourceId: string;
  layawayId?: string; // retrocompatibilidad con templates
  tipo: CollectionKind;
  clienteNombre: string;
  clienteTelefono: string | null;
  cuotaNumero: number | null;
  monto: number;
  fecha: Date;
  diasMora: number; // > 0 solo para el bucket "enMora"
}

export interface DailyCollections {
  vencenHoy: CollectionRow[];
  enMora: CollectionRow[];
  porVencer: CollectionRow[];
}

/** Clave única por fila — incluye tipo para diferenciar préstamos de créditos/apartados. */
export function rowKey(row: CollectionRow): string {
  return `${row.tipo}:${row.sourceId ?? row.layawayId}:${row.cuotaNumero ?? "unica"}`;
}

/**
 * Fecha (00:00 UTC) del día calendario de `date`, en UTC — nunca en la
 * timezone local del proceso. Los timestamps se guardan/leen en UTC (Neon
 * `timestamp` sin tz), así que anclar el cálculo de días en UTC evita que el
 * resultado cambie según dónde corra el servidor (Vercel, dev local, etc.).
 */
function startOfDayUTC(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Diferencia en días calendario (UTC) entre `a` y `b`: positivo si a > b. */
function daysBetweenUTC(a: Date, b: Date): number {
  const msPerDay = 1000 * 60 * 60 * 24;
  return Math.round((startOfDayUTC(a).getTime() - startOfDayUTC(b).getTime()) / msPerDay);
}

export function classify(dueDate: Date, today: Date): "mora" | "hoy" | "porVencer" | "fuera" {
  const diff = daysBetweenUTC(dueDate, today);
  if (diff < 0) return "mora";
  if (diff === 0) return "hoy";
  if (diff <= POR_VENCER_DAYS) return "porVencer";
  return "fuera";
}

function toCollectionRow(item: ReceivableItem): CollectionRow {
  return {
    sourceType: item.sourceType,
    sourceId: item.sourceId,
    layawayId: item.sourceId,
    tipo: item.sourceType,
    clienteNombre: item.customerName,
    clienteTelefono: item.customerPhone,
    cuotaNumero: item.scheduleNumber,
    monto: item.remainingAmount,
    fecha: item.dueDate,
    diasMora: item.diasMora,
  };
}

/**
 * Reúne cuotas de crédito, apartados y préstamos delegando a `receivables-service`
 * (saldo real restante descontando abonos parciales y calendario Bogotá).
 */
export async function collectDailyCollections(refDate: Date = new Date()): Promise<DailyCollections> {
  const board = await getReceivablesBoard(refDate, POR_VENCER_DAYS);
  return {
    vencenHoy: board.vencenHoy.map(toCollectionRow),
    enMora: board.enMora.map(toCollectionRow),
    porVencer: board.porVencer.map(toCollectionRow),
  };
}

/**
 * Llama al LLM configurado (LLM_PROVIDER) con degradación agraciada: si no
 * hay proveedor configurado o la llamada falla, retorna null y el digest se
 * envía igual sin el contenido generado por IA.
 */
async function safeLLMGenerate(prompt: string, maxTokens: number): Promise<string | null> {
  try {
    const provider = getLLMProvider();
    const text = await provider.generate({ prompt, maxTokens });
    return text.trim() || null;
  } catch (err) {
    console.error("[collections-digest] Generación LLM falló:", err);
    return null;
  }
}

/** Resumen ejecutivo breve del día, para el encabezado del correo. */
export async function generateDigestNarrative(
  collections: DailyCollections,
  refDate: Date
): Promise<string | null> {
  const { vencenHoy, enMora, porVencer } = collections;
  if (vencenHoy.length + enMora.length + porVencer.length === 0) return null;

  const totalHoy = vencenHoy.reduce((s, r) => s + r.monto, 0);
  const totalMora = enMora.reduce((s, r) => s + r.monto, 0);
  const peorMora = enMora.reduce((max, r) => Math.max(max, r.diasMora), 0);
  const fechaFmt = refDate.toISOString().slice(0, 10);

  const prompt =
    `Redacta un resumen ejecutivo de máximo 3 frases (sin saludo ni despedida) ` +
    `para el equipo de cobros de ${BRAND.name}, una tienda de electrónica en Colombia, ` +
    `sobre la jornada de cobros del ${fechaFmt}. Datos: ${vencenHoy.length} cobros ` +
    `vencen hoy por ${formatCurrency(totalHoy)}; ${enMora.length} están en mora por ` +
    `${formatCurrency(totalMora)} en total (el caso más antiguo lleva ${peorMora} días); ` +
    `${porVencer.length} vencen en los próximos días. Indica qué priorizar primero. ` +
    `Tono directo y profesional, en español.`;

  return safeLLMGenerate(prompt, 250);
}

/**
 * Mensaje corto de cobro sugerido (WhatsApp) por cada cliente en mora.
 * Retorna un mapa keyed por `rowKey(row)`; las filas donde la generación
 * falló simplemente no aparecen en el mapa.
 */
export async function generateMoraMessages(enMora: CollectionRow[]): Promise<Map<string, string>> {
  const messages = new Map<string, string>();
  if (enMora.length === 0) return messages;

  await Promise.all(
    enMora.map(async (row) => {
      const tipoLabel = row.tipo === "credito" ? "crédito" : "apartado";
      const prompt =
        `Escribe un mensaje corto de WhatsApp (máximo 3 líneas, sin emojis) ` +
        `recordándole a ${row.clienteNombre} que tiene ${row.diasMora} días de mora ` +
        `en su ${tipoLabel} por ${formatCurrency(row.monto)} con ${BRAND.name}. Tono cordial ` +
        `pero firme, sin amenazas, en español de Colombia.`;
      const text = await safeLLMGenerate(prompt, 150);
      if (text) messages.set(rowKey(row), text);
    })
  );

  return messages;
}

/** Correos de todos los usuarios de la app (destinatarios del digest). */
export async function getDigestRecipients(): Promise<string[]> {
  const rows = await db.select({ email: user.email }).from(user);
  return rows.map((r) => r.email);
}

function toDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface SendDailyDigestOptions {
  /** Fuerza el reenvío aunque ya exista un digest hoy (botón manual). */
  force?: boolean;
}

export interface SendDailyDigestResult {
  status: "sent" | "failed" | "empty" | "skipped_duplicate";
  itemCount: number;
  error?: string;
}

/**
 * Orquesta el digest diario: recolecta cobros, arma el correo y lo envía a
 * todos los usuarios. Idempotente por día vía reminderLog.dedupeKey, salvo
 * que se pase `force` (disparo manual).
 */
export async function sendDailyDigest(
  refDate: Date = new Date(),
  options: SendDailyDigestOptions = {}
): Promise<SendDailyDigestResult> {
  const dateKey = toDateKey(refDate);
  const dedupeKey = options.force ? `digest:${dateKey}:manual:${Date.now()}` : `digest:${dateKey}`;

  if (!options.force) {
    const [existing] = await db
      .select({ id: reminderLog.id })
      .from(reminderLog)
      .where(eq(reminderLog.dedupeKey, dedupeKey))
      .limit(1);
    if (existing) {
      return { status: "skipped_duplicate", itemCount: 0 };
    }
  }

  const windowStart = new Date(refDate.getTime() - 24 * 60 * 60 * 1000);
  const [collections, agentOperations, recipients] = await Promise.all([
    collectDailyCollections(refDate),
    getAgentOperationsInRange(windowStart, refDate).catch(() => null),
    getDigestRecipients(),
  ]);
  const itemCount =
    collections.vencenHoy.length + collections.enMora.length + collections.porVencer.length;
  const hasAgentCommits = (agentOperations?.commits.length ?? 0) > 0;

  if ((itemCount === 0 && !hasAgentCommits) || recipients.length === 0) {
    await db.insert(reminderLog).values({
      digestDate: dateKey,
      sentTo: recipients.join(", "),
      itemCount,
      dedupeKey,
      status: "empty",
    });
    return { status: "empty", itemCount };
  }

  const [narrative, moraMessages] = await Promise.all([
    generateDigestNarrative(collections, refDate),
    generateMoraMessages(collections.enMora),
  ]);

  const html = renderCollectionsDigestEmail(collections, refDate, {
    narrative,
    moraMessages,
    agentOperations,
  });
  const sendResult = await sendEmail({
    to: recipients,
    subject: `Cobros del día — ${dateKey} (${itemCount} pendientes)`,
    html,
  });

  await db.insert(reminderLog).values({
    digestDate: dateKey,
    sentTo: recipients.join(", "),
    itemCount,
    dedupeKey,
    status: sendResult.ok ? "sent" : "failed",
    error: sendResult.error,
  });

  return { status: sendResult.ok ? "sent" : "failed", itemCount, error: sendResult.error };
}
