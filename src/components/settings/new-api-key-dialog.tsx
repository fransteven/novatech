"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { Check, Copy, KeyRound, TriangleAlert } from "lucide-react";
import { copyToClipboard } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export interface CreatedApiKey {
  key: string;
  name: string;
}

interface NewApiKeyDialogProps {
  createdKey: CreatedApiKey | null;
  mcpEndpointUrl: string;
  /** Se llama al confirmar que la clave quedó guardada; debe descartar la clave de memoria. */
  onDone: () => void;
}

type CopyState = "idle" | "copied" | "manual";

/**
 * Muestra una API Key recién creada (única vez que existe en texto plano).
 *
 * No se cierra al tocar fuera ni con Escape: en móvil un toque accidental
 * perdería la clave para siempre. El campo es de solo lectura y selecciona
 * todo al tocarlo, así que si el portapapeles está bloqueado el usuario puede
 * mantener presionado y copiar a mano.
 */
export const NewApiKeyDialog = ({ createdKey, mcpEndpointUrl, onDone }: NewApiKeyDialogProps) => {
  const keyFieldRef = useRef<HTMLTextAreaElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const [keyCopyState, setKeyCopyState] = useState<CopyState>("idle");
  const [endpointCopied, setEndpointCopied] = useState(false);

  const handleCopyKey = async () => {
    if (!createdKey) return;
    const ok = await copyToClipboard(createdKey.key, keyFieldRef.current);
    if (ok) {
      setKeyCopyState("copied");
      toast.success("API Key copiada al portapapeles");
    } else {
      setKeyCopyState("manual");
      keyFieldRef.current?.focus();
      keyFieldRef.current?.setSelectionRange(0, createdKey.key.length);
    }
  };

  const handleCopyEndpoint = async () => {
    const ok = await copyToClipboard(mcpEndpointUrl);
    if (ok) {
      setEndpointCopied(true);
      toast.success("Endpoint copiado al portapapeles");
    } else {
      toast.error("No se pudo copiar el endpoint");
    }
  };

  const handleDone = () => {
    setKeyCopyState("idle");
    setEndpointCopied(false);
    onDone();
  };

  return (
    <Dialog
      open={createdKey !== null}
      onOpenChange={(open) => {
        if (!open) handleDone();
      }}
    >
      <DialogContent
        showCloseButton={false}
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => {
          // Enfocar el botón (no el campo) evita que iOS abra la selección al aparecer.
          e.preventDefault();
          copyButtonRef.current?.focus();
        }}
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto gap-5 p-5 sm:p-6"
      >
        <DialogHeader className="text-left">
          <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-muted-foreground font-mono">
            <KeyRound className="h-3.5 w-3.5 text-primary" />
            <span className="truncate">API Key · {createdKey?.name}</span>
          </div>
          <DialogTitle>Copia tu nueva API Key</DialogTitle>
          <DialogDescription>
            Solo se guarda su hash: después de cerrar esta ventana no podrás volver a verla.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <textarea
            ref={keyFieldRef}
            readOnly
            value={createdKey?.key ?? ""}
            rows={3}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label="API Key generada"
            onFocus={(e) => e.currentTarget.select()}
            onClick={(e) => e.currentTarget.setSelectionRange(0, e.currentTarget.value.length)}
            // text-base en móvil: iOS hace zoom al enfocar campos con fuente < 16px.
            className="w-full resize-none rounded-md border border-border border-l-2 border-l-primary bg-muted/40 px-3 py-2.5 font-mono text-base leading-relaxed break-all text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
          />

          <Button
            ref={copyButtonRef}
            type="button"
            size="lg"
            className="h-11 w-full"
            onClick={handleCopyKey}
          >
            {keyCopyState === "copied" ? (
              <>
                <Check className="h-4 w-4" /> Copiada
              </>
            ) : (
              <>
                <Copy className="h-4 w-4" /> Copiar API Key
              </>
            )}
          </Button>

          {keyCopyState === "manual" && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-md px-3 py-2 text-xs"
              style={{ background: "var(--tf-amber-soft)", color: "var(--tf-amber)" }}
            >
              <TriangleAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              Tu navegador bloqueó el portapapeles. La clave quedó seleccionada: mantén presionado sobre ella y elige «Copiar».
            </p>
          )}
        </div>

        <div className="space-y-1.5 border-t border-border pt-4">
          <div className="text-xs text-muted-foreground">
            Configura tu cliente MCP con este endpoint y el encabezado{" "}
            <code className="font-mono text-foreground">Authorization: Bearer &lt;API Key&gt;</code>.
          </div>
          <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-1.5 font-mono text-xs">
            <span className="flex-1 min-w-0 truncate text-foreground">{mcpEndpointUrl}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="shrink-0"
              aria-label="Copiar endpoint MCP"
              onClick={handleCopyEndpoint}
            >
              {endpointCopied ? (
                <Check className="h-4 w-4" style={{ color: "var(--tf-green)" }} />
              ) : (
                <Copy className="h-4 w-4" />
              )}
            </Button>
          </div>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant={keyCopyState === "copied" ? "default" : "outline"}
            className="h-11 w-full sm:h-9 sm:w-auto"
            onClick={handleDone}
          >
            Ya la guardé
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
