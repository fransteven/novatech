"use client";

import { Suspense, useMemo, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { ShieldCheck, CheckCircle2, XCircle, Loader2, Lock } from "lucide-react";
import { toast } from "sonner";
import { BRAND } from "@/config/brand";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

function ConsentForm() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();

  const clientId = searchParams.get("client_id") ?? "Cliente MCP";
  const rawScope = searchParams.get("scope") ?? "openid profile email mcp:read";

  const requestedScopes = useMemo(
    () =>
      rawScope
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean),
    [rawScope],
  );

  const [allowWrite, setAllowWrite] = useState<boolean>(
    requestedScopes.includes("mcp:write"),
  );
  const [submitting, setSubmitting] = useState<"accept" | "deny" | null>(null);

  const user = session?.user as { id: string; name: string; email: string; role?: string } | undefined;
  const isAdmin = user?.role === "admin";

  const handleDecision = async (accept: boolean) => {
    setSubmitting(accept ? "accept" : "deny");
    try {
      const baseScopes = requestedScopes.filter(
        (s) => s !== "mcp:read" && s !== "mcp:write",
      );
      const grantedScopes = new Set<string>([...baseScopes, "mcp:read"]);
      if (allowWrite) {
        grantedScopes.add("mcp:write");
      }

      const oauthQuery = window.location.search.replace(/^\?/, "");
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          accept,
          scope: Array.from(grantedScopes).join(" "),
          oauth_query: oauthQuery || undefined,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        uri?: string;
        error?: string;
        message?: string;
      };

      if (!res.ok) {
        toast.error(data.message || data.error || "No se pudo procesar el consentimiento");
        return;
      }

      const nextUrl = data.url || data.uri;
      if (nextUrl) {
        window.location.href = nextUrl;
      } else {
        router.push("/settings/agentes");
      }
    } catch {
      toast.error("Error de red al procesar el consentimiento OAuth");
    } finally {
      setSubmitting(null);
    }
  };

  if (isPending) {
    return (
      <Card className="border-border bg-card">
        <CardContent className="py-10 flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Verificando sesión...
        </CardContent>
      </Card>
    );
  }

  if (!user) {
    const signInUrl = `/sign-in${window.location.search || ""}`;
    return (
      <Card className="border-border bg-card">
        <CardHeader className="text-center">
          <CardTitle className="text-xl">Inicia sesión para autorizar</CardTitle>
          <CardDescription>
            Debes iniciar sesión como socio administrador de {BRAND.name} para autorizar este agente.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            className="w-full"
            onClick={() => router.push(signInUrl)}
          >
            Ir a Iniciar Sesión
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (!isAdmin) {
    return (
      <Card className="border-border bg-card">
        <CardHeader className="text-center">
          <Lock className="h-8 w-8 mx-auto text-destructive mb-2" />
          <CardTitle className="text-xl">Acceso restringido a socios</CardTitle>
          <CardDescription>
            Solo usuarios con rol <code className="font-mono">admin</code> pueden conectar agentes de IA a {BRAND.name}.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            variant="outline"
            className="w-full"
            onClick={() => handleDecision(false)}
          >
            Rechazar y volver
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="border-border bg-card">
      <CardHeader className="space-y-2 border-b border-border pb-4">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-muted-foreground">
          <ShieldCheck className="h-4 w-4 text-primary" />
          <span>Autorización OAuth 2.1 · {BRAND.name}</span>
        </div>
        <CardTitle className="text-xl font-semibold">
          Conectar agente externo
        </CardTitle>
        <CardDescription>
          El cliente <strong className="text-foreground font-mono">{clientId}</strong> solicita acceso a tu cuenta de administrador ({user.email}).
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        <div className="space-y-2">
          <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground font-mono">
            Nivel de permiso a otorgar
          </div>
          <div className="grid grid-cols-1 gap-2">
            <button
              type="button"
              onClick={() => setAllowWrite(false)}
              className={`text-left rounded-lg border p-3 transition-colors ${
                !allowWrite
                  ? "border-primary bg-primary/5"
                  : "border-border bg-background hover:bg-muted/40"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">Solo lectura</span>
                <Badge variant="secondary" className="font-mono text-[11px]">
                  mcp:read
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                Consultar reglas, saldos, clientes, inventario, cobranza y simular créditos. No puede modificar datos.
              </p>
            </button>

            <button
              type="button"
              onClick={() => setAllowWrite(true)}
              className={`text-left rounded-lg border p-3 transition-colors ${
                allowWrite
                  ? "border-primary bg-primary/5"
                  : "border-border bg-background hover:bg-muted/40"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold">Lectura y escritura</span>
                <Badge variant="default" className="font-mono text-[11px]">
                  mcp:read + mcp:write
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                Además permite preparar y confirmar pagos, compras, ventas, créditos, gastos y traslados con doble verificación y bitácora.
              </p>
            </button>
          </div>
        </div>

        <div className="flex gap-2 pt-2">
          <Button
            type="button"
            variant="outline"
            className="flex-1"
            disabled={submitting !== null}
            onClick={() => handleDecision(false)}
          >
            {submitting === "deny" ? (
              <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
            ) : (
              <XCircle className="h-4 w-4 mr-1.5" />
            )}
            Rechazar
          </Button>
          <Button
            type="button"
            className="flex-1"
            disabled={submitting !== null}
            onClick={() => handleDecision(true)}
          >
            {submitting === "accept" ? (
              <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />
            ) : (
              <CheckCircle2 className="h-4 w-4 mr-1.5" />
            )}
            Autorizar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export default function OAuthConsentPage() {
  return (
    <Suspense
      fallback={
        <Card className="border-border bg-card">
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Cargando solicitud OAuth...
          </CardContent>
        </Card>
      }
    >
      <ConsentForm />
    </Suspense>
  );
}
