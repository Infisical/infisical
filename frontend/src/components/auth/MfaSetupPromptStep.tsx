import { type JSX, useState } from "react";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";

import {
  MFA_METHOD_ICONS,
  MFA_METHOD_LABELS,
  RecoveryCodesStep,
  VerifyStep
} from "@app/components/mfa/setup";
import { createNotification } from "@app/components/notifications";
import { Button, CardContent, CardDescription, CardHeader, CardTitle } from "@app/components/v3";
import { MfaMethod } from "@app/hooks/api/auth/types";
import type { SignupMfaPromptEntry } from "@app/lib/analytics";

import { AuthPagePanel } from "./AuthPagePanel";
import { SIGNUP_MFA_METHODS, useSignupMfaSetup } from "./signupMfaSetup";

const METHOD_DESCRIPTIONS: Record<(typeof SIGNUP_MFA_METHODS)[number], string> = {
  [MfaMethod.TOTP]: "Enter a 6-digit code from an app such as 1Password or Google Authenticator.",
  [MfaMethod.WEBAUTHN]: "Use Face ID, Touch ID, Windows Hello or a security key."
};

interface MfaSetupPromptStepProps {
  orgId: string;
  entry: SignupMfaPromptEntry;
  onComplete: () => void;
}

export default function MfaSetupPromptStep({
  orgId,
  entry,
  onComplete
}: MfaSetupPromptStepProps): JSX.Element {
  const [selectedMethod, setSelectedMethod] = useState<MfaMethod | null>(null);
  const [hasSavedCodes, setHasSavedCodes] = useState(false);
  const { recoveryCodes, skip, enable } = useSignupMfaSetup({
    orgId,
    entry,
    onDone: onComplete,
    onEnableFailed: () =>
      createNotification({
        type: "error",
        text: "Could not turn on two-factor authentication. Your method is saved, so you can turn it on in Personal Settings."
      })
  });
  const methods = SIGNUP_MFA_METHODS.filter(
    (method) => method !== MfaMethod.WEBAUTHN || browserSupportsWebAuthn()
  );

  const linkClassName =
    "cursor-pointer text-sm text-foreground/95 underline decoration-project/60 underline-offset-2 transition-colors duration-200 hover:decoration-project";

  const renderBody = () => {
    if (recoveryCodes) {
      return (
        <RecoveryCodesStep
          recoveryCodes={recoveryCodes}
          acknowledgment={{
            isAcknowledged: hasSavedCodes,
            onAcknowledgedChange: setHasSavedCodes,
            confirmLabel: "Continue",
            onConfirm: onComplete
          }}
        />
      );
    }

    if (selectedMethod) {
      return (
        <>
          <VerifyStep method={selectedMethod} onVerified={enable} />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <button type="button" onClick={() => setSelectedMethod(null)} className={linkClassName}>
              Choose a different method
            </button>
            <Button variant="ghost" onClick={skip}>
              Skip for now
            </Button>
          </div>
        </>
      );
    }

    return (
      <>
        <div className="flex flex-col gap-2">
          {methods.map((method) => {
            const Icon = MFA_METHOD_ICONS[method];
            return (
              <button
                key={method}
                type="button"
                onClick={() => setSelectedMethod(method)}
                className="flex items-start gap-3 rounded-md border border-border bg-container p-4 text-left transition-colors hover:border-project/60 hover:bg-container-hover"
              >
                <Icon className="mt-0.5 size-4 shrink-0 text-label" />
                <span className="flex flex-col gap-1">
                  <span className="text-sm text-foreground">{MFA_METHOD_LABELS[method]}</span>
                  <span className="text-xs text-muted">{METHOD_DESCRIPTIONS[method]}</span>
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted">You can set this up later in Personal Settings.</p>
          <Button variant="ghost" onClick={skip}>
            Skip for now
          </Button>
        </div>
      </>
    );
  };

  return (
    <div className="mx-auto flex w-full max-w-xl flex-col items-center justify-center">
      <AuthPagePanel>
        <CardHeader className="mb-4 gap-2">
          <CardTitle className="bg-linear-to-b from-foreground-inverse to-foreground-soft bg-clip-text font-alliance text-2xl font-normal text-transparent">
            {recoveryCodes ? "Save Your Recovery Codes" : "Secure Your Account"}
          </CardTitle>
          <CardDescription className="text-sm text-label">
            {recoveryCodes
              ? "Two-factor authentication is on. Use a recovery code if you lose your method."
              : "Add a second factor so a password alone can't sign in to your account."}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">{renderBody()}</CardContent>
      </AuthPagePanel>
    </div>
  );
}
