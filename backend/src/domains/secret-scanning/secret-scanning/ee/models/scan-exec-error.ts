import RE2 from "re2";

export enum SecretScanningExecFailure {
  Timeout = "timeout",
  ExitCode = "exit-code",
  Spawn = "spawn"
}

/**
 * What the child process was doing, so a failure can be described to the customer accurately. The
 * binary name is not enough: `git clone` and `git count-objects` are both git but mean very
 * different things to whoever reads the scan's status message.
 */
export enum SecretScanningExecPhase {
  Clone = "clone",
  Measure = "measure",
  Enumerate = "enumerate",
  Scan = "scan"
}

const MAX_RETAINED_OUTPUT_CHARS = 4_000;

// Clone URLs carry the credential inline (`https://x-access-token:<token>@github.com/...`). Current
// git strips the userinfo before printing a URL back, but that is git's choice, not a guarantee we
// hold: the token is redacted here, at the point of capture, so nothing downstream has to be
// careful about logging `output`.
const UrlCredentialsRegex = new RE2(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi);

const redactUrlCredentials = (value: string) => value.replace(UrlCredentialsRegex, "$1[REDACTED]@");

type TSecretScanningExecErrorParams = {
  failure: SecretScanningExecFailure;
  phase: SecretScanningExecPhase;
  command: string;
  output: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  timeoutMs?: number;
  cause?: Error;
};

/**
 * Raised for any non-success termination of a scanner/git child process. `message` is kept free of
 * command lines and process output so it is safe to log; `output` holds the captured stdout/stderr
 * and must never be forwarded to a customer-facing status message.
 */
export class SecretScanningExecError extends Error {
  readonly failure: SecretScanningExecFailure;

  readonly phase: SecretScanningExecPhase;

  readonly command: string;

  readonly output: string;

  readonly exitCode?: number | null;

  readonly signal?: NodeJS.Signals | null;

  readonly timeoutMs?: number;

  constructor({ failure, phase, command, output, exitCode, signal, timeoutMs, cause }: TSecretScanningExecErrorParams) {
    let message: string;
    switch (failure) {
      case SecretScanningExecFailure.Timeout:
        message = `"${command}" exceeded its ${timeoutMs}ms time limit and was terminated`;
        break;
      case SecretScanningExecFailure.Spawn:
        message = `"${command}" could not be started: ${cause?.message ?? "unknown error"}`;
        break;
      default:
        message = `"${command}" exited with code ${exitCode ?? "null"}${signal ? ` (signal ${signal})` : ""}`;
    }

    super(message);

    this.name = "SecretScanningExecError";
    this.failure = failure;
    this.phase = phase;
    this.command = command;
    // Only the tail is retained: it carries the actual failure reason and keeps log lines bounded.
    const retainedOutput =
      output.length > MAX_RETAINED_OUTPUT_CHARS ? output.slice(-MAX_RETAINED_OUTPUT_CHARS) : output;
    this.output = redactUrlCredentials(retainedOutput);
    this.exitCode = exitCode;
    this.signal = signal;
    this.timeoutMs = timeoutMs;
  }
}
