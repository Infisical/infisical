import { useEffect, useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Stack } from "@infisical/cipher/ui/layout";
import { Loader } from "@infisical/cipher/ui/loader";
import { SmallText, Text } from "@infisical/cipher/ui/text";
import { useNavigate, useParams } from "@tanstack/react-router";
import { addSeconds, format, formatISO } from "date-fns";

import { SessionStorageKeys } from "@app/const";
import type { TAccessSharedSecretResponse } from "@app/hooks/api/secretSharing/types";

import { toast } from "../../../access/toast";
import { AuthPage } from "../../../auth/components/AuthPage";
import { copyText } from "../../../clipboard";
import { v4Path } from "../../../links";
import { resolveV4Href } from "../../../resolveV4Href";
import { BrandedLayout } from "../BrandedLayout";
import { usePublicSecretSharing } from "../PublicLayout";
import { DEFAULT_FAVICON_URL, errorOf } from "../shared";
import { ShareHalftone } from "../ShareHalftone";

import styles from "../public.module.css";

const PasswordPrompt = ({
  invalid,
  pending,
  onSubmit
}: {
  invalid: boolean;
  pending: boolean;
  onSubmit: (password: string) => void;
}) => {
  const [password, setPassword] = useState("");
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (password) onSubmit(password);
      }}
    >
      <Stack gap={16}>
        <Field label="Password" error={invalid ? "Incorrect password" : undefined}>
          <Input
            autoFocus
            type="password"
            value={password}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            invalid={invalid}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
        <Button
          type="submit"
          variant="accent"
          size="lg"
          className="w-full"
          loading={pending}
          disabledReason={password ? undefined : "Enter the password first"}
        >
          View secret
        </Button>
      </Stack>
    </form>
  );
};

const SecretView = ({ secret }: { secret: TAccessSharedSecretResponse }) => {
  const [visible, setVisible] = useState(false);
  const viewsLeft = secret.expiresAfterViews ? secret.expiresAfterViews - 1 : null;
  return (
    <Stack gap={16}>
      <div className={styles.value}>
        <pre className={styles.valueText}>{visible ? secret.secretValue : "••••••••••••••••"}</pre>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          iconOnly
          icon={visible ? "eye-off" : "eye"}
          aria-pressed={visible}
          className={styles.reveal}
          onClick={() => setVisible(!visible)}
        >
          {visible ? "Hide value" : "Reveal value"}
        </Button>
      </div>
      <Button
        variant="accent"
        size="lg"
        className="w-full"
        icon="copy"
        onClick={async () => {
          if (
            await copyText(
              secret.secretValue,
              "Your browser blocked clipboard access. Reveal the value and copy it manually."
            )
          ) {
            toast({ tone: "ok", title: "Secret value copied to clipboard" });
          }
        }}
      >
        Copy value
      </Button>
      {(secret.expiresAt || viewsLeft !== null) && (
        <div className={styles.facts}>
          {secret.expiresAt && (
            <span>
              <Icon name="calendar" size="var(--cipher-size-icon-small)" />
              <span>
                <SmallText className={styles.factLabel}>Expires</SmallText>
                <SmallText muted>
                  {format(new Date(secret.expiresAt), "MMM d, yyyy 'at' h:mm a")}
                </SmallText>
              </span>
            </span>
          )}
          {viewsLeft !== null && (
            <span>
              <Icon name="eye" size="var(--cipher-size-icon-small)" />
              <span>
                <SmallText className={styles.factLabel}>Views remaining</SmallText>
                <SmallText muted>{viewsLeft === 0 ? "Last available view" : viewsLeft}</SmallText>
              </span>
            </span>
          )}
        </div>
      )}
    </Stack>
  );
};

export const ViewSharedSecretPage = () => {
  const { secretId } = useParams({ from: "/v4/_v4-public/shared/secret/$secretId" });
  const navigate = useNavigate();
  const adapter = usePublicSecretSharing();
  const details = adapter.useSharedSecretDetails(secretId);
  const branding = adapter.useSharedSecretBranding(secretId);
  const access = adapter.useAccessSharedSecret();
  const accessed = useRef(false);

  useEffect(() => {
    if (details.data?.isAuthorizedUser && !details.data.isPasswordProtected && !accessed.current) {
      accessed.current = true;
      access.mutate({ sharedSecretId: secretId });
    }
  }, [details.data]);

  const activeError = details.error ?? access.error;
  const { status, message } = errorOf(activeError);
  const isInvalidCredential = message === "Invalid credentials";
  const isUnauthorized = status === 401 && !isInvalidCredential;
  const isCritical = status === 403 || status === 404;

  useEffect(() => {
    if (!activeError) return;
    if (isUnauthorized) {
      sessionStorage.setItem(
        SessionStorageKeys.ORG_LOGIN_SUCCESS_REDIRECT_URL,
        JSON.stringify({
          expiry: formatISO(addSeconds(new Date(), 60)),
          data: window.location.href
        })
      );
      toast({ tone: "neutral", title: "Sign in to view this shared secret" });
      navigate({ href: resolveV4Href(v4Path("/login"), "live") });
      return;
    }
    if (!isInvalidCredential && !isCritical)
      toast({ tone: "bad", title: message ?? "Could not open the shared secret" });
  }, [activeError]);

  const config = branding.data;
  const isBranded = Boolean(config && (config.hasLogo || config.hasFavicon || config.primaryColor));
  const faviconUrl = config?.hasFavicon
    ? adapter.brandingAssetUrl(secretId, "brand-favicon")
    : DEFAULT_FAVICON_URL;

  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
    const original = link?.href;
    if (link) link.href = faviconUrl;
    return () => {
      if (link && original) link.href = original;
    };
  }, [faviconUrl]);

  const secret = access.data;
  const showPassword =
    (details.data?.isPasswordProtected && !secret && !(access.isError && isCritical)) ||
    isInvalidCredential;
  const isLoading =
    details.isPending ||
    branding.isPending ||
    (!details.data?.isPasswordProtected && access.isPending);

  if (isLoading) return <Loader size="page" label="Loading shared secret" />;

  const content = (
    <>
      {showPassword && (
        <PasswordPrompt
          invalid={!access.isPending && isInvalidCredential}
          pending={access.isPending}
          onSubmit={(password) => access.mutate({ sharedSecretId: secretId, password })}
        />
      )}
      {secret && <SecretView secret={secret} />}
      {!showPassword && activeError && !isUnauthorized && (
        <Alert tone="bad">
          <AlertTitle>Unable to view shared secret</AlertTitle>
          <AlertDescription>
            {message || "The secret you are looking for is missing or has expired"}
          </AlertDescription>
        </Alert>
      )}
    </>
  );

  if (config && isBranded)
    return (
      <BrandedLayout
        config={config}
        logoUrl={adapter.brandingAssetUrl(secretId, "brand-logo")}
        pageTitle="Securely Share Secrets"
      >
        <Text className={styles.panelTitle}>View shared secret</Text>
        {content}
      </BrandedLayout>
    );

  return (
    <AuthPage
      variant="focused"
      pageTitle="Securely Share Secrets"
      title="View shared secret"
      decal={<ShareHalftone />}
      bottom={
        <a
          className={styles.quietLink}
          href={resolveV4Href(v4Path("/shared/new"), "live")}
          target="_blank"
          rel="noopener noreferrer"
        >
          Share your own secret
        </a>
      }
    >
      {content}
    </AuthPage>
  );
};
