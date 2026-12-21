/*
 * Part of Trailspec by EldorLabs (https://eldorlabs.com). Trailspec License (MIT + Attribution): see LICENSE.
 * This notice must be kept in every copy and fork of this file.
 */

/** Oldest Node.js that has `node:sqlite` (the memory index needs it). Keep in sync with `engines` in package.json. */
export const MIN_NODE = { major: 22, minor: 13 } as const;

/** True when `version` (like `20.11.1`) is older than the minimum. No imports here: this runs before anything that needs a newer Node. */
export function nodeTooOld(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  return major < MIN_NODE.major || (major === MIN_NODE.major && minor < MIN_NODE.minor);
}

export function nodeTooOldMessage(version: string): string {
  const need = `${MIN_NODE.major}.${MIN_NODE.minor}`;
  return [
    `Trailspec needs Node.js ${need} or newer; you have ${version}.`,
    `Install a newer Node (https://nodejs.org, or "nvm install 22") and run the command again.`,
    `O Trailspec precisa do Node.js ${need} ou mais novo; você tem ${version}. Instale um Node mais novo e rode de novo.`,
  ].join('\n');
}
