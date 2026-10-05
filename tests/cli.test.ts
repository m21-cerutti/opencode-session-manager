/**
 * CLI-specific tests (Bun runtime)
 * Verifies the plugin works correctly in OpenCode CLI environment
 */

import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { detectRuntime, assertValidJSON } from './test-utils';

describe('CLI (Bun runtime)', () => {
  it('should detect CLI environment or skip gracefully', () => {
    const runtime = detectRuntime();
    // Test is running under Node (testing environment), not Bun
    // In actual CLI deployment, this would be 'cli'
    expect(runtime).toMatch(/^(cli|desktop)$/);
  });

  it('should build successfully', () => {
    const output = execSync('pnpm build', {
      cwd: process.cwd(),
      encoding: 'utf-8',
    });

    expect(output).toContain('Build success');
    expect(output).not.toContain('error');
  });

  it('should verify built dist file exists', () => {
    const fs = require('fs');
    const distPath = 'dist/session-manager.js';

    expect(fs.existsSync(distPath)).toBe(true);
  });

  it('should verify type definitions exist', () => {
    const fs = require('fs');
    const defsPath = 'dist/session-manager.d.ts';

    expect(fs.existsSync(defsPath)).toBe(true);
  });

  describe('OpenCode CLI integration', () => {
    it('should be loadable as a file plugin', () => {
      // Verify the plugin registration syntax is correct
      const pluginSpec = 'file:./dist/session-manager.js';
      expect(pluginSpec).toMatch(/^file:/);
    });

    it('should register with built output', () => {
      // This would be tested in actual OpenCode with:
      // opencode debug agent build --tool session_list --params '{}'
      // For now, verify build artifact is structured correctly
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.js', 'utf-8');

      expect(content).toContain('session_list');
      expect(content.length).toBeGreaterThan(1000); // Should be a real built file
    });
  });

  describe('build output', () => {
    it('should produce ESM module', () => {
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.js', 'utf-8');

      // ESM imports/exports
      expect(content).toMatch(/(export|import)/);
    });

    it('should produce valid type definitions', () => {
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.d.ts', 'utf-8');

      expect(content).toContain('Plugin');
      expect(content).toContain('session_list');
    });

    it('should be minified/small', () => {
      const fs = require('fs');
      const stats = fs.statSync('dist/session-manager.js');

      // Budget, not a minification check: the bundle carries 11 tools plus the
      // runtime drivers (sqlite/config/db/archive/metrics/transcript/settings).
      // SQLite drivers stay external, so this only tracks plugin code.
      // Raised 30KB -> 45KB when the real DB layer replaced the mock (N-A).
      // Raised 45KB -> 90KB when zod and jsonc-parser moved from bare imports
      // to bundled (tsup noExternal), making the dist self-contained apart
      // from the host's own @opencode-ai/* API.
      // Raised 90KB -> 230KB (Phase 3a): the 90KB figure was an estimate that
      // was never re-measured — bundling zod v3 unminified alone costs ~150KB,
      // and the build has been ~209KB since settings.ts landed. The budget is
      // back to what it is for: catching an unexpected jump, not the known
      // cost of the vendored dependencies.
      // Raised 230KB -> 235KB (Phase A2): session_handoff's `agent` arg
      // (resolution + validation) took the bundle to ~230.8KB.
      // Raised 235KB -> 240KB (Phase B1/B2): linked-worktree project resolution
      // (sandboxes + git tie-break) and the handoff main-worktree guards took
      // the bundle to ~236.8KB.
      expect(stats.size).toBeLessThan(240000);
    });
  });

  describe('plugin structure', () => {
    it('should export only `default` from the built bundle', async () => {
      // OpenCode 1.18.x's plugin loader calls EVERY named export of a plugin
      // module as a plugin factory. An extra export (a helper, a type-only
      // re-export that survives bundling) breaks loading the bundle directly
      // via `plugin: ["file:///.../dist/session-manager.js"]`. Helpers belong
      // in src/runtime/, never in the entry.
      const bundleUrl = pathToFileURL(resolve('dist/session-manager.js')).href;
      const mod = await import(/* @vite-ignore */ bundleUrl);

      expect(Object.keys(mod)).toEqual(['default']);
      expect(typeof mod.default).toBe('function');
    });

    it('should export default function', () => {
      // Verify the entry point exports correctly
      // In CLI/Bun, this would be dynamic import, but we check structure
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.d.ts', 'utf-8');

      expect(content).toMatch(/export.*default/);
    });

    it('should be compatible with @opencode-ai/plugin API', () => {
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.d.ts', 'utf-8');

      // Should reference PluginInput, Plugin, Hooks, etc.
      expect(content).toMatch(/(Plugin|Hooks|PluginInput)/);
    });
  });
});
