import { AppError, toPointsU } from '../../shared/contracts/common';
import type { Issue, ValueStatus } from '../../shared/contracts/common-domain-bridge';

export interface ParsedListEntry { name: string; points: number; pointsU: number }

export interface ListParseResult {
  entries: ParsedListEntry[];
  complete: boolean;
  error?: string;
  unparsedFragment?: string;
}

/**
 * Strict parser for strings like "姓名(0),姓名(2)" supporting half/full width commas and parentheses.
 * Consumes every non-separator character; any residue marks the list incomplete (never partially trusted).
 */
export function parseNonFullScoreList(raw: string | null | undefined): ListParseResult {
  const text = (raw ?? '').trim();
  if (!text) return { entries: [], complete: true };
  const entries: ParsedListEntry[] = [];
  let i = 0;
  const isSep = (ch: string) => ch === ',' || ch === '，';
  while (i < text.length) {
    while (i < text.length && (isSep(text[i]) || /\s/.test(text[i]))) i++;
    if (i >= text.length) break;
    const nameStart = i;
    while (i < text.length && !'(),（）'.includes(text[i])) i++;
    const name = text.slice(nameStart, i).trim();
    while (i < text.length && /\s/.test(text[i])) i++;
    if (!name || i >= text.length || (text[i] !== '(' && text[i] !== '（')) {
      return { entries, complete: false, error: '名单项缺少姓名或左括号', unparsedFragment: text.slice(nameStart, nameStart + 30) };
    }
    i++;
    const numStart = i;
    while (i < text.length && text[i] !== ')' && text[i] !== '）') i++;
    if (i >= text.length) return { entries, complete: false, error: '名单项缺少右括号', unparsedFragment: text.slice(nameStart, nameStart + 30) };
    const scoreText = text.slice(numStart, i).trim();
    i++;
    try {
      const pointsU = toPointsU(scoreText);
      entries.push({ name, points: pointsU / 10000, pointsU });
    } catch {
      return { entries, complete: false, error: '名单分数不是合法定点十进制数（最多4位小数）', unparsedFragment: scoreText.slice(0, 20) };
    }
    // After closing parenthesis only whitespace, separators, or the end may follow.
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (j < text.length && !isSep(text[j])) {
      return { entries, complete: false, error: '名单项后存在未识别内容，拒绝按部分解析补分', unparsedFragment: text.slice(j, j + 30) };
    }
    while (i < text.length && (isSep(text[i]) || /\s/.test(text[i]))) i++;
  }
  return { entries, complete: true };
}

export interface ReconstructLeafInput {
  externalCode: string;
  maxU: number | null;
  listText: string;
  sourceRefId: string;
  rowNumber?: number;
}

export interface EffectiveStudentInput {
  studentKey: string; // internal student UUID in service use
  displayName: string;
  officialRawU?: number | null;
}

export interface ReconstructInput {
  leaves: ReconstructLeafInput[];
  effectiveStudents: EffectiveStudentInput[];
  semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED' | 'ZERO_ONLY' | 'UNKNOWN';
  confirmedEffectiveSet: boolean;
  fullListMeaningConfirmed?: boolean;
}

export interface ReconstructedScore {
  studentKey: string;
  externalCode: string;
  pointsU: number | null;
  status: ValueStatus;
  origin: 'IMPORTED' | 'RECONSTRUCTED';
  quality: 'VERIFIED' | 'UNVERIFIED' | 'CONFLICT';
  ruleDerived: boolean;
  sourceRefId: string;
}

export interface ReconstructReconcile {
  studentKey: string;
  leafSumU: number | null;
  officialRawU: number | null;
  deltaU: number | null;
  state: 'MATCH' | 'MISMATCH' | 'INCOMPLETE' | 'UNCOMPARABLE';
  missingLeafCount: number;
}

export interface ReconstructResult {
  canCommitVerified: boolean;
  scores: ReconstructedScore[];
  reconciles: ReconstructReconcile[];
  issues: Issue[];
  expectedLeafStudentPairs: number;
  producedPairs: number;
}

/**
 * SDD 7.2: infer full marks for unlisted members ONLY of a confirmed effective examinee set S,
 * never from current roster or school cohort; never fill unknown/absent unmatched identities.
 */
