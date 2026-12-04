import {
  IPHONE_VALIDATION_PHASES,
  type ValidationItem,
} from "@/constants/iphone-check-list";

export interface ChecklistItemDefinition {
  id: string;
  phaseId: string;
  label: string;
  shortDesc: string;
  isCritical: boolean;
  type: ValidationItem["type"];
}

export const USED_DEVICE_CHECKLIST_ITEMS: readonly ChecklistItemDefinition[] =
  IPHONE_VALIDATION_PHASES.flatMap((phase) =>
    phase.items.map((item) => ({
      id: item.id,
      phaseId: phase.id,
      label: item.label,
      shortDesc: item.shortDesc,
      isCritical: item.isCritical,
      type: item.type,
    })),
  );

export const CRITICAL_CHECKLIST_ITEMS: readonly ChecklistItemDefinition[] =
  USED_DEVICE_CHECKLIST_ITEMS.filter((item) => item.isCritical);

export const OPTIONAL_CHECKLIST_ITEMS: readonly ChecklistItemDefinition[] =
  USED_DEVICE_CHECKLIST_ITEMS.filter((item) => !item.isCritical);

export interface UsedDeviceChecklistInput {
  /** Mapa de item.id -> true (aprobado) / false (falló). */
  items?: Record<string, boolean>;
  /** Porcentaje de salud de batería (1..100). */
  batteryHealth?: number;
  /** IMEI verificado (opcional si ya viene en el serial de la unidad). */
  imei?: string;
  /** Notas adicionales de inspección cosmética o técnica. */
  notes?: string;
}

export interface UsedDeviceChecklistValidation {
  approved: boolean;
  status: "approved" | "blocked";
  ruleId: "R-COM-06";
  failedCritical: ChecklistItemDefinition[];
  missingCritical: ChecklistItemDefinition[];
  missingBatteryHealth: boolean;
  missingOptional: ChecklistItemDefinition[];
  batteryHealth: number | null;
  imei: string | null;
  summary: string;
  conditionDetails: {
    batteryHealth?: number;
    checklistApproved: boolean;
    checklistItems: Record<string, boolean>;
    notes?: string;
  };
}

/**
 * Valida el resultado del checklist de compra de equipos usados contra
 * `src/constants/iphone-check-list.ts` (regla R-COM-06).
 *
 * - Cualquier ítem crítico en `false` → `blocked` (equipo rechazado).
 * - Cualquier ítem crítico ausente/sin confirmar → `blocked` (faltan ítems críticos).
 * - Salud de batería ausente o fuera de 1..100 → `blocked` (requerido en R-COM-06).
 */
export function validateUsedDeviceChecklist(
  input?: UsedDeviceChecklistInput | null,
): UsedDeviceChecklistValidation {
  const items = input?.items ?? {};
  const failedCritical: ChecklistItemDefinition[] = [];
  const missingCritical: ChecklistItemDefinition[] = [];
  const missingOptional: ChecklistItemDefinition[] = [];

  for (const item of CRITICAL_CHECKLIST_ITEMS) {
    const val = items[item.id];
    if (val === false) {
      failedCritical.push(item);
    } else if (val !== true) {
      missingCritical.push(item);
    }
  }

  for (const item of OPTIONAL_CHECKLIST_ITEMS) {
    if (item.type === "toggle" && typeof items[item.id] !== "boolean") {
      missingOptional.push(item);
    }
  }

  const rawBattery = input?.batteryHealth;
  const validBattery =
    typeof rawBattery === "number" &&
    Number.isFinite(rawBattery) &&
    rawBattery >= 1 &&
    rawBattery <= 100
      ? Math.round(rawBattery)
      : null;
  const missingBatteryHealth = validBattery === null;

  const approved =
    failedCritical.length === 0 &&
    missingCritical.length === 0 &&
    !missingBatteryHealth;

  const reasons: string[] = [];
  if (failedCritical.length > 0) {
    reasons.push(
      `Ítems críticos fallidos (rechazo inmediato): ${failedCritical.map((i) => i.label).join(", ")}`,
    );
  }
  if (missingCritical.length > 0) {
    reasons.push(
      `Ítems críticos sin confirmar: ${missingCritical.map((i) => `${i.label} (${i.id})`).join(", ")}`,
    );
  }
  if (missingBatteryHealth) {
    reasons.push("Falta registrar salud de batería (%) válida (1-100)");
  }

  const normalizedItems: Record<string, boolean> = {};
  for (const item of USED_DEVICE_CHECKLIST_ITEMS) {
    if (typeof items[item.id] === "boolean") {
      normalizedItems[item.id] = items[item.id];
    }
  }

  return {
    approved,
    status: approved ? "approved" : "blocked",
    ruleId: "R-COM-06",
    failedCritical,
    missingCritical,
    missingBatteryHealth,
    missingOptional,
    batteryHealth: validBattery,
    imei: input?.imei?.trim() || null,
    summary: approved
      ? `Checklist aprobado (${CRITICAL_CHECKLIST_ITEMS.length}/${CRITICAL_CHECKLIST_ITEMS.length} críticos OK, batería ${validBattery}%).`
      : reasons.join(". "),
    conditionDetails: {
      ...(validBattery !== null ? { batteryHealth: validBattery } : {}),
      checklistApproved: approved,
      checklistItems: normalizedItems,
      ...(input?.notes?.trim() ? { notes: input.notes.trim() } : {}),
    },
  };
}
