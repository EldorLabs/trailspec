#!/usr/bin/env node
/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */
// The `trailspec` command. It checks the Node.js version BEFORE loading the CLI, because on an old Node the
// CLI fails to load with an obscure "unknown builtin module node:sqlite" error instead of a useful message.
import { nodeTooOld, nodeTooOldMessage } from './core/node-version.js';

if (nodeTooOld(process.versions.node)) {
  console.error(nodeTooOldMessage(process.versions.node));
  process.exit(1);
}

const { runCli } = await import('./cli.js');
await runCli();
