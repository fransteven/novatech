"use client";

import { Suspense, useMemo, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import {
  ShieldCheck,
  CheckCircle2,
  XCircle,
  Loader2,
  Lock,
  AlertTriangle,
} from "lucide-react";
import { toast } from "sonner";
import { BRAND } from "@/config/brand";
import { authClient } from "@/lib/auth-client";
import {
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  computeGrantedScopes,
  describeConsentError,
  getConsentScopeOptions,
  getRedirectHost,
  parseScopeParam,
  type ConsentErrorLike,
} from "@/lib/oauth/consent";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

interface ConsentFormProps {
  /** Nombre registrado del cliente OAuth (p. ej. "ChatGPT"), si se conoce. */
  clientName: string | null;
}

function ConsentForm({ clientName }: ConsentFormProps) {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();

  const clientId = searchParams.get("client_id");
  const displayName = clientName?.trim() || "Agente MCP";
  const redirectHost = getRedirectHost(searchParams.get("redirect_uri"));
  const rawScope = searchParams.get("scope");

  const requestedScopes = useMemo(() => parseScopeParam(rawScope), [rawScope]);
  const { canGrantReadOnly, canGrantWrite } = getConsentScopeOptions(requestedScopes);

  // Por defecto, el mínimo privilegio que el agente aceptó pedir.
  const [grantWrite, setGrantWrite] = useState<boolean>(!canGrantReadOnly && canGrantWrite);
  const [submitting, setSubmitting] = useState<"accept" | "deny" | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const user = session?.user as
    | { id: string; name: string; email: string; role?: string }
    | undefined;
  const isAdmin = user?.role === "admin";

  const handleDecision = async (accept: boolean) => {
    setSubmitting(accept ? "accept" : "deny");
    setErrorMessage(null);
    try {
      // El plugin `oauthProviderClient` adjunta `oauth_query` con solo los
      // parámetros firmados de la URL actual.
      const { data, error } = await authClient.oauth2.consent({
        accept,
        ...(accept
          ? { scope: computeGrantedScopes(requestedScopes, grantWrite).join(" ") }
          : {}),
      });

      if (error) {
        const message = describeConsentError(error as ConsentErrorLike);
        setErrorMessage(message);
        toast.error(message);
        return;
      }

      const next = data as { url?: string; uri?: string } | null;
      const nextUrl = next?.url || next?.uri;
      if (nextUrl) {
        window.location.href = nextUrl;
      } else {
        router.push("/settings/agentes");
      }
    } catch {
      const message = "Error de red al procesar la autorización. Intenta de nuevo.";
      setErrorMessage(message);
      toast.error(message);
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
            onClick={() => router.push(`/sign-in${window.location.search}`)}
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
            disabled={submitting !== null}
            onClick={() => handleDecision(false)}
          >
            Rechazar y volver
          </Button>
        </CardContent>
      </Card>
    );
  }

  const hasMcpAccess = canGrantReadOnly || canGrantWrite;

  return (
    <Card className="border-border bg-card">
      <CardHeader className="space-y-2 border-b border-border pb-4">
        <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider text-muted-foreground">
          <ShieldCheck className="h-4 w-4 text-primary" />
          <span>Autorización OAuth 2.1 · {BRAND.name}</span>
        </div>
        <CardTitle className="text-xl font-semibold">
          Conectar {displayName}
        </CardTitle>
        <CardDescription>
          <strong className="text-foreground">{displayName}</strong> solicita acceso a tu cuenta de administrador ({user.email}).
        </CardDescription>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-1 text-xs text-muted-foreground">
          {redirectHost && (
            <>
              <dt>Te devolverá a</dt>
              <dd className="font-mono text-foreground">{redirectHost}</dd>
            </>
          )}
          {clientId && (
            <>
              <dt>client_id</dt>
              <dd className="truncate font-mono">{clientId}</dd>
            </>
          )}
        </dl>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        {hasMcpAccess ? (
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground font-mono">
              Nivel de permiso a otorgar
            </div>
            <div className="grid grid-cols-1 gap-2">
              {canGrantReadOnly && (
                <button
                  type="button"
                  onClick={() => setGrantWrite(false)}
                  className={`text-left rounded-lg border p-3 transition-colors ${
                    !grantWrite
                      ? "border-primary bg-primary/5"
                      : "border-border bg-background hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold">Solo lectura</span>
                    <Badge variant="secondary" className="font-mono text-[11px]">
                      {MCP_READ_SCOPE}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Consultar reglas, saldos, clientes, inventario, cobranza y simular créditos. No puede modificar datos.
                  </p>
                </button>
              )}

              {canGrantWrite && (
                <button
                  type="button"
                  onClick={() => setGrantWrite(true)}
                  className={`text-left rounded-lg border p-3 transition-colors ${
                    grantWrite
                      ? "border-primary bg-primary/5"
                      : "border-border bg-background hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold">Lectura y escritura</span>
                    <Badge variant="default" className="font-mono text-[11px]">
                      {MCP_READ_SCOPE} + {MCP_WRITE_SCOPE}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1">
                    Además permite preparar y confirmar pagos, compras, ventas, créditos, gastos y traslados con doble verificación y bitácora.
                  </p>
                </button>
              )}
            </div>
            {!canGrantWrite && (
              <p className="text-xs text-muted-foreground">
                {displayName} solicitó solo lectura. Para habilitar escritura, el agente debe solicitar <code className="font-mono">{MCP_WRITE_SCOPE}</code>.
              </p>
            )}
          </div>
        ) : (
          <div className="flex gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive mt-0.5" />
            <p>
              {displayName} no solicitó acceso al servidor MCP de {BRAND.name} (<code className="font-mono">{MCP_READ_SCOPE}</code>). Rechaza esta solicitud y vuelve a conectar el agente.
            </p>
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="flex gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive mt-0.5" />
            <p>{errorMessage}</p>
          </div>
        )}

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
            disabled={submitting !== null || !hasMcpAccess}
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

export default function ConsentFormContainer(props: ConsentFormProps) {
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
      <ConsentForm {...props} />
    </Suspense>
  );
}
