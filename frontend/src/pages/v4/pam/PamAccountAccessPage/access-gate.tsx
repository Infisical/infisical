import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
  useState
} from "react";
import { Button } from "@infisical/cipher/ui/button";
import { Card } from "@infisical/cipher/ui/card";
import { Field } from "@infisical/cipher/ui/field";
import { Spinner } from "@infisical/cipher/ui/spinner";
import { Textarea } from "@infisical/cipher/ui/textarea";

import type { TPamAccount } from "@app/hooks/api/pam";

import { errorMessage } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import type { TWebAccessTransport } from "../../data/pam/web-access/contract";
import { DeviceVerification, isDeviceVerificationRequired } from "../device-verification";
import {
  MFA_FAILED,
  mfaSessionIdOf,
  requiresApproval,
  requiresDevicePosture,
  requiresMfa,
  requiresReason
} from "./web-access";

export const AccessCard = ({
  title,
  description,
  footer,
  children
}: {
  title: ReactNode;
  description?: string;
  footer?: ReactNode;
  children?: ReactNode;
}) => (
  <div
    style={{
      display: "flex",
      flex: 1,
      alignItems: "center",
      justifyContent: "center",
      padding: "var(--cipher-space-24) 0"
    }}
  >
    <Card
      title={title}
      description={description}
      footer={footer}
      style={{ width: "100%", maxWidth: 480 }}
    >
      {children}
    </Card>
  </div>
);

export const AccessFailed = ({ message, onRetry }: { message: string; onRetry: () => void }) => (
  <AccessCard
    title="Access failed"
    footer={
      <Button variant="outline" icon="sync" onClick={onRetry}>
        Try again
      </Button>
    }
  >
    {message}
  </AccessCard>
);

export const AccessPending = ({ title, label }: { title: ReactNode; label: string }) => (
  <AccessCard title={title}>
    <Spinner size="base" label={label} />
  </AccessCard>
);

export const ReasonCard = ({
  required,
  reason,
  onReasonChange,
  onContinue
}: {
  required: boolean;
  reason: string;
  onReasonChange: (reason: string) => void;
  onContinue: () => void;
}) => {
  const canContinue = !required || reason.trim().length > 0;
  return (
    <AccessCard
      title="Before you continue"
      footer={
        <Button
          disabledReason={canContinue ? undefined : "Enter a reason first"}
          onClick={onContinue}
        >
          {!required && !reason.trim() ? "Skip and continue" : "Continue"}
        </Button>
      }
    >
      <Field
        label="Reason"
        wide
        optional={!required}
        description="Stored with this session for audit."
      >
        <Textarea
          rows={3}
          maxLength={1000}
          placeholder="Running migration for release 2.4"
          value={reason}
          onChange={(event) => onReasonChange(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canContinue)
              onContinue();
          }}
        />
      </Field>
    </AccessCard>
  );
};

type TDeviceVerificationContext = {
  deviceVerificationId?: string;
  // Sends the user back to the device step, for a check that expired or a grant approved for one device
  requestDeviceCheck: () => void;
};

const DeviceVerificationContext = createContext<TDeviceVerificationContext>({
  requestDeviceCheck: () => {}
});

export const useDeviceVerification = () => useContext(DeviceVerificationContext);

export const useGatedWebAccess = (): TWebAccessTransport => {
  const transport = useV4Adapter("pam").useWebAccess();
  const { deviceVerificationId, requestDeviceCheck } = useDeviceVerification();
  const deviceRef = useRef({ deviceVerificationId, requestDeviceCheck });
  deviceRef.current = { deviceVerificationId, requestDeviceCheck };
  return useMemo(
    () => ({
      ...transport,
      requestTicket: async (input) => {
        try {
          return await transport.requestTicket({
            ...input,
            deviceVerificationId: deviceRef.current.deviceVerificationId
          });
        } catch (error) {
          if (isDeviceVerificationRequired(error)) deviceRef.current.requestDeviceCheck();
          throw error;
        }
      }
    }),
    [transport]
  );
};

const DeviceCheckCard = ({
  account,
  isBound,
  onVerified
}: {
  account: TPamAccount;
  isBound: boolean;
  onVerified: (verificationId: string) => void;
}) => (
  <AccessCard
    title="Device verification required"
    description={
      isBound
        ? `Your access to ${account.name} was approved for one device. Check that you're on it.`
        : `${account.name} requires a device that passes the posture checks.`
    }
  >
    <DeviceVerification accountId={account.id} autoStart onVerified={onVerified} />
  </AccessCard>
);

const DEVICE_CONTINUE_DELAY_MS = 1500;

