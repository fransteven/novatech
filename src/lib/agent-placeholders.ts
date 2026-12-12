/**
 * Guardia de placeholders para datos que llegan de agentes de IA (R-GEN-03).
 *
 * Regla: un dato desconocido se OMITE; el servidor es el único que asigna
 * provisionales (`FIC-XXXXXX` cliente, `FIC-XXXXXXX` factura, `SN-FIC-XXXXXX`
 * serial). Estas funciones son puras: detectan valores de relleno ("N/A",
 * "0000000000", "123456", "sin cédula", "FIC-XXXXXX"...) y prefijos reservados
 * escritos por el modelo, para que los servicios bloqueen el borrador con un
 * mensaje que le diga al agente exactamente qué hacer.
 */
import {
  FICTITIOUS_CUSTOMER_REGEX,
  FICTITIOUS_INVOICE_LEGACY_PREFIX,
  FICTITIOUS_INVOICE_PREFIX,
  FICTITIOUS_SERIAL_PREFIX,
} from "./fictitious-documents";

export type PlaceholderCheck = { ok: true; value: string } | { ok: false; reason: string };

function fold(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

const GENERIC_PLACEHOLDER_PATTERN = new RegExp(
  [
    "^(",
    [
      "n/?a",
      "n\\.a\\.?",
      "na",
      "none",
      "null",
      "nil",
      "undefined",
      "ninguno",
      "ninguna",
      "no",
      "nada",
      "vacio",
      "pendiente",
      "por definir",
      "por confirmar",
      "desconocido",
      "unknown",
      "tbd",
      "test",
      "prueba",
      "dummy",
      "placeholder",
      "sin .*",
      "no (tiene|aplica|registra|sabe|dio|entrega|reporta).*",
      "x+",
      "\\?+",
      "[-_.#*/\\s]+",
    ].join("|"),
    ")$",
  ].join(""),
  "i",
);

/** "N/A", "sin cédula", "no tiene", "xxx", "---"… */
export function isGenericPlaceholder(raw: string): boolean {
  return GENERIC_PLACEHOLDER_PATTERN.test(fold(raw));
}

/** Plantillas tipo "FIC-XXXXXX", "<cedula>", "{telefono}", "[IMEI]". */
export function isTemplatePlaceholder(raw: string): boolean {
  const v = raw.trim();
  return /x{4,}/i.test(v) || /[<{[][^>}\]]*[>}\]]/.test(v);
}

/** Dígitos de relleno: todos iguales, o casi (3000000000), o secuencias (123456, 987654). */
export function isFillerDigits(digits: string): boolean {
  if (digits.length < 4) return false;
  if (/^(\d)\1+$/.test(digits)) return true;
  if (digits.length >= 6 && /^(\d)\1+$/.test(digits.slice(1))) return true;
  const asc = "01234567890123456789";
  const desc = "98765432109876543210";
  return asc.includes(digits) || desc.includes(digits);
}

function startsWithReservedPrefix(raw: string): boolean {
  const v = raw.trim().toUpperCase();
  return (
    v.startsWith(FICTITIOUS_SERIAL_PREFIX) ||
    v.startsWith(FICTITIOUS_INVOICE_LEGACY_PREFIX) ||
    v.startsWith(FICTITIOUS_INVOICE_PREFIX)
  );
}

/**
 * Documento de cliente. Un `FIC-XXXXXX` bien formado se acepta SOLO para buscar
 * un cliente existente (el servicio debe bloquear si no existe).
 */
export function checkCustomerDocument(raw: string): PlaceholderCheck {
  const value = raw.trim();
  const omit = "Si el cliente no entrega cédula, omite `customerDocument` y el servidor asigna FIC-XXXXXX.";
  if (FICTITIOUS_CUSTOMER_REGEX.test(value.toUpperCase())) {
    return { ok: true, value: value.toUpperCase() };
  }
  if (startsWithReservedPrefix(value) || isTemplatePlaceholder(value)) {
    return {
      ok: false,
      reason: `"${value}" no es un documento real ni un FIC-XXXXXX existente (6 dígitos). Nunca construyas un FIC-: ${omit}`,
    };
  }
  const digits = value.replace(/\D/g, "");
  if (
    isGenericPlaceholder(value) ||
    value.replace(/[\s.\-]/g, "").length < 4 ||
    (digits.length === value.replace(/[\s.\-]/g, "").length && isFillerDigits(digits))
  ) {
    return { ok: false, reason: `Documento de relleno ("${value}"). ${omit}` };
  }
  return { ok: true, value };
}

