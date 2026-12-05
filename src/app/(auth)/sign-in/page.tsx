import { redirectSignedInUserUnlessOAuth } from "@/lib/auth-guard";
import SignInFormContainer from "./sign-in-form";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectSignedInUserUnlessOAuth(await searchParams);
  return <SignInFormContainer />;
}
