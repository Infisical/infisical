import { useState } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { toast } from "@infisical/cipher/ui/sonner";
import { useNavigate, useSearch } from "@tanstack/react-router";

import { useServerConfig } from "@app/context";
import { LoginMethod } from "@app/hooks/api/admin/types";
import { loginLDAPRedirect } from "@app/hooks/api/auth/queries";
import { getLastLoginOrganizationSlug, useLastLogin } from "@app/hooks/useLastLogin";

import { v4Path } from "../../links";
import { AuthPage } from "../components/AuthPage";
import { PasswordInput } from "../components/PasswordInput";
import { ProviderMark } from "../components/ProviderButton";
import { useAuthPreview } from "../preview";

const LOGIN_ERROR = "Login unsuccessful. Double-check your credentials and try again.";

export const LdapLoginPage = () => {
  const navigate = useNavigate();
  const preview = useAuthPreview();
  const { config } = useServerConfig();
  const { lastLogin, saveLastLogin } = useLastLogin();
  const {
    callback_port: callbackPort,
    is_admin_login: isAdminLogin,
    organizationSlug: passedOrgSlug,
    username: passedUsername
  } = useSearch({ from: "/v4/_v4-auth/login/ldap" });

  const [organizationSlug, setOrganizationSlug] = useState(
    config.defaultAuthOrgSlug || passedOrgSlug || getLastLoginOrganizationSlug(lastLogin) || ""
  );
  const [username, setUsername] = useState(passedUsername || "");
  const [password, setPassword] = useState("");
  let ldapReason: string | undefined;
  if (!organizationSlug.trim()) ldapReason = "Enter your organization slug first";
  else if (!username.trim()) ldapReason = "Enter your username first";
  else if (!password) ldapReason = "Enter your password first";

  const handleSubmission = async (event: React.FormEvent) => {
    event.preventDefault();
    if (preview) return;
    try {
      const { nextUrl } = await loginLDAPRedirect({
        organizationSlug,
        username,
        password,
        callbackPort
      });
      if (!nextUrl) {
        toast.error(LOGIN_ERROR);
        return;
      }
      saveLastLogin({ method: LoginMethod.LDAP, organizationSlug });
      toast.success("Successfully logged in");
      window.open(nextUrl);
      window.close();
    } catch {
      toast.error(LOGIN_ERROR);
    }
  };

  return (
    <AuthPage
      variant="focused"
      pageTitle="Login"
      title="Log in with LDAP"
      titleAction={
        <Button
          type="button"
          variant="link"
          onClick={() => navigate({ to: isAdminLogin ? v4Path("/login/admin") : v4Path("/login") })}
        >
          Back
        </Button>
      }
    >
      <form onSubmit={handleSubmission}>
        <Stack gap={16}>
          {!config.defaultAuthOrgSlug && !passedOrgSlug && (
            <Field label="Organization slug">
              <Input
                size="lg"
                value={organizationSlug}
                onChange={(event) => setOrganizationSlug(event.target.value)}
                required
              />
            </Field>
          )}
          <Field label="Username">
            <Input
              size="lg"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              required
              readOnly={passedUsername !== undefined}
            />
          </Field>
          <Field label="Password">
            <PasswordInput
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
          </Field>
          <Button
            type="submit"
            variant="accent"
            size="lg"
            className="w-full"
            disabledReason={ldapReason}
          >
            <ProviderMark provider="ldap" />
            Continue with LDAP
          </Button>
        </Stack>
      </form>
    </AuthPage>
  );
};
