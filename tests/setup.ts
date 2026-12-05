// Existing tests assert Portuguese messages; pin the interface language so they pass on any machine.
// English tests switch explicitly with setLocale('en').
process.env.TRAILSPEC_LANG = 'pt-BR';
