/**
 * Pure higher-order statistics helpers. No Node/DB imports so Renderer and unit tests can use them.
 * Convention: `coverage` is always a 0..1 ratio; rates are 0..100 percentages; score fields ending in U use points_u.
 */

export interface HistogramBucket { min: number; max: number; count: number }

/**
 * Build half-open buckets [edges[i], edges[i+1]) with the final bucket closed [min, max].
 * Non-finite values and values outside the outer range are ignored.
 */
export function histogramBuckets(values: number[], edges: number[]): HistogramBucket[] {
  if (!Array.isArray(edges) || edges.length < 2) throw new Error('edges 至少需要两个递增边界');
  for (let i = 0; i < edges.length; i++) {
    if (!Number.isFinite(edges[i]) || (i > 0 && edges[i] <= edges[i - 1])) throw new Error('edges 必须严格递增且为有限数');
  }
  const buckets: HistogramBucket[] = edges.slice(0, -1).map((min, i) => ({ min, max: edges[i + 1], count: 0 }));
  const last = buckets.length - 1;
  for (const value of values) {
    if (!Number.isFinite(value) || value < edges[0] || value > edges[edges.length - 1]) continue;
    let index = last;
    for (let i = 0; i < last; i++) {
      if (value >= edges[i] && value < edges[i + 1]) { index = i; break; }
    }
    buckets[index].count += 1;
  }
  return buckets;
}

/**
 * Linear-interpolated quartiles (Hyndman-Fan type 7): position h = (n - 1) * p,
 * Q(p) = sorted[floor(h)] + (h - floor(h)) * (sorted[ceil(h)] - sorted[floor(h)]).
 */
export function quantiles(values: number[]): { q1: number; median: number; q3: number } | null {
  const sorted = values.filter((v) => Number.isFinite(v)).slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const at = (p: number): number => {
    const h = (sorted.length - 1) * p;
    const lo = Math.floor(h);
    const hi = Math.ceil(h);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
  };
  return { q1: at(0.25), median: at(0.5), q3: at(0.75) };
}

export type ThresholdOperator = '>=' | '<=' | '<' | '< ' | '>';

/** Compare each finite valid value with threshold using the explicit operator; rate is percent of valid denominator. */
export function rateByThreshold(
  values: number[],
  threshold: number,
  operator: ThresholdOperator
): { numerator: number; denominator: number; rate: number; unit: 'percent' } {
  const op = operator === '< ' ? '<' : operator;
  if (!['>=', '<=', '<', '>'].includes(op)) throw new Error(`不支持的阈值运算符：${String(operator)}`);
  const valid = values.filter((v) => Number.isFinite(v));
  let numerator = 0;
  for (const value of valid) {
    if (op === '>=' && value >= threshold) numerator++;
    else if (op === '<=' && value <= threshold) numerator++;
    else if (op === '<' && value < threshold) numerator++;
    else if (op === '>' && value > threshold) numerator++;
  }
  const denominator = valid.length;
  return { numerator, denominator, rate: denominator ? (numerator / denominator) * 100 : 0, unit: 'percent' };
}

export interface ItemRateInput {
  questionId: string;
  nodeKind: string;
  countInTotal: boolean;
  pointsU: number | null;
  maxU: number | null;
  status?: string;
  tagCodes: string[];
}

export interface ItemRateAggregate {
  tagCode: string;
  observedScoreU: number;
  observedMaxU: number;
  expectedMaxU: number | null;
  rate: number | null;
  lossU: number;
  coverage: number | null;
  partial: boolean;
  validItemCount: number;
  expectedItemCount: number;
  questionIds: string[];
}

/**
 * Aggregate only deduplicated countable LEAF questions (countInTotal=true, nodeKind='LEAF').
 * Parent/group/paper-summary nodes and duplicate question IDs never double count.
 * Expected items come from the tag's full expected question set; observed items require a valid score (including true 0) and maxU > 0.
 */
