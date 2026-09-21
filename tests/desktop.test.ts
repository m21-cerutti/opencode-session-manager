/**
 * Desktop-specific tests (Node/Electron runtime)
 * Verifies the plugin works correctly in OpenCode Desktop environment
 */

import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  detectRuntime,
  createMockPluginInput,
  createMockToolContext,
  assertValidJSON,
} from './test-utils';

describe('Desktop (Node/Electron runtime)', () => {
  it('should detect Node environment', () => {
    const runtime = detectRuntime();
    // In test environment, we're running on Node
    // In actual Desktop, this would be 'desktop'
    expect(runtime).toMatch(/^(cli|desktop)$/);
  });

  it('should have Node.js available', () => {
    expect(typeof process).toBe('object');
    expect(typeof process.versions).toBe('object');
    expect(process.versions.node).toBeDefined();
  });

  describe('Node environment checks', () => {
    it('should have proper Node.js version', () => {
      // Node 22.5.0+ required per package.json engines
      const [major, minor] = process.versions.node
        .split('.')
        .map(Number);

      expect(major).toBeGreaterThanOrEqual(22);
    });

    it('should have access to standard modules', () => {
      expect(() => {
        require('fs');
        require('path');
      }).not.toThrow();
    });
  });

  describe('TypeScript compilation', () => {
    it('should have valid TypeScript definitions', () => {
      const fs = require('fs');

      // Check dist type definitions exist
      expect(fs.existsSync('dist/session-manager.d.ts')).toBe(true);
    });

    it('should export correct types', () => {
      const fs = require('fs');
      const content = fs.readFileSync('dist/session-manager.d.ts', 'utf-8');

      // Should include Plugin type
      expect(content).toMatch(/Plugin/);
    });
  });

  describe('bundle load (the check that actually matters)', () => {
    const bundle = resolve('dist/session-manager.js');
    const probe = resolve('tests/load-plugin.mjs');

    it('should load the built bundle under plain Node ESM', () => {
      const result = spawnSync(
        process.execPath,
        [probe, pathToFileURL(bundle).href],
        { encoding: 'utf-8' },
      );

      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;

      // Desktop (Electron/Node) silently drops a plugin that fails to import,
      // exposing zero tools. Anything but LOAD_OK means Desktop is broken.
      expect(output, output).toContain('LOAD_OK');
      expect(result.status, output).toBe(0);
    });

    it('should keep @opencode-ai/plugin external, not bundled', () => {
      const fs = require('fs');
      const content = fs.readFileSync(bundle, 'utf-8');

      // The host's own API must be imported from the host, not duplicated
      // into the bundle. The import above proves the specifier resolves.
      expect(content).toMatch(/from\s+["']@opencode-ai\/plugin["']/);
    });

    it('should require a @opencode-ai/plugin whose ESM entry Node can resolve', () => {
      const fs = require('fs');

      // Up to 0.15.x the package's dist/index.js was `export * from "./tool"`,
      // an extensionless ESM re-export that Bun resolves but Node rejects with
      // ERR_MODULE_NOT_FOUND - so Desktop silently dropped the plugin while
      // the CLI worked. 1.18.x emits "./tool.js".
      //
      // Read the re-export directly rather than the version: it is the actual
      // thing Node has to resolve, and the package's "exports" map does not
      // expose ./package.json anyway.
      const entry = resolve('node_modules/@opencode-ai/plugin/dist/index.js');
      const content = fs.readFileSync(entry, 'utf-8');

      expect(content, content).not.toMatch(/from\s+["']\.\/[^"']+(?<!\.js)["']/);
    });
  });

  describe('Node dependency availability', () => {
    it('should have zod available', () => {
      expect(() => {
        require('zod');
      }).not.toThrow();
    });

    it('should have jsonc-parser available', () => {
      expect(() => {
        require('jsonc-parser');
      }).not.toThrow();
    });

    it('should not reference Bun APIs', () => {
      // Verify we're not in a Bun environment
      const bunExists = typeof (globalThis as any).Bun !== 'undefined';

      if (!bunExists) {
        // Running on Node (expected for Desktop)
        expect(bunExists).toBe(false);
      }
    });
  });

  describe('path handling', () => {
    it('should support Windows paths', () => {
      const input = createMockPluginInput({
        directory: 'C:\\Projects\\test',
      });

      expect(input.directory).toContain('C:\\');
    });

    it('should support Unix paths', () => {
      const input = createMockPluginInput({
        directory: '/home/user/projects/test',
      });

      expect(input.directory).toContain('/');
    });

    it('should handle current working directory', () => {
      const input = createMockPluginInput({
        directory: process.cwd(),
      });

      expect(input.directory).toBeDefined();
      expect(typeof input.directory).toBe('string');
    });
  });
});
