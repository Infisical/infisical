import { useState } from "react";
import { useParams, useSearch } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";

import { PageTitle } from "@app/components/PageTitle";
import { PamAccountType, TPamAccount, useGetPamAccountById } from "@app/hooks/api/pam";
import { PamDataExplorerPage } from "@app/pages/pam/PamDataExplorerPage/PamDataExplorerPage";

import { AwsIamAccessContent } from "./AwsIamAccessContent";
import { DisconnectedScreen } from "./DisconnectedScreen";
import { RdpLauncher } from "./RdpLauncher";
import { DevicePostureGate, SessionAccessGate } from "./ReasonGate";
import { useWebAccessSession } from "./useWebAccessSession";
import { WebAccessStatusCard } from "./WebAccessStatusCard";

const TerminalContent = ({
  account,
  reason,
  mfaSessionId
}: {
  account: TPamAccount;
  reason?: string;
  mfaSessionId?: string;
}) => {
  const [sessionEnded, setSessionEnded] = useState(false);
  const [endReason, setEndReason] = useState<string | undefined>();

  const { containerRef, isConnected, disconnect, reconnect } = useWebAccessSession({
    accountId: account.id,
    accountType: account.accountType,
    reason,
    mfaSessionId,
    onSessionEnd: (reasonText) => {
      setEndReason(reasonText);
      setSessionEnded(true);
    }
  });

  const handleReconnect = () => {
    setEndReason(undefined);
    setSessionEnded(false);
    reconnect();
  };

  let statusLabel = "Connecting";
  let statusDotClass = "bg-warning";
  if (isConnected) {
    statusLabel = "Connected";
    statusDotClass = "bg-success";
  } else if (sessionEnded) {
    statusLabel = "Disconnected";
    statusDotClass = "bg-muted";
  }

  return (
    <div className="flex h-dvh w-screen flex-col bg-background">
      <div
        className="relative thin-scrollbar flex-1 overflow-x-auto overflow-y-hidden p-2 [&_.xterm-viewport]:thin-scrollbar"
        style={{ minHeight: 0 }}
      >
        <div ref={containerRef} className="h-full" style={{ minWidth: "100%" }} />
        {sessionEnded && (
          <DisconnectedScreen onReconnect={handleReconnect} description={endReason} />
        )}
      </div>
      <div className="flex items-center justify-between border-t border-border bg-card px-3 py-1.5 text-xs">
        <span className="flex items-center gap-1.5">
          <span className={`inline-block size-2 rounded-full ${statusDotClass}`} />
          <span className="text-muted">{statusLabel}</span>
          {isConnected && (
            <button
              type="button"
              onClick={disconnect}
              className="ml-2 text-muted hover:text-danger"
            >
              Disconnect
            </button>
          )}
        </span>
        <div className="flex items-center gap-4">
          <span>
            <span className="text-muted">Account:</span>{" "}
            <span className="text-muted">{account.name}</span>
          </span>
        </div>
      </div>
    </div>
  );
};

const PageContent = () => {
  const params = useParams({
    strict: false
  }) as {
    accountId?: string;
    accountType?: string;
  };

  const { accountId } = params;
  const { host: preselectedHost } = useSearch({ strict: false }) as { host?: string };
  const { data: account, isPending } = useGetPamAccountById(accountId);

  if (isPending) {
    return (
      <div className="flex h-dvh w-screen items-center justify-center bg-background text-muted">
        Loading...
      </div>
    );
  }

  if (!account) {
    return (
      <WebAccessStatusCard
        tone="danger"
        icon={TriangleAlert}
        title="Account not found"
        description={`Could not find an account with ID ${accountId}.`}
      />
    );
  }

  if (account.accountType === PamAccountType.AwsIam) {
    return (
      <DevicePostureGate account={account}>
        <AwsIamAccessContent account={account} />
      </DevicePostureGate>
    );
  }

  if (account.accountType === PamAccountType.SSH) {
    return (
      <DevicePostureGate account={account}>
        <TerminalContent account={account} />
      </DevicePostureGate>
    );
  }

  return (
    <SessionAccessGate account={account}>
      {({ reason, mfaSessionId }) => {
        if (
          account.accountType === PamAccountType.Postgres ||
          account.accountType === PamAccountType.CockroachDB ||
          account.accountType === PamAccountType.MySQL ||
          account.accountType === PamAccountType.MsSQL ||
          account.accountType === PamAccountType.Snowflake ||
          account.accountType === PamAccountType.ClickHouse
        ) {
          return <PamDataExplorerPage reason={reason} mfaSessionId={mfaSessionId} />;
        }
        if (
          account.accountType === PamAccountType.Windows ||
          account.accountType === PamAccountType.WindowsAd
        ) {
          return (
            <RdpLauncher
              account={account}
              reason={reason}
              mfaSessionId={mfaSessionId}
              preselectedHost={preselectedHost}
            />
          );
        }
        return <TerminalContent account={account} reason={reason} mfaSessionId={mfaSessionId} />;
      }}
    </SessionAccessGate>
  );
};

export const PamAccountAccessPage = () => {
  return (
    <>
      <PageTitle title="Web Access" />
      <link rel="icon" href="/infisical.ico" />
      <PageContent />
    </>
  );
};
