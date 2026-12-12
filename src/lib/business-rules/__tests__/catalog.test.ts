import { describe, it, expect } from "vitest";
import { BRAND } from "@/config/brand";
import {
  BUSINESS_CONTEXT_TOPICS,
  BUSINESS_RULES,
  getBusinessRule,
} from "../catalog";
import { renderBusinessContext } from "../render";

describe("business rules catalog & renderer (Stage 1)", () => {
  it("contains all 40 unique rules with valid IDs", () => {
    const ids = BUSINESS_RULES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(BUSINESS_RULES.length).toBe(40);
    expect(getBusinessRule("R-GEN-03")?.enforcement).toBe("B");
    expect(getBusinessRule("R-INV-01")?.enforcement).toBe("B");
    // El checklist/peritaje de iPhone (antes R-COM-06) ya no es una regla del sistema.
    expect(getBusinessRule("R-COM-06")).toBeUndefined();
    expect(getBusinessRule("R-CRE-02")?.policyKeys).toContain("credit.monthlyRate");
  });

  it("renders every business context topic cleanly using BRAND.name", () => {
    for (const topic of BUSINESS_CONTEXT_TOPICS) {
      const md = renderBusinessContext(topic, {
        policies: { "credit.monthlyRate": 0.05 },
        knowledgeFacts: [
          {
            topic,
            title: "Hecho de prueba",
            content: "Contenido de prueba",
          },
        ],
      });
      expect(md.length).toBeGreaterThan(100);
      expect(md).toContain(BRAND.name);
      expect(md).toContain("Hecho de prueba");
    }
  });

  it("includes the reference credit example in the creditos topic", () => {
    const md = renderBusinessContext("creditos");
    expect(md).toContain("$591.052");
    expect(md).toContain("$546.314");
    expect(md).toContain("$3.546.314");
  });
});