// For flows with their own reason and MFA steps, which only need the device check
export const DevicePostureGate = ({
  account,
  children
}: {
  account: TPamAccount;
  children: ReactNode;
}) => {
  const policyRequiresDevice = requiresDevicePosture(account);
  const [needsCheck, setNeedsCheck] = useState(policyRequiresDevice);
  const [isBound, setIsBound] = useState(false);
  const [deviceVerificationId, setDeviceVerificationId] = useState<string>();
  const deviceContext = useMemo(
    () => ({
      deviceVerificationId,
      requestDeviceCheck: () => {
        setDeviceVerificationId(undefined);
        setIsBound(!policyRequiresDevice);
        setNeedsCheck(true);
      }
    }),
    [deviceVerificationId, policyRequiresDevice]
  );

  if (needsCheck)
    return (
      <DeviceCheckCard
        account={account}
        isBound={isBound}
        onVerified={(verificationId) => {
          setDeviceVerificationId(verificationId);
          setTimeout(() => setNeedsCheck(false), DEVICE_CONTINUE_DELAY_MS);
        }}
      />
    );

  return (
    <DeviceVerificationContext.Provider value={deviceContext}>
      <Fragment key={deviceVerificationId}>{children}</Fragment>
    </DeviceVerificationContext.Provider>
  );
};

type TGateResult = { reason?: string; mfaSessionId?: string; deviceVerificationId?: string };

export const SessionAccessGate = ({
  account,
  children
}: {
  account: TPamAccount;
  children: (result: TGateResult) => ReactNode;
}) => {
  const webAccess = useV4Adapter("pam").useWebAccess();
  const runMfa = useV4Adapter("pamAccess").useMfaChallenge();
  const [step, setStep] = useState<
    "reason" | "device" | "checking" | "mfa" | "verifying" | "done" | "error"
  >("reason");
  const [reason, setReason] = useState("");
  const [mfaSessionId, setMfaSessionId] = useState<string>();
  const [deviceVerificationId, setDeviceVerificationId] = useState<string>();
  const [isBound, setIsBound] = useState(false);
  const [failure, setFailure] = useState("");
  const trimmed = reason.trim() || undefined;
  const policyRequiresDevice = requiresDevicePosture(account);
  const deviceContext = useMemo(
    () => ({
      deviceVerificationId,
      requestDeviceCheck: () => {
        setDeviceVerificationId(undefined);
        setIsBound(!policyRequiresDevice);
        setStep("device");
      }
    }),
    [deviceVerificationId, policyRequiresDevice]
  );

  const fail = (message: string) => {
    setFailure(message);
    setStep("error");
  };

  const continueToMfa = async (verificationId?: string) => {
    // A grant approved for one device needs a device check too, which only the server knows about
    const mayNeedDevice = requiresApproval(account) && !verificationId && !policyRequiresDevice;
    if (!requiresMfa(account) && !mayNeedDevice) {
      setStep("done");
      return;
    }
    setStep("checking");
    try {
      await webAccess.requestTicket({
        accountId: account.id,
        reason: trimmed,
        deviceVerificationId: verificationId
      });
      setStep("done");
    } catch (error) {
      if (isDeviceVerificationRequired(error)) {
        setIsBound(!policyRequiresDevice);
        setStep("device");
        return;
      }
      const challenge = mfaSessionIdOf(error);
      if (!challenge) {
        fail(errorMessage(error) ?? "Failed to access account. Please try again.");
        return;
      }
      setMfaSessionId(challenge);
      setStep("mfa");
    }
  };

  const submitReason = () => {
    if (policyRequiresDevice) {
      setStep("device");
      return;
    }
    continueToMfa();
  };

  const verifyMfa = async () => {
    if (!mfaSessionId) return;
    setStep("verifying");
    const outcome = await runMfa(mfaSessionId);
    if (outcome === "verified") setStep("done");
    else fail(MFA_FAILED[outcome]);
  };

  if (step === "done")
    return (
      <DeviceVerificationContext.Provider value={deviceContext}>
        <Fragment key={deviceVerificationId}>
          {children({ reason: trimmed, mfaSessionId, deviceVerificationId })}
        </Fragment>
      </DeviceVerificationContext.Provider>
    );
  if (step === "device")
    return (
      <DeviceCheckCard
        account={account}
        isBound={isBound}
        onVerified={(verificationId) => {
          setDeviceVerificationId(verificationId);
          setTimeout(() => continueToMfa(verificationId), DEVICE_CONTINUE_DELAY_MS);
        }}
      />
    );
  if (step === "checking")
    return <AccessPending title="Before you continue" label="Checking access" />;
  if (step === "verifying")
    return (
      <AccessPending
        title="MFA verification"
        label="Waiting for verification in the pop-up window"
      />
    );
  if (step === "error")
    return (
      <AccessFailed
        message={failure}
        onRetry={() => {
          setMfaSessionId(undefined);
          setStep("reason");
        }}
      />
    );
  if (step === "mfa")
    return (
      <AccessCard
        title="MFA verification required"
        footer={<Button onClick={verifyMfa}>Verify MFA</Button>}
      />
    );
  return (
    <ReasonCard
      required={requiresReason(account)}
      reason={reason}
      onReasonChange={setReason}
      onContinue={submitReason}
    />
  );
};
