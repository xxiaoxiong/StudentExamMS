import type { ImportAdapter, MappingDraft, ProbeResult, SheetRegion, WorkbookSummary } from '../../shared/contracts/import';
import { rosterAdapter } from './roster';
import { summaryAdapter } from './summary';
import { rankedSummaryAdapter } from './ranked-summary';
import { historyAnalysisAdapter } from './history-analysis';
import { genericAdapter, GENERIC_ADAPTER_ID } from './generic';

const REGISTRY: ImportAdapter[] = [
  rosterAdapter,
  summaryAdapter,
  rankedSummaryAdapter,
  historyAnalysisAdapter,
  genericAdapter
];

export function getAdapterRegistry(): ImportAdapter[] {
  return [...REGISTRY];
}

export function findAdapterById(id: string | undefined): ImportAdapter | undefined {
  return REGISTRY.find((a) => a.id === id);
}

export function probeAdapters(wb: WorkbookSummary, registry?: ImportAdapter[]): ProbeResult[] {
  const list = registry || REGISTRY;
  return list
    .map((adapter, idx) => {
      try {
        return { probe: adapter.probe(wb), idx };
      } catch {
        return { probe: { adapterId: adapter.id, matched: false, confidence: 0, reasons: ['探测过程异常，按未匹配处理'] }, idx };
      }
    })
    .sort((a, b) => (b.probe.confidence - a.probe.confidence) || (a.idx - b.idx))
    .map((x) => x.probe);
}

export function pickAutoAdapter(wbOrProbes: WorkbookSummary | ProbeResult[]): ProbeResult | null {
  const probes = Array.isArray(wbOrProbes) ? wbOrProbes : probeAdapters(wbOrProbes);
  const candidates = probes
    .filter((p) => p.adapterId !== GENERIC_ADAPTER_ID && p.matched && p.confidence >= 0.65)
    .sort((a, b) => b.confidence - a.confidence);
  if (!candidates.length) return null;
  const top = candidates[0];
  const second = candidates[1];
  if (second && top.confidence - second.confidence < 0.08) return null;
  return top;
}

export function suggestAllMappings(wb: WorkbookSummary, regions?: SheetRegion[]): MappingDraft[] {
  const targetRegions = regions && regions.length ? regions : (wb.regions || []);
  const drafts: MappingDraft[] = [];
  let specificMatched = false;

  for (const adapter of REGISTRY) {
    if (adapter.id === GENERIC_ADAPTER_ID) continue;
    let probe: ProbeResult;
    try {
      probe = adapter.probe(wb);
    } catch {
      continue;
    }
    if (!probe.matched || probe.confidence < 0.65) continue;
    specificMatched = true;
    const regionSet = targetRegions.length ? targetRegions : regionsForAdapterFallback(adapter, wb);
    try {
      const ds = adapter.suggestMappings(regionSet, wb);
      drafts.push(...ds);
    } catch {
      // Ignore suggestion generation errors; manual/generic drafts remain available.
    }
  }

  const generic = genericAdapter.suggestMappings(targetRegions, wb);
  const hasUnknownRegion = targetRegions.some((r) => r.purpose === 'UNKNOWN');
  if (!specificMatched || hasUnknownRegion) {
    drafts.push(...generic);
  }
  return drafts.sort((a, b) => b.confidence - a.confidence);
}

function regionsForAdapterFallback(adapter: ImportAdapter, wb: WorkbookSummary): SheetRegion[] {
  const all = wb.regions || [];
  if (!all.length) return [];
  if (adapter.id === 'roster.v1') return all.filter((r) => r.purpose === 'ROSTER');
  if (adapter.id === 'exam.history-analysis.v1') return all.filter((r) => r.purpose === 'QUESTION_STATS' || r.purpose === 'GROUP_STATS');
  return all.filter((r) => r.purpose === 'SCORES' || r.purpose === 'RANKS');
}
