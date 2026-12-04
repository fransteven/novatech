import { describe, it, expect } from "vitest";
import {
  CRITICAL_CHECKLIST_ITEMS,
  validateUsedDeviceChecklist,
} from "../used-device-checklist";

describe("used-device-checklist validator (R-COM-06)", () => {
  it("derives all 9 critical items from IPHONE_VALIDATION_PHASES", () => {
    const ids = CRITICAL_CHECKLIST_ITEMS.map((i) => i.id);
    expect(ids).toEqual([
      "model-check",
      "invoice-check",
      "imei-match",
      "srtm-check",
      "icloud-lock",
      "screen-check",
      "faceid-check",
      "baseband-check",
      "lci-check",
    ]);
  });

  it("blocks when checklist is missing or empty", () => {
    const result = validateUsedDeviceChecklist(undefined);
    expect(result.approved).toBe(false);
    expect(result.status).toBe("blocked");
    expect(result.ruleId).toBe("R-COM-06");
    expect(result.missingCritical).toHaveLength(CRITICAL_CHECKLIST_ITEMS.length);
    expect(result.missingBatteryHealth).toBe(true);
  });

  it("blocks when any critical item fails (false)", () => {
    const allPass: Record<string, boolean> = Object.fromEntries(
      CRITICAL_CHECKLIST_ITEMS.map((i) => [i.id, true]),
    );
    allPass["icloud-lock"] = false;

    const result = validateUsedDeviceChecklist({
      items: allPass,
      batteryHealth: 89,
    });

    expect(result.approved).toBe(false);
    expect(result.status).toBe("blocked");
    expect(result.failedCritical.map((i) => i.id)).toEqual(["icloud-lock"]);
    expect(result.missingCritical).toHaveLength(0);
  });

  it("blocks when batteryHealth is missing or invalid", () => {
    const allPass: Record<string, boolean> = Object.fromEntries(
      CRITICAL_CHECKLIST_ITEMS.map((i) => [i.id, true]),
    );
    const result = validateUsedDeviceChecklist({
      items: allPass,
      batteryHealth: 0,
    });

    expect(result.approved).toBe(false);
    expect(result.status).toBe("blocked");
    expect(result.missingBatteryHealth).toBe(true);
  });

  it("approves when all critical items pass and batteryHealth is valid", () => {
    const allPass: Record<string, boolean> = Object.fromEntries(
      CRITICAL_CHECKLIST_ITEMS.map((i) => [i.id, true]),
    );
    const result = validateUsedDeviceChecklist({
      items: { ...allPass, "camera-check": true },
      batteryHealth: 91,
      imei: "358700001234567",
      notes: "Sin rayones visibles",
    });

    expect(result.approved).toBe(true);
    expect(result.status).toBe("approved");
    expect(result.batteryHealth).toBe(91);
    expect(result.conditionDetails).toMatchObject({
      batteryHealth: 91,
      checklistApproved: true,
      notes: "Sin rayones visibles",
    });
  });
});