/** Teléfono de cliente o proveedor: 7 a 15 dígitos reales; si no se conoce, se omite (NULL). */
export function checkPhone(raw: string, field = "customerPhone"): PlaceholderCheck {
  const value = raw.trim();
  const omit = `Si no se conoce el teléfono, omite \`${field}\` (queda vacío); nunca envíes un número de relleno.`;
  if (isGenericPlaceholder(value) || isTemplatePlaceholder(value)) {
    return { ok: false, reason: `Teléfono de relleno ("${value}"). ${omit}` };
  }
  if (!/^\+?[\d\s().\-]+$/.test(value)) {
    return { ok: false, reason: `Teléfono inválido ("${value}"): solo dígitos, espacios, guiones o +57. ${omit}` };
  }
  const digits = value.replace(/\D/g, "");
  const national = digits.startsWith("57") && digits.length === 12 ? digits.slice(2) : digits;
  if (digits.length < 7 || digits.length > 15) {
    return { ok: false, reason: `Teléfono inválido ("${value}"): debe tener entre 7 y 15 dígitos. ${omit}` };
  }
  if (isFillerDigits(national)) {
    return { ok: false, reason: `Teléfono de relleno ("${value}"). ${omit}` };
  }
  return { ok: true, value };
}

/** Factura legal de proveedor. Los FIC-/FAC-FIC- los asigna SIEMPRE el servidor. */
export function checkInvoiceNumber(raw: string): PlaceholderCheck {
  const value = raw.trim();
  const omit = "Si no hay factura legal, omite `invoiceNumber` y el servidor asigna el siguiente FIC-XXXXXXX.";
  if (startsWithReservedPrefix(value)) {
    return { ok: false, reason: `"${value}" usa el prefijo reservado FIC- (solo lo asigna el servidor). ${omit}` };
  }
  const compact = fold(value).replace(/[\s_\-.#]/g, "");
  if (
    isGenericPlaceholder(value) ||
    isTemplatePlaceholder(value) ||
    /^(factura|fac|fact|invoice)?(test|prueba|123|1234+|0+)$/.test(compact) ||
    (/^\d+$/.test(compact) && isFillerDigits(compact))
  ) {
    return { ok: false, reason: `Número de factura de relleno ("${value}"). ${omit}` };
  }
  return { ok: true, value };
}

/** Serial/IMEI de una unidad que ENTRA al inventario (compra o parte de pago). */
export function checkIncomingSerial(raw: string, provisionalField = "useProvisionalSerials: true"): PlaceholderCheck {
  const value = raw.trim();
  const omit = `Usa el IMEI/serial real o \`${provisionalField}\` para que el servidor asigne SN-FIC-XXXXXX.`;
  if (startsWithReservedPrefix(value)) {
    return { ok: false, reason: `"${value}" usa el prefijo reservado SN-FIC-/FIC- (solo lo asigna el servidor). ${omit}` };
  }
  const compact = value.replace(/[\s\-]/g, "");
  if (
    isGenericPlaceholder(value) ||
    isTemplatePlaceholder(value) ||
    compact.length < 4 ||
    /^(.)\1+$/.test(compact) ||
    (/^\d+$/.test(compact) && isFillerDigits(compact))
  ) {
    return { ok: false, reason: `Serial de relleno ("${value}"). ${omit}` };
  }
  return { ok: true, value };
}

/** Nombre de cliente/proveedor: rechaza "N/A", "sin nombre", "cliente", "xxx"… */
export function checkPersonName(raw: string, field: string): PlaceholderCheck {
  const value = raw.trim();
  const folded = fold(value);
  if (
    isGenericPlaceholder(value) ||
    isTemplatePlaceholder(value) ||
    /^(cliente|proveedor|cliente (mostrador|final|generico|ocasional)|consumidor final)$/.test(folded)
  ) {
    return {
      ok: false,
      reason: `Nombre de relleno ("${value}") en \`${field}\`. Pregunta el nombre real al socio; no lo inventes.`,
    };
  }
  return { ok: true, value };
}
