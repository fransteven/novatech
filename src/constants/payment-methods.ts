import { z } from "zod";

export const PAYMENT_METHODS = ["cash", "transfer", "card", "wallet"] as const;

export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const paymentMethodSchema = z.enum(PAYMENT_METHODS);

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  cash: "Efectivo",
  transfer: "Transferencia",
  card: "Tarjeta / Datáfono",
  wallet: "Billetera digital",
};
