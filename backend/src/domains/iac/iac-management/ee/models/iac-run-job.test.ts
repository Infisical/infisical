import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { IAC_JOB_LEASE_SECONDS, IAC_JOB_STOP_GRACE_SECONDS, IacRunJob, IacRunJobType } from "./iac-run-job";

const HOUR = 60 * 60 * 1000;
const claimedAt = new Date("2026-12-15T00:00:00Z");
const at = (ms: number) => new Date(claimedAt.getTime() + ms);

const claimed = (type: IacRunJobType, isSpeculative = false) => {
  const job = IacRunJob.create({
    runId: "run",
    projectId: "project",
    stackId: "stack",
    type,
    isSpeculative,
    now: claimedAt
  });
  job.claim("gateway", claimedAt);
  return job;
};

// The job as it would be at `now` after an executor kept renewing it.
const renewedUntil = (job: IacRunJob, now: Date) =>
  IacRunJob.restore({ ...job.toJSON(), leaseExpiresAt: new Date(now.getTime() + 1000) });

describe("IacRunJob deadline", () => {
  test.each([
    [IacRunJobType.Plan, true, 1],
    [IacRunJobType.Plan, false, 2],
    [IacRunJobType.Apply, false, 6]
  ])("should give a %s job (speculative: %s) %d hours from its claim", (type, isSpeculative, hours) => {
    const job = claimed(type, isSpeculative);

    expect(job.deadline).toEqual(at(hours * HOUR));
  });

  test("should keep renewing normally before the deadline without asking the executor to stop", () => {
    const job = renewedUntil(claimed(IacRunJobType.Plan), at(HOUR));

    job.renewLease(at(HOUR));

    expect(job.isCancelRequested).toBe(false);
    expect(job.toJSON().leaseExpiresAt).toEqual(at(HOUR + IAC_JOB_LEASE_SECONDS * 1000));
  });

  test("should ask the executor to stop on the first renewal past the deadline, and record it as a timeout", () => {
    const job = renewedUntil(claimed(IacRunJobType.Apply), at(6 * HOUR + 10_000));

    job.renewLease(at(6 * HOUR + 10_000));

    expect(job.isCancelRequested).toBe(true);
    expect(job.wasStoppedAtDeadline).toBe(true);
    expect(job.timeoutMessage).toBe(
      "The apply ran longer than 6 hours and was stopped. Some resources may have been changed: review the state before starting another run."
    );
  });

  test("should not count a cancel someone asked for before the deadline as a timeout", () => {
    const job = renewedUntil(claimed(IacRunJobType.Plan, true), at(HOUR + 10_000));

    job.requestCancel(at(30 * 60 * 1000));
    job.renewLease(at(HOUR + 10_000));

    expect(job.wasStoppedAtDeadline).toBe(false);
  });

  test("should never extend the lease past the grace period after the deadline", () => {
    const graceEnds = at(HOUR + IAC_JOB_STOP_GRACE_SECONDS * 1000);
    const job = renewedUntil(claimed(IacRunJobType.Plan, true), at(HOUR + IAC_JOB_STOP_GRACE_SECONDS * 1000 - 10_000));

    job.renewLease(at(HOUR + IAC_JOB_STOP_GRACE_SECONDS * 1000 - 10_000));

    expect(job.toJSON().leaseExpiresAt).toEqual(graceEnds);
    expect(() => job.renewLease(graceEnds)).toThrow(AuthenticationRefusedError);
  });

  test("should name a speculative plan's limit in its timeout message", () => {
    expect(claimed(IacRunJobType.Plan, true).timeoutMessage).toBe(
      "The speculative plan ran longer than 1 hour and was stopped."
    );
  });
});