export function itemRateAggregate(items: ItemRateInput[], tagCode: string): ItemRateAggregate {
  const byId = new Map<string, ItemRateInput>();
  for (const item of items) {
    if (item.nodeKind !== 'LEAF' || item.countInTotal !== true || !item.questionId) continue;
    if (!byId.has(item.questionId)) byId.set(item.questionId, item);
  }
  const expected = [...byId.values()].filter((item) => Array.isArray(item.tagCodes) && item.tagCodes.includes(tagCode));
  const expectedMaxKnown = expected.length > 0 && expected.every((item) => typeof item.maxU === 'number' && Number.isFinite(item.maxU) && item.maxU > 0);
  const expectedMaxU = expectedMaxKnown ? expected.reduce((sum, item) => sum + (item.maxU as number), 0) : null;

  let observedScoreU = 0;
  let observedMaxU = 0;
  const observedIds: string[] = [];
  for (const item of expected) {
    const statusOk = item.status === undefined || item.status === 'VALID';
    const scoreOk = typeof item.pointsU === 'number' && Number.isFinite(item.pointsU) && item.pointsU >= 0;
    const maxOk = typeof item.maxU === 'number' && Number.isFinite(item.maxU) && item.maxU > 0;
    if (statusOk && scoreOk && maxOk) {
      observedScoreU += item.pointsU as number;
      observedMaxU += item.maxU as number;
      observedIds.push(item.questionId);
    }
  }
  const coverage = expectedMaxU && expectedMaxU > 0 ? observedMaxU / expectedMaxU : null;
  const partial = coverage === null ? true : coverage < 1 - 1e-12;
  return {
    tagCode,
    observedScoreU,
    observedMaxU,
    expectedMaxU,
    rate: observedMaxU > 0 ? (observedScoreU / observedMaxU) * 100 : null,
    lossU: observedMaxU - observedScoreU,
    coverage,
    partial,
    validItemCount: observedIds.length,
    expectedItemCount: expected.length,
    questionIds: expected.map((item) => item.questionId)
  };
}

export interface KnowledgeTagLossInput {
  tagId: string;
  questionIds: string[];
  /** Optional per-question loss (points_u), used to compute deduplicated total loss without cross-tag double counting. */
  lossByQuestionU?: Record<string, number>;
}

/**
 * Summarize cross-tag overlap. Loss can only be summed within distinct question IDs, never summed across tags.
 * When no lossByQuestionU map is supplied, totalLossU is null (unknown) rather than guessed from question counts.
 */
export function knowledgeOverlapSummary(
  perTag: KnowledgeTagLossInput[],
  lossByQuestionU?: Record<string, number>
): {
  distinctQuestionIds: string[];
  distinctQuestionCount: number;
  overlappingQuestionIds: string[];
  overlapQuestionCount: number;
  overlapPairCount: number;
  overlappingPairs: Array<[string, string]>;
  overlapWarning: string;
  totalLossU: number | null;
  sumAcrossTagsIsMeaningful: false;
} {
  const byQuestion = new Map<string, Set<string>>();
  const lossMap: Record<string, number> = { ...(lossByQuestionU || {}) };
  for (const entry of perTag) {
    for (const qid of new Set(entry.questionIds || [])) {
      if (!byQuestion.has(qid)) byQuestion.set(qid, new Set());
      byQuestion.get(qid)!.add(entry.tagId);
    }
    if (entry.lossByQuestionU) {
      for (const [qid, loss] of Object.entries(entry.lossByQuestionU)) {
        if (!(qid in lossMap) && Number.isFinite(loss)) lossMap[qid] = loss;
      }
    }
  }
  const distinctQuestionIds = [...byQuestion.keys()].sort();
  const overlappingQuestionIds = distinctQuestionIds.filter((qid) => byQuestion.get(qid)!.size > 1);
  const overlappingPairs: Array<[string, string]> = [];
  for (const qid of overlappingQuestionIds) {
    const tags = [...byQuestion.get(qid)!].sort();
    for (let i = 0; i < tags.length; i++) {
      for (let j = i + 1; j < tags.length; j++) overlappingPairs.push([tags[i], tags[j]]);
    }
  }
  const hasAllLoss = distinctQuestionIds.length > 0 && distinctQuestionIds.every((qid) => typeof lossMap[qid] === 'number');
  const totalLossU = distinctQuestionIds.length === 0
    ? 0
    : hasAllLoss
      ? distinctQuestionIds.reduce((sum, qid) => sum + lossMap[qid], 0)
      : null;
  return {
    distinctQuestionIds,
    distinctQuestionCount: distinctQuestionIds.length,
    overlappingQuestionIds,
    overlapQuestionCount: overlappingQuestionIds.length,
    overlapPairCount: overlappingPairs.length,
    overlappingPairs,
    overlapWarning: '知识点标签可重叠，不可跨标签累加失分',
    totalLossU,
    sumAcrossTagsIsMeaningful: false
  };
}

