import { redirect } from "next/navigation";
import { getSessionUser } from "@/lib/auth-guard";
import { MCP_RESOURCE_URL } from "@/lib/auth";
import { getAgentSettingsDashboardData } from "@/app/actions/agent-admin-actions";
import { AgentsSettingsClient } from "@/components/settings/agents-settings-client";

export const dynamic = "force-dynamic";

export default async function AgentesSettingsPage() {
  const user = await getSessionUser();
  if (!user) {
    redirect("/sign-in?redirect=/settings/agentes");
  }
  if (user.role !== "admin") {
    redirect("/dashboard");
  }

  const data = await getAgentSettingsDashboardData();

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
      <AgentsSettingsClient
        mcpEndpointUrl={MCP_RESOURCE_URL}
        initialApiKeys={data.apiKeys}
        initialOAuthClients={data.oauthClients}
        initialOAuthConsents={data.oauthConsents}
        initialPolicies={data.policies}
        initialKnowledge={data.knowledge}
        initialActivity={data.activity}
      />
    </div>
  );
}
