// Example extension: "Acme" adapts Trailspec to a company. Copy it to ~/.trailspec/extensions/ and edit.
// Every seam below is optional; register only what you need. See docs/FORKS.md.
import { defineExtension, EXTENSION_API_VERSION } from '@eldorlabs-oss/trailspec/extensions';

export default defineExtension({
  name: 'acme',
  apiVersion: EXTENSION_API_VERSION,
  register(api) {
    // 1. Look of the dashboard: a partial theme merged over the default.
    api.setTheme({
      brandName: 'acme-flow',
      mark: '■━■━▲',
      brand: { deep: [0, 82, 147], mid: [0, 112, 192], light: [64, 156, 255] },
      states: { done: { glyph: '✓' }, failed: { glyph: '✗' } },
    });

    // 2. A company rule for the boundary guard: nobody touches production config.
    api.addGuardRule({
      name: 'no-prod-config',
      check(input) {
        const file = String(input.tool_input?.file_path ?? '');
        if (/(^|[\\/])config[\\/]production\./.test(file)) {
          return { allow: false, reason: 'Acme policy: production config is changed through the release pipeline only.' };
        }
        return undefined;
      },
    });

    // 3. Company rules added to the context sent before each prompt (only when the full block goes out).
    api.addContextProvider({
      name: 'acme-rules',
      provide: ({ full }) => (full ? 'Acme: commits follow Conventional Commits; PRs need two approvals.' : undefined),
    });

    // 4. An extra quality gate for `phase check`.
    api.addGateCheck({
      name: 'acme-license-header',
      run: ({ repo }) => ({ passed: true, output: `checked ${repo}` }),
    });

    // 5. Where story events go: a company system instead of (or besides) events.jsonl.
    // api.setEventStore({ append(planRepo, event) { /* POST to your service */ }, read(planRepo, story) { return []; } });

    // 6. Skill and command texts from the company's own folder.
    api.addTemplateSource({
      name: 'acme-skills',
      read: (relativePath) => (relativePath === 'skills/en/warden.md' ? undefined : undefined),
    });
  },
});
