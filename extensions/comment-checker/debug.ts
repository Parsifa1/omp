import { appendFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const DEBUG = process.env.COMMENT_CHECKER_DEBUG === "1";
const DEBUG_FILE = join(tmpdir(), "comment-checker-debug.log");

export function createDebugLog(scope: string) {
  return (...args: unknown[]) => {
    if (!DEBUG) return;
    try {
      const msg = `[${new Date().toISOString()}] [comment-checker:${scope}] ${
        args
          .map((arg) => (typeof arg === "object" ? JSON.stringify(arg, null, 2) : String(arg)))
          .join(" ")
      }\n`;
      appendFileSync(DEBUG_FILE, msg);
    } catch {}
  };
}
