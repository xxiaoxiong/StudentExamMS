import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readAndNormalizeWorkbook, parseWorkbookWithAdapter } from '../../src/parser-worker/index';
import {
  parseNonFullScoreList,
  reconstructFromNonFullLists
} from '../../src/parser-worker/domain/reconstruct';
import { runListReconstructionWithSummary } from '../../src/parser-worker/domain/reconstruct-summary';
import type { ReconstructLeafInput, EffectiveStudentInput } from '../../src/parser-worker/domain/reconstruct';

const FIXTURES = path.resolve(process.cwd(), 'tests/fixtures');
const fx = (name: string) => path.join(FIXTURES, name);

function buildSampleInputs(): { leaves: ReconstructLeafInput[]; students: EffectiveStudentInput[] } {
  const hist = readAndNormalizeWorkbook(fx('history-analysis.xlsx'));
  const histParsed = parseWorkbookWithAdapter('exam.history-analysis.v1', hist.normalized, { kind: 'EXAM', subjectCode: 'history' }, undefined, hist.summary.fileSha256);
  const sum = readAndNormalizeWorkbook(fx('summary-24.xlsx'));
  const sumParsed = parseWorkbookWithAdapter('exam.summary.v1', sum.normalized, { kind: 'EXAM' }, undefined, sum.summary.fileSha256);

  const leaves: ReconstructLeafInput[] = (histParsed.historyRawLists || []).map((l) => ({
    externalCode: l.externalCode,
    maxU: l.maxU,
    listText: l.listText,
    sourceRefId: l.sourceRefId,
    rowNumber: l.rowNumber
  }));
  const students: EffectiveStudentInput[] = sumParsed.scores
    .filter((s) => s.subjectCode === 'history' && s.valueStatus === 'VALID' && s.pointsU !== null)
    .map((s) => ({ studentKey: s.participantCandidateId, displayName: s.studentName, officialRawU: s.pointsU }));
  return { leaves, students };
}

const VERIFIED_BASE = {
  semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED' as const,
  confirmedEffectiveSet: true,
  fullListMeaningConfirmed: true
};

describe('T05-02 答错名单严格 token 解析（共享 parseNonFullScoreList）', () => {
  it('支持全角/半角括号与逗号混排、空白分隔，精确到 4 位定点 U', () => {
    const r = parseNonFullScoreList('张三（2），李四(0), 王五(1.25)，赵六（0.0001）');
    expect(r.complete).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.entries).toEqual([
      { name: '张三', points: 2, pointsU: 20000 },
      { name: '李四', points: 0, pointsU: 0 },
      { name: '王五', points: 1.25, pointsU: 12500 },
      { name: '赵六', points: 0.0001, pointsU: 1 }
    ]);
    expect(parseNonFullScoreList('').complete).toBe(true);
    expect(parseNonFullScoreList('   ， ').complete).toBe(true);
  });

  it('垃圾尾巴、未闭合括号、非数字分、>4 位小数全部 complete:false 拒绝部分信任', () => {
    const badSamples = [
      '张三(2)abc',
      '张三(2)，李四(0)乱码残留',
      '张三（2），李四（0）abc',
      '张三(2',
      '张三)',
      '张三()',
      '张三(abc)',
      '张三(2.12345)',
      '张三(2)李四(1)'
    ];
    for (const s of badSamples) {
      const r = parseNonFullScoreList(s);
      expect(r.complete, `should reject: ${s}`).toBe(false);
      expect(r.error).toBeTruthy();
    }
    expect(parseNonFullScoreList('张三(2)abc').unparsedFragment).toContain('abc');
  });
});

