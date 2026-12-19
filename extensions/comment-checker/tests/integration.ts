#!/usr/bin/env bun

/**
 * Integration test: simulate real tool_result events and verify comment detection
 */

import { rmSync } from "fs";
import { createCommentCheckerHook } from "../hook";
import { getCommentCheckerPath } from "../cli";
import type {
  ExtensionAPI,
  ToolResultEvent,
  ToolResultEventResult,
} from "@oh-my-pi/pi-coding-agent";

const cliPath = await getCommentCheckerPath();
if (!cliPath) {
  console.error("[fail] comment-checker binary unavailable; cannot run integration tests");
  process.exit(1);
}

let capturedResult: ToolResultEventResult | undefined;
let handler:
  | ((evt: ToolResultEvent) => Promise<ToolResultEventResult | void>)
  | undefined;

const mockAPI = {
  on: (event: string, callback: (evt: ToolResultEvent) => Promise<ToolResultEventResult | void>) => {
    if (event === "tool_result") {
      handler = callback;
    }
  },
  logger: { warn: () => {} },
} as unknown as ExtensionAPI;

createCommentCheckerHook(mockAPI);

if (!handler) {
  throw new Error("[fail] No tool_result handler registered");
}

const runHandler = handler;

async function invoke(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
  return (await runHandler(event)) ?? undefined;
}

function resultText(result: ToolResultEventResult | undefined): string {
  const content = result?.content as Array<{ type: string; text?: string }> | undefined;
  return content?.find((c) => c.type === "text")?.text ?? "";
}

function hasCommentWarning(text: string): boolean {
  return /<comment\b/.test(text);
}

console.log("Testing comment-checker integration...");
console.log("========================================\n");

console.log("Test 1: Write tool with comment in content");
const writeEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "write",
  toolCallId: "call-1",
  input: {
    path: "/tmp/test.py",
    content: "# this is a comment\ndef foo():\n    pass\n",
  },
  content: [{ type: "text", text: "Successfully wrote to /tmp/test.py" }],
  isError: false,
  details: undefined,
};

capturedResult = await invoke(writeEvent);
if (capturedResult?.content) {
  console.log("[ok] Comment detected in write operation");
  if (hasCommentWarning(resultText(capturedResult))) {
    console.log("[ok] Warning message appended correctly\n");
  } else {
    console.error("[fail] Warning message not found in result");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for write with comment");
  process.exit(1);
}

console.log("Test 2: Edit diff fallback maps line numbers back to the file");
const editEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-2",
  input: { input: "[/tmp/test.ts#ABCD]\nINS.POST 1:\n+// added comment" },
  content: [{ type: "text", text: "[/tmp/test.ts#EFGH]\n..." }],
  isError: false,
  details: {
    path: "/tmp/test.ts",
    diff: " 1|const x = 1;\n+2|// added comment\n 2|const y = 2;",
    firstChangedLine: 2,
  },
};

capturedResult = await invoke(editEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Comment detected in edit operation");
  if (hasCommentWarning(text) && text.includes('line-number="2"')) {
    console.log("[ok] Warning line number mapped to actual file line\n");
  } else {
    console.error("[fail] Warning or mapped line number missing in result");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for edit with comment");
  process.exit(1);
}

console.log("Test 3: Edit tool changing only code, with a pre-existing comment in context");
const cleanEditEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-3",
  input: { input: "[/tmp/test_clean.ts#ABCD]\nSWAP 2.=2:\n+const B = 99;" },
  content: [{ type: "text", text: "[/tmp/test_clean.ts#IJKL]\n..." }],
  isError: false,
  details: {
    path: "/tmp/test_clean.ts",
    diff: " 1|// legacy note\n-2|const B = 2;\n+2|const B = 99;",
    firstChangedLine: 2,
  },
};

capturedResult = await invoke(cleanEditEvent);
if (!capturedResult) {
  console.log("[ok] No warning for clean code (correct)\n");
} else {
  console.error("[fail] Unexpected result for clean code");
  process.exit(1);
}

console.log("Test 4: Multi-file edit with mixed comments");
const multiFileEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-4",
  input: { input: "[/tmp/file1.py#AAAA]\n...\n[/tmp/file2.py#BBBB]\n..." },
  content: [{ type: "text", text: "Edited 2 files..." }],
  isError: false,
  details: {
    diff: "...",
    perFileResults: [
      {
        path: "/tmp/file1.py",
        op: "update",
        diff: "+1|def foo():\n+2|    pass",
      },
      {
        path: "/tmp/file2.py",
        op: "update",
        diff: "+1|# TODO: implement\n+2|def bar():\n+3|    pass",
      },
    ],
  },
};

capturedResult = await invoke(multiFileEvent);
if (capturedResult?.content) {
  console.log("[ok] Comment detected in multi-file edit");
  if (hasCommentWarning(resultText(capturedResult))) {
    console.log("[ok] Warning message appended correctly\n");
  } else {
    console.error("[fail] Warning message not found in result");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for multi-file edit with comment");
  process.exit(1);
}

console.log("Test 5: Default sloppy edit uses full snapshots and real line numbers");
const sloppyEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-5",
  input: { input: "@@:open /tmp/test_sloppy.py\n@@:find\n    pass\n@@:rep\n    # TODO: fix\n    pass" },
  content: [{ type: "text", text: "Updated /tmp/test_sloppy.py" }],
  isError: false,
  details: {
    path: "/tmp/test_sloppy.py",
    diff: " 1|def foo():\n 2|    pass\n+3|    # TODO: fix",
    firstChangedLine: 3,
    op: "update",
    oldText: "def foo():\n    pass",
    newText: "def foo():\n    # TODO: fix\n    pass",
  },
};

