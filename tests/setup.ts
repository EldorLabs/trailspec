// Existing tests assert Portuguese messages; pin the interface language so they pass on any machine.
// English tests switch explicitly with setLocale('en').
process.env.TRAILSPEC_LANG = 'pt-BR';

// Output assertions must not depend on the terminal: the test runner may force colors on children.
process.env.NO_COLOR = "1";
delete process.env.FORCE_COLOR;
