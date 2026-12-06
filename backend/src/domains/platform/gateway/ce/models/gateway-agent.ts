// Older gateways send no kind, which the caller must treat as unclassified rather than as either outcome.
export type GatewayFailureKind = "auth" | "transport" | "unknown";

export type TestConnectionResponse =
  | { ok: true; status: number }
  | {
      ok: false;
      status: number;
      errorMessage: string;
      kind: GatewayFailureKind | null;
    };

export const TEST_CONNECTION_RPC_TIMEOUT_MS = 60_000;

export enum SshExecAuthMethod {
  Password = "password",
  PublicKey = "public-key",
  Certificate = "certificate"
}

export type SshExecCredentials = {
  authMethod: string;
  username: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  certificate?: string;
};

export type SshExecResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type SshExecSuccess = {
  ok: true;
  status: number;
  result: SshExecResult;
};
export type SshExecFailure = {
  ok: false;
  status: number;
  errorMessage: string;
};
export type SshExecResponse = SshExecSuccess | SshExecFailure;

export const SSH_EXEC_RPC_TIMEOUT_MS = 120_000;

export type TSqlRpcResponse = { ok: true } | { ok: false; errorMessage: string; kind: GatewayFailureKind | null };

export enum CertificateScanRpcStatus {
  Busy = 503,
  Timeout = 504
}

export type TCertificateScanRequest = {
  searchFolderPaths: string[];
  skipFolderPaths: string[];
  maxFolderDepth: number;
  maxFileSizeBytes: number;
  filePaths: string[];
  keystorePasswords: { path: string; password: string }[];
};

export type TCertificateScanRpcFailure = {
  ok: false;
  status: number;
  kind: GatewayFailureKind | null;
  detail: string;
};

export enum WinRmRpcEndpoint {
  Test = "/v1/test-connection",
  DeliverFiles = "/v1/deliver-files",
  RemoveFiles = "/v1/remove-files",
  RunCommand = "/v1/run-command",
  EnumerateAccounts = "/v1/enumerate-accounts",
  EnumerateDependencies = "/v1/enumerate-dependencies",
  RotateCredential = "/v1/rotate-credential",
  SyncDependency = "/v1/sync-dependency",
  ValidateCredential = "/v1/validate-credential",
  ScanCertificates = "/v1/scan-certificates"
}

export type WinRmTransportParams = {
  useHttps?: boolean;
  insecure?: boolean;
  caCertificate?: string;
};

export type WinRmDeliverFile = {
  path: string;
  contentBase64: string;
};

export type WinRmRpcRequestBody = {
  username: string;
  password: string;
  params?: Record<string, unknown>;
};

export type WinRmTestResult = { ok: boolean };
export type WinRmDeliverResult = { delivered: number };
export type WinRmRemoveResult = { removed: number };
export type WinRmRunCommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type WinRmRpcSuccess<T> = { ok: true; status: number; result: T };
export type WinRmRpcFailure = {
  ok: false;
  status: number;
  errorMessage: string;
  // Older gateways send nothing.
  kind?: GatewayFailureKind | null;
};
export type WinRmRpcResponse<T> = WinRmRpcSuccess<T> | WinRmRpcFailure;

// Must exceed the gateway's own connection deadline (op 120s + 15s flush margin) so a gateway-side timeout
// surfaces as its structured error rather than an opaque client timeout.
export const WINRM_RPC_TIMEOUT_MS = 150_000;

export type AdcsRpcEndpoint = "/v1/test" | "/v1/discover-ca" | "/v1/templates" | "/v1/enroll" | "/v1/revoke";

export enum AdcsRpcAuthMethod {
  UsernamePassword = "username-password",
  Kerberos = "kerberos"
}

// Codes the gateway sends with a failed operation. errorCode stays a string, so a code from a newer gateway reaches the
// caller's default branch.
export enum AdcsErrorCode {
  KerberosUserUnknown = "kerberos_user_unknown",
  KerberosSpnUnknown = "kerberos_spn_unknown",
  KerberosBadPassword = "kerberos_bad_password",
  KerberosAccountRevoked = "kerberos_account_revoked",
  KerberosPasswordExpired = "kerberos_password_expired",
  KerberosNoAesKeys = "kerberos_no_aes_keys",
  KerberosSpnNoAes = "kerberos_spn_no_aes",
  KerberosClockSkew = "kerberos_clock_skew",
  KerberosWrongRealm = "kerberos_wrong_realm",
  KerberosKdcNotFound = "kerberos_kdc_not_found",
  KerberosKdcUnreachable = "kerberos_kdc_unreachable",
  KerberosFailed = "kerberos_failed",
  NtlmRefused = "ntlm_refused"
}

export type AdcsRpcRequestBody = {
  authMethod: AdcsRpcAuthMethod;
  username: string;
  password: string;
  realm?: string;
  kdcAddress?: string;
  spn?: string;
  caName?: string;
  params?: Record<string, unknown>;
};

export type AdcsTemplate = { name: string };
export type AdcsTemplatesResult = { templates: AdcsTemplate[] };
export type AdcsEnrollResult = {
  disposition: number;
  requestId: number;
  certificatePem: string;
  chainPem: string;
  dispositionMessage?: string;
  hresult?: number;
};
export type AdcsRevokeResult = { ok: boolean };

