import { spawn } from "bun";
import { existsSync } from "fs";
import * as fs from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { ensureCommentCheckerBinary, getCachedBinaryPath } from "./downloader";

const DEBUG = process.env.COMMENT_CHECKER_DEBUG === "1";
const debugFile = join(tmpdir(), "comment-checker-debug.log");

function debugLog(...args: unknown[]) {
  if (DEBUG) {
    const msg = `[${new Date().toISOString()}] [comment-checker:cli] ${
      args.map(a => typeof a === "object" ? JSON.stringify(a, null, 2) : String(a)).join(" ")
    }\n`;
    fs.appendFileSync(debugFile, msg);
  }
}

function findCommentCheckerPathSync(): string | null {
  const cachedPath = getCachedBinaryPath();
  if (cachedPath) {
    debugLog("found binary in cache:", cachedPath);
    return cachedPath;
  }

  debugLog("no binary found in known locations");
  return null;
}

// Cached resolved path
let resolvedCliPath: string | null = null;
let initPromise: Promise<string | null> | null = null;
let lastFailureAt = 0;
const FAILURE_RETRY_COOLDOWN_MS = 30_000;

/**
 * Asynchronously get comment-checker binary path.
 * Triggers a lazy download if the binary is not found. Failed attempts are
 * retried after a cooldown instead of caching `null` for the whole session.
 */
export async function getCommentCheckerPath(): Promise<string | null> {
  if (resolvedCliPath !== null) {
    return resolvedCliPath;
  }

  if (initPromise) {
    return initPromise;
  }

  if (lastFailureAt !== 0 && Date.now() - lastFailureAt < FAILURE_RETRY_COOLDOWN_MS) {
    return null;
  }

  const attempt = (async (): Promise<string | null> => {
    try {
      const syncPath = findCommentCheckerPathSync();
      if (syncPath && existsSync(syncPath)) {
        resolvedCliPath = syncPath;
        lastFailureAt = 0;
        debugLog("using sync-resolved path:", syncPath);
        return syncPath;
      }

      debugLog("triggering lazy download...");
      const downloadedPath = await ensureCommentCheckerBinary();
      if (downloadedPath) {
        resolvedCliPath = downloadedPath;
        lastFailureAt = 0;
        debugLog("using downloaded path:", downloadedPath);
        return downloadedPath;
      }

      lastFailureAt = Date.now();
      debugLog("no binary available; retry allowed after cooldown");
      return null;
    } catch (err) {
      lastFailureAt = Date.now();
      debugLog("initialization failed:", err);
      return null;
    }
  })();

  initPromise = attempt;
  void attempt.then(
    () => {
      if (initPromise === attempt) initPromise = null;
    },
    () => {
      if (initPromise === attempt) initPromise = null;
    },
  );
  return attempt;
}

/**
 * Synchronously get comment-checker path (no download).
 * Returns cached path or searches known locations.
 */
export function getCommentCheckerPathSync(): string | null {
  return resolvedCliPath ?? findCommentCheckerPathSync();
}

export interface HookInput {
  tool_name: string;
  tool_input: {
    file_path?: string;
    content?: string;
    old_string?: string;
    new_string?: string;
    edits?: Array<{ old_string: string; new_string: string }>;
  };
}

export interface CheckResult {
  hasComments: boolean;
  message: string;
  error?: string;
}

const CHECK_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 1_000;

function armTimeout(ms: number, fn: () => void): () => void {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
}

/**
 * Run comment-checker CLI with given input.
 * @param input Hook input to check
 * @param cliPath Optional explicit path to CLI binary
 * @param customPrompt Optional custom prompt to replace default warning message
 */
export async function runCommentChecker(
  input: HookInput,
  cliPath?: string,
  customPrompt?: string,
): Promise<CheckResult> {
  const binaryPath = cliPath ?? resolvedCliPath ?? getCommentCheckerPathSync();

  if (!binaryPath) {
    debugLog("comment-checker binary not found");
    return { hasComments: false, message: "", error: "comment-checker binary not found" };
  }

  if (!existsSync(binaryPath)) {
    debugLog("comment-checker binary does not exist:", binaryPath);
    return {
      hasComments: false,
      message: "",
      error: `comment-checker binary missing at ${binaryPath}`,
    };
  }

  const jsonInput = JSON.stringify(input);
  debugLog("running comment-checker with input:", jsonInput.substring(0, 200));

  let didTimeout = false;

  try {
    const args = [binaryPath, "check"];
    if (customPrompt) {
      args.push("--prompt", customPrompt);
    }

    const proc = spawn(args, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const graceTimer: { cancel: (() => void) | null } = { cancel: null };
    const { promise: timeoutPromise, resolve: resolveTimeout } =
      Promise.withResolvers<"timeout">();
    const cancelTimeout = armTimeout(CHECK_TIMEOUT_MS, () => {
      didTimeout = true;
      debugLog("comment-checker timed out after 30s; sending SIGTERM");
      try {
        proc.kill("SIGTERM");
      } catch (err) {
        debugLog("failed to SIGTERM:", err);
      }
      graceTimer.cancel = armTimeout(KILL_GRACE_MS, () => {
        try {
          proc.kill("SIGKILL");
          debugLog("sent SIGKILL after grace period");
        } catch {}
      });
      const finish = () => {
        const cancelGrace = graceTimer.cancel;
        if (cancelGrace !== null) {
          cancelGrace();
          graceTimer.cancel = null;
        }
        resolveTimeout("timeout");
      };
      void proc.exited.then(finish, finish);
    });

    try {
      const stdoutPromise = new Response(proc.stdout).text().catch(() => "");
      const stderrPromise = new Response(proc.stderr).text().catch(() => "");
      const exitCodePromise = proc.exited.catch(() => 1);
      proc.stdin.write(jsonInput);
      const stdinPromise = (async () => {
        try {
          await proc.stdin.flush();
          proc.stdin.end();
        } catch {}
      })();

      const raceResult = await Promise.race([
        Promise.all([stdoutPromise, stderrPromise, exitCodePromise, stdinPromise] as const).then(
          ([stdout, stderr, exitCode]) => [stdout, stderr, exitCode] as const,
        ),
        timeoutPromise,
      ]);

      if (raceResult === "timeout") {
        return { hasComments: false, message: "", error: "comment-checker timed out after 30s" };
      }

      const [stdout, stderr, exitCode] = raceResult;

      debugLog("exit code:", exitCode, "stdout length:", stdout.length, "stderr length:", stderr.length);

      if (exitCode === 0) {
        return { hasComments: false, message: "" };
      }

      if (exitCode === 2) {
        // Comments detected - message is in stderr
        if (!stderr.trim()) {
          return {
            hasComments: false,
            message: "",
            error: "comment-checker exited 2 but produced no message",
          };
        }
        return { hasComments: true, message: stderr };
      }

      // Error case
      const detail = stderr.trim();
      debugLog("unexpected exit code:", exitCode, "stderr:", stderr);
      return {
        hasComments: false,
        message: "",
        error: `comment-checker exited with code ${exitCode}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
      };
    } finally {
      cancelTimeout();
      const cancelGrace = graceTimer.cancel;
      if (cancelGrace !== null) {
        cancelGrace();
        graceTimer.cancel = null;
      }
    }
  } catch (err) {
    if (didTimeout) {
      return { hasComments: false, message: "", error: "comment-checker timed out after 30s" };
    }
    const message = err instanceof Error ? err.message : String(err);
    debugLog("failed to run comment-checker:", err);
    return {
      hasComments: false,
      message: "",
      error: `failed to run comment-checker: ${message}`,
    };
  }
}
