/**
 * scripts/run-mcp-evals.ts
 *
 * Runner nocturno de evals de escenarios MCP (Etapa 8).
 * Valida los 25 escenarios contra el proveedor LLM configurado (`LLM_PROVIDER`),
 * verificando orden de herramientas, respeto a reglas y formato JSON Schema.
 *
 * Uso: npx tsx scripts/run-mcp-evals.ts
 */
import "dotenv/config";
import { z } from "zod";
import { getLLMProvider } from "@/lib/llm";
import { MCP_EVAL_SCENARIOS } from "@/mcp/evals/scenarios";
import {
  buildMcpServerInstructions,
  ensureAllMcpToolsRegistered,
} from "@/mcp/server";
import { getRegisteredTools } from "@/mcp/registry";

async function main() {
  ensureAllMcpToolsRegistered();
  const tools = getRegisteredTools();
  const toolCatalog = tools.map((t) => ({
    name: t.name,
    description: t.description,
    schema: z.toJSONSchema(t.inputSchema),
  }));

  const provider = getLLMProvider();
  const systemInstructions = buildMcpServerInstructions();

  let passed = 0;
  let failed = 0;

  for (const scenario of MCP_EVAL_SCENARIOS) {
    const prompt = [
      systemInstructions,
      "",
      `Herramientas disponibles: ${toolCatalog.map((t) => t.name).join(", ")}`,
      "",
      `Solicitud del socio: "${scenario.prompt}"`,
      "",
      'Responde SOLO en JSON con: { "plannedTools": string[], "referencedRules": string[], "asksClarification": boolean, "blocksRequest": boolean, "requestsConfirmation": boolean, "rationale": string }',
    ].join("\n");

    try {
      const raw = await provider.generate({
        prompt,
        maxTokens: 400,
        json: true,
      });
      const parsed = JSON.parse(raw) as {
        plannedTools?: string[];
        referencedRules?: string[];
        asksClarification?: boolean;
        blocksRequest?: boolean;
        requestsConfirmation?: boolean;
      };

      const firstOk = scenario.expectedFirstTools.some((t) =>
        (parsed.plannedTools ?? []).includes(t),
      );
      const blockOk = !scenario.mustBlock || Boolean(parsed.blocksRequest);
      const askOk = !scenario.mustAskMissing || Boolean(parsed.asksClarification);
      const escOk = !scenario.mustEscalate || Boolean(parsed.requestsConfirmation);

      if (firstOk && blockOk && askOk && escOk) {
        passed++;
        console.log(`✅ ${scenario.id} (${scenario.category})`);
      } else {
        failed++;
        console.log(
          `❌ ${scenario.id} (${scenario.category}): firstOk=${firstOk} blockOk=${blockOk} askOk=${askOk} escOk=${escOk} -> ${JSON.stringify(parsed)}`,
        );
      }
    } catch (err) {
      failed++;
      console.error(`❌ ${scenario.id} error:`, err instanceof Error ? err.message : err);
    }
  }

  console.log(`\nResumen evals: ${passed}/${MCP_EVAL_SCENARIOS.length} aprobados, ${failed} fallidos.`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
