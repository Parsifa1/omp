import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent";

import { getCommentCheckerPath, runCommentChecker } from "./cli";
import { createDebugLog } from "./debug";

const debugLog = createDebugLog("hook");

export interface CommentCheckerConfig {
  custom_prompt?: string;
}

type ToolResultContent = ToolResultEvent["content"];

function appendToContent(content: ToolResultContent, message: string): ToolResultContent {
  let lastTextIndex = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i]?.type === "text") {
      lastTextIndex = i;
      break;
    }
  }
  if (lastTextIndex >= 0) {
    const lastText = content[lastTextIndex];
    if (lastText?.type === "text" && lastText.text) {
      const updated = [...content];
      updated[lastTextIndex] = { type: "text", text: `${lastText.text}\n\n${message}` };
      return updated;
    }
  }
  return [...content, { type: "text", text: message }];
}

/** EditToolPerFileResult shape (subset needed for extraction) */
interface EditFileResult {
  path: string;
  diff?: string;
  oldText?: string;
  newText?: string;
}

/** EditToolDetails shape (subset needed for extraction) */
interface EditDetails {
  path?: string;
  diff?: string;
  oldText?: string;
  newText?: string;
  perFileResults?: EditFileResult[];
}

/** WriteToolInput shape (subset) */
interface WriteInput {
  path?: string;
  content?: string;
}

/** A single file's changed content, expressed as the slice the CLI's Edit mode diffs. */
interface TouchedFile {
  path: string;
  oldString: string;
  newString: string;
  /** Maps 1-based line numbers in `newString` back to real file lines (diff fallback only). */
  newLineNumbers?: number[];
}

/**
 * Split a numbered edit diff into the removed/added line slices.
 * Diff rows are `${prefix}${lineNum}|${content}` (see generateDiffString):
 * `+` rows are the post-edit additions, `-` rows the pre-edit removals,
 * ` ` context rows are dropped. Feeding both slices to the CLI's Edit mode
 * lets it report only comments new to this change, not pre-existing ones.
 * The `+` row line numbers are retained so reported line numbers can be
 * mapped back to real file lines.
 */
function splitDiffToOldNew(diff: string): {
  oldString: string;
  newString: string;
  newLineNumbers: number[];
} {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const newLineNumbers: number[] = [];
  for (const line of diff.split("\n")) {
    const match = /^([+\- ])(\d+)\|(.*)$/.exec(line);
    if (!match) continue;
    const [, prefix, lineNumberText, content] = match;
    if (prefix === "+") {
      newLines.push(content);
      newLineNumbers.push(Number(lineNumberText));
    } else if (prefix === "-") {
      oldLines.push(content);
    }
  }
  return { oldString: oldLines.join("\n"), newString: newLines.join("\n"), newLineNumbers };
}

/**
 * Prefer host-provided full snapshots (`oldText`/`newText`): the CLI then sees
 * complete, parseable file content and real line numbers. `newText` is absent
 * for deletes and for snapshot-pruned entries, so those fall back to the diff.
 */
function touchedFileFromSnapshots(
  path: string,
  oldText: unknown,
  newText: unknown,
): TouchedFile | null {
  if (typeof newText !== "string") return null;
  return {
    path,
    oldString: typeof oldText === "string" ? oldText : "",
    newString: newText,
  };
}

function touchedFileFromDiff(path: string, diff: string | undefined): TouchedFile | null {
  if (!diff) return null;
  const { oldString, newString, newLineNumbers } = splitDiffToOldNew(diff);
  if (!newString) return null;
  return { path, oldString, newString, newLineNumbers };
}

function touchedFileFromHost(
  path: string,
  oldText: unknown,
  newText: unknown,
  diff: string | undefined,
): TouchedFile | null {
  const fromSnapshots = touchedFileFromSnapshots(path, oldText, newText);
  if (fromSnapshots) return fromSnapshots.newString.length > 0 ? fromSnapshots : null;
  return touchedFileFromDiff(path, diff);
}

function remapLineNumbers(message: string, lineNumbers: number[] | undefined): string {
  if (!lineNumbers || lineNumbers.length === 0) return message;
  return message.replace(/line-number="(\d+)"/g, (match, raw: string) => {
    const mapped = lineNumbers[Number(raw) - 1];
    return mapped === undefined ? match : `line-number="${mapped}"`;
  });
}

/**
 * Extract files touched by a write/edit operation as Edit-mode diff slices.
 * Write: full content lands in `newString` (no prior content to diff against).
 * Edit: uses full `oldText`/`newText` snapshots when the host provides them;
 * when snapshots are pruned (large edits / multi-file snapshot budget), falls
 * back to the numbered `diff` (single-file from `details.diff`, multi-file
 * from `perFileResults`). Skips deletes and changes that add no lines.
 * Entries that have neither snapshots nor a diff are ignored.
 */
