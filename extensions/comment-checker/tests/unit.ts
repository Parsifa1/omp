#!/usr/bin/env bun

/**
 * Simple test script to verify comment-checker extension loads correctly
 */

import commentChecker from "../index";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const registeredEvents: string[] = [];
const mockAPI = {
  on: (event: string, handler: unknown) => {
    if (typeof handler !== "function") {
      throw new Error(`Handler for ${event} is not a function`);
    }
    registeredEvents.push(event);
  },
  logger: {
    warn: () => {},
  },
} as unknown as ExtensionAPI;

console.log("Testing comment-checker extension...");
console.log("=====================================\n");

try {
  console.log("Test 1: Loading extension without config");
  commentChecker(mockAPI);
  if (!registeredEvents.includes("tool_result")) {
    console.error("[fail] tool_result handler was not registered");
    process.exit(1);
  }
  console.log("[ok] Extension loaded and registered tool_result handler\n");

  console.log("Test 2: Loading extension with custom config");
  commentChecker(mockAPI, {
    custom_prompt: "Please review comments carefully",
  });
  if (registeredEvents.filter((event) => event === "tool_result").length !== 2) {
    console.error("[fail] Second load did not register a tool_result handler");
    process.exit(1);
  }
  console.log("[ok] Extension loaded with config successfully\n");

  console.log("=====================================");
  console.log("All tests passed!");
} catch (error) {
  console.error("[fail] Test failed:", error);
  process.exit(1);
}