export function reconstructFromNonFullLists(input: ReconstructInput): ReconstructResult {
  const issues: Issue[] = [];
  const leafMaxTotal = input.leaves.reduce((a, l) => a + (l.maxU || 0), 0);
  if (input.leaves.length === 0 || leafMaxTotal <= 0) {
    issues.push({ severity: 'BLOCKER', code: 'LEAF_STRUCTURE_INVALID', message: '计分叶题缺失或满分合计无效' });
  }
  if (!input.confirmedEffectiveSet) {
    issues.push({ severity: 'BLOCKER', code: 'EFFECTIVE_SET_UNCONFIRMED', message: '实考学生集合 S 未经确认，禁止按缺席推满分' });
  }
  if (input.semantics !== 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED') {
    issues.push({ severity: input.semantics === 'ZERO_ONLY' ? 'WARNING' : 'BLOCKER', code: 'LIST_SEMANTICS_UNCONFIRMED', message: input.semantics === 'ZERO_ONLY' ? '名单语义为零分名单，不为未列学生补满分' : '名单语义未确认是未满分还是零分名单，禁止推定满分' });
  }

  const byNormName = new Map<string, EffectiveStudentInput[]>();
  for (const st of input.effectiveStudents) {
    const key = st.displayName.replace(/\s+/g, '');
    const arr = byNormName.get(key) || [];
    arr.push(st);
    byNormName.set(key, arr);
  }
  // Detect duplicate display names inside S.
  for (const [, arr] of byNormName) {
    if (arr.length > 1) issues.push({ severity: 'BLOCKER', code: 'DUPLICATE_NAME_IN_EFFECTIVE_SET', message: `实考集合内存在同名成员，无法唯一定位（${arr.length}人）` });
  }

  const scoreMap = new Map<string, ReconstructedScore>();
  const canInfer = input.confirmedEffectiveSet && input.semantics === 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED' && issues.every((i) => i.severity !== 'BLOCKER');

  for (const leaf of input.leaves) {
    const parsed = parseNonFullScoreList(leaf.listText);
    if (!parsed.complete) {
      issues.push({ severity: 'BLOCKER', code: 'LIST_PARSE_INCOMPLETE', message: `题号 ${leaf.externalCode} 名单未完整解析：${parsed.error}`, sourceRef: leaf.sourceRefId, allowedActions: ['FIX_SOURCE', 'SKIP_QUESTION'] });
      continue;
    }
    if (leaf.maxU === null || leaf.maxU <= 0) {
      issues.push({ severity: 'BLOCKER', code: 'QUESTION_MAX_UNKNOWN', message: `题号 ${leaf.externalCode} 满分未知`, sourceRef: leaf.sourceRefId });
      continue;
    }
    const seen = new Set<string>();
    let leafFatal = false;
    for (const entry of parsed.entries) {
      const norm = entry.name.replace(/\s+/g, '');
      const matches = byNormName.get(norm) || [];
      if (matches.length !== 1) {
        issues.push({ severity: 'BLOCKER', code: 'LIST_STUDENT_UNMATCHED', message: `题号 ${leaf.externalCode} 名单存在${matches.length > 1 ? '重复' : '未匹配'}姓名，禁止盲补满分`, sourceRef: leaf.sourceRefId, candidateId: leaf.externalCode });
        leafFatal = true;
        continue;
      }
      const st = matches[0];
      if (seen.has(st.studentKey)) {
        issues.push({ severity: 'BLOCKER', code: 'LIST_DUPLICATE_STUDENT', message: `题号 ${leaf.externalCode} 名单重复出现同一学生`, sourceRef: leaf.sourceRefId, candidateId: leaf.externalCode });
        leafFatal = true;
        continue;
      }
      seen.add(st.studentKey);
      if (entry.pointsU < 0 || entry.pointsU > leaf.maxU) {
        issues.push({ severity: 'BLOCKER', code: 'LIST_SCORE_OUT_OF_RANGE', message: `题号 ${leaf.externalCode} 名单分数超出 0..满分 范围`, sourceRef: leaf.sourceRefId, candidateId: leaf.externalCode });
        leafFatal = true;
        continue;
      }
      const key = `${st.studentKey}|${leaf.externalCode}`;
      scoreMap.set(key, {
        studentKey: st.studentKey,
        externalCode: leaf.externalCode,
        pointsU: entry.pointsU,
        status: 'VALID',
        origin: 'IMPORTED',
        quality: input.semantics === 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED' || input.semantics === 'ZERO_ONLY' ? 'VERIFIED' : 'UNVERIFIED',
        ruleDerived: false,
        sourceRefId: leaf.sourceRefId
      });
    }
    if (!leafFatal && canInfer && input.fullListMeaningConfirmed !== false) {
      for (const st of input.effectiveStudents) {
        const key = `${st.studentKey}|${leaf.externalCode}`;
        if (!scoreMap.has(key)) {
          scoreMap.set(key, {
            studentKey: st.studentKey,
            externalCode: leaf.externalCode,
            pointsU: leaf.maxU,
            status: 'VALID',
            origin: 'RECONSTRUCTED',
            quality: 'VERIFIED',
            ruleDerived: true,
            sourceRefId: leaf.sourceRefId
          });
        }
      }
    }
  }

  const reconciles: ReconstructReconcile[] = [];
  for (const st of input.effectiveStudents) {
    let sum = 0;
    let missing = 0;
    for (const leaf of input.leaves) {
      const sc = scoreMap.get(`${st.studentKey}|${leaf.externalCode}`);
      if (!sc || sc.status !== 'VALID' || sc.pointsU === null || sc.quality !== 'VERIFIED') missing++;
      else sum += sc.pointsU;
    }
    const official = st.officialRawU ?? null;
    let state: ReconstructReconcile['state'];
    if (missing > 0) state = 'INCOMPLETE';
    else if (official === null) state = 'UNCOMPARABLE';
    else state = sum === official ? 'MATCH' : 'MISMATCH';
    const deltaU = state === 'MATCH' || state === 'MISMATCH' ? sum - official! : null;
    reconciles.push({ studentKey: st.studentKey, leafSumU: sum, officialRawU: official, deltaU, state, missingLeafCount: missing });
    if (state === 'MISMATCH') {
      issues.push({ severity: 'WARNING', code: 'QUESTION_SUM_MISMATCH', message: `学生逐题合计与官方原始历史分相差 ${(deltaU! / 10000).toFixed(2)} 分，保留原分不改写` });
    } else if (state === 'INCOMPLETE') {
      issues.push({ severity: 'WARNING', code: 'QUESTION_COVERAGE_INCOMPLETE', message: `学生有 ${missing} 个小题无已核实逐题分，标记为 INCOMPLETE` });
    }
  }

  return {
    canCommitVerified: issues.every((i) => i.severity !== 'BLOCKER'),
    scores: [...scoreMap.values()],
    reconciles,
    issues,
    expectedLeafStudentPairs: input.effectiveStudents.length * input.leaves.length,
    producedPairs: scoreMap.size
  };
}

export function assertReconstructable(r: ReconstructResult): void {
  if (!r.canCommitVerified) throw new AppError('CONFLICT', '逐题还原存在阻断问题，未确认的补满分记录不会写入');
}
