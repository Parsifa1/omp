import { spawn } from "bun";
import { existsSync } from "fs";
import { createDebugLog } from "./debug";
import { ensureCommentCheckerBinary, getCachedBinaryPath } from "./downloader";

const debugLog = createDebugLog("cli");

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
    if (existsSync(resolvedCliPath)) return resolvedCliPath;
    resolvedCliPath = null;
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
  timedOut?: boolean;
}

const CHECK_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 1_000;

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
    if (resolvedCliPath === binaryPath) resolvedCliPath = null;
    return {
      hasComments: false,
      message: "",
      error: `comment-checker binary missing at ${binaryPath}`,
    };
  }

  const jsonInput = JSON.stringify(input);
  debugLog("running comment-checker with input:", jsonInput.substring(0, 200));

  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const args = [binaryPath];
    if (customPrompt) {
      args.push("--prompt", customPrompt);
    }

    const proc = spawn(args, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const { promise: timeoutPromise, resolve: resolveTimeout } =
      Promise.withResolvers<"timeout">();
    const finishTimeout = () => {
      clearTimeout(killTimer);
      killTimer = undefined;
      resolveTimeout("timeout");
    };
    checkTimer = setTimeout(() => {
      debugLog("comment-checker timed out after 30s; sending SIGTERM");
      try {
        proc.kill("SIGTERM");
      } catch (err) {
        debugLog("failed to SIGTERM:", err);
      }
      killTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
          debugLog("sent SIGKILL after grace period");
        } catch {}
        finishTimeout();
      }, KILL_GRACE_MS);
      void proc.exited.then(finishTimeout, finishTimeout);
    }, CHECK_TIMEOUT_MS);

    try {
      const stdoutPromise = new Response(proc.stdout).text().catch(() => "");
      const stderrPromise = new Response(proc.stderr).text().catch(() => "");
      const exitCodePromise = proc.exited.catch(() => 1);
      const stdinPromise = (async () => {
        try {
          proc.stdin.write(jsonInput);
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
        return {
          hasComments: false,
          message: "",
          error: "comment-checker timed out after 30s",
          timedOut: true,
        };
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
      clearTimeout(checkTimer);
      clearTimeout(killTimer);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("failed to run comment-checker:", err);
    return {
      hasComments: false,
      message: "",
      error: `failed to run comment-checker: ${message}`,
    };
  }
}
