/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TrailspecExtension } from './contracts.js';
import { registerExtension, registry, type LoadedExtension } from './extension-registry.js';

/**
 * Loads extension modules, once, at CLI start. They are code, so they are read ONLY from places the
 * user controls: `~/.trailspec/extensions` (or `$TRAILSPEC_HOME/extensions`) and the files or folders
 * listed in `TRAILSPEC_EXTENSIONS` (separated like PATH). Never from a repository, so cloning a
 * project can not run code. `TRAILSPEC_NO_EXTENSIONS=1` turns it all off.
 */
export function extensionsFolder(): string {
  return path.join(process.env.TRAILSPEC_HOME || path.join(os.homedir(), '.trailspec'), 'extensions');
}

export function extensionFiles(): string[] {
  if (process.env.TRAILSPEC_NO_EXTENSIONS) return [];
  const roots = [extensionsFolder(), ...(process.env.TRAILSPEC_EXTENSIONS ?? '').split(path.delimiter).filter(Boolean).map((p) => path.resolve(p))];
  const files: string[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    if (fs.statSync(root).isFile()) {
      files.push(root);
      continue;
    }
    for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) files.push(path.join(root, entry.name));
    }
  }
  return [...new Set(files)];
}

export interface LoadResult {
  loaded: LoadedExtension[];
  errors: Array<{ file: string; message: string }>;
}

let done: LoadResult | undefined;

function asExtension(mod: Record<string, unknown>): TrailspecExtension | undefined {
  const candidate = (mod.default ?? mod.extension) as Partial<TrailspecExtension> | undefined;
  return candidate && typeof candidate.register === 'function' && typeof candidate.name === 'string' ? (candidate as TrailspecExtension) : undefined;
}

/** Imports and registers every extension file. A broken one is reported and skipped; the CLI keeps working. */
export async function loadExtensions(options: { force?: boolean } = {}): Promise<LoadResult> {
  if (done && !options.force) return done;
  const result: LoadResult = { loaded: [], errors: [] };
  for (const file of extensionFiles()) {
    try {
      const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
      const extension = asExtension(mod);
      if (!extension) throw new Error('the module must export default defineExtension({ name, apiVersion, register })');
      result.loaded.push(registerExtension(extension, file));
    } catch (err) {
      result.errors.push({ file, message: err instanceof Error ? err.message : String(err) });
    }
  }
  done = result;
  return result;
}

/** What is active now, for `trailspec extensions`. */
export function activeExtensions(): readonly LoadedExtension[] {
  return registry.extensions();
}