describe('T05-02 共享 reconstructFromNonFullLists 基线与反例安全性', () => {
  it('样本基线：S=36、Q=24，producedPairs（包装修正计数）=864，36/36 MATCH，canCommitVerified=true，显式 token=500', () => {
    const { leaves, students } = buildSampleInputs();
    expect(leaves).toHaveLength(24);
    expect(students).toHaveLength(36);
    const r = runListReconstructionWithSummary({ leaves, effectiveStudents: students, ...VERIFIED_BASE });
    expect(r.producedPairs).toBe(864);
    expect(r.expectedLeafStudentPairs).toBe(864);
    expect(r.scores).toHaveLength(864);
    expect(r.reconciles).toHaveLength(36);
    expect(r.reconciles.every((x) => x.state === 'MATCH' && x.leafSumU === x.officialRawU)).toBe(true);
    expect(r.canCommitVerified).toBe(true);
    expect(r.explicitNonFullTokens).toBe(500);
    // 与共享原函数逐决策一致（包装不改动分数/对账结论）。
    const raw = reconstructFromNonFullLists({ leaves, effectiveStudents: students, ...VERIFIED_BASE });
    expect(r.scores).toEqual(raw.scores);
    expect(r.reconciles).toEqual(raw.reconciles);
  });

  it('反例：某题未满分名单漏删一名实考学生 -> 被误推满分后该生总分 MISMATCH，官方分不被改写', () => {
    const { leaves, students } = buildSampleInputs();
    const snapshotStudents = JSON.parse(JSON.stringify(students)) as EffectiveStudentInput[];
    const targetLeaf = leaves[0];
    const parsed = parseNonFullScoreList(targetLeaf.listText);
    expect(parsed.complete).toBe(true);
    expect(parsed.entries.length).toBeGreaterThan(0);
    const victimEntry = parsed.entries[0]; // 该生原题分为 0（在名单中），删名后会被当满分 3 分

    // 用严格完整格式构造删去该生 token 后的名单字符串。
    const remaining = parsed.entries.filter((_, idx) => idx !== 0);
    targetLeaf.listText = remaining.map((e) => `${e.name}(${e.points})`).join(',');

    const r = reconstructFromNonFullLists({ leaves, effectiveStudents: students, ...VERIFIED_BASE });
    const victim = students.find((s) => s.displayName === victimEntry.name)!;
    const victimRec = r.reconciles.find((rec) => rec.studentKey === victim.studentKey)!;
    expect(victimRec.state).toBe('MISMATCH');
    expect(victimRec.officialRawU).toBe(victim.officialRawU); // 官方分原值保留
    expect(victimRec.deltaU).toBe(targetLeaf.maxU! - victimEntry.pointsU); // 被多推的分差精确可见

    const otherRecs = r.reconciles.filter((rec) => rec.studentKey !== victim.studentKey);
    expect(otherRecs.every((rec) => rec.state === 'MATCH')).toBe(true);
    expect(r.issues.some((i) => i.code === 'QUESTION_SUM_MISMATCH')).toBe(true);
    // 输入 S 对象不被篡改，summary 官方分事实不被写回。
    expect(students).toEqual(snapshotStudents);
  });

  it('反例：名单含 S 外未匹配姓名 -> BLOCKER、canCommitVerified=false，该题缺席者绝不补满分', () => {
    const { leaves, students } = buildSampleInputs();
    const corruptedCode = leaves[2].externalCode;
    leaves[2].listText = `${leaves[2].listText}${leaves[2].listText ? ',' : ''}外来未匹配生甲(0)`;

    const r = reconstructFromNonFullLists({ leaves, effectiveStudents: students, ...VERIFIED_BASE });
    expect(r.canCommitVerified).toBe(false);
    expect(r.issues.some((i) => i.severity === 'BLOCKER' && i.code === 'LIST_STUDENT_UNMATCHED')).toBe(true);
    // 被污染题未列在名单中的学生不生成推满分记录（仅保留已列出的可靠显式分项，绝不推缺席满分）。
    expect(r.scores.filter((s) => s.externalCode === corruptedCode && s.ruleDerived)).toHaveLength(0);
    const corruptedScores = r.scores.filter((s) => s.externalCode === corruptedCode);
    expect(corruptedScores.length).toBeLessThan(students.length);
    expect(corruptedScores.every((s) => s.origin === 'IMPORTED' && s.ruleDerived === false)).toBe(true);
    expect(r.reconciles.some((rec) => rec.state === 'INCOMPLETE')).toBe(true);
  });

  it('反例：名单内重复学生、S 内同名、乱码未完整解析 -> BLOCKER 且对应题不推满分', () => {
    // 1) 同一题名单重复同一学生。
    const c1 = buildSampleInputs();
    const dupName = parseNonFullScoreList(c1.leaves[1].listText).entries[0].name;
    c1.leaves[1].listText = `${c1.leaves[1].listText},${dupName}(1)`;
    const r1 = reconstructFromNonFullLists({ leaves: c1.leaves, effectiveStudents: c1.students, ...VERIFIED_BASE });
    expect(r1.canCommitVerified).toBe(false);
    expect(r1.issues.some((i) => i.code === 'LIST_DUPLICATE_STUDENT' && i.severity === 'BLOCKER')).toBe(true);
    expect(r1.scores.filter((s) => s.externalCode === c1.leaves[1].externalCode && s.ruleDerived)).toHaveLength(0);

    // 2) S 内部同名冲突。
    const c2 = buildSampleInputs();
    c2.students[1] = { ...c2.students[1], displayName: c2.students[0].displayName };
    const r2 = reconstructFromNonFullLists({ leaves: c2.leaves, effectiveStudents: c2.students, ...VERIFIED_BASE });
    expect(r2.canCommitVerified).toBe(false);
    expect(r2.issues.some((i) => i.code === 'DUPLICATE_NAME_IN_EFFECTIVE_SET' && i.severity === 'BLOCKER')).toBe(true);
    expect(r2.scores.filter((s) => s.ruleDerived)).toHaveLength(0);

    // 3) 全/半角混排带垃圾尾巴 -> 名单不完整，绝不把缺席者补满分。
    const c3 = buildSampleInputs();
    c3.leaves[0].listText = '外来甲（0），学生甲(0)abc乱码';
    const r3 = reconstructFromNonFullLists({ leaves: c3.leaves, effectiveStudents: c3.students, ...VERIFIED_BASE });
    expect(r3.canCommitVerified).toBe(false);
    expect(r3.issues.some((i) => i.code === 'LIST_PARSE_INCOMPLETE' && i.severity === 'BLOCKER')).toBe(true);
    expect(r3.scores.filter((s) => s.externalCode === c3.leaves[0].externalCode)).toHaveLength(0);
    expect(r3.scores.filter((s) => s.ruleDerived && s.externalCode === c3.leaves[0].externalCode)).toHaveLength(0);

    // 4) 名单分数超出满分范围 -> BLOCKER，不补满分。
    const c4 = buildSampleInputs();
    const overName = studentsFirstName(c4.students);
    c4.leaves[0].listText = `${overName}(99)`; // 选择题满分 3 分
    const r4 = reconstructFromNonFullLists({ leaves: c4.leaves, effectiveStudents: c4.students, ...VERIFIED_BASE });
    expect(r4.canCommitVerified).toBe(false);
    expect(r4.issues.some((i) => i.code === 'LIST_SCORE_OUT_OF_RANGE' && i.severity === 'BLOCKER')).toBe(true);
    expect(r4.scores.filter((s) => s.externalCode === c4.leaves[0].externalCode && s.ruleDerived)).toHaveLength(0);
  });

  it('ZERO_ONLY 语义与未确认 S 均不推满分', () => {
    const zeroBase = buildSampleInputs();
    const rz = reconstructFromNonFullLists({
      leaves: zeroBase.leaves,
      effectiveStudents: zeroBase.students,
      semantics: 'ZERO_ONLY',
      confirmedEffectiveSet: true,
      fullListMeaningConfirmed: true
    });
    expect(rz.scores.filter((s) => s.ruleDerived)).toHaveLength(0);
    expect(rz.scores.every((s) => s.origin === 'IMPORTED')).toBe(true);
    expect(rz.reconciles.every((r) => r.state === 'INCOMPLETE' && r.missingLeafCount > 0)).toBe(true);
    expect(rz.issues.some((i) => i.code === 'LIST_SEMANTICS_UNCONFIRMED')).toBe(true);
    expect(rz.reconciles.every((r) => r.officialRawU !== null)).toBe(true);

    const unknownSem = buildSampleInputs();
    const ru = reconstructFromNonFullLists({
      leaves: unknownSem.leaves,
      effectiveStudents: unknownSem.students,
      semantics: 'UNKNOWN',
      confirmedEffectiveSet: true
    });
    expect(ru.canCommitVerified).toBe(false);
    expect(ru.scores.filter((s) => s.ruleDerived)).toHaveLength(0);

    const unconfirmedS = buildSampleInputs();
    const rs = reconstructFromNonFullLists({
      leaves: unconfirmedS.leaves,
      effectiveStudents: unconfirmedS.students,
      semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
      confirmedEffectiveSet: false
    });
    expect(rs.canCommitVerified).toBe(false);
    expect(rs.issues.some((i) => i.code === 'EFFECTIVE_SET_UNCONFIRMED' && i.severity === 'BLOCKER')).toBe(true);
    expect(rs.scores.filter((s) => s.ruleDerived)).toHaveLength(0);
    const wrappedS = runListReconstructionWithSummary({
      leaves: unconfirmedS.leaves,
      effectiveStudents: unconfirmedS.students,
      semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
      confirmedEffectiveSet: false
    });
    expect(wrappedS.producedPairs).toBe(rs.scores.length);

    // 即便语义选 ALL_SUB_FULL，未显式确认“未满分全集”含义（fullListMeaningConfirmed=false）也不推满分。
    const unconfirmedMeaning = buildSampleInputs();
    const rm = reconstructFromNonFullLists({
      leaves: unconfirmedMeaning.leaves,
      effectiveStudents: unconfirmedMeaning.students,
      semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
      confirmedEffectiveSet: true,
      fullListMeaningConfirmed: false
    });
    expect(rm.scores.filter((s) => s.ruleDerived)).toHaveLength(0);
  });
});

function studentsFirstName(students: EffectiveStudentInput[]): string {
  return students[0].displayName;
}
