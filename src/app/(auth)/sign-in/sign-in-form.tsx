"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { toast } from "sonner";
import Link from "next/link";
import { Loader2 } from "lucide-react";

function SignInForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isLoading, setIsLoading] = useState(false);
  const [formData, setFormData] = useState({
    email: "",
    password: "",
  });

  const hasOAuthParams =
    Boolean(searchParams.get("client_id")) ||
    Boolean(searchParams.get("oauth_query")) ||
    Boolean(searchParams.get("sig"));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoading(true);

    try {
      const result = await authClient.signIn.email({
        email: formData.email,
        password: formData.password,
      });

      if (result.error) {
        toast.error("Error al iniciar sesión", {
          description: result.error.message || "Credenciales inválidas",
        });
        return;
      }

      toast.success("¡Bienvenido!", {
        description: "Sesión iniciada correctamente",
      });

      // Handoff OAuth 2.1: Better Auth oauth-provider devuelve { redirect: true, url }
      const maybeRedirect = result.data as
        | { redirect?: boolean; url?: string }
        | undefined;
      if (maybeRedirect?.redirect && maybeRedirect.url) {
        window.location.href = maybeRedirect.url;
        return;
      }

      if (hasOAuthParams && typeof window !== "undefined") {
        window.location.href = `/oauth/consent${window.location.search}`;
        return;
      }

      const safeRedirect = searchParams.get("redirect");
      if (safeRedirect && safeRedirect.startsWith("/") && !safeRedirect.startsWith("//")) {
        router.push(safeRedirect);
      } else {
        router.push("/dashboard");
      }
      router.refresh();
    } catch (error) {
      console.error("Sign in error:", error);
      toast.error("Error al iniciar sesión", {
        description: "Ocurrió un error inesperado. Intenta de nuevo.",
      });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Card className="border-border bg-card">
      <CardHeader className="space-y-1 text-center">
        <CardTitle className="text-2xl font-bold">Iniciar Sesión</CardTitle>
        <CardDescription>
          {hasOAuthParams
            ? "Inicia sesión como administrador para continuar la autorización del agente"
            : "Ingresa tus credenciales para acceder"}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="email">Correo Electrónico</Label>
            <Input
              id="email"
              type="email"
              placeholder="tu@email.com"
              value={formData.email}
              onChange={(e) =>
                setFormData({ ...formData, email: e.target.value })
              }
              required
              disabled={isLoading}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">Contraseña</Label>
            <Input
              id="password"
              type="password"
              placeholder="••••••••"
              value={formData.password}
              onChange={(e) =>
                setFormData({ ...formData, password: e.target.value })
              }
              required
              disabled={isLoading}
            />
          </div>
          <Button className="w-full" disabled={isLoading}>
            {isLoading ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Iniciando sesión...
              </>
            ) : (
              "Iniciar Sesión"
            )}
          </Button>
          {!hasOAuthParams && (
            <div className="mt-4 text-center text-sm">
              <span className="text-muted-foreground">
                ¿No tienes una cuenta?{" "}
              </span>
              <Link
                href="/sign-up"
                className="font-medium text-primary hover:underline hover:text-primary/80"
              >
                Regístrate
              </Link>
            </div>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

export default function SignInFormContainer() {
  return (
    <Suspense
      fallback={
        <Card className="border-border bg-card">
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            Cargando...
          </CardContent>
        </Card>
      }
    >
      <SignInForm />
    </Suspense>
  );
}