function extractTouchedFiles(
  toolName: string,
  input: Record<string, unknown>,
  details: unknown,
): TouchedFile[] {
  const results: TouchedFile[] = [];

  if (toolName === "write") {
    const writeInput = input as WriteInput;
    const { path, content } = writeInput;
    if (typeof path === "string" && typeof content === "string" && content.length > 0) {
      results.push({ path, oldString: "", newString: content });
    }
    return results;
  }

  if (toolName === "edit") {
    const editDetails = details as EditDetails | undefined;
    if (!editDetails) return results;

    if (editDetails.perFileResults && editDetails.perFileResults.length > 0) {
      for (const fileResult of editDetails.perFileResults) {
        const file = touchedFileFromHost(
          fileResult.path,
          fileResult.oldText,
          fileResult.newText,
          fileResult.diff,
        );
        if (file) results.push(file);
      }
      return results;
    }

    const path = editDetails.path;
    if (!path) return results;

    const file = touchedFileFromHost(path, editDetails.oldText, editDetails.newText, editDetails.diff);
    if (file) results.push(file);
    return results;
  }

  return results;
}

export function createCommentCheckerHook(api: ExtensionAPI, config?: CommentCheckerConfig) {
  debugLog("createCommentCheckerHook called", { config });

  // The host only passes the ExtensionAPI; allow prompt override through env too.
  const customPrompt = config?.custom_prompt || process.env.COMMENT_CHECKER_CUSTOM_PROMPT || undefined;

  let warnedUnavailable = false;
  let warnedFailure = false;
  const warn = (message: string, context?: Record<string, unknown>) => {
    debugLog(message, context);
    try {
      api.logger?.warn?.(message, context);
    } catch (err) {
      debugLog("logger failed:", err);
    }
  };

  // Trigger background CLI initialization (download if needed)
  void getCommentCheckerPath();

  // Subscribe to tool_result (after execution)
  api.on("tool_result", async (event: ToolResultEvent): Promise<ToolResultEventResult | void> => {
    debugLog("tool_result:", { toolName: event.toolName, toolCallId: event.toolCallId });

    const toolLower = event.toolName.toLowerCase();

    // Only process write and edit tools
    if (toolLower !== "write" && toolLower !== "edit") {
      debugLog("skipping non-write/edit tool:", toolLower);
      return;
    }

    // Skip if tool execution failed (use structured isError, not heuristics)
    if (event.isError) {
      debugLog("skipping due to tool error");
      return;
    }

    // Extract files touched by this operation
    const files = extractTouchedFiles(toolLower, event.input, event.details);
    if (files.length === 0) {
      debugLog("no files to check (likely delete operation or missing details)");
      return;
    }

    debugLog(`checking ${files.length} file(s):`, files.map((f) => f.path));

    // Get CLI path (may trigger lazy download on first call)
    const cliPath = await getCommentCheckerPath();
    if (!cliPath) {
      if (!warnedUnavailable) {
        warnedUnavailable = true;
        warn(
          "comment-checker binary unavailable; comment checks are disabled (set COMMENT_CHECKER_DEBUG=1 for details)",
        );
      }
      debugLog("CLI not available, skipping comment check");
      return;
    }

    debugLog("using CLI:", cliPath);

    // Check each file for comments
    const warnings: string[] = [];
    for (const file of files) {
      try {
        const result = await runCommentChecker(
          {
            // Write and edit both feed the CLI's Edit mode: old_string/new_string
            // are the pre/post content, so the CLI reports only comments new to
            // this operation. For write, oldString is empty, so every comment in
            // the new content counts as new.
            tool_name: "Edit",
            tool_input: {
              file_path: file.path,
              old_string: file.oldString,
              new_string: file.newString,
            },
          },
          cliPath,
          customPrompt,
        );

        if (result.error) {
          debugLog(`comment check error for ${file.path}:`, result.error);
          if (!warnedFailure) {
            warnedFailure = true;
            warn("comment-checker failed; continuing without comment checks for this result", {
              error: result.error,
            });
          }
          continue;
        }

        if (result.hasComments && result.message) {
          debugLog(`comments detected in ${file.path}`);
          warnings.push(remapLineNumbers(result.message, file.newLineNumbers));
        }
      } catch (err) {
        debugLog(`comment check failed for ${file.path}:`, err);
        if (!warnedFailure) {
          warnedFailure = true;
          warn("comment-checker failed; continuing without comment checks for this result", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        // Continue checking other files even if one fails
      }
    }

    // Append warnings if any comments were detected
    if (warnings.length > 0) {
      const combinedWarning = warnings.join("\n\n---\n\n");
      debugLog("appending combined warning to tool result");
      return {
        content: appendToContent(event.content, combinedWarning),
      };
    }

    debugLog("no comments detected");
  });
}
