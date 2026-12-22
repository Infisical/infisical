// A stand-in for mcp-mask-child.ts in the pool's tests. The job's data says what to do, so one file covers the timing
// and failure cases without a slow pattern.
type TJob = { jobId: number; data: string };

const answer = (jobId: number, body: string) =>
  process.send?.({ type: "result", jobId, outcome: { masked: false, body }, elapsedMs: 1 });

process.on("message", (job: TJob) => {
  const [command, argument] = job.data.split(":");
  if (command === "stuck") {
    // Never answers and never yields, as native RE2 doesn't.
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
  } else if (command === "crash") {
    process.exit(7);
  } else if (command === "env") {
    answer(job.jobId, JSON.stringify(process.env));
  } else if (command === "pid") {
    answer(job.jobId, String(process.pid));
  } else if (command === "argv") {
    answer(job.jobId, JSON.stringify(process.execArgv));
  } else if (command === "stale") {
    answer(job.jobId - 1, "an answer to another job");
    answer(job.jobId, "the right answer");
  } else if (command === "over-memory") {
    process.send?.({
      type: "result",
      jobId: job.jobId,
      outcome: { masked: false, body: String(process.pid) },
      elapsedMs: 1,
      replace: true
    });
  } else if (command === "wait") {
    setTimeout(() => answer(job.jobId, job.data), Number(argument));
  } else {
    answer(job.jobId, job.data);
  }
});

process.on("disconnect", () => process.exit(0));
process.send?.({ type: "ready" });