// CR_DISP_* request-disposition codes (small values) from ICertRequestD::Request.
const ADCS_REQUEST_DISPOSITIONS: Record<number, string> = {
  0: "The request is incomplete.",
  1: "The certificate authority could not process the request.",
  2: "The request was denied by the certificate authority policy or an administrator.",
  5: "The request is pending administrator approval on the certificate authority."
};

// Common CERTSRV_E_*/HRESULT failure codes AD CS returns when a request cannot be issued.
const ADCS_HRESULT_MESSAGES: Record<number, string> = {
  0x80094800: "The requested certificate template is not supported or is not published by this certificate authority.",
  0x80094801: "The request does not specify a certificate template.",
  0x80094012: "The connection account does not have Enroll permission on the requested certificate template.",
  0x80094011: "The certificate template requires an email address in the subject, which was not provided.",
  0x80094009: "The certificate template requires a DNS name in the subject alternative name, which was not provided.",
  0x80094003: "The subject name in the request is invalid or not permitted by the certificate template.",
  0x80070005: "Access was denied by the certificate authority.",
  0x80070057:
    "The certificate authority rejected the request arguments. Verify the certificate authority name and template."
};

/**
 * Turns an AD CS enrollment failure into an actionable message. Prefers the known
 * meaning of the disposition/HRESULT, folds in the CA's own status string when present,
 * and always includes the raw code + request id for support.
 */
export const describeAdcsDisposition = (
  disposition: number,
  opts?: { requestId?: number; dispositionMessage?: string; hresult?: number }
): string => {
  // Normalize a signed int32 (e.g. -2146875392) to its unsigned 32-bit form (0x80094800).
  const raw = opts?.hresult ?? disposition;
  const code = raw < 0 ? raw + 2 ** 32 : raw;
  const hex = `0x${code.toString(16).padStart(8, "0")}`;
  // CR_DISP_* codes are small (0-5); CERTSRV_E_*/HRESULTs have the high bit set (> 0xffff),
  // so magnitude disambiguates which table to consult when no explicit hresult is given.
  const known = ADCS_HRESULT_MESSAGES[code] ?? (code <= 0xffff ? ADCS_REQUEST_DISPOSITIONS[code] : undefined);
  const caMessage = opts?.dispositionMessage?.trim();

  let reason = known;
  if (!reason && caMessage) {
    reason = caMessage;
  } else if (reason && caMessage && !reason.toLowerCase().includes(caMessage.toLowerCase())) {
    reason = `${reason} (CA reported: ${caMessage})`;
  }

  const suffix = [`[disposition=${hex}]`];
  if (opts?.requestId) suffix.push(`[requestId=${opts.requestId}]`);

  return `Active Directory Certificate Service did not issue the certificate.${reason ? ` ${reason}` : ""} ${suffix.join(" ")}`;
};

// CR_DISP_ISSUED: the CA issued the certificate (MS-WCCE ICertRequestD::Request disposition).
export const ADCS_DISPOSITION_ISSUED = 3;

export type AdcsRpcSuccess<T> = { ok: true; status: number; result: T };
export type AdcsRpcFailure = {
  ok: false;
  status: number;
  errorMessage: string;
  errorCode?: string;
  errorDetails?: Record<string, unknown>;
};
export type AdcsRpcResponse<T> = AdcsRpcSuccess<T> | AdcsRpcFailure;

// Enrollment can take longer than a simple property read (CA policy modules,
// pending approval checks), so allow a generous ceiling.
export const ADCS_RPC_TIMEOUT_MS = 90_000;

export type Pkcs11RpcEndpoint =
  | "/v1/test"
  | "/v1/generate-key-pair"
  | "/v1/sign"
  | "/v1/get-public-key"
  | "/v1/find-keys";

export enum Pkcs11ErrorCode {
  KeyNotFound = "key_not_found",
  KeyAmbiguous = "key_ambiguous",
  KeyTypeMismatch = "key_type_mismatch",
  SignatureMismatch = "signature_mismatch",
  MechanismInvalid = "mechanism_invalid",
  BadRequest = "bad_request",
  Internal = "internal",
  DriverUnavailable = "driver_unavailable",
  GatewayTimeout = "gateway_timeout",
  NotSupported = "pkcs11_not_supported",
  UnsupportedGatewayVersion = "unsupported_gateway_version",
  GatewayUnreachable = "gateway_unreachable",
  GatewayNotFound = "gateway_not_found"
}

export const isPkcs11Error = (err: unknown, code: Pkcs11ErrorCode) =>
  err instanceof Error && err.message.includes(`(${code})`);

export type Pkcs11RpcRequestBody = {
  slotLabel: string;
  pin: string;
  params: Record<string, unknown>;
};

export type Pkcs11RpcSuccess<T> = { ok: true; status: number; result: T };
export type Pkcs11RpcFailure = {
  ok: false;
  status: number;
  errorCode: string;
  errorMessage: string;
};
export type Pkcs11RpcResponse<T> = Pkcs11RpcSuccess<T> | Pkcs11RpcFailure;

export const PKCS11_RPC_TIMEOUT_MS = 30_000;

export const isRetryablePkcs11RpcError = (failure: Pkcs11RpcFailure): boolean => {
  if (failure.status === 502 || failure.status === 503 || failure.status === 504) return true;
  switch (failure.errorCode) {
    case Pkcs11ErrorCode.DriverUnavailable:
    case Pkcs11ErrorCode.GatewayTimeout:
    case Pkcs11ErrorCode.NotSupported:
    case Pkcs11ErrorCode.UnsupportedGatewayVersion:
      return true;
    default:
      return false;
  }
};
