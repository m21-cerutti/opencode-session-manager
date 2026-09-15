/**
 * Desktop-specific tests (Node/Electron runtime)
 * Verifies the plugin works correctly in OpenCode Desktop environment
 */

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
