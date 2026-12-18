import { useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Combobox } from "@infisical/cipher/ui/combobox";
import { Field } from "@infisical/cipher/ui/field";
import { Icon } from "@infisical/cipher/ui/icon";
import { Inline, Stack } from "@infisical/cipher/ui/layout";
import { RadioGroup, RadioGroupCard } from "@infisical/cipher/ui/radio-group";
import {
  Sheet,
  SheetAside,
  SheetBody,
  SheetContent,
  SheetFooter
} from "@infisical/cipher/ui/sheet";
import { Skeleton } from "@infisical/cipher/ui/skeleton";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { Link, useParams } from "@tanstack/react-router";

import type { TPamAccount } from "@app/hooks/api/pam";
import { ProviderLogo } from "@app/pages/v4/components/provider-logo";

import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo } from "../../links";
import { requiresDevicePosture } from "../PamAccountAccessPage/web-access";
import { accountHosts, browserUnavailableReason, cliLaunchCommand } from "./launch-command";
import { AccountOverview } from "./request-access";

type LaunchMethod = "browser" | "cli";

export const CliCommand = ({
  account,
  host
}: {
  account: { name: string; folderName: string | null };
  host?: string;
}) => (
  <Field label="Command">
    <Snippet
      label="Command"
      copyLabel="Copy command"
      prompt="$"
      maxLines={6}
      value={cliLaunchCommand(account, host)}
    />
  </Field>
);

const MethodPicker = ({
  method,
  browserReason,
  onChange
}: {
  method: LaunchMethod;
  browserReason?: string;
  onChange: (method: LaunchMethod) => void;
}) => (
  <RadioGroup
    aria-label="Launch method"
    columns={2}
    value={method}
    onValueChange={(value) => onChange(value as LaunchMethod)}
  >
    <RadioGroupCard
      value="browser"
      title="Browser"
      media={<Icon name="globe" />}
      description={browserReason}
      disabled={Boolean(browserReason)}
    />
    <RadioGroupCard value="cli" title="CLI" media={<Icon name="terminal" />} />
  </RadioGroup>
);

const useBrowserSupport = (account?: TPamAccount) => {
  const { data: accountTypes = [], isPending, error } = useV4Adapter("pam").useAccountTypes();
  const meta = accountTypes.find(({ type }) => type === account?.accountType);
  if (!account) return { meta };
  if (!meta && isPending) return { meta, browserReason: "Checking browser support" };
  return { meta, browserReason: browserUnavailableReason(meta, account, Boolean(error)) };
};

const LaunchFooter = ({
  account,
  host,
  hostMissing
}: {
  account: TPamAccount;
  host?: string;
  hostMissing: boolean;
}) => {
  const go = useGo();
  const { orgId } = useParams({ strict: false }) as { orgId: string };
  return (
    <Inline justify="end">
      {hostMissing ? (
        <Button disabledReason="Choose a host first">Open in new tab</Button>
      ) : (
        <Button asChild>
          <Link
            {...go.link(
              orgHref(
                orgId,
                `/pam/accounts/${account.accountType}/${account.id}/access${
                  host ? `?host=${encodeURIComponent(host)}` : ""
                }`
              )
            )}
            target="_blank"
            rel="noopener"
          >
            Open in new tab
          </Link>
        </Button>
      )}
    </Inline>
  );
};

type LaunchChoice = { accountId?: string; method: LaunchMethod; host: string };

export const LaunchSessionSheet = ({
  accountId,
  onOpenChange
}: {
  accountId?: string;
  onOpenChange: (open: boolean) => void;
}) => {
  const { data: account, isPending } = useV4Adapter("pam").useAccount(accountId);
  const { meta, browserReason } = useBrowserSupport(account);
  const [choice, setChoice] = useState<LaunchChoice>({ method: "browser", host: "" });
  const current: LaunchChoice =
    choice.accountId === accountId ? choice : { method: "browser", host: "" };
  const method: LaunchMethod = browserReason ? "cli" : current.method;
  const hosts = accountHosts(account);
  const host = hosts.length > 1 ? current.host || undefined : hosts[0];
  const choose = (patch: Partial<LaunchChoice>) => setChoice({ ...current, ...patch, accountId });

  return (
    <Sheet open={Boolean(accountId)} onOpenChange={onOpenChange}>
      <SheetContent size="xl">
        <SheetAside
          mainLabel="Launch"
          media={meta && <ProviderLogo icon={meta.icon} alt={meta.name} />}
          title={account?.name ?? (isPending ? "Loading account" : "Account not found")}
          description={account?.folderName ?? undefined}
          badges={meta && <Badge tone="outline">{meta.name}</Badge>}
        >
          {account ? (
            <AccountOverview account={account} meta={meta} />
          ) : (
            isPending && <Skeleton lines={4} />
          )}
        </SheetAside>
        <SheetBody>
          {account ? (
            <Stack gap={24}>
              <MethodPicker
                method={method}
                browserReason={browserReason}
                onChange={(next) => choose({ method: next })}
              />
              {hosts.length > 1 && (
                <Field label="Host">
                  <Combobox
                    label="Host"
                    placeholder="Choose a host"
                    options={hosts.map((value) => ({ value, label: value }))}
                    value={current.host}
                    onValueChange={(next) => choose({ host: next })}
                  />
                </Field>
              )}
              {requiresDevicePosture(account) && (
                <Alert tone="info">
                  {method === "browser"
                    ? "This account requires a device that passes the posture checks. You'll verify this device with the Infisical CLI before the session opens."
                    : "This account requires a device that passes the posture checks. The CLI checks this device when you run the command."}
                </Alert>
              )}
              {method === "cli" && (
                <CliCommand account={account} host={hosts.length > 1 ? (host ?? "HOST") : host} />
              )}
            </Stack>
          ) : (
            isPending && <Skeleton height={96} />
          )}
        </SheetBody>
        {account && method === "browser" && (
          <SheetFooter>
            <LaunchFooter account={account} host={host} hostMissing={hosts.length > 1 && !host} />
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
};
