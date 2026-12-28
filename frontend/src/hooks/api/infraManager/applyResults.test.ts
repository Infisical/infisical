import { describe, expect, test } from "vitest";

import { parseAnsi, stripAnsi } from "./ansi";
import { getInfraApplyResults, InfraApplyStatus } from "./applyResults";
import { InfraChangeAction, InfraRunStatus, type TInfraResourceChange } from "./types";

// Captured from `terraform apply` (1.9) of a plan whose `terraform_data.bad` provisioner exits non-zero.
const APPLY_LOG =
  '\u001b[0m\u001b[1mterraform_data.gone: Destroying... [id=5e522dcc-3b13-aca0-1875-ab6640a31163]\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.gone: Destruction complete after 0s\u001b[0m\n\u001b[0m\u001b[1mterraform_data.ok: Creating...\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.trig: Destroying... [id=95237b55-8c06-0380-3e92-5815683d511a]\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.taint: Destroying... [id=06252239-af17-7d5f-12dd-cd71584ea0e2]\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.ok: Creation complete after 0s [id=8d3d719f-32e5-7a08-bf78-57322edc07a3]\u001b[0m\n\u001b[0m\u001b[1mterraform_data.taint: Destruction complete after 0s\u001b[0m\n\u001b[0m\u001b[1mterraform_data.keep: Modifying... [id=418fab60-d375-6746-3a60-e895db14164f]\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.bad: Creating...\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.trig: Destruction complete after 0s\u001b[0m\n\u001b[0m\u001b[1mterraform_data.trig: Creating...\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.keep: Modifications complete after 0s [id=418fab60-d375-6746-3a60-e895db14164f]\u001b[0m\n\u001b[0m\u001b[1mterraform_data.taint: Creating...\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.bad: Provisioning with \'local-exec\'...\u001b[0m\u001b[0m\n\u001b[0m\u001b[1mterraform_data.bad (local-exec):\u001b[0m \u001b[0mExecuting: ["/bin/sh" "-c" "echo boom >&2; exit 3"]\n\u001b[0m\u001b[1mterraform_data.bad (local-exec):\u001b[0m \u001b[0mboom\n\u001b[0m\u001b[1mterraform_data.taint: Creation complete after 0s [id=7a69a2c1-751a-6ee4-f1e7-552e5559c2a2]\u001b[0m\n\u001b[0m\u001b[1mterraform_data.trig: Creation complete after 0s [id=5c42d436-c7ad-f2bb-d917-f8599bb6ef93]\u001b[0m\n\u001b[31m\u2577\u001b[0m\u001b[0m\n\u001b[31m\u2502\u001b[0m \u001b[0m\u001b[1m\u001b[31mError: \u001b[0m\u001b[0m\u001b[1mlocal-exec provisioner error\u001b[0m\n\u001b[31m\u2502\u001b[0m \u001b[0m\n\u001b[31m\u2502\u001b[0m \u001b[0m\u001b[0m  with terraform_data.bad,\n\u001b[31m\u2502\u001b[0m \u001b[0m  on main.tf line 6, in resource "terraform_data" "bad":\n\u001b[31m\u2502\u001b[0m \u001b[0m   6:   provisioner "local-exec" { \u001b[4mc\u001b[0mommand = "echo boom >&2; exit 3" }\u001b[0m\n\u001b[31m\u2502\u001b[0m \u001b[0m\n\u001b[31m\u2502\u001b[0m \u001b[0mError running command \'echo boom >&2; exit 3\': exit status 3. Output: boom\n\u001b[31m\u2502\u001b[0m \u001b[0m\n\u001b[31m\u2575\u001b[0m\u001b[0m\n';

const change = (address: string, action: InfraChangeAction): TInfraResourceChange => ({
  address,
  type: "terraform_data",
  provider: "terraform",
  action,
  attributes: []
});

const resourceChanges = [
  change("terraform_data.gone", InfraChangeAction.Delete),
  change("terraform_data.ok", InfraChangeAction.Create),
  change("terraform_data.keep", InfraChangeAction.Update),
  change("terraform_data.trig", InfraChangeAction.Replace),
  change("terraform_data.bad", InfraChangeAction.Create),
  change("terraform_data.after_bad", InfraChangeAction.Create),
  change('terraform_data.each["a b"]', InfraChangeAction.Create)
];

const statuses = (status: InfraRunStatus, applyLog?: string, isLogComplete?: boolean) => {
  const results = getInfraApplyResults({ status, applyLog, isLogComplete, resourceChanges });
  return (
    results && Object.fromEntries([...results].map(([address, result]) => [address, result.status]))
  );
};

