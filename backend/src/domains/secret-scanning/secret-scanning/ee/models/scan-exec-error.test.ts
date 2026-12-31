import { SecretScanningExecError, SecretScanningExecFailure, SecretScanningExecPhase } from "./scan-exec-error";

const failWith = (output: string) =>
  new SecretScanningExecError({
    failure: SecretScanningExecFailure.ExitCode,
    phase: SecretScanningExecPhase.Clone,
    command: "git",
    output,
    exitCode: 128
  });

describe("SecretScanningExecError", () => {
  test("should redact a credential when it is embedded in a URL of the output", () => {
    // Action
    const { output } = failWith("fatal: unable to access 'https://x-access-token:ghp_secret@github.com/acme/api.git/'");

    // Assert
    expect(output).not.toContain("ghp_secret");
    expect(output).toContain("https://[REDACTED]@github.com/acme/api.git/");
  });

  test("should keep only the end of a long output", () => {
    // Action
    const { output } = failWith(`${"x".repeat(5_000)}reason`);

    // Assert
    expect(output).toHaveLength(4_000);
    expect(output.endsWith("reason")).toBe(true);
  });

  test("should keep the output out of the message when a process fails", () => {
    expect(failWith("the reason").message).toBe('"git" exited with code 128');
  });
});
