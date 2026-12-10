import { type ReactNode, useState } from "react";
import { Badge } from "@infisical/cipher/ui/badge";
import { Button } from "@infisical/cipher/ui/button";
import { Inline } from "@infisical/cipher/ui/layout";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetSubheader,
  SheetTitle
} from "@infisical/cipher/ui/sheet";

import { getDynamicSecretProviderRuntimeMetadata } from "@app/components/dynamic-secrets/DynamicSecretProviderForm/runtimeMetadata";
import type { DynamicSecretProviders } from "@app/hooks/api/dynamicSecret/types";

import type { DynamicSecretResource } from "../flows/dynamic-secret-flow";
import { environmentLabel } from "../flows/shared";
import { useLastDefined } from "../use-last-defined";
import {
  DynamicSecretLeaseProvision,
  LEASE_FORM_ID,
  type LeaseRequest,
  type LeaseResult
} from "./dynamic-secret-lease-provision";
import { type DynamicSecretLease, DynamicSecretLeaseList } from "./dynamic-secret-leases";
import { DynamicSecretOAuthConnect, type OAuthConnectPrompt } from "./dynamic-secret-oauth-connect";

import styles from "./row-actions.module.css";

export type ProvisionOutcome = LeaseResult | { connect: OAuthConnectPrompt };

const headings: Record<
  "list" | "generate" | "connect" | "credentials",
  { title: string; description?: string }
> = {
  list: { title: "Leases" },
  generate: { title: "Generate lease" },
  connect: { title: "Generate lease" },
  credentials: {
    title: "Lease credentials",
    description: "Shown once. Copy them before you go back."
  }
};

export function DynamicSecretLeasesSheet({
  entry: openEntry,
  provider,
  leases,
  loading,
  onClose,
  onProvision,
  onRenew,
  onRevoke,
  leaseBlock,
  onConnect,
  userConnections
}: {
  entry?: DynamicSecretResource;
  provider: DynamicSecretProviders;
  leases: readonly DynamicSecretLease[];
  loading: boolean;
  onClose: () => void;
  onProvision: (request: LeaseRequest) => Promise<ProvisionOutcome | undefined>;
  onRenew: (leaseId: string, ttl: string) => void;
  onRevoke: (leaseId: string, isForced: boolean) => void;
  leaseBlock?: string;
  // Separate from the users list: anyone who can lease may need to connect, even without seeing the grant type.
  onConnect: () => Promise<void>;
  userConnections?: ReactNode;
}) {
  const entry = useLastDefined(openEntry);
  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState<LeaseResult>();
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [connectPrompt, setConnectPrompt] = useState<OAuthConnectPrompt>();
  const [connecting, setConnecting] = useState(false);
  if (!entry) return null;

  const { leaseCapabilities } = getDynamicSecretProviderRuntimeMetadata(provider);
  let view: keyof typeof headings = "list";
  if (generating) {
    view = "generate";
    if (connectPrompt) view = "connect";
    if (result) view = "credentials";
  }
  const startGenerating = () => {
    setResult(undefined);
    setConnectPrompt(undefined);
    setAttempt((value) => value + 1);
    setGenerating(true);
  };
  const backToList = () => {
    setGenerating(false);
    setResult(undefined);
    setConnectPrompt(undefined);
  };
  const provision = (request: LeaseRequest) => {
    setPending(true);
    onProvision(request)
      .then((next) => {
        if (!next) return;
        if ("connect" in next) setConnectPrompt(next.connect);
        else setResult(next);
      })
      .finally(() => setPending(false));
  };
  const connect = () => {
    setConnecting(true);
    onConnect().catch(() => setConnecting(false));
  };

  let footer;
  if (view === "list" && (userConnections || (!loading && leases.length > 0)))
    footer = (
      <Button disabledReason={leaseBlock} onClick={startGenerating}>
        Generate lease
      </Button>
    );
  if (view === "generate" && !leaseCapabilities.autoGenerate)
    footer = (
      <>
        <Button variant="ghost" onClick={backToList}>
          Back
        </Button>
        <Button type="submit" form={LEASE_FORM_ID} loading={pending}>
          Generate lease
        </Button>
      </>
    );
  if (view === "connect")
    footer = (
      <>
        <Button
          variant="ghost"
          disabledReason={connecting ? "Opening the provider's sign-in page" : undefined}
          onClick={() => setConnectPrompt(undefined)}
        >
          Back
        </Button>
        <Button icon="link" loading={connecting} onClick={connect}>
          Connect
        </Button>
      </>
    );
  if (view === "credentials") footer = <Button onClick={backToList}>Back to leases</Button>;

  const description =
    view === "list" && userConnections
      ? "Users who connected their account, and their active leases. Deleting a user's tokens revokes them at the provider and ends their leases."
      : headings[view].description;
  let body;
  if (view === "list")
    body = userConnections ?? (
      <DynamicSecretLeaseList
        entry={entry}
        leases={leases}
        loading={loading}
        canRenew={leaseCapabilities.supportsRenewal}
        onGenerate={startGenerating}
        onRenew={onRenew}
        onRevoke={onRevoke}
        leaseBlock={leaseBlock}
      />
    );
  else if (view === "connect" && connectPrompt)
    body = <DynamicSecretOAuthConnect prompt={connectPrompt} name={entry.name} />;
  else
    body = (
      <DynamicSecretLeaseProvision
        key={attempt}
        provider={provider}
        result={result}
        onProvision={provision}
      />
    );

  return (
    <Sheet
      open={Boolean(openEntry)}
      onOpenChange={(next) => {
        if (next) return;
        backToList();
        onClose();
      }}
    >
      <SheetContent size="lg" pending={pending || connecting}>
        <SheetHeader>
          <SheetTitle>{headings[view].title}</SheetTitle>
          {description && <SheetDescription>{description}</SheetDescription>}
        </SheetHeader>
        <SheetSubheader className={styles.subject}>
          <span className={styles.subjectName}>{entry.name}</span>
          <Badge tone="outline">{environmentLabel(entry.environment)}</Badge>
        </SheetSubheader>
        <SheetBody>{body}</SheetBody>
        {footer && (
          <SheetFooter>
            <Inline gap={8} justify="end">
              {footer}
            </Inline>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
