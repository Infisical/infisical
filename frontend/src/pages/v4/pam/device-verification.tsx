import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "@infisical/cipher/ui/alert";
import { Button } from "@infisical/cipher/ui/button";
import { Stack } from "@infisical/cipher/ui/layout";
import { Snippet } from "@infisical/cipher/ui/snippet";
import { Spinner } from "@infisical/cipher/ui/spinner";
import { SmallText } from "@infisical/cipher/ui/text";

import {
  PAM_DEVICE_VERIFICATION_REQUIRED,
  type PamAccessType,
  PamDeviceVerificationStatus,
  type TPamDeviceVerification,
  type TPamDeviceVerificationTicket
} from "@app/hooks/api/pam";

import { failed } from "../access/toast";
import { useV4Adapter } from "../data/adapters";

const POLL_INTERVAL_MS = 2500;
const MAX_POLL_FAILURES = 3;
// Matches how long the server accepts a passed check
const CHECK_VALIDITY_MS = 5 * 60 * 1000;

type TDeviceVerificationError = {
  response?: { data?: { error?: string; details?: { code?: string } } };
};

export const isDeviceVerificationRequired = (error: unknown) => {
  const data = (error as TDeviceVerificationError)?.response?.data;
  return (
    data?.details?.code === PAM_DEVICE_VERIFICATION_REQUIRED ||
    data?.error === PAM_DEVICE_VERIFICATION_REQUIRED
  );
};

export const DeviceVerification = ({
  accountId,
  onVerified,
  onExpired,
  autoStart,
  accessType,
  forRequest
}: {
  accountId: string;
  onVerified: (verificationId: string) => void;
  onExpired?: () => void;
  autoStart?: boolean;
  accessType?: PamAccessType;
  forRequest?: boolean;
}) => {
  const pamAccess = useV4Adapter("pamAccess");
  const startVerification = pamAccess.useStartDeviceVerification();
  const fetchVerification = pamAccess.useDeviceVerificationStatus();
  const [ticket, setTicket] = useState<TPamDeviceVerificationTicket | null>(null);
  const [result, setResult] = useState<TPamDeviceVerification | null>(null);
  const [isStale, setIsStale] = useState(false);
  const [starting, setStarting] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const staleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every start and unmount so a poll from an earlier attempt can't overwrite the current one
  const attemptRef = useRef(0);
  const onVerifiedRef = useRef(onVerified);
  onVerifiedRef.current = onVerified;
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;

  const stopPolling = () => {
    attemptRef.current += 1;
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
    if (staleTimerRef.current) clearTimeout(staleTimerRef.current);
    staleTimerRef.current = null;
  };

  const start = useCallback(async () => {
    stopPolling();
    const attempt = attemptRef.current;
    setTicket(null);
    setResult(null);
    setIsStale(false);
    setStarting(true);
    let next: TPamDeviceVerificationTicket;
    try {
      next = await startVerification.mutateAsync({ accountId, accessType, forRequest });
    } catch (error) {
      if (attempt === attemptRef.current) {
        setTicket(null);
        setStarting(false);
        failed("Couldn't start the device check", error);
      }
      return;
    }
    if (attempt !== attemptRef.current) return;
    setStarting(false);
    setTicket(next);
    let failures = 0;
    const handle = setInterval(async () => {
      if (attempt !== attemptRef.current) {
        clearInterval(handle);
        return;
      }
      try {
        const verification = await fetchVerification(next.id);
        failures = 0;
        if (attempt !== attemptRef.current) return;
        if (verification.status === PamDeviceVerificationStatus.Pending) return;
        stopPolling();
        setResult(verification);
        if (verification.status === PamDeviceVerificationStatus.Passed) {
          const validForMs =
            verification.validForSeconds !== undefined
              ? verification.validForSeconds * 1000
              : CHECK_VALIDITY_MS;
          if (validForMs <= 0) {
            setIsStale(true);
            return;
          }
          onVerifiedRef.current(verification.id);
          staleTimerRef.current = setTimeout(() => {
            setIsStale(true);
            onExpiredRef.current?.();
          }, validForMs);
        }
      } catch {
        failures += 1;
        if (attempt !== attemptRef.current || failures < MAX_POLL_FAILURES) return;
        stopPolling();
        setResult({ id: next.id, status: PamDeviceVerificationStatus.Error });
      }
    }, POLL_INTERVAL_MS);
    pollRef.current = handle;
  }, [accountId, accessType, forRequest]);

  useEffect(() => {
    if (autoStart) start();
    return stopPolling;
  }, []);

  if (!ticket) {
    return (
      <Stack gap={12}>
        <SmallText muted>
          You&apos;ll run one Infisical CLI command on this device to check it.
        </SmallText>
        <Button variant="outline" icon="terminal" loading={starting} onClick={start}>
          Verify device
        </Button>
      </Stack>
    );
  }

  if (!result) {
    const command = `infisical pam verify-device ${ticket.code} --domain '${window.location.origin}'`;
    return (
      <Stack gap={12}>
        <Snippet
          label="Run this command on this device"
          prompt="$"
          maxLines={4}
          value={command}
          copyLabel="Copy command"
        />
        <Spinner
          size="inline"
          label="Waiting for the Infisical CLI. The code expires in 5 minutes."
        />
      </Stack>
    );
  }

  const retry = (label: string) => (
    <Button variant="outline" icon="sync" loading={starting} onClick={start}>
      {label}
    </Button>
  );

  if (result.status === PamDeviceVerificationStatus.Passed && isStale) {
    return (
      <Stack gap={12}>
        <Alert tone="warn" title="Device check expired">
          A device check is valid for 5 minutes. Check this device again.
        </Alert>
        {retry("Check again")}
      </Stack>
    );
  }

  if (result.status === PamDeviceVerificationStatus.Passed) {
    return <Alert tone="ok" title="Device verified" />;
  }

  if (result.status === PamDeviceVerificationStatus.Failed) {
    return (
      <Stack gap={12}>
        <Alert tone="bad" title="Device check failed">
          {result.message ??
            "This device doesn't meet your organization's device requirements. Contact your IT team."}
        </Alert>
        {retry("Check again")}
      </Stack>
    );
  }

  const isExpired = result.status === PamDeviceVerificationStatus.Expired;
  return (
    <Stack gap={12}>
      <Alert
        tone="warn"
        title={isExpired ? "Verification timed out" : "Couldn't verify this device"}
      >
        {isExpired
          ? "The code expired before the Infisical CLI checked this device. Try again for a new code."
          : (result.message ?? "Infisical couldn't check this device. Try again.")}
      </Alert>
      {retry("Try again")}
    </Stack>
  );
};
