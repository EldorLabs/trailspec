import * as clack from '@clack/prompts';
import { executeMigrateCleanup, type CleanupResult } from './migrate-plan.js';
import { t } from '../core/i18n.js';

export interface CleanupFlowOptions {
  planRepo?: string | undefined;
  /** Skip the confirmation question (also allows non-interactive terminals). */
  yes?: boolean | undefined;
  /** Only run when a person can answer (TTY) or `yes` is set; otherwise print a hint. */
  interactiveOnly?: boolean | undefined;
  log?: ((message: string) => void) | undefined;
}

/**
 * Offers (and runs) the post-migration cleanup: archive the original legacy files in a
 * verified ZIP and remove them. Shared by `migrate-plan` and by `init` (which can start the
 * migration itself), so the user is asked in both paths.
 */
export async function runMigrateCleanupFlow(
  options: CleanupFlowOptions = {}
): Promise<CleanupResult | null> {
  const log = options.log ?? ((m: string) => console.log(m));
  if (options.interactiveOnly && !options.yes && !process.stdout.isTTY) {
    log(
      t('[trailspec migrate-plan] Originais mantidos (terminal não interativo). Higienize com `trailspec migrate-plan --cleanup --yes`.')
    );
    return null;
  }
  const cleanup = await executeMigrateCleanup({
    ...(options.planRepo ? { planRepo: options.planRepo } : {}),
    confirm: async ({ files, bytes, zipPath }) => {
      if (options.yes) return true;
      const mb = (bytes / 1024 / 1024).toFixed(1);
      const answer = await clack.confirm({
        message: t(`Higienizar: arquivar {files} arquivo(s) antigo(s) ({mb} MB) em {zipPath} e REMOVER as pastas/arquivos originais? (desfazer: trailspec migrate-plan --rollback)`, { files: files, mb: mb, zipPath: zipPath }),
        initialValue: true,
      });
      return answer === true;
    },
  });
  if (cleanup.aborted) {
    log(t('[trailspec migrate-plan] Originais mantidos. Higienize depois com `trailspec migrate-plan --cleanup`.'));
  } else {
    log(
      t(`[trailspec migrate-plan] Higienização concluída: {filesArchived} arquivo(s) arquivado(s) e verificado(s) em {zipPath}; {filesRemoved} original(is) removido(s). Rollback: trailspec migrate-plan --rollback`, { filesArchived: cleanup.filesArchived, zipPath: cleanup.zipPath, filesRemoved: cleanup.filesRemoved })
    );
  }
  return cleanup;
}