describe("getInfraApplyResults", () => {
  test("should mark what a failed apply finished, what failed and what it never reached", () => {
    // Action
    const results = getInfraApplyResults({
      status: InfraRunStatus.Errored,
      applyLog: APPLY_LOG,
      resourceChanges
    });

    // Assert
    expect(statuses(InfraRunStatus.Errored, APPLY_LOG)).toEqual({
      "terraform_data.gone": InfraApplyStatus.Applied,
      "terraform_data.ok": InfraApplyStatus.Applied,
      "terraform_data.keep": InfraApplyStatus.Applied,
      "terraform_data.trig": InfraApplyStatus.Applied,
      "terraform_data.bad": InfraApplyStatus.Failed,
      "terraform_data.after_bad": InfraApplyStatus.NotApplied,
      'terraform_data.each["a b"]': InfraApplyStatus.NotApplied
    });
    const error = results?.get("terraform_data.bad")?.error;
    expect(error).toContain("Error: local-exec provisioner error");
    expect(error).toContain("exit status 3");
    expect(error).not.toContain("\u001b");
  });

  test("should not call a resource applied because its address is in the log", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Errored,
      "terraform_data.ok: Creating...\nterraform_data.keep: Refreshing state..."
    );

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.NotApplied);
    expect(result?.["terraform_data.keep"]).toBe(InfraApplyStatus.NotApplied);
  });

  test("should read lines a wrapper prefixed", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Errored,
      '12:00:01.000 STDOUT terraform: terraform_data.ok: Creating...\n12:00:02.000 STDOUT terraform: terraform_data.ok: Creation complete after 0s\n12:00:03.000 STDOUT terraform: terraform_data.each["a b"]: Creation complete after 0s'
    );

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.Applied);
    expect(result?.['terraform_data.each["a b"]']).toBe(InfraApplyStatus.Applied);
    expect(result?.["terraform_data.keep"]).toBe(InfraApplyStatus.NotApplied);
  });

  test("should read an error block a wrapper prefixed", () => {
    // Action
    const results = getInfraApplyResults({
      status: InfraRunStatus.Errored,
      applyLog:
        "12:00:01 STDERR terraform: ╷\n12:00:01 STDERR terraform: │ Error: boom\n12:00:01 STDERR terraform: │ \n12:00:01 STDERR terraform: │   with terraform_data.bad,\n12:00:01 STDERR terraform: ╵",
      resourceChanges
    });

    // Assert
    expect(results?.get("terraform_data.bad")).toEqual({
      status: InfraApplyStatus.Failed,
      error: "Error: boom\n\n  with terraform_data.bad,"
    });
  });

  test("should ignore progress a provisioner's command printed", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Errored,
      "terraform_data.bad (local-exec): terraform_data.ok: Creation complete after 0s"
    );

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.NotApplied);
  });

  test("should not call a change skipped while the log is still loading", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Errored,
      "terraform_data.ok: Creation complete after 0s",
      false
    );

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.Applied);
    expect(result?.["terraform_data.keep"]).toBe(InfraApplyStatus.Unknown);
  });

  test("should not read an error block a provisioner's command printed as the apply's", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Applied,
      "terraform_data.bad (local-exec): ╷\nterraform_data.bad (local-exec): │ Error: boom\nterraform_data.bad (local-exec): │   with terraform_data.ok,\nterraform_data.bad (local-exec): ╵\nterraform_data.bad: Creation complete after 0s"
    );

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.Applied);
    expect(result?.["terraform_data.bad"]).toBe(InfraApplyStatus.Applied);
  });

  test("should read progress written between the lines of an error block", () => {
    // Action
    const results = getInfraApplyResults({
      status: InfraRunStatus.Errored,
      applyLog:
        "STDERR tf: ╷\nSTDERR tf: │ Error: creating Instance (i-1): boom\nSTDOUT tf: terraform_data.ok: Creation complete after 0s\nSTDERR tf: │   with terraform_data.bad,\nSTDERR tf: ╵",
      resourceChanges
    });

    // Assert
    expect(results?.get("terraform_data.ok")?.status).toBe(InfraApplyStatus.Applied);
    expect(results?.get("terraform_data.bad")?.error).toBe(
      "Error: creating Instance (i-1): boom\n  with terraform_data.bad,"
    );
  });

  test("should need both halves of a replacement", () => {
    // Action
    const result = statuses(
      InfraRunStatus.Errored,
      "terraform_data.trig: Destruction complete after 0s"
    );

    // Assert
    expect(result?.["terraform_data.trig"]).toBe(InfraApplyStatus.NotApplied);
  });

  test("should show progress while the apply is running", () => {
    // Action
    const result = statuses(InfraRunStatus.Applying, "terraform_data.ok: Creating...");

    // Assert
    expect(result?.["terraform_data.ok"]).toBe(InfraApplyStatus.Applying);
    expect(result?.["terraform_data.bad"]).toBe(InfraApplyStatus.Waiting);
  });

  test("should return nothing for a run that never applied", () => {
    expect(statuses(InfraRunStatus.NeedsConfirmation)).toBeNull();
    expect(statuses(InfraRunStatus.Errored)).toBeNull();
  });
});

describe("parseAnsi", () => {
  test("should keep colors and styles and drop every other escape sequence", () => {
    // Action
    const segments = parseAnsi(
      "\u001b[1m\u001b[31mError: \u001b[0mplain\u001b[2J\u001b]0;title\u0007 \u001b[4mc\u001b[0m"
    );

    // Assert
    expect(segments).toEqual([
      { text: "Error: ", color: "red", isBold: true },
      { text: "plain" },
      { text: " " },
      { text: "c", isUnderlined: true }
    ]);
    expect(stripAnsi(APPLY_LOG)).not.toContain("\u001b");
  });
});
