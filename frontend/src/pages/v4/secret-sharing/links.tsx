import { Button } from "@infisical/cipher/ui/button";
import { type IconName } from "@infisical/cipher/ui/icon";
import { Input } from "@infisical/cipher/ui/input";
import { Inset } from "@infisical/cipher/ui/inset";
import { Media } from "@infisical/cipher/ui/item";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { Heading, SmallText, StatusText } from "@infisical/cipher/ui/text";

import { copyToClipboard } from "@app/helpers/clipboard";

import { toast } from "../access/toast";

import styles from "./secret-sharing.module.css";

const publicLink = (path: string, subOrganization?: string) => {
  const url = new URL(`${window.location.origin}${path}`);
  if (subOrganization) url.searchParams.set("subOrganization", subOrganization);
  return url.toString();
};

export const sharedSecretLink = (id: string, subOrganization?: string) =>
  publicLink(`/shared/secret/${id}`, subOrganization);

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

export const LinkResult = ({
  title,
  description,
  url,
  meta
}: {
  title: string;
  description: string;
  url?: string;
  meta: { icon: IconName; label: string }[];
}) => (
  <Stack gap={8} className={styles.result}>
    <Stack gap={8} align="center">
      <Media icon="check-c" tone="ok" />
      <Heading level={3} size="subsection">
        {title}
      </Heading>
      <SmallText muted className={styles.center}>
        {description}
      </SmallText>
    </Stack>
    {url && (
      <Input
        readOnly
        mono
        aria-label="Link"
        value={url}
        onFocus={(event) => event.currentTarget.select()}
        trailing={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            iconOnly
            icon="copy"
            onClick={() => writeLink(url)}
          >
            Copy link
          </Button>
        }
      />
    )}
    {meta.length > 0 && (
      <Inset>
        <Inline gap={12}>
          {meta.map((item) => (
            <StatusText key={item.label} size="sm" icon={item.icon}>
              {item.label}
            </StatusText>
          ))}
        </Inline>
      </Inset>
    )}
  </Stack>
);