capturedResult = await invoke(sloppyEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Comment detected in sloppy edit");
  if (hasCommentWarning(text) && text.includes('line-number="2"')) {
    console.log("[ok] Warning line number matches full snapshot content\n");
  } else {
    console.error("[fail] Warning or line number missing in result");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for sloppy edit with comment");
  process.exit(1);
}

console.log("Test 6: Warning append preserves non-text content items");
const imageEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "write",
  toolCallId: "call-6",
  input: {
    path: "/tmp/test_image.py",
    content: "# image write comment\nx = 1\n",
  },
  content: [
    { type: "text", text: "Wrote file" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ] as unknown as ToolResultEvent["content"],
  isError: false,
  details: undefined,
};

capturedResult = await invoke(imageEvent);
if (capturedResult?.content) {
  const content = capturedResult.content as Array<{ type: string; text?: string }>;
  console.log("[ok] Comment detected with image content present");
  if (
    content.length === 2 &&
    content[0]?.type === "text" &&
    hasCommentWarning(content[0].text ?? "") &&
    content[1]?.type === "image"
  ) {
    console.log("[ok] Image content item preserved\n");
  } else {
    console.error("[fail] Image content item was dropped or reordered");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for write with image content");
  process.exit(1);
}

console.log("Test 7: Snapshot-pruned edit falls back to numbered diff with line mapping");
const prunedSnapshotEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-7",
  input: { input: "@@:open /tmp/test_pruned.ts\n@@:find\nconst x = 1\n@@:rep\n// note\nconst x = 2" },
  content: [{ type: "text", text: "Updated /tmp/test_pruned.ts" }],
  isError: false,
  details: {
    path: "/tmp/test_pruned.ts",
    diff: " 1|const x = 1\n+2|// note\n+3|const x = 2",
    firstChangedLine: 2,
    snapshotsPruned: true,
  },
};

capturedResult = await invoke(prunedSnapshotEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Comment detected in snapshot-pruned edit");
  if (
    hasCommentWarning(text) &&
    text.includes("/tmp/test_pruned.ts") &&
    text.includes('line-number="2"')
  ) {
    console.log("[ok] Diff fallback and line mapping preserved\n");
  } else {
    console.error("[fail] Path or warning missing in result");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for snapshot-pruned edit");
  process.exit(1);
}
console.log("Test 8: Diff fallback keeps context so multiline comments parse and map");
const contextEditEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-8",
  input: { input: "diff" },
  content: [{ type: "text", text: "Updated /tmp/test_context.js" }],
  isError: false,
  details: {
    path: "/tmp/test_context.js",
    diff: " 1|/*\n-2| * old\n+2| * new comment\n 3| */",
    firstChangedLine: 2,
  },
};

capturedResult = await invoke(contextEditEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Comment detected in diff fallback with context");
  if (
    hasCommentWarning(text) &&
    text.includes("/tmp/test_context.js") &&
    text.includes('line-number="1"')
  ) {
    console.log("[ok] Context preserved and line mapped\n");
  } else {
    console.error("[fail] Warning or mapped line missing");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for context fallback edit");
  process.exit(1);
}

console.log("Test 9: Partial edit error still checks applied files");
const partialErrorEvent: ToolResultEvent = {
  type: "tool_result",
  toolName: "edit",
  toolCallId: "call-9",
  input: { input: "partial" },
  content: [{ type: "text", text: "Edit failed for one operation" }],
  isError: true,
  details: {
    rejected: "second operation rejected",
    path: "/tmp/test_partial.py",
    diff: "+1|# partial comment\n+2|x = 1",
    firstChangedLine: 1,
  },
};

capturedResult = await invoke(partialErrorEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Applied file checked despite partial error");
  if (
    hasCommentWarning(text) &&
    text.includes("/tmp/test_partial.py") &&
    text.includes('line-number="1"')
  ) {
    console.log("[ok] Partial error warning emitted\n");
  } else {
    console.error("[fail] Partial error warning missing");
    process.exit(1);
  }
} else {
  console.error("[fail] No warning returned for partial edit error");
  process.exit(1);
}

console.log("Test 10: Write uses resolvedPath and actual disk content after prefix strip");
const diskPath = "/tmp/comment-checker-write-disk.py";
await Bun.write(diskPath, "# new comment\nx = 1\n");
const prefixedWriteEvent = {
  type: "tool_result",
  toolName: "write",
  toolCallId: "call-10",
  input: {
    path: "[relative/path.py#ABCD]",
    content: "[relative/path.py#ABCD]\n1|# new comment\n2|x = 1\n",
  },
  content: [{ type: "text", text: "Successfully wrote to /tmp/comment-checker-write-disk.py" }],
  isError: false,
  details: { resolvedPath: diskPath },
} as unknown as ToolResultEvent;

capturedResult = await invoke(prefixedWriteEvent);
if (capturedResult?.content) {
  const text = resultText(capturedResult);
  console.log("[ok] Comment detected in prefixed disk write");
  if (
    hasCommentWarning(text) &&
    text.includes(diskPath) &&
    text.includes('line-number="1"')
  ) {
    console.log("[ok] Resolved path and disk content used\n");
  } else {
    console.error("[fail] Resolved path or disk content missing from warning");
    process.exit(1);
  }
} else {
  console.error("[fail] No result returned for prefixed disk write");
  process.exit(1);
}
rmSync(diskPath, { force: true });

console.log("========================================");
console.log("All integration tests passed!");
