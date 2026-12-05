"use client";

import { useState, useMemo } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  Bot,
  KeyRound,
  ShieldCheck,
  BookOpen,
  Activity,
  Terminal,
  Copy,
  Check,
  Plus,
  Trash2,
  Ban,
  ExternalLink,
  Sliders,
} from "lucide-react";
import { BRAND } from "@/config/brand";
import { BUSINESS_CONTEXT_TOPICS } from "@/lib/business-rules/catalog";
import {
  createAgentApiKeyAction,
  deleteAgentApiKeyAction,
  deleteAgentKnowledgeAction,
  revokeAgentApiKeyAction,
  revokeOAuthClientAction,
  revokeOAuthConsentAction,
  upsertAgentKnowledgeAction,
} from "@/app/actions/agent-admin-actions";
import { updatePolicyAction } from "@/app/actions/policy-actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface AgentsSettingsProps {
  mcpEndpointUrl: string;
  initialApiKeys: Array<{
    id: string;
    name: string | null;
    start: string | null;
    prefix: string | null;
    enabled: boolean | null;
    expiresAt: Date | string | null;
    lastRequest: Date | string | null;
    requestCount: number | null;
    createdAt: Date | string;
    userName: string | null;
    clientName: string;
    permission: string;
  }>;
  initialOAuthClients: Array<{
    id: string;
    clientId: string;
    name: string | null;
    uri: string | null;
    disabled: boolean | null;
    scopes: string[] | null;
    redirectUris: string[];
    createdAt: Date | string | null;
  }>;
  initialOAuthConsents: Array<{
    id: string;
    clientId: string;
    clientName: string | null;
    userName: string | null;
    scopes: string[];
    updatedAt: Date | string | null;
  }>;
  initialPolicies: Array<{
    key: string;
    value: unknown;
    description: string;
    updatedAt: Date | string;
  }>;
  initialKnowledge: Array<{
    id: string;
    topic: string;
    title: string;
    content: string;
    isActive: boolean;
    updatedAt: Date | string;
  }>;
  initialActivity: Array<{
    id: string;
    actorName: string;
    clientId: string;
    clientName: string;
    channel: string;
    toolName: string;
    status: string;
    durationMs: number;
    outputSummary: string | null;
    draftId: string | null;
    entityType: string | null;
    entityId: string | null;
    errorMessage: string | null;
    createdAt: Date | string;
  }>;
}

function entityHref(entityType: string | null, entityId: string | null): string | null {
  if (!entityType || !entityId) return null;
  switch (entityType) {
    case "sale":
      return "/sales";
    case "purchase":
      return "/purchases";
    case "layaway":
    case "credito":
    case "sin_interes":
    case "apartado":
      return "/layaways";
    case "loan":
    case "prestamo":
      return "/prestamos";
    case "expense":
      return "/expenses";
    case "cash_transfer":
    case "cash_movement":
      return "/cash";
    case "creditor":
      return "/acreedores";
    default:
      return null;
  }
}

