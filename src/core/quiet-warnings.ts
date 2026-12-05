/**
 * `node:sqlite` prints an ExperimentalWarning on every run, which is noise for CLI users
 * and for agent hooks. Only that warning is dropped; any other warning is still printed.
 */
process.removeAllListeners('warning');
process.on('warning', (warning: Error) => {
  if (warning.name === 'ExperimentalWarning' && /sqlite/i.test(warning.message)) return;
  process.stderr.write(`(node:${process.pid}) ${warning.name}: ${warning.message}\n`);
});

export {};
