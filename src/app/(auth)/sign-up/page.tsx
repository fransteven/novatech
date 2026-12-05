import { redirectSignedInUserUnlessOAuth } from "@/lib/auth-guard";
import SignUpForm from "./sign-up-form";

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await redirectSignedInUserUnlessOAuth(await searchParams);
  return <SignUpForm />;
}