function formatTs(value: Date | string | null | undefined): string {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

export function AgentsSettingsClient({
  mcpEndpointUrl,
  initialApiKeys,
  initialOAuthClients,
  initialOAuthConsents,
  initialPolicies,
  initialKnowledge,
  initialActivity,
}: AgentsSettingsProps) {
  // ── API Keys state ──
  const [keyName, setKeyName] = useState("");
  const [clientName, setClientName] = useState("Claude Code");
  const [permission, setPermission] = useState<"read" | "write">("read");
  const [expiresDays, setExpiresDays] = useState("90");
  const [creatingKey, setCreatingKey] = useState(false);
  const [newlyCreatedKey, setNewlyCreatedKey] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // ── Policies state ──
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(initialPolicies.map((p) => [p.key, String(p.value)])),
  );
  const [savingPolicy, setSavingPolicy] = useState<string | null>(null);

  // ── Knowledge state ──
  const [kTopic, setKTopic] = useState("general");
  const [kTitle, setKTitle] = useState("");
  const [kContent, setKContent] = useState("");
  const [savingKnowledge, setSavingKnowledge] = useState(false);

  // ── Activity filter state ──
  const [activityToolFilter, setActivityToolFilter] = useState("all");
  const [activityStatusFilter, setActivityStatusFilter] = useState("all");

  const copyText = async (text: string, id: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    toast.success("Copiado al portapapeles");
    setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingKey(true);
    try {
      const res = await createAgentApiKeyAction({
        name: keyName.trim(),
        clientName: clientName.trim(),
        permission,
        expiresInDays: expiresDays ? Number(expiresDays) : null,
      });
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      setNewlyCreatedKey(res.data.key);
      setKeyName("");
      toast.success("API Key generada. Cópiala ahora: no volverá a mostrarse.");
      window.location.reload();
    } finally {
      setCreatingKey(false);
    }
  };

  const handleSavePolicy = async (key: string) => {
    setSavingPolicy(key);
    try {
      const raw = policyDrafts[key];
      const num = Number(raw);
      const value = Number.isFinite(num) && raw.trim() !== "" ? num : raw;
      const res = await updatePolicyAction({ key, value });
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      toast.success(`Política ${key} actualizada`);
    } finally {
      setSavingPolicy(null);
    }
  };

  const handleAddKnowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingKnowledge(true);
    try {
      const res = await upsertAgentKnowledgeAction({
        topic: kTopic,
        title: kTitle.trim(),
        content: kContent.trim(),
        isActive: true,
      });
      if (!res.success) {
        toast.error(res.error);
        return;
      }
      setKTitle("");
      setKContent("");
      toast.success("Hecho de negocio guardado");
      window.location.reload();
    } finally {
      setSavingKnowledge(false);
    }
  };

  const uniqueTools = useMemo(
    () => Array.from(new Set(initialActivity.map((a) => a.toolName))).sort(),
    [initialActivity],
  );

  const filteredActivity = useMemo(
    () =>
      initialActivity.filter((item) => {
        if (activityToolFilter !== "all" && item.toolName !== activityToolFilter) {
          return false;
        }
        if (activityStatusFilter !== "all" && item.status !== activityStatusFilter) {
          return false;
        }
        return true;
      }),
    [initialActivity, activityToolFilter, activityStatusFilter],
  );

  const claudeCodeCmd = `claude mcp add --transport http ${BRAND.slug} ${mcpEndpointUrl} --header "Authorization: Bearer <TU_API_KEY>"`;
  const codexToml = `[mcp_servers.${BRAND.slug}]\nurl = "${mcpEndpointUrl}"\nbearer_token_env_var = "${BRAND.slug.toUpperCase()}_MCP_KEY"`;
  const antigravityJson = JSON.stringify(
    {
      mcpServers: {
        [BRAND.slug]: {
          serverUrl: mcpEndpointUrl,
          headers: {
            Authorization: "Bearer <TU_API_KEY>",
          },
        },
      },
    },
    null,
    2,
  );

  return (
    <div className="space-y-6">
      {/* Encabezado con trace rail */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between border-b border-border pb-4">
        <div className="pl-3 border-l-2 border-primary">
          <div className="flex items-center gap-2 text-xs uppercase tracking-wider text-muted-foreground font-mono">
            <Bot className="h-3.5 w-3.5 text-primary" />
            <span>Servidor MCP · {BRAND.slug}</span>
          </div>
          <h1 className="text-2xl font-semibold tracking-tight mt-0.5">
            Agentes de IA &amp; Reglas
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Administra credenciales (API Keys y OAuth 2.1), políticas numéricas, hechos propios de {BRAND.name} y la bitácora completa de operaciones.
          </p>
        </div>

        <div className="flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 font-mono text-xs">
          <span className="text-muted-foreground">Endpoint:</span>
          <span className="truncate max-w-[260px] text-foreground">{mcpEndpointUrl}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="h-6 w-6 shrink-0"
            onClick={() => copyText(mcpEndpointUrl, "endpoint")}
          >
            {copiedId === "endpoint" ? (
              <Check className="h-3.5 w-3.5 text-emerald-600" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
          </Button>
        </div>
      </div>

      {/* KPIs rápidos */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground font-mono uppercase">API Keys activas</div>
          <div className="text-2xl font-semibold font-mono mt-1">
            {initialApiKeys.filter((k) => k.enabled !== false).length}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground font-mono uppercase">Clientes OAuth</div>
          <div className="text-2xl font-semibold font-mono mt-1">
            {initialOAuthClients.filter((c) => !c.disabled).length}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="text-xs text-muted-foreground font-mono uppercase">Hechos de negocio</div>
          <div className="text-2xl font-semibold font-mono mt-1">
            {initialKnowledge.filter((k) => k.isActive).length}
          </div>
        </div>
        <div className="rounded-lg border border-border bg-card p-4 border-l-2 border-l-primary">
          <div className="text-xs text-muted-foreground font-mono uppercase">Llamadas recientes</div>
          <div className="text-2xl font-semibold font-mono mt-1">
            {initialActivity.length}
          </div>
        </div>
      </div>

      <Tabs defaultValue="credentials" className="space-y-4">
        <TabsList className="grid w-full grid-cols-2 sm:grid-cols-5 h-auto">
          <TabsTrigger value="credentials" className="gap-1.5 text-xs py-2">
            <KeyRound className="h-3.5 w-3.5" /> Credenciales
          </TabsTrigger>
          <TabsTrigger value="policies" className="gap-1.5 text-xs py-2">
            <Sliders className="h-3.5 w-3.5" /> Políticas
          </TabsTrigger>
          <TabsTrigger value="knowledge" className="gap-1.5 text-xs py-2">
            <BookOpen className="h-3.5 w-3.5" /> Conocimiento
          </TabsTrigger>
          <TabsTrigger value="activity" className="gap-1.5 text-xs py-2">
            <Activity className="h-3.5 w-3.5" /> Actividad
          </TabsTrigger>
          <TabsTrigger value="connect" className="gap-1.5 text-xs py-2">
            <Terminal className="h-3.5 w-3.5" /> Conectar
          </TabsTrigger>
        </TabsList>

        {/* ── TAB 1: CREDENCIALES (API KEYS + OAUTH) ── */}
        <TabsContent value="credentials" className="space-y-6">
          <div className="rounded-lg border border-border bg-card p-5 space-y-4">
            <div>
              <h2 className="text-base font-semibold">Generar nueva API Key</h2>
              <p className="text-xs text-muted-foreground">
                Para Claude Code, Codex CLI, OpenAI Agents SDK, Grok API o Antigravity. Prefijo <code className="font-mono">{BRAND.slug}_</code>.
              </p>
            </div>

            {newlyCreatedKey && (
              <div className="rounded-md border border-primary/40 bg-primary/5 p-3 space-y-2">
                <div className="text-xs font-semibold text-foreground">
                  Guarda esta clave ahora — no se volverá a mostrar:
                </div>
                <div className="flex items-center gap-2 font-mono text-xs bg-background border border-border rounded px-2.5 py-2">
                  <span className="flex-1 break-all">{newlyCreatedKey}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => copyText(newlyCreatedKey, "new-key")}
                  >
                    {copiedId === "new-key" ? "Copiada" : "Copiar"}
                  </Button>
                </div>
              </div>
            )}

            <form
              onSubmit={handleCreateKey}
              className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end"
            >
              <div className="space-y-1">
                <Label className="text-xs">Etiqueta</Label>
                <Input
                  value={keyName}
                  onChange={(e) => setKeyName(e.target.value)}
                  placeholder="Ej: Frank MacBook"
                  required
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Cliente</Label>
                <Input
                  value={clientName}
                  onChange={(e) => setClientName(e.target.value)}
                  placeholder="Claude Code / Codex / Grok"
                  required
                />
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Permisos</Label>
                <Select
                  value={permission}
                  onValueChange={(v) => setPermission(v as "read" | "write")}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="read">Solo lectura (mcp:read)</SelectItem>
                    <SelectItem value="write">Lectura + escritura (mcp:write)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label className="text-xs">Expira (días)</Label>
                <Input
                  type="number"
                  min={1}
                  max={365}
                  value={expiresDays}
                  onChange={(e) => setExpiresDays(e.target.value)}
                />
              </div>
              <Button type="submit" disabled={creatingKey} className="w-full">
                <Plus className="h-4 w-4 mr-1.5" />
                {creatingKey ? "Creando..." : "Crear Key"}
              </Button>
            </form>
          </div>

          {/* Lista API Keys */}
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <div className="px-4 py-3 border-b border-border flex items-center justify-between">
              <h3 className="text-sm font-semibold">API Keys emitidas</h3>
              <span className="text-xs text-muted-foreground font-mono">
                {initialApiKeys.length} registros
              </span>
            </div>
            {initialApiKeys.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                Aún no hay API keys creadas.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {initialApiKeys.map((k) => (
                  <div
                    key={k.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">{k.name || "Sin nombre"}</span>
                        <Badge variant={k.permission === "write" ? "default" : "secondary"}>
                          {k.permission === "write" ? "read + write" : "solo lectura"}
                        </Badge>
                        {k.enabled === false && (
                          <Badge variant="destructive">Revocada</Badge>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground font-mono flex flex-wrap gap-x-4 gap-y-1">
                        <span>Prefijo: {k.start ?? k.prefix ?? BRAND.slug}…</span>
                        <span>Cliente: {k.clientName}</span>
                        <span>Socio: {k.userName ?? "—"}</span>
                        <span>Usos: {k.requestCount ?? 0}</span>
                        <span>Último uso: {formatTs(k.lastRequest)}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {k.enabled !== false && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            const r = await revokeAgentApiKeyAction(k.id);
                            if (r.success) {
                              toast.success("Key revocada");
                              window.location.reload();
                            } else {
                              toast.error(r.error);
                            }
                          }}
                        >
                          <Ban className="h-3.5 w-3.5 mr-1" /> Revocar
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive"
                        onClick={async () => {
                          const r = await deleteAgentApiKeyAction(k.id);
                          if (r.success) {
                            toast.success("Key eliminada");
                            window.location.reload();
                          } else {
                            toast.error(r.error);
                          }
                        }}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Clientes OAuth 2.1 */}
          <div className="rounded-lg border border-border bg-card overflow-hidden">
            <div className="px-4 py-3 border-b border-border flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-primary" />
                <h3 className="text-sm font-semibold">Clientes OAuth 2.1 (ChatGPT, Claude.ai)</h3>
              </div>
              <span className="text-xs text-muted-foreground font-mono">
                {initialOAuthClients.length} clientes · {initialOAuthConsents.length} autorizaciones
              </span>
            </div>
            {initialOAuthClients.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                Ningún cliente OAuth conectado todavía. Conecta desde ChatGPT o Claude.ai usando la URL del endpoint MCP.
              </div>
            ) : (
              <div className="divide-y divide-border">
                {initialOAuthClients.map((client) => (
                  <div
                    key={client.id}
                    className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-sm">
                          {client.name || client.clientId}
                        </span>
                        {client.disabled ? (
                          <Badge variant="destructive">Deshabilitado</Badge>
                        ) : (
                          <Badge variant="secondary">Activo</Badge>
                        )}
                      </div>
                      <div className="text-xs text-muted-foreground font-mono truncate">
                        client_id: {client.clientId} · redirects: {client.redirectUris.join(", ")}
                      </div>
                    </div>
                    {!client.disabled && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="text-destructive shrink-0"
                        onClick={async () => {
                          const r = await revokeOAuthClientAction(client.clientId);
                          if (r.success) {
                            toast.success("Cliente OAuth y sus tokens revocados");
                            window.location.reload();
                          } else {
                            toast.error(r.error);
                          }
                        }}
                      >
                        <Ban className="h-3.5 w-3.5 mr-1" /> Revocar acceso
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}
            {initialOAuthConsents.length > 0 && (
              <div className="border-t border-border bg-muted/30 p-4 space-y-2">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground font-mono">
                  Consentimientos por socio
                </div>
                {initialOAuthConsents.map((consent) => (
                  <div
                    key={consent.id}
                    className="flex items-center justify-between gap-2 text-xs py-1.5 border-b border-border/60 last:border-0"
                  >
                    <div className="min-w-0">
                      <span className="font-medium">{consent.userName ?? "Admin"}</span>
                      {" → "}
                      <span className="font-mono">{consent.clientName ?? consent.clientId}</span>
                      <span className="ml-2 text-muted-foreground font-mono">
                        [{consent.scopes.join(" ")}]
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-destructive"
                      onClick={async () => {
                        const r = await revokeOAuthConsentAction(consent.id);
                        if (r.success) {
                          toast.success("Consentimiento revocado");
                          window.location.reload();
                        } else {
                          toast.error(r.error);
                        }
                      }}
                    >
                      Revocar
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </TabsContent>

        {/* ── TAB 2: POLÍTICAS NUMÉRICAS ── */}
        <TabsContent value="policies" className="space-y-4">
          <div className="rounded-lg border border-border bg-card divide-y divide-border">
            {initialPolicies.map((pol) => (
              <div
                key={pol.key}
                className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1 flex-1 min-w-0">
                  <div className="font-mono text-sm font-semibold">{pol.key}</div>
                  <div className="text-xs text-muted-foreground">{pol.description}</div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Input
                    className="w-36 font-mono text-sm"
                    value={policyDrafts[pol.key] ?? ""}
                    onChange={(e) =>
                      setPolicyDrafts((prev) => ({ ...prev, [pol.key]: e.target.value }))
                    }
                  />
                  <Button
                    size="sm"
                    disabled={savingPolicy === pol.key}
                    onClick={() => handleSavePolicy(pol.key)}
                  >
                    {savingPolicy === pol.key ? "Guardando..." : "Guardar"}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </TabsContent>

        {/* ── TAB 3: CONOCIMIENTO PROPIO DEL NEGOCIO ── */}
        <TabsContent value="knowledge" className="space-y-4">
          <form
            onSubmit={handleAddKnowledge}
            className="rounded-lg border border-border bg-card p-5 space-y-3"
          >
            <div>
              <h2 className="text-base font-semibold">
                Agregar hecho operativo de {BRAND.name}
              </h2>
              <p className="text-xs text-muted-foreground">
                Información específica de este negocio (ej. a quién pertenece cada cuenta, proveedores habituales, reglas locales) que se inyecta en <code className="font-mono">get_business_context</code>.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <Label className="text-xs">Tema</Label>
                <Select value={kTopic} onValueChange={setKTopic}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="general">general (todos)</SelectItem>
                    {BUSINESS_CONTEXT_TOPICS.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1 sm:col-span-2">
                <Label className="text-xs">Título</Label>
                <Input
                  value={kTitle}
                  onChange={(e) => setKTitle(e.target.value)}
                  placeholder="Ej: Titulares de cuentas Nequi y Davivienda"
                  required
                />
              </div>
            </div>
            <div className="space-y-1">
              <Label className="text-xs">Contenido</Label>
              <Textarea
                rows={3}
                value={kContent}
                onChange={(e) => setKContent(e.target.value)}
                placeholder="Describe el hecho con claridad y nombres exactos..."
                required
              />
            </div>
            <Button type="submit" disabled={savingKnowledge}>
              <Plus className="h-4 w-4 mr-1.5" />
              {savingKnowledge ? "Guardando..." : "Guardar hecho"}
            </Button>
          </form>

          <div className="rounded-lg border border-border bg-card divide-y divide-border">
            {initialKnowledge.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                No hay hechos registrados aún. Agrega datos propios de {BRAND.name} arriba.
              </div>
            ) : (
              initialKnowledge.map((item) => (
                <div
                  key={item.id}
                  className="p-4 flex items-start justify-between gap-3"
                >
                  <div className="space-y-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <Badge variant="outline" className="font-mono text-[11px]">
                        {item.topic}
                      </Badge>
                      <span className="font-medium text-sm">{item.title}</span>
                    </div>
                    <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                      {item.content}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive shrink-0"
                    onClick={async () => {
                      const r = await deleteAgentKnowledgeAction(item.id);
                      if (r.success) {
                        toast.success("Hecho eliminado");
                        window.location.reload();
                      } else {
                        toast.error(r.error);
                      }
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))
            )}
          </div>
        </TabsContent>

        {/* ── TAB 4: BITÁCORA DE ACTIVIDAD ── */}
        <TabsContent value="activity" className="space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <Select value={activityToolFilter} onValueChange={setActivityToolFilter}>
              <SelectTrigger className="w-56">
                <SelectValue placeholder="Filtrar herramienta" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas las herramientas</SelectItem>
                {uniqueTools.map((t) => (
                  <SelectItem key={t} value={t}>
                    {t}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={activityStatusFilter} onValueChange={setActivityStatusFilter}>
              <SelectTrigger className="w-44">
                <SelectValue placeholder="Estado" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todos los estados</SelectItem>
                <SelectItem value="ok">ok</SelectItem>
                <SelectItem value="needs_info">needs_info</SelectItem>
                <SelectItem value="blocked">blocked</SelectItem>
                <SelectItem value="error">error</SelectItem>
              </SelectContent>
            </Select>
            <span className="text-xs text-muted-foreground font-mono ml-auto">
              Mostrando {filteredActivity.length} de {initialActivity.length}
            </span>
          </div>

          <div className="rounded-lg border border-border bg-card divide-y divide-border">
            {filteredActivity.length === 0 ? (
              <div className="p-6 text-center text-sm text-muted-foreground">
                Sin llamadas registradas con estos filtros.
              </div>
            ) : (
              filteredActivity.map((row) => {
                const href = entityHref(row.entityType, row.entityId);
                return (
                  <div key={row.id} className="p-4 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-mono text-xs font-semibold">
                          {row.toolName}
                        </span>
                        <Badge
                          variant={
                            row.status === "ok"
                              ? "secondary"
                              : row.status === "blocked" || row.status === "error"
                                ? "destructive"
                                : "outline"
                          }
                        >
                          {row.status}
                        </Badge>
                        <span className="text-xs text-muted-foreground">
                          {row.clientName} · {row.actorName}
                        </span>
                      </div>
                      <div className="flex items-center gap-3 text-xs font-mono text-muted-foreground">
                        <span>{row.durationMs}ms</span>
                        <span>{formatTs(row.createdAt)}</span>
                      </div>
                    </div>
                    {row.outputSummary && (
                      <p className="text-xs text-foreground whitespace-pre-wrap">
                        {row.outputSummary}
                      </p>
                    )}
                    {row.errorMessage && (
                      <p className="text-xs text-destructive">{row.errorMessage}</p>
                    )}
                    {href && row.entityId && (
                      <Link
                        href={href}
                        className="inline-flex items-center gap-1 text-xs text-primary hover:underline font-mono"
                      >
                        Ver {row.entityType} ({row.entityId.slice(0, 8)})
                        <ExternalLink className="h-3 w-3" />
                      </Link>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </TabsContent>

        {/* ── TAB 5: GUÍA DE CONEXIÓN ── */}
        <TabsContent value="connect" className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-lg border border-border bg-card p-4 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Claude Code (API Key)</h3>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => copyText(claudeCodeCmd, "claude-code")}
                >
                  {copiedId === "claude-code" ? "Copiado" : "Copiar"}
                </Button>
              </div>
              <pre className="text-xs font-mono bg-muted/60 p-3 rounded overflow-x-auto">
                {claudeCodeCmd}
              </pre>
            </div>

            <div className="rounded-lg border border-border bg-card p-4 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Codex CLI (~/.codex/config.toml)</h3>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => copyText(codexToml, "codex")}
                >
                  {copiedId === "codex" ? "Copiado" : "Copiar"}
                </Button>
              </div>
              <pre className="text-xs font-mono bg-muted/60 p-3 rounded overflow-x-auto">
                {codexToml}
              </pre>
            </div>

            <div className="rounded-lg border border-border bg-card p-4 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Antigravity (mcp_config.json)</h3>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => copyText(antigravityJson, "agy")}
                >
                  {copiedId === "agy" ? "Copiado" : "Copiar"}
                </Button>
              </div>
              <pre className="text-xs font-mono bg-muted/60 p-3 rounded overflow-x-auto">
                {antigravityJson}
              </pre>
            </div>

            <div className="rounded-lg border border-border bg-card p-4 space-y-2">
              <h3 className="text-sm font-semibold">ChatGPT &amp; Claude.ai (OAuth 2.1)</h3>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Agrega un conector MCP personalizado con la URL{" "}
                <code className="font-mono text-foreground">{mcpEndpointUrl}</code>.
                El cliente descubrirá automáticamente{" "}
                <code className="font-mono">/.well-known/oauth-protected-resource</code> y{" "}
                <code className="font-mono">/.well-known/oauth-authorization-server</code>, te pedirá iniciar sesión como administrador y aprobar permisos de lectura o escritura en{" "}
                <code className="font-mono">/oauth/consent</code>.
              </p>
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
