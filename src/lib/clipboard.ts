/**
 * Copia texto al portapapeles de forma confiable en escritorio y móvil.
 *
 * 1. Clipboard API (`navigator.clipboard.writeText`): requiere contexto seguro
 *    (HTTPS) y un gesto del usuario. Puede no existir o rechazarse en navegadores
 *    móviles viejos, WebViews embebidos o al abrir la app por HTTP en la LAN.
 * 2. Respaldo `document.execCommand("copy")` sobre un campo seleccionado. Si se
 *    pasa `field`, se usa ese campo visible (necesario dentro de un Dialog: su
 *    focus trap devuelve el foco y anula la selección de un campo fuera de él).
 *
 * Devuelve `false` si ningún método funcionó; en ese caso, si se pasó `field`,
 * su texto queda seleccionado para que el usuario lo copie a mano (mantener
 * presionado en móvil).
 */
export async function copyToClipboard(
  text: string,
  field?: HTMLInputElement | HTMLTextAreaElement | null,
): Promise<boolean> {
  if (typeof window !== "undefined" && window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permiso denegado o API bloqueada: seguimos con el respaldo.
    }
  }
  return field ? copyFromField(field) : copyWithTemporaryField(text);
}

function selectAll(field: HTMLInputElement | HTMLTextAreaElement): void {
  field.focus({ preventScroll: true });
  field.select();
  // iOS Safari ignora select() en algunos casos; setSelectionRange sí funciona.
  field.setSelectionRange(0, field.value.length);
}

function execCopy(): boolean {
  try {
    // API obsoleta pero es el único respaldo en navegadores sin Clipboard API.
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

function copyFromField(field: HTMLInputElement | HTMLTextAreaElement): boolean {
  selectAll(field);
  return execCopy();
}

function copyWithTemporaryField(text: string): boolean {
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  // 16px evita el zoom automático de iOS al enfocar el campo.
  textarea.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px;pointer-events:none;";
  document.body.appendChild(textarea);
  try {
    selectAll(textarea);
    return execCopy();
  } finally {
    document.body.removeChild(textarea);
  }
}
