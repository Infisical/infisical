import { StringDecoder } from "node:string_decoder";

import { spawn } from "child_process";

import {
  SecretScanningExecError,
  SecretScanningExecFailure,
  SecretScanningExecPhase
} from "../../models/scan-exec-error";

// Matches Node's default execFile maxBuffer. Reports and diffs go to files and commit lists are streamed, so the
// captured output can stay bounded, and a chatty child can't grow the heap.
const MAX_CAPTURED_OUTPUT_BYTES = 1024 * 1024;

/**
 * `infisical scan` starts git as a child of its own, and that grandchild is the process actually holding
 * the memory. Signalling only the direct child orphans it, so the child is
 * spawned `detached` (its own process group) and the whole group is signalled by negative pid.
 */
const killProcessGroup = (pid: number | undefined) => {
  if (!pid) return;

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone (normal exit raced the timer) or we never became a group leader;
    // fall back to the direct child so we at least don't leave it running.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // nothing left to kill
    }
  }
};

type TExecFileBoundedOptions = {
  phase: SecretScanningExecPhase;
  cwd?: string;
  timeoutMs: number;
  env?: Record<string, string>;
  /** Exit codes treated as success. The scanner uses 77 to signal "findings were written". */
  successExitCodes?: number[];
  /**
   * Consumes stdout a line at a time instead of buffering it. `git rev-list` on a large repository
   * emits far more than the capture ceiling above, and the caller only needs to fold over the
   * lines, so with this set stdout is never accumulated and the resolved value is stderr only.
   */
  onStdoutLine?: (line: string) => void;
};

export const execFileBounded = (
  file: string,
  args: string[],
  { phase, cwd, timeoutMs, env, successExitCodes = [0], onStdoutLine }: TExecFileBoundedOptions
): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      detached: true,
      env: env ? { ...process.env, ...env } : process.env,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let capturedBytes = 0;
    // One decoder per stream: a multi-byte character split across two reads would otherwise be
    // decoded as two replacement characters.
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const capture = (stream: keyof typeof decoders) => (chunk: Buffer) => {
      if (capturedBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      capturedBytes += chunk.length;
      output += decoders[stream].write(chunk);
    };

    // A line can straddle two chunks, so the tail is held back until the next one arrives.
    const emitLine = onStdoutLine ?? (() => {});
    let pendingLine = "";
    const consumeLines = (chunk: Buffer) => {
      const lines = (pendingLine + decoders.stdout.write(chunk)).split("\n");
      pendingLine = lines.pop() ?? "";
      for (const line of lines) emitLine(line);
    };

    child.stdout.on("data", onStdoutLine ? consumeLines : capture("stdout"));
    child.stderr.on("data", capture("stderr"));

    // Killing the process group can tear a pipe down mid-read. An `error` with no listener is an
    // uncaught exception, which would take the worker down over a child we were killing anyway, so
    // it is recorded and folded into the captured output; the exit path reports the failure.
    let stdioError: Error | undefined;
    const rememberStdioError = (err: Error) => {
      stdioError = err;
    };
    child.stdout.on("error", rememberStdioError);
    child.stderr.on("error", rememberStdioError);

    // Flush whatever each decoder is still holding, so a trailing partial character isn't dropped.
    // `error` and `close` can both fire, so this only takes effect once.
    let finalized = false;
    const finalizeOutput = () => {
      if (finalized) return;
      finalized = true;
      if (onStdoutLine) {
        pendingLine += decoders.stdout.end();
        if (pendingLine) emitLine(pendingLine);
        pendingLine = "";
      } else {
        output += decoders.stdout.end();
      }
      output += decoders.stderr.end();
      if (stdioError) output += `\n[stdio error] ${stdioError.message}`;
    };

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid);
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      finalizeOutput();
      reject(
        new SecretScanningExecError({
          failure: SecretScanningExecFailure.Spawn,
          phase,
          command: file,
          output,
          cause: err
        })
      );
    });

    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      finalizeOutput();

      if (timedOut) {
        reject(
          new SecretScanningExecError({
            failure: SecretScanningExecFailure.Timeout,
            phase,
            command: file,
            output,
            timeoutMs
          })
        );
        return;
      }

      if (exitCode !== null && successExitCodes.includes(exitCode)) {
        resolve(output);
        return;
      }

      reject(
        new SecretScanningExecError({
          failure: SecretScanningExecFailure.ExitCode,
          phase,
          command: file,
          output,
          exitCode,
          signal
        })
      );
    });
  });
