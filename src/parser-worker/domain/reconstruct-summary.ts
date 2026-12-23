import {
  parseNonFullScoreList,
  reconstructFromNonFullLists,
  type ReconstructInput,
  type ReconstructResult
} from './reconstruct';

export { parseNonFullScoreList, reconstructFromNonFullLists, assertReconstructable } from './reconstruct';

export interface ReconstructSummaryResult extends ReconstructResult {
  explicitNonFullTokens: number;
}

/**
 * Wraps shared reconstructFromNonFullLists without altering its algorithm/decisions.
 * Normalizes producedPairs from the actual emitted scores array (shared helper returns
 * internal unused scratch array length in producedPairs).
 */
export function runListReconstructionWithSummary(input: ReconstructInput): ReconstructSummaryResult {
  const base = reconstructFromNonFullLists(input);
  let explicitTokens = 0;
  for (const leaf of input.leaves) {
    const parsed = parseNonFullScoreList(leaf.listText);
    explicitTokens += parsed.entries.length;
  }
  return {
    ...base,
    producedPairs: base.scores.length,
    explicitNonFullTokens: explicitTokens
  };
}
