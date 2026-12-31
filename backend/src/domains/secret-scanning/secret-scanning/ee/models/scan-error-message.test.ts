import { SecretScanningSizeLimitError } from "./repository-size";
import { parseScanErrorMessage } from "./scan-error-message";
import { SecretScanningExecError, SecretScanningExecFailure, SecretScanningExecPhase } from "./scan-exec-error";

describe("parseScanErrorMessage", () => {
  test("should be actionable without leaking the command line when a scan times out", () => {
    // Action
    const message = parseScanErrorMessage(
      new SecretScanningExecError({
        failure: SecretScanningExecFailure.Timeout,
        phase: SecretScanningExecPhase.Scan,
        command: "infisical",
        output: "scanning /tmp/infisical-scan-yunqhI",
        timeoutMs: 10 * 60 * 1000
      })
    );

    // Assert
    expect(message).toContain("10 minute time limit");
    expect(message).not.toContain("infisical scan");
    expect(message).not.toContain("/tmp/infisical-scan-yunqhI");
  });

  test("should tell a clone timeout from a scan timeout", () => {
    // Action
    const message = parseScanErrorMessage(
      new SecretScanningExecError({
        failure: SecretScanningExecFailure.Timeout,
        phase: SecretScanningExecPhase.Clone,
        command: "git",
        output: "",
        timeoutMs: 10 * 60 * 1000
      })
    );

    // Assert
    expect(message).toContain("Cloning the repository");
  });

  test("should not describe a size measurement as a clone failure", () => {
    // Both run `git`, so the phase is the only thing separating them. Reporting a count-objects timeout as a clone
    // timeout sends the customer chasing credentials that are fine.
    // Action
    const message = parseScanErrorMessage(
      new SecretScanningExecError({
        failure: SecretScanningExecFailure.Timeout,
        phase: SecretScanningExecPhase.Measure,
        command: "git",
        output: "",
        timeoutMs: 30_000
      })
    );

    // Assert
    expect(message).toContain("could not be measured");
    expect(message).not.toContain("Cloning");
    expect(message).not.toContain("credentials");
  });

  test("should point at the credentials when a clone is refused", () => {
    // Action
    const message = parseScanErrorMessage(
      new SecretScanningExecError({
        failure: SecretScanningExecFailure.ExitCode,
        phase: SecretScanningExecPhase.Clone,
        command: "git",
        output:
          "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/acme/app.git/'",
        exitCode: 128
      })
    );

    // Assert
    expect(message).toContain("denied access");
    // The remote URL carries an embedded access token in the real failure, so it must not survive.
    expect(message).not.toContain("https://");
  });

  test("should pass the size limit message through, since it is written for the customer", () => {
    // Action
    const message = parseScanErrorMessage(new SecretScanningSizeLimitError("acme/monorepo", 12_000, 5_120));

    // Assert
    expect(message).toContain("acme/monorepo");
    expect(message).toContain("5120 MB scanning limit");
  });

  test("should give seconds instead of a rounded zero when the limit is under a minute", () => {
    // Action
    const message = parseScanErrorMessage(
      new SecretScanningExecError({
        failure: SecretScanningExecFailure.Timeout,
        phase: SecretScanningExecPhase.Scan,
        command: "infisical",
        output: "",
        timeoutMs: 3_000
      })
    );

    // Assert
    expect(message).toContain("3 second time limit");
    expect(message).not.toContain("0 minute");
  });

  test("should truncate a message that is too long to save", () => {
    // Action
    const message = parseScanErrorMessage(new Error("x".repeat(2000)));

    // Assert
    expect(message).toHaveLength(1024);
    expect(message.endsWith("...")).toBe(true);
  });
});
