/* eslint-disable max-classes-per-file */
import RE2 from "re2";

import { RuleViolationError } from "@app/domains/lib/errors";
import { AdcsErrorCode, AdcsRpcFailure } from "@app/domains/platform/gateway/ce/module";

import { TADCSKerberosCredentials } from "../../models/providers/adcs/adcs-connection-types";

export class AdcsNoAnswerError extends RuleViolationError {}

/**
 * A sign-in the AD CS side refused (a Kerberos failure, NTLM refused by a domain that restricts it) or a gateway too
 * old for Kerberos. Its message already tells the user what to fix, so callers that add their own guidance pass it
 * through instead.
 */
export class AdcsSignInError extends RuleViolationError {}

export const getAdcsKerberosGatewayTooOldMessage = (gatewayName: string) =>
  `Gateway '${gatewayName}' is too old for Kerberos. Update it to the latest version.`;

const KRB_ERROR_NAME_REGEX = new RE2(/^[A-Za-z0-9_]{1,64}$/);

export const describeAdcsKerberosFailure = (
  failure: Pick<AdcsRpcFailure, "errorCode" | "errorDetails" | "errorMessage">,
  credentials: TADCSKerberosCredentials
): string => {
  const details = failure.errorDetails ?? {};
  const { username, realm } = credentials;

  switch (failure.errorCode) {
    case AdcsErrorCode.KerberosUserUnknown:
      return `User '${username}' not found in '${realm}'. Use the pre-Windows 2000 logon name.`;
    case AdcsErrorCode.KerberosSpnUnknown: {
      const spn =
        typeof details.spn === "string" && details.spn ? details.spn : (credentials.spn ?? `host/${credentials.host}`);
      return `The domain controller doesn't recognize SPN '${spn}'. Set SPN to the CA server's name.`;
    }
    case AdcsErrorCode.KerberosBadPassword:
      return `Incorrect password for '${username}'.`;
    case AdcsErrorCode.KerberosAccountRevoked:
      return `Account '${username}' is disabled, locked out, or outside its logon hours.`;
    case AdcsErrorCode.KerberosPasswordExpired:
      return `The password for '${username}' has expired or must be changed.`;
    case AdcsErrorCode.KerberosNoAesKeys:
      return `Account '${username}' has no AES Kerberos keys. Change its password in Active Directory to create them.`;
    case AdcsErrorCode.KerberosSpnNoAes: {
      const spn =
        typeof details.spn === "string" && details.spn ? details.spn : (credentials.spn ?? `host/${credentials.host}`);
      return `The CA server's account for SPN '${spn}' doesn't allow AES. Enable AES for that account in Active Directory.`;
    }
    case AdcsErrorCode.KerberosClockSkew:
      return "The Gateway's clock is more than 5 minutes off the domain controller's.";
    case AdcsErrorCode.KerberosWrongRealm:
      return `Realm '${realm}' is wrong. Use the domain's DNS name, such as CORP.EXAMPLE.COM.`;
    case AdcsErrorCode.KerberosKdcNotFound:
      return `No domain controller found in DNS for '${realm}'. Check Realm or set KDC Address.`;
    case AdcsErrorCode.KerberosKdcUnreachable:
      return typeof details.kdcAddress === "string" && details.kdcAddress
        ? `Couldn't reach the domain controller at '${details.kdcAddress}'.`
        : "Couldn't reach the domain controller on TCP port 88.";
    case AdcsErrorCode.KerberosFailed: {
      const krbCode = Number.isInteger(details.krbCode) ? (details.krbCode as number) : undefined;
      const krbName =
        typeof details.krbName === "string" && KRB_ERROR_NAME_REGEX.test(details.krbName) ? details.krbName : undefined;
      const reason = [krbCode, krbName].filter((part) => part !== undefined).join(" ");
      return reason ? `Kerberos sign-in failed (${reason}).` : "Kerberos sign-in failed.";
    }
    default:
      return failure.errorMessage || "Kerberos sign-in failed.";
  }
};
