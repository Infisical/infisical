import type { SelectOption } from "@infisical/cipher/ui/select";

import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { CertKeySource } from "@app/hooks/api/signers/types";

import { providerMedia } from "../../components/provider-label";
import type { PlanGate } from "../../license/plan-gate";

export const hsmKeySourceReason = (hsm: PlanGate, canAttach: boolean) => {
  if (hsm.isMissing) return "Enterprise plan";
  if (hsm.disabledReason) return hsm.disabledReason;
  return canAttach ? undefined : "Requires permission to attach HSM connectors";
};

export const keySourceOptions = ({
  hsmReason,
  requiresHsm,
  awsKms
}: {
  hsmReason?: string;
  requiresHsm?: boolean;
  awsKms?: PlanGate;
}): SelectOption[] => [
  { value: CertKeySource.Infisical, label: "Infisical", disabled: requiresHsm },
  { value: CertKeySource.Hsm, label: "HSM", disabled: Boolean(hsmReason), description: hsmReason },
  ...(awsKms
    ? [
        {
          value: CertKeySource.AwsKms,
          label: "AWS KMS",
          media: providerMedia("app-connection", AppConnection.AWS),
          disabled: awsKms.isMissing || awsKms.isLoading,
          description: awsKms.disabledReason,
          meta: awsKms.isMissing ? "Enterprise plan" : undefined
        }
      ]
    : [])
];
