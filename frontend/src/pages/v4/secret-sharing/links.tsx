import type { ComponentProps, ReactNode } from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { SmallText, Text } from "@infisical/cipher/ui/text";
import { Textarea } from "@infisical/cipher/ui/textarea";

import { copyToClipboard } from "@app/helpers/clipboard";

import { toast } from "../access/toast";

import styles from "./secret-sharing.module.css";

const SHORT_SHARE_ORIGIN = "https://secret.new";

const shortShareOrigin = () =>
  ["https://app.infisical.com", "https://us.infisical.com"].includes(window.location.origin)
    ? SHORT_SHARE_ORIGIN
    : window.location.origin;

const publicLink = (path: string, subOrganization?: string, origin = window.location.origin) => {
  const url = new URL(`${origin}${path}`);
  if (subOrganization) url.searchParams.set("subOrganization", subOrganization);
  return url.toString();
};

export const sharedSecretLink = (id: string, subOrganization?: string) =>
  publicLink(`/shared/secret/${id}`, subOrganization, shortShareOrigin());

export const linkLimits = (expiresAt: string, views: string) => [
  `Expires ${expiresAt}`,
  views === "Unlimited" ? "Unlimited views" : `${views} view${views === "1" ? "" : "s"}`
];

export const secretRequestLink = (id: string, subOrganization?: string) =>
  publicLink(`/secret-request/secret/${id}`, subOrganization);

export const writeLink = async (
  value: string,
  copy: { copied: string; blocked?: string } = { copied: "Link copied to clipboard" }
) => {
  try {
    await copyToClipboard(
      value,
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    );
    toast({ tone: "ok", title: copy.copied });
  } catch {
    toast({
      tone: copy.blocked ? "neutral" : "bad",
      title: copy.blocked ?? "Could not copy the link. Your browser blocked clipboard access."
    });
  }
};

export const ResultTitle = ({ children }: { children: ReactNode }) => (
  <span className={styles.resultTitle}>
    <Icon name="check-c" size="1em" />
    {children}
  </span>
);

export const LinkResult = ({
  description,
  url,
  limits
}: {
  description?: string;
  url?: string;
  limits?: string[];
}) => (
  <Stack gap={8}>
    {description && <Text>{description}</Text>}
    {url && (
      <Textarea
        readOnly
        mono
        rows={2}
        maxRows={4}
        className="resize-none break-all"
        aria-label="Link"
        value={url}
        onFocus={(event) => event.currentTarget.select()}
      />
    )}
    {limits && (
      <Inline gap={16}>
        {limits.map((limit) => (
          <SmallText key={limit} muted>
            {limit}
          </SmallText>
        ))}
      </Inline>
    )}
  </Stack>
);

export const CopyLinkButton = ({
  url,
  ...props
}: { url: string } & Pick<ComponentProps<typeof Button>, "variant" | "size" | "className">) => (
  <Button {...props} type="button" icon="copy" autoFocus onClick={() => writeLink(url)}>
    Copy link
  </Button>
);
