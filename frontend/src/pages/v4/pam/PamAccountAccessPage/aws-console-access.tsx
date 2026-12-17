import { useRef, useState } from "react";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TPamAccount } from "@app/hooks/api/pam";
import { ProviderLabel } from "@app/pages/v4/components/provider-label";

import { errorMessage } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { isDeviceVerificationRequired } from "../device-verification";
import { AccessFailed, AccessPending, ReasonCard, useDeviceVerification } from "./access-gate";
import { MFA_FAILED, mfaSessionIdOf, requiresReason } from "./web-access";

export const AwsConsoleAccess = ({ account }: { account: TPamAccount }) => {
  const accessAccount = useV4Adapter("pam").useAccessAccount();
  const runMfa = useV4Adapter("pamAccess").useMfaChallenge();
  const { deviceVerificationId, requestDeviceCheck } = useDeviceVerification();
  const [step, setStep] = useState<"reason" | "mfa" | "loading" | "error">("reason");
  const [reason, setReason] = useState("");
  const [failure, setFailure] = useState("");
  const requestedRef = useRef(false);

  const fail = (message: string) => {
    setFailure(message);
    setStep("error");
  };

  const openConsole = async (mfaSessionId?: string): Promise<void> => {
    if (!account.folderName) {
      fail("Account folder name is missing");
      return;
    }
    setStep("loading");
    try {
      const response = await accessAccount.mutateAsync({
        path: `${account.folderName}/${account.name}`,
        reason: reason.trim() || undefined,
        accessMethod: "web",
        mfaSessionId,
        deviceVerificationId
      });
      const consoleUrl = response.metadata?.consoleUrl;
      if (!consoleUrl) {
        fail("Backend did not return a console URL");
        return;
      }
      window.location.href = consoleUrl;
    } catch (error) {
      if (isDeviceVerificationRequired(error)) {
        requestDeviceCheck();
        return;
      }
      const challenge = mfaSessionIdOf(error);
      if (!challenge) {
        fail(errorMessage(error) ?? "Failed to access AWS Console");
        return;
      }
      setStep("mfa");
      const outcome = await runMfa(challenge);
      if (outcome === "verified") await openConsole(challenge);
      else fail(MFA_FAILED[outcome]);
    }
  };

  if (step === "error")
    return (
      <AccessFailed
        message={failure}
        onRetry={() => {
          requestedRef.current = false;
          setStep("reason");
        }}
      />
    );
  if (step === "mfa")
    return (
      <AccessPending
        title="MFA verification"
        label="Complete multi-factor authentication in the pop-up window"
      />
    );
  if (step === "loading")
    return (
      <AccessPending
        title={
          <ProviderLabel kind="app-connection" value={AppConnection.AWS}>
            AWS Console
          </ProviderLabel>
        }
        label="Connecting to AWS"
      />
    );
  return (
    <ReasonCard
      required={requiresReason(account)}
      reason={reason}
      onReasonChange={setReason}
      onContinue={() => {
        if (requestedRef.current) return;
        requestedRef.current = true;
        openConsole();
      }}
    />
  );
};
