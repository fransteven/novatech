import type { McpServer } from "@modelcontextprotocol/server";
import { BRAND } from "@/config/brand";
import { BUSINESS_CONTEXT_TOPICS } from "@/lib/business-rules/catalog";
import { renderBusinessContext } from "@/lib/business-rules/render";
import { getPoliciesMap } from "@/services/policy-service";
import { listAgentKnowledge } from "@/services/agent-service";

export function registerMcpResources(server: McpServer): void {
  for (const topic of BUSINESS_CONTEXT_TOPICS) {
    const uri = `${BRAND.slug}://reglas/${topic}`;
    server.registerResource(
      `reglas_${topic}`,
      uri,
      {
        title: `Reglas de negocio: ${topic}`,
        description: `Catálogo vivo de reglas, políticas y hechos del negocio (${BRAND.name}) para el tema "${topic}".`,
        mimeType: "text/markdown",
      },
      async () => {
        const [policies, knowledge] = await Promise.all([
          getPoliciesMap(),
          listAgentKnowledge(true),
        ]);
        const markdown = renderBusinessContext(topic, {
          policies,
          knowledgeFacts: knowledge.map((k) => ({
            topic: k.topic,
            title: k.title,
            content: k.content,
          })),
        });
        return {
          contents: [
            {
              uri,
              mimeType: "text/markdown",
              text: markdown,
            },
          ],
        };
      },
    );
  }
}