export interface TreeTagNode {
  id: string;
  subjectCode: string;
  namespace: string;
  parentId: string | null;
  code: string;
  taxonomyVersion: string;
}

/** Return true if assigning newParentId to nodeId creates a self/ancestor/descendant cycle or re-enters an existing cycle. */
export function wouldCreateCycle(nodes: TreeTagNode[], nodeId: string, newParentId: string | null | undefined): boolean {
  if (!newParentId) return false;
  if (newParentId === nodeId) return true;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const visited = new Set<string>();
  let cursor: string | null = newParentId;
  let steps = 0;
  while (cursor) {
    if (cursor === nodeId) return true;
    if (visited.has(cursor) || steps > nodes.length + 1) return true;
    visited.add(cursor);
    steps++;
    const parent: TreeTagNode | undefined = byId.get(cursor);
    if (!parent) return false;
    cursor = parent.parentId;
  }
  return false;
}

/** Validate tag tree scope consistency, unique codes per subject/namespace/version, parent references, and cycles. */
export function buildKnowledgeTreeValidation(tags: TreeTagNode[]): string[] {
  const errors: string[] = [];
  const byId = new Map<string, TreeTagNode>();
  const codeKeys = new Map<string, string>();
  for (const node of tags) {
    if (!node.id) errors.push('存在空标签 ID');
    if (byId.has(node.id)) errors.push(`标签 ID 重复：${node.id}`);
    byId.set(node.id, node);
    if (!String(node.code || '').trim()) errors.push(`标签 code 不能为空：${node.id}`);
    const key = `${node.subjectCode}\u0000${node.namespace}\u0000${node.taxonomyVersion}\u0000${node.code}`;
    if (codeKeys.has(key)) {
      errors.push(`同同学科/namespace/版本下 code 重复：${node.code}（${node.subjectCode}/${node.namespace}/${node.taxonomyVersion}）`);
    } else codeKeys.set(key, node.id);
  }
  for (const node of tags) {
    if (!node.parentId) continue;
    if (node.parentId === node.id) {
      errors.push(`标签不能引用自身为父节点：${node.id}`);
      continue;
    }
    const parent = byId.get(node.parentId);
    if (!parent) {
      errors.push(`父标签不存在：${node.id} -> ${node.parentId}`);
      continue;
    }
    if (parent.subjectCode !== node.subjectCode) errors.push(`父标签跨学科引用：${node.id}(${node.subjectCode}) -> ${parent.id}(${parent.subjectCode})`);
    if (parent.namespace !== node.namespace) errors.push(`父标签跨 namespace 引用：${node.id}(${node.namespace}) -> ${parent.id}(${parent.namespace})`);
    if (parent.taxonomyVersion !== node.taxonomyVersion) errors.push(`父标签跨版本引用：${node.id}(${node.taxonomyVersion}) -> ${parent.id}(${parent.taxonomyVersion})`);
    if (wouldCreateCycle(tags, node.id, node.parentId)) errors.push(`标签父链存在循环：${node.id} -> ${node.parentId}`);
  }
  return [...new Set(errors)];
}
