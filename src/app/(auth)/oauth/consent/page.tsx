import { getOAuthConsentClientInfoAction } from "@/app/actions/agent-admin-actions";
import ConsentFormContainer from "./consent-form";

export const dynamic = "force-dynamic";

export default async function OAuthConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { client_id: clientId } = await searchParams;
  const client =
    typeof clientId === "string"
      ? await getOAuthConsentClientInfoAction(clientId)
      : null;

  return <ConsentFormContainer clientName={client?.name ?? null} />;
}
