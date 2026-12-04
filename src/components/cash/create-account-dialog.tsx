"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { toast } from "sonner";
import { Plus } from "lucide-react";
import { createCashAccountAction } from "@/app/actions/cash-actions";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { MoneyInput } from "@/components/ui/money-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const schema = z.object({
  name: z.string().min(1, "Nombre requerido"),
  type: z.enum(["cash", "bank", "wallet", "card_processor"]),
  bank: z.string().optional(),
  holderName: z.string().optional(),
  aliasesText: z.string().optional(),
  currency: z.string().default("COP"),
  openingBalance: z.coerce.number().min(0).default(0),
});

type FormValues = z.infer<typeof schema>;

export function CreateAccountDialog() {
  const [open, setOpen] = useState(false);

  const form = useForm<FormValues>({
    resolver: zodResolver(schema) as any,
    defaultValues: {
      name: "",
      type: "cash",
      bank: "",
      holderName: "",
      aliasesText: "",
      currency: "COP",
      openingBalance: 0,
    },
  });

  const onSubmit = async (data: FormValues) => {
    const aliases = (data.aliasesText ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const result = await createCashAccountAction({
      name: data.name,
      type: data.type,
      bank: data.bank?.trim() || null,
      holderName: data.holderName?.trim() || null,
      aliases,
      currency: data.currency,
      openingBalance: data.openingBalance,
    });

    if (result.success) {
      toast.success("Cuenta creada exitosamente");
      form.reset();
      setOpen(false);
    } else {
      toast.error(result.error as string);
    }
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus className="h-4 w-4 mr-1.5" />
          Nueva cuenta
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Nueva Cuenta de Efectivo</DialogTitle>
          <DialogDescription>
            Registra una nueva cuenta para gestionar flujos de caja.
          </DialogDescription>
        </DialogHeader>

        <Form {...form}>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
            <FormField
              control={form.control}
              name="name"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Nombre</FormLabel>
                  <FormControl>
                    <Input placeholder="Ej: Caja principal" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="type"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Tipo</FormLabel>
                  <Select onValueChange={field.onChange} defaultValue={field.value}>
                    <FormControl>
                      <SelectTrigger>
                        <SelectValue placeholder="Selecciona un tipo" />
                      </SelectTrigger>
                    </FormControl>
                    <SelectContent>
                      <SelectItem value="cash">Efectivo</SelectItem>
                      <SelectItem value="bank">Banco</SelectItem>
                      <SelectItem value="wallet">Billetera digital</SelectItem>
                      <SelectItem value="card_processor">Datáfono</SelectItem>
                    </SelectContent>
                  </Select>
                  <FormMessage />
                </FormItem>
              )}
            />
            <div className="grid grid-cols-2 gap-3">
              <FormField
                control={form.control}
                name="bank"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Banco / Entidad (opcional)</FormLabel>
                    <FormControl>
                      <Input placeholder="Ej: Nequi, Davivienda, Lulo" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="holderName"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Titular (opcional)</FormLabel>
                    <FormControl>
                      <Input placeholder="Ej: Frank, Juan Diego, Mireya" {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            <FormField
              control={form.control}
              name="aliasesText"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Alias (separados por coma, opcional)</FormLabel>
                  <FormControl>
                    <Input placeholder="Ej: nequi jd, billetera juan" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="currency"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Moneda</FormLabel>
                  <FormControl>
                    <Input {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <FormField
              control={form.control}
              name="openingBalance"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Saldo inicial</FormLabel>
                  <FormControl>
                    <MoneyInput placeholder="0" value={Number(field.value) || null} onValueChange={(value) => field.onChange(value ?? 0)} onBlur={field.onBlur} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
            <Button type="submit" className="w-full">
              Crear cuenta
            </Button>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
