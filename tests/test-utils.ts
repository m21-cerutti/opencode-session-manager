/**
 * Test utilities for session-manager plugin
 * Provides environment detection and mock contexts for CLI and Desktop testing
 */

export type RuntimeEnv = 'cli' | 'desktop';

/**
 * `Bun` exists only under the Bun runtime. Declaring it keeps the check
 * type-safe under `tsconfig.test.json` without widening it to `any`.
 */
declare global {
  // eslint-disable-next-line no-var
  var Bun: unknown | undefined;
}

/**
 * Detect the current runtime environment
 */
export function detectRuntime(): RuntimeEnv {
  // Check for Bun-specific globals (CLI environment)
  if (typeof globalThis.Bun !== 'undefined') {
    return 'cli';
  }

  // Node/Electron (Desktop environment)
  if (typeof process !== 'undefined' && process.versions?.node) {
    return 'desktop';
  }

  // Default to Node for testing
  return 'desktop';
}

/**
 * Mock ToolContext for testing
 */
export function createMockToolContext(overrides = {}): any {
  return {
    sessionID: 'test-session-12345',
    messageID: 'test-message-67890',
    agent: 'build',
    abort: new AbortController().signal,
    ...overrides,
  };
}

/**
 * Mock PluginInput for testing
 */
export function createMockPluginInput(overrides = {}): any {
  return {
    directory: process.cwd(),
    worktree: process.cwd(),
    project: {
      directory: process.cwd(),
    },
    ...overrides,
  };
}

/**
 * Assert that a tool output is valid JSON
 */
export function assertValidJSON(output: string): Record<string, any> {
  try {
    return JSON.parse(output);
  } catch (e) {
    throw new Error(`Tool output is not valid JSON: ${output}`);
  }
}

/**
 * Assert that a tool output has expected structure
 */
export function assertToolOutput(output: string, expectedFields: string[]) {
  const parsed = assertValidJSON(output);
  for (const field of expectedFields) {
    if (!(field in parsed)) {
      throw new Error(
        `Tool output missing required field '${field}'. Got: ${JSON.stringify(parsed)}`
      );
    }
  }
  return parsed;
}
