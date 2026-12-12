import { describe, expect, it } from "vitest";
import {
  checkCustomerDocument,
  checkIncomingSerial,
  checkInvoiceNumber,
  checkPersonName,
  checkPhone,
} from "../agent-placeholders";

describe("agent placeholders guard (R-GEN-03)", () => {
  it("rejects filler customer documents and model-built FIC templates", () => {
    for (const bad of [
      "N/A",
      "sin cédula",
      "No tiene",
      "0000000000",
      "1111111",
      "123456789",
      "12345678",
      "xxx",
      "FIC-XXXXXX",
      "FIC-12",
      "FIC-0000001",
      "<cedula>",
      "123",
    ]) {
      expect(checkCustomerDocument(bad).ok, bad).toBe(false);
    }
  });

  it("accepts real documents and well-formed FIC-XXXXXX for lookups", () => {
    expect(checkCustomerDocument("1116789432")).toEqual({ ok: true, value: "1116789432" });
    expect(checkCustomerDocument("1.116.789.432").ok).toBe(true);
    expect(checkCustomerDocument("AB123456").ok).toBe(true);
    expect(checkCustomerDocument("fic-000042")).toEqual({ ok: true, value: "FIC-000042" });
  });

  it("rejects filler phones and accepts real Colombian formats", () => {
    for (const bad of ["0000000000", "3000000000", "3111111111", "1234567", "N/A", "sin teléfono", "300", "{telefono}", "abc"]) {
      expect(checkPhone(bad).ok, bad).toBe(false);
    }
    for (const good of ["3001234567", "+57 300 123 4567", "300-123-4567", "6012345678", "(601) 7654321"]) {
      expect(checkPhone(good).ok, good).toBe(true);
    }
  });

  it("reserves FIC-/FAC-FIC- invoices for the server and rejects fillers", () => {
    for (const bad of ["FIC-0000001", "FIC-XXXXXXX", "FAC-FIC-000003", "FAC-123", "factura test", "000", "1234", "N/A", "sin factura"]) {
      expect(checkInvoiceNumber(bad).ok, bad).toBe(false);
    }
    expect(checkInvoiceNumber("FE-48213").ok).toBe(true);
    expect(checkInvoiceNumber("SETP990001234").ok).toBe(true);
  });

  it("rejects filler or reserved serials and accepts real IMEIs/serials", () => {
    for (const bad of ["SN-FIC-000001", "SN-FIC-XXXXXX", "n/a", "sin serial", "0000", "000000000000000", "123456789012345", ".", "-", "abc"]) {
      expect(checkIncomingSerial(bad).ok, bad).toBe(false);
    }
    expect(checkIncomingSerial("356789104512347").ok).toBe(true);
    expect(checkIncomingSerial("HAW80495124535").ok).toBe(true);
    expect(checkIncomingSerial("F2LXK0Q1HG7F").ok).toBe(true);
  });

  it("rejects filler names but keeps real ones", () => {
    for (const bad of ["N/A", "Cliente", "cliente mostrador", "Sin nombre", "xxxx", "Proveedor"]) {
      expect(checkPersonName(bad, "customerName").ok, bad).toBe(false);
    }
    expect(checkPersonName("Lina Paz", "customerName").ok).toBe(true);
    expect(checkPersonName("Cellsite", "providerName").ok).toBe(true);
  });
});
