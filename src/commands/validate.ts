import {
  orderPhasesTopologically,
  parseAndValidateHandoff,
  resolveHandoffPath,
} from '../core/handoff-validator.js';
import type { HandoffContract, PhaseSpec } from '../core/types.js';

export interface ValidateResult {
  handoffFile: string;
  handoff: HandoffContract;
  orderedPhases: PhaseSpec[];
}

export function executeValidate(storyOrHandoffPath: string): ValidateResult {
  const { handoffFile } = resolveHandoffPath(storyOrHandoffPath);
  const handoff = parseAndValidateHandoff(handoffFile);
  const orderedPhases = orderPhasesTopologically(handoff.phases);
  return {
    handoffFile,
    handoff,
    orderedPhases,
  };
}
