import { z } from "zod";

/**
 * Campos de identidad compartidos por las tools de escritura (R-GEN-03):
 * un dato desconocido se omite; los provisionales FIC-/SN-FIC- los asigna el servidor.
 */
export const customerNameField = z
  .string()
  .optional()
  .describe("Nombre real del cliente; si no se conoce pregúntalo (nunca 'Cliente', 'N/A' ni similares)");

export const customerDocumentField = z
  .string()
  .optional()
  .describe(
    "Cédula/NIT real del cliente. Si no la entrega, OMITE el campo y el servidor asigna FIC-XXXXXX. Nunca rellenes (N/A, 0000, 123456, 'sin cédula', FIC-XXXXXX); un FIC-XXXXXX solo se envía para buscar un cliente existente (R-GEN-03)",
  );

export const customerPhoneField = z
  .string()
  .optional()
  .describe(
    "Celular real (7-15 dígitos; se acepta +57, espacios o guiones). Si no se conoce, OMITE el campo: nunca 0000000000, 3000000000, N/A (R-GEN-03)",
  );

export const providerPhoneField = z
  .string()
  .optional()
  .describe(
    "Teléfono real del proveedor nuevo (7-15 dígitos). Si no se conoce, OMITE el campo: nunca números de relleno (R-GEN-03)",
  );
