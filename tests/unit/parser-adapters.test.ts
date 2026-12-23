import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { toPointsU } from '../../src/shared/contracts/common';
import { DEFAULT_SUBJECT_MAX_U, TOTAL_COLUMN_METRICS } from '../../src/shared/contracts/domain';
import type { ConfirmedMapping, ImportTarget, ParseResult, WorkbookSummary } from '../../src/shared/contracts/import';
import { handleParserRequest } from '../../src/parser-worker/api';
import {
  getAdapterRegistry,
  parseTextMatrixToCandidates,
  suggestGenericBindings
} from '../../src/parser-worker/index';
import type { ParserWorkbookSummary } from '../../src/parser-worker/types';
import { parseNonFullScoreList, reconstructFromNonFullLists, runListReconstructionWithSummary } from '../../src/parser-worker/domain/reconstruct-summary';

const FIXTURES = path.resolve(process.cwd(), 'tests/fixtures');
const fx = (name: string) => path.join(FIXTURES, name);

interface GoldenLeaf {
  rowNumber: number;
  externalCode: string;
  displayNumber: string;
  maxU: number;
  maxScore: number;
  kind: 'OBJECTIVE' | 'SUBJECTIVE';
  sourceListCount: number;
  listed: Array<{ syntheticName: string; score: number }>;
  answer?: string;
}

interface GoldenFile {
  expectedFacts: Record<string, number | boolean>;
  summaryHeaders: string[];
  roster: Array<{ seq: number; syntheticName: string; gender: string }>;
  summary: Array<Record<string, string | number>>;
  historyLeaves: GoldenLeaf[];
  perStudentQuestions: Array<{
    syntheticName: string;
    officialRawU: number;
    leafSumU: number;
    match: boolean;
    items: Array<{ externalCode: string; pointsU: number; origin: string }>;
  }>;
}

const golden: GoldenFile = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'tests/golden/sample-golden.json'), 'utf8'));

const SUBJECT_COLUMN_MAP: Record<string, string> = {
  语文: 'chinese', 数学: 'math', 英语: 'english', 政治: 'politics', 物理: 'physics',
  化学: 'chemistry', 历史: 'history', 地理: 'geography', 生物: 'biology', 日语: 'japanese'
};

const EXAM_TARGET: ImportTarget = { kind: 'EXAM' };
const ROSTER_TARGET: ImportTarget = { kind: 'ROSTER' };

async function parseFile(fileName: string, target: ImportTarget = EXAM_TARGET, mapping?: ConfirmedMapping): Promise<{ summary: ParserWorkbookSummary; parseResult: ParseResult }> {
  const res = await handleParserRequest('parseWorkbook', {
    filePath: fx(fileName),
    target,
    ...(mapping ? { mapping } : {})
  }) as { summary: ParserWorkbookSummary; parseResult: ParseResult };
  return res;
}

function makeManualMapping(overrides: Partial<ConfirmedMapping>): ConfirmedMapping {
  return {
    schemaVersion: 1,
    adapterId: 'mapped.generic.v1',
    adapterVersion: '1.0.0',
    fileKind: 'XLSX',
    sheetSelectors: [],
    headerRows: [0],
    bindings: [],
    options: {},
    ...overrides
  };
}

describe('T03 adapter registry、probe 与 inspectWorkbook 契约', () => {
  it('注册 5 个适配器且版本统一为 1.0.0', () => {
    const reg = getAdapterRegistry();
    expect(reg.map((a) => a.id).sort()).toEqual([
      'exam.history-analysis.v1',
      'exam.ranked-summary.v1',
      'exam.summary.v1',
      'mapped.generic.v1',
      'roster.v1'
    ]);
    for (const a of reg) expect(a.version).toBe('1.0.0');
  });

  it.each([
    ['roster-42.xlsx', 'roster.v1'],
    ['summary-24.xlsx', 'exam.summary.v1'],
    ['ranked-summary-99.xlsx', 'exam.ranked-summary.v1'],
    ['history-analysis.xlsx', 'exam.history-analysis.v1']
  ])('%s 唯一高置信命中 %s，summary 不含整表 cells 映射', async (file, expectedId) => {
    const summary = await handleParserRequest('inspectWorkbook', { filePath: fx(file) }) as WorkbookSummary & {
      probes?: Array<{ adapterId: string; matched: boolean; confidence: number }>;
      sampleRows?: Array<{ rowNumber: number; values: Record<string, string | number | null> }>;
    };
    expect(Array.isArray(summary.sheets)).toBe(true);
    expect(Array.isArray(summary.regions)).toBe(true);
    expect(summary.probedAdapterId).toBe(expectedId);
    expect(summary.probedConfidence).toBeGreaterThanOrEqual(0.65);
    expect('normalized' in summary).toBe(false);
    expect(JSON.stringify(summary)).not.toContain('"cells"');
    expect(summary.sheets[0].headerPreview.length).toBeGreaterThan(0);
    expect(summary.sheets[0].headerPreview.length).toBeLessThanOrEqual(30);
    for (const row of summary.sheets[0].headerPreview) {
      expect(Array.isArray(row)).toBe(true);
      for (const cell of row) expect(typeof cell).toBe('string');
    }
    const matchedSpecific = (summary.probes || []).filter((p) => p.matched && p.adapterId !== 'mapped.generic.v1').map((p) => p.adapterId);
    expect(matchedSpecific).toEqual([expectedId]);

    // readWorkbook 兼容旧指令，返回与 inspectWorkbook 等价结构。
    const legacy = await handleParserRequest('readWorkbook', { filePath: fx(file) }) as WorkbookSummary;
    expect(legacy.probedAdapterId).toBe(expectedId);
    expect(legacy.sheets[0].physicalCellCount).toBe(summary.sheets[0].physicalCellCount);

    // 仅有 sheets[].headerPreview（无 regions/regionPreviews/normalized）时 probe 仍唯一命中。
    const previewOnly: WorkbookSummary = {
      fileName: summary.fileName,
      format: summary.format,
      sheets: summary.sheets.map((s) => ({ ...s }))
    };
    const previewMatched = getAdapterRegistry().filter((a) => a.id !== 'mapped.generic.v1').map((a) => a.probe(previewOnly)).filter((p) => p.matched);
    expect(previewMatched.map((p) => p.adapterId)).toEqual([expectedId]);
  });
});

describe('T03-03 roster.v1 花名册适配', () => {
  it('恰好解析 42 人，姓名/性别/顺序号与 golden 一致，序号不作学号，无标题尾注', async () => {
    const { summary, parseResult } = await parseFile('roster-42.xlsx', ROSTER_TARGET);
    expect(parseResult.adapterId).toBe('roster.v1');
    expect(summary.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(parseResult.roster).toHaveLength(42);
    expect(parseResult.participants).toHaveLength(0);
    expect(parseResult.scores).toHaveLength(0);
    expect(parseResult.regions[0]).toMatchObject({
      sheetName: 'Sheet1',
      purpose: 'ROSTER',
      headerRows: [1],
      bodyStart: 2,
      bodyEnd: 43,
      title: '高二（14）班花名册'
    });

    expect(parseResult.roster.map((r) => r.sequenceNo)).toEqual(golden.roster.map((r) => String(r.seq)));
    expect(parseResult.roster.map((r) => r.name)).toEqual(golden.roster.map((r) => r.syntheticName));
    expect(parseResult.roster.map((r) => r.gender)).toEqual(golden.roster.map((r) => r.gender));

    const sourceIds = new Set(parseResult.sourceRefs.map((s) => s.id));
    for (let i = 0; i < parseResult.roster.length; i++) {
      const r = parseResult.roster[i];
      expect(r.name).not.toMatch(/花名册|说明/);
      expect('studentNo' in r).toBe(false);
      expect(r.identifiers?.some((id) => id.kind === 'STUDENT_NO')).toBe(false);
      expect(r.identifiers?.some((id) => id.value === r.sequenceNo)).toBe(false);
      expect(r.sourceLocator.sheetName).toBe('Sheet1');
      expect(r.sourceLocator.columnLabel).toBe('B');
      expect(r.sourceLocator.rowNumber).toBe(i + 3);
      expect(r.sourceLocator.cellRange).toBe(`B${i + 3}`);
      expect(sourceIds.has(r.sourceLocator.id)).toBe(true);
    }
  });
});

describe('T03-04 exam.summary.v1 普通总成绩表适配', () => {
  it('恰好 38 人、24 列映射、5 总分与 10 科目逐字段对账 golden，缺考/空值/未选考/真 0 区分', async () => {
    const { parseResult } = await parseFile('summary-24.xlsx');
    expect(parseResult.adapterId).toBe('exam.summary.v1');
    expect(parseResult.regions[0]).toMatchObject({ headerRows: [1], bodyStart: 2, bodyEnd: 39, purpose: 'SCORES' });
    expect(parseResult.headerPaths).toHaveLength(24);
    expect(parseResult.headerPaths?.map((p) => p[p.length - 1])).toEqual(golden.summaryHeaders);
    expect(parseResult.participants).toHaveLength(38);

    const totalHeaders = golden.summaryHeaders.slice(9, 14);
    for (const th of totalHeaders) expect(Object.prototype.hasOwnProperty.call(TOTAL_COLUMN_METRICS, th)).toBe(true);
    const subjectHeaders = golden.summaryHeaders.slice(14);

    const studentNos = new Set(parseResult.participants.map((p) => p.studentNo));
    expect(studentNos.size).toBe(golden.expectedFacts.uniqueSchoolNoCount);
    expect(studentNos.size).toBe(24);
    expect(golden.expectedFacts.summaryStudentNoUnique).toBe(false);

    let comparedCells = 0;
    const sourceIds = new Set(parseResult.sourceRefs.map((s) => s.id));
    for (let i = 0; i < parseResult.participants.length; i++) {
      const p = parseResult.participants[i];
      const g = golden.summary[i];
      expect(p.name).toBe(g.syntheticName);
      expect(p.candidateNo).toBe(String(g['考生号']));
      expect(p.admissionNo).toBe(String(g['准考证号']));
      expect(p.studentNo).toBe(String(g['学号']));
      expect(p.candidateNo).not.toBe(p.studentNo);
      expect(p.classLabel).toBe(g['行政班']);
      expect(p.selectionGroup).toBe('历地政');
      expect(p.identifiersUnverified).toBe(true);

      const pScores = parseResult.scores.filter((s) => s.participantCandidateId === p.candidateId);
      expect(pScores).toHaveLength(15);
      expect(pScores.every((s) => s.studentName === p.name)).toBe(true);

      for (const header of [...totalHeaders, ...subjectHeaders]) {
        const colIdx = golden.summaryHeaders.indexOf(header);
        const s = pScores.find((c) => c.sourceLocator.columnLabel === XLSX.utils.encode_col(colIdx));
        expect(s, `missing column ${header} for row ${i}`).toBeTruthy();
        const sc = s!;
        const rawExpected = g[header];

        // Column identity and non-cross-mapping assertions.
        expect(sc.sourceLocator.rowNumber).toBe(i + 3);
        expect(sc.sourceLocator.cellRange).toBe(`${XLSX.utils.encode_col(colIdx)}${i + 3}`);
        expect(sourceIds.has(sc.sourceLocator.id)).toBe(true);

        if (totalHeaders.includes(header)) {
          const meta = TOTAL_COLUMN_METRICS[header];
          expect(sc.metricCode).toBe(meta.metricCode);
          expect(sc.kind).toBe('TOTAL');
          expect(sc.scoreBasis).toBe(meta.basis);
          expect(sc.needsBasisConfirmation).not.toBe(true);
        } else {
          const subjectCode = SUBJECT_COLUMN_MAP[header];
          expect(sc.subjectCode).toBe(subjectCode);
          expect(sc.metricCode).toBe(`subject:${subjectCode}:raw`);
          expect(sc.kind).toBe('SUBJECT');
          expect(sc.scoreBasis).toBe('OTHER');
          expect(sc.needsBasisConfirmation).toBe(true);
          expect(sc.maxU).toBe(DEFAULT_SUBJECT_MAX_U[subjectCode]);
        }

        if (typeof rawExpected === 'number') {
          expect(sc.valueStatus).toBe('VALID');
          expect(sc.pointsU).toBe(toPointsU(rawExpected));
          expect(sc.pointsU).not.toBeNull();
        } else if (rawExpected === '缺考') {
          expect(sc.valueStatus).toBe('ABSENT');
          expect(sc.pointsU).toBeNull();
        } else {
          expect(rawExpected === '' || rawExpected === undefined || rawExpected === null).toBe(true);
          // 历地政不含物化生日语 -> 空单元格判 NOT_SELECTED，而非 0 或缺考。
          expect(['physics', 'chemistry', 'biology', 'japanese'].includes(sc.subjectCode || '')).toBe(true);
          expect(sc.valueStatus).toBe('NOT_SELECTED');
          expect(sc.pointsU).toBeNull();
        }
        comparedCells++;
      }

      // 选考科目（语数英政史地）中无未选考误判；有 3 个语文缺考、其中 1 人总分仍有值。
      const selectedSubjects = pScores.filter((s) => s.kind === 'SUBJECT' && s.valueStatus !== 'NOT_SELECTED').map((s) => s.subjectCode).sort();
      expect(selectedSubjects).toEqual(['chinese', 'english', 'geography', 'history', 'math', 'politics']);
      const expectedParticipantState = totalHeaders.every((th) => g[th] === '缺考') ? 'ABSENT' : 'PARTICIPATING';
      expect(p.participantState).toBe(expectedParticipantState);
    }
    expect(comparedCells).toBe(38 * 15);

    // 单科计分口径提示（精确文案）与“总分有值但单科缺考”保留来源事实警告。
    const basisWarnings = parseResult.issues.filter((iss) => iss.code === 'SCORE_BASIS_UNCONFIRMED');
    expect(basisWarnings.length).toBe(10);
    expect(basisWarnings[0].severity).toBe('WARNING');
    expect(basisWarnings[0].message).toContain('单科列计分口径（原始/赋分）待确认');
    const totalAbsentWarnings = parseResult.issues.filter((iss) => iss.code === 'TOTAL_WITH_ABSENT_SUBJECT');
    expect(totalAbsentWarnings.length).toBeGreaterThanOrEqual(1);
    for (const w of totalAbsentWarnings) expect(w.severity).toBe('WARNING');

    // 找到语文缺考但总分有值的考生，验证总分未被改写。
    const exceptional = golden.summary.find((g) => g['语文'] === '缺考' && typeof g['总分'] === 'number');
    expect(exceptional).toBeTruthy();
    const exPart = parseResult.participants.find((p) => p.name === exceptional!.syntheticName)!;
    expect(exPart.participantState).toBe('PARTICIPATING');
    const exChinese = parseResult.scores.find((s) => s.participantCandidateId === exPart.candidateId && s.subjectCode === 'chinese')!;
    const exTotal = parseResult.scores.find((s) => s.participantCandidateId === exPart.candidateId && s.metricCode === TOTAL_COLUMN_METRICS['总分'].metricCode)!;
    expect(exChinese.valueStatus).toBe('ABSENT');
    expect(exChinese.pointsU).toBeNull();
    expect(exTotal.valueStatus).toBe('VALID');
    expect(exTotal.pointsU).toBe(toPointsU(exceptional!['总分'] as number));
  });

  it('用户显式 mapping.options（scoreBasisDefault/maxScores）对 summary 生效', async () => {
    const mapping = makeManualMapping({
      adapterId: 'exam.summary.v1',
      sheetSelectors: [{ sheetName: '总成绩数据(历史类)' }],
      headerRows: [1],
      options: { scoreBasisDefault: 'RAW', maxScores: { chinese: 120 } }
    });
    const { parseResult } = await parseFile('summary-24.xlsx', EXAM_TARGET, mapping);
    expect(parseResult.participants).toHaveLength(38);
    const chinese = parseResult.scores.find((s) => s.subjectCode === 'chinese' && s.valueStatus === 'VALID')!;
    expect(chinese.scoreBasis).toBe('RAW');
    expect(chinese.needsBasisConfirmation).not.toBe(true);
    expect(chinese.maxU).toBe(120 * 10000);
    expect(chinese.pointsU).not.toBeNull();
    const rawTotal = parseResult.scores.find((s) => s.metricLabel === '新高考原始总分')!;
    expect(rawTotal.scoreBasis).toBe('RAW');
    expect(parseResult.issues.some((i) => i.code === 'SCORE_BASIS_UNCONFIRMED')).toBe(false);
  });

  it('exam2/exam3 合成多考试：真 0 分为 VALID+0、全科缺考为 ABSENT，格式指纹跨学生数据稳定', async () => {
    const r2 = await parseFile('exam2-summary.xlsx');
    const r3 = await parseFile('exam3-summary.xlsx');
    expect(r2.parseResult.participants).toHaveLength(40);
    expect(r3.parseResult.participants).toHaveLength(40);
    expect(r2.summary.fileSha256).not.toBe(r3.summary.fileSha256);
    expect(r2.parseResult.headerSignature).toBeTruthy();
    expect(r2.parseResult.headerSignature).toBe(r3.parseResult.headerSignature);

    // exam2 seed 配置：第 4 人（index 3）数学真 0，第 6 人（index 5）全科缺考，第 10 人（index 9）语文缺考。
    const zeroP = r2.parseResult.participants[3];
    const zeroMath = r2.parseResult.scores.find((s) => s.participantCandidateId === zeroP.candidateId && s.subjectCode === 'math')!;
    expect(zeroMath.valueStatus).toBe('VALID');
    expect(zeroMath.pointsU).toBe(0);

    const absentP = r2.parseResult.participants[5];
    expect(absentP.participantState).toBe('ABSENT');
    const absentScores = r2.parseResult.scores.filter((s) => s.participantCandidateId === absentP.candidateId);
    expect(absentScores.filter((s) => s.kind === 'TOTAL').every((s) => s.valueStatus === 'ABSENT' && s.pointsU === null)).toBe(true);
    expect(absentScores.find((s) => s.subjectCode === 'math')?.valueStatus).toBe('ABSENT');

    const chAbsentP = r2.parseResult.participants[9];
    const chAbsent = r2.parseResult.scores.find((s) => s.participantCandidateId === chAbsentP.candidateId && s.subjectCode === 'chinese')!;
    expect(chAbsent.valueStatus).toBe('ABSENT');
    expect(chAbsent.pointsU).toBeNull();
    expect(chAbsentP.participantState).toBe('PARTICIPATING');
  });
});

describe('T03-05 exam.ranked-summary.v1 含排名适配与跨表互核', () => {
  it('99 列多级表头 headerPath 不串列，分数与普通表逐字段一致，五级排名与标签独立准确', async () => {
    const summaryRes = await parseFile('summary-24.xlsx');
    const { parseResult } = await parseFile('ranked-summary-99.xlsx');
    expect(parseResult.adapterId).toBe('exam.ranked-summary.v1');
    expect(parseResult.regions[0]).toMatchObject({ headerRows: [1, 2], bodyStart: 3, bodyEnd: 40 });
    expect(parseResult.participants).toHaveLength(38);
    expect(parseResult.headerPaths).toHaveLength(99);
    for (let i = 0; i < 9; i++) expect(parseResult.headerPaths![i]).toHaveLength(1);

    const findHeaderIndex = (hp: string[]) => parseResult.headerPaths!.findIndex((p) => p.join('|') === hp.join('|'));
    const hisScoreIdx = findHeaderIndex(['历史', '分数']);
    const hisSchoolRankIdx = findHeaderIndex(['历史', '校文科名次*']);
    expect(hisScoreIdx).toBe(9 + 11 * 6);
    expect(hisSchoolRankIdx).toBe(9 + 11 * 6 + 4);
    expect(findHeaderIndex(['总分', '分数'])).toBe(9);
    expect(findHeaderIndex(['总分', '班名次*'])).toBe(14);

    // 与普通总成绩表按学生+metricCode 交叉对账 570 个分数。
    const sumMap = new Map(summaryRes.parseResult.scores.map((s) => [`${s.studentName}|${s.metricCode}`, s]));
    let crossChecked = 0;
    for (const s of parseResult.scores) {
      const other = sumMap.get(`${s.studentName}|${s.metricCode}`);
      expect(other, `missing counterpart metric ${s.metricCode} for participant`).toBeTruthy();
      expect(s.pointsU).toBe(other!.pointsU);
      expect(s.valueStatus).toBe(other!.valueStatus);
      crossChecked++;
    }
    expect(crossChecked).toBe(38 * 15);

    // 第一个人的历史分数与校排名定位到精确列，互不串列。
    const p0 = parseResult.participants[0];
    const hisScore0 = parseResult.scores.find((s) => s.participantCandidateId === p0.candidateId && s.subjectCode === 'history')!;
    expect(hisScore0.sourceLocator.columnLabel).toBe(XLSX.utils.encode_col(hisScoreIdx));
    expect(hisScore0.sourceLocator.locator.headerPath).toEqual(['历史', '分数']);
    expect(hisScore0.pointsU).toBe(toPointsU(golden.summary[0]['历史'] as number));

    const hisSchoolRank0 = parseResult.ranks.find((r) => r.participantCandidateId === p0.candidateId && r.metricCode === hisScore0.metricCode && r.scopeType === 'SCHOOL')!;
    expect(hisSchoolRank0.sourceLocator.columnLabel).toBe(XLSX.utils.encode_col(hisSchoolRankIdx));
    expect(hisSchoolRank0.sourceLocator.locator.headerPath).toEqual(['历史', '校文科名次*']);
    expect(hisSchoolRank0.scopeLabel).toBe('校文科名次*');
    expect(hisSchoolRank0.rawLabel).toBe('校文科名次*');
    expect(hisSchoolRank0.populationKey).toBe('SCHOOL:文科:校文科名次*');

    // 对语数英政史地 + 5 总分共 11 个有效指标，凡分数有效的考生都有 5 类独立范围排名。
    const elevenMetricCodes = [
      TOTAL_COLUMN_METRICS['总分'].metricCode,
      TOTAL_COLUMN_METRICS['新高考总分'].metricCode,
      TOTAL_COLUMN_METRICS['新高考语数外总分'].metricCode,
      TOTAL_COLUMN_METRICS['新高考3+1总分'].metricCode,
      TOTAL_COLUMN_METRICS['新高考原始总分'].metricCode,
      'subject:chinese:raw', 'subject:math:raw', 'subject:english:raw', 'subject:politics:raw', 'subject:history:raw', 'subject:geography:raw'
    ];
    const expectedLabels: Record<string, string> = {
      PROVINCE: '全省文科全体排名(不含缺考)',
      CITY: '市文科名次*',
      DISTRICT: '区县文科名次*',
      SCHOOL: '校文科名次*',
      CLASS: '班名次*'
    };
    const scopes = ['PROVINCE', 'CITY', 'DISTRICT', 'SCHOOL', 'CLASS'];
    let validMetricStudentGroups = 0;
    for (const p of parseResult.participants) {
      for (const mc of elevenMetricCodes) {
        const sc = parseResult.scores.find((s) => s.participantCandidateId === p.candidateId && s.metricCode === mc)!;
        const rk = parseResult.ranks.filter((r) => r.participantCandidateId === p.candidateId && r.metricCode === mc);
        expect(rk).toHaveLength(5);
        const validRanks = rk.filter((r) => r.status === 'VALID');
        if (sc.valueStatus === 'VALID') {
          expect(validRanks.map((r) => r.scopeType).sort()).toEqual([...scopes].sort());
          validMetricStudentGroups++;
          for (const r of validRanks) {
            expect(r.scopeLabel).toBe(expectedLabels[r.scopeType]);
            expect(r.rawLabel).toBe(expectedLabels[r.scopeType]);
            expect(r.stream).toBe('文科');
            expect(r.rankValue).toBeGreaterThanOrEqual(1);
            expect(Number.isInteger(r.rankValue)).toBe(true);
            expect(r.populationKey).toBe(`${r.scopeType}:文科:${expectedLabels[r.scopeType]}`);
          }
        } else {
          expect(rk.every((r) => r.status === 'MISSING' && r.rankValue === null)).toBe(true);
        }
      }
    }
    expect(validMetricStudentGroups).toBe(36 * 10 + 35); // 语文 35 人有效，其余 10 个指标各 36 人有效

    // 未选考科目分数 NOT_SELECTED，对应排名 MISSING 且 rankValue 为 null（绝不是 0）。
    const physicsRanks = parseResult.ranks.filter((r) => r.metricCode === 'subject:physics:raw');
    expect(physicsRanks).toHaveLength(38 * 5);
    expect(physicsRanks.every((r) => r.status === 'MISSING' && r.rankValue === null)).toBe(true);

    // 省/市/区县三列各自独立成候选，原标签与 scopeType 分开，重合提示 WARNING 存在，N 未知不反推。
    const prov = parseResult.ranks.find((r) => r.participantCandidateId === p0.candidateId && r.metricCode === elevenMetricCodes[0] && r.scopeType === 'PROVINCE')!;
    const city = parseResult.ranks.find((r) => r.participantCandidateId === p0.candidateId && r.metricCode === elevenMetricCodes[0] && r.scopeType === 'CITY')!;
    const dist = parseResult.ranks.find((r) => r.participantCandidateId === p0.candidateId && r.metricCode === elevenMetricCodes[0] && r.scopeType === 'DISTRICT')!;
    expect(new Set([prov.candidateId, city.candidateId, dist.candidateId]).size).toBe(3);
    expect(new Set([prov.scopeLabel, city.scopeLabel, dist.scopeLabel]).size).toBe(3);
    expect(prov.rankValue).toBe(city.rankValue);
    expect(city.rankValue).toBe(dist.rankValue);
    expect(parseResult.issues.some((i) => i.code === 'PROVINCE_CITY_DISTRICT_RANK_OVERLAP' && i.severity === 'WARNING')).toBe(true);
    expect(parseResult.issues.some((i) => i.code === 'POPULATION_SIZE_UNKNOWN' && i.severity === 'WARNING')).toBe(true);

    // 班名次满足标准竞赛排名（同分同名次，rank = 1 + 严格高于本人分数人数），校排名在 1..109 范围内。
    expect(new Set(parseResult.participants.map((p) => p.classLabel)).size).toBe(1);
    for (const mc of ['subject:chinese:raw', 'subject:math:raw', elevenMetricCodes[0]]) {
      const entries = parseResult.participants.map((p) => ({
        score: parseResult.scores.find((s) => s.participantCandidateId === p.candidateId && s.metricCode === mc)!,
        classRank: parseResult.ranks.find((r) => r.participantCandidateId === p.candidateId && r.metricCode === mc && r.scopeType === 'CLASS')!,
        schoolRank: parseResult.ranks.find((r) => r.participantCandidateId === p.candidateId && r.metricCode === mc && r.scopeType === 'SCHOOL')!
      })).filter((e) => e.score.valueStatus === 'VALID' && e.score.pointsU !== null);
      expect(entries.length).toBeGreaterThanOrEqual(35);
      const validScores = entries.map((e) => e.score.pointsU!);
      for (const e of entries) {
        expect(e.classRank.status).toBe('VALID');
        const expectedCompetitionRank = 1 + validScores.filter((v) => v > e.score.pointsU!).length;
        expect(e.classRank.rankValue).toBe(expectedCompetitionRank);
        expect(e.schoolRank.status).toBe('VALID');
        expect(e.schoolRank.rankValue!).toBeGreaterThanOrEqual(1);
        expect(e.schoolRank.rankValue!).toBeLessThanOrEqual(109);
      }
    }

    // 相同 cohort 的 populationKey 在不同 metric 下保持稳定一致（供 metric_population 关联 metricId+cohortId）。
    const schoolPopKeys = new Set(parseResult.ranks.filter((r) => r.scopeType === 'SCHOOL').map((r) => r.populationKey));
    expect(schoolPopKeys.size).toBe(1);
  });
});

describe('T05-01 exam.history-analysis.v1 分区、叶题/汇总节点与群体统计', () => {
  it('识别班级 QUESTION_STATS 与学校 GROUP_STATS 两区，24 叶满分 100、3 汇总不重复、学校 109/班级 36、0 个人分', async () => {
    const { summary, parseResult } = await parseFile('history-analysis.xlsx', { kind: 'EXAM', subjectCode: 'history' });
    expect(parseResult.adapterId).toBe('exam.history-analysis.v1');
    expect(parseResult.regions).toHaveLength(2);
    expect(parseResult.regions[0]).toMatchObject({ purpose: 'QUESTION_STATS', headerRows: [1], bodyStart: 2, bodyEnd: 28, range: 'A2:P29', title: '示例班级历史学科分析' });
    expect(parseResult.regions[1]).toMatchObject({ purpose: 'GROUP_STATS', headerRows: [30], bodyStart: 31, bodyEnd: 57, range: 'A31:O58', title: '示例中学全部考生历史学科分析' });

    const leaves = parseResult.questions.filter((q) => q.nodeKind === 'LEAF');
    const summaries = parseResult.questions.filter((q) => q.nodeKind === 'PAPER_SUMMARY');
    expect(parseResult.questions).toHaveLength(27);
    expect(leaves).toHaveLength(24);
    expect(summaries).toHaveLength(3);
    expect(summaries.map((q) => q.rawText)).toEqual(['客观分', '主观分', '全卷']);
    expect(summaries.every((q) => q.countInTotal === false)).toBe(true);
    expect(parseResult.questions.filter((q) => q.countInTotal)).toHaveLength(24);
    expect(parseResult.questions.filter((q) => q.nodeKind === 'GROUP')).toHaveLength(0);

    const objective = leaves.filter((l) => l.sectionKey === 'OBJECTIVE');
    const subjective = leaves.filter((l) => l.sectionKey === 'SUBJECTIVE');
    expect(objective).toHaveLength(16);
    expect(subjective).toHaveLength(8);
    expect(objective.reduce((a, l) => a + (l.maxU || 0), 0)).toBe(48 * 10000);
    expect(subjective.reduce((a, l) => a + (l.maxU || 0), 0)).toBe(52 * 10000);
    expect(leaves.reduce((a, l) => a + (l.maxU || 0), 0)).toBe(100 * 10000);
    expect(leaves.every((l) => l.countInTotal && l.subjectCode === 'history')).toBe(true);

    expect(objective.map((l) => l.displayNumber)).toEqual(Array.from({ length: 16 }, (_, i) => String(i + 1)));
    expect(subjective.map((l) => l.externalCode)).toEqual(['1001', '1002', '1003', '1004', '1005', '1007', '1008', '1009']);
    expect(subjective.map((l) => l.displayNumber)).toEqual(['17(1)', '17(2)', '17(3)', '18(1)', '18(2)', '19', '20(1)', '20(2)']);
    expect(subjective.map((l) => l.parentExternalCode)).toEqual(['17', '17', '17', '18', '18', null, '20', '20']);

    // 与 golden 叶题元数据、答案、行号逐一核对。
    for (let i = 0; i < 24; i++) {
      const l = leaves[i];
      const gl = golden.historyLeaves[i];
      expect(l.externalCode).toBe(gl.externalCode);
      expect(l.displayNumber).toBe(gl.displayNumber);
      expect(l.maxU).toBe(gl.maxU);
      expect(l.sourceLocator.rowNumber).toBe(gl.rowNumber);
      expect(l.sourceLocator.columnLabel).toBe('A');
      expect(l.answer ?? undefined).toBe(gl.answer);
    }

    // 24 个 historyRawLists 与 SheetJS 独立直读的 P 列原字符串完全一致。
    const rawWb = XLSX.read(fs.readFileSync(fx('history-analysis.xlsx')), { type: 'buffer', raw: true, nodim: true });
    const rawWs = rawWb.Sheets['历史'];
    expect(parseResult.historyRawLists).toHaveLength(24);
    let explicitTokens = 0;
    for (const item of parseResult.historyRawLists!) {
      const expectedRaw = String(rawWs[`P${item.rowNumber}`]?.v ?? '');
      expect(item.listText).toBe(expectedRaw);
      expect(item.listHeader).toBe('答错名单');
      expect(item.sourceRefId).toBeTruthy();
      expect(parseResult.sourceRefs.some((s) => s.id === item.sourceRefId)).toBe(true);
      const parsed = parseNonFullScoreList(item.listText);
      expect(parsed.complete).toBe(true);
      explicitTokens += parsed.entries.length;
    }
    expect(explicitTokens).toBe(500);
    expect(explicitTokens).toBe(golden.expectedFacts.explicitNonFullTokens);
    expect(summary.formulaSummary?.withoutCacheCount).toBe(0);

    // 群体统计：班级 36、学校 109；每个区 24 叶 + 3 汇总节点齐全，自然键唯一。
    const classStats = parseResult.groupStats.filter((g) => g.cohortScope === 'CLASS');
    const schoolStats = parseResult.groupStats.filter((g) => g.cohortScope === 'SCHOOL');
    expect(classStats.length).toBeGreaterThan(0);
    expect(schoolStats.length).toBe(classStats.length);
    expect(classStats.every((g) => g.validCount === 36 && g.cohortLabel === '示例班级历史学科分析')).toBe(true);
    expect(schoolStats.every((g) => g.validCount === 109 && g.cohortLabel === '示例中学全部考生历史学科分析')).toBe(true);
    const expectedNodeKeys = new Set([...leaves.map((l) => l.externalCode), '客观分', '主观分', '全卷']);
    expect(new Set(schoolStats.map((g) => g.questionExternalCode))).toEqual(expectedNodeKeys);
    expect(new Set(classStats.map((g) => g.questionExternalCode))).toEqual(expectedNodeKeys);

    const naturalKeys = new Set(parseResult.groupStats.map((g) => `${g.cohortScope}|${g.cohortLabel}|${g.questionExternalCode}|${g.metricKind}|${g.threshold ?? ''}`));
    expect(naturalKeys.size).toBe(parseResult.groupStats.length);

    const paperPass = schoolStats.find((g) => g.questionExternalCode === '全卷' && g.metricKind === 'PASS_RATE')!;
    expect(paperPass).toBeTruthy();
    expect(paperPass.unit).toBe('ratio');
    expect(paperPass.valueNum).toBeCloseTo(Number(rawWs['F58'].v), 6);
    expect(paperPass.valueNum!).toBeGreaterThan(0);
    expect(paperPass.valueNum!).toBeLessThan(1);
    expect(paperPass.threshold).toBe('PASS=0.6,EXCELLENT=0.8,LOW=0.3');
    expect(schoolStats.find((g) => g.questionExternalCode === '1' && g.metricKind === 'STDEV')?.unit).toBe('point');
    expect(schoolStats.find((g) => g.questionExternalCode === '1' && g.metricKind === 'DIFFICULTY')?.unit).toBe('ratio');
    expect(schoolStats.filter((g) => g.metricKind === 'OPTION_RATIO').every((g) => g.unit === 'ratio' && ['A', 'B', 'C', 'D'].includes(g.threshold || ''))).toBe(true);
    expect(schoolStats.some((g) => g.metricKind === 'OPTION_RATIO' && g.threshold === 'A')).toBe(true);

    // 学校区绝不产生个人逐题分，也不凭空造参与者/单科分/名单。
    expect(parseResult.questionScores).toHaveLength(0);
    expect(parseResult.participants).toHaveLength(0);
    expect(parseResult.scores).toHaveLength(0);
    expect(parseResult.roster).toHaveLength(0);
  });

  it('共享还原算法输入 36 名历史有分学生与 24 叶名单：864 对、36/36 MATCH、500 显式 token，逐项对 golden', async () => {
    const summaryRes = await parseFile('summary-24.xlsx');
    const historyRes = await parseFile('history-analysis.xlsx', { kind: 'EXAM', subjectCode: 'history' });
    const histScores = summaryRes.parseResult.scores.filter((s) => s.subjectCode === 'history' && s.valueStatus === 'VALID' && s.pointsU !== null);
    expect(histScores).toHaveLength(36);

    const effectiveStudents = histScores.map((s) => ({
      studentKey: s.participantCandidateId,
      displayName: s.studentName,
      officialRawU: s.pointsU
    }));
    const leaves = historyRes.parseResult.historyRawLists!.map((l) => ({
      externalCode: l.externalCode,
      maxU: l.maxU,
      listText: l.listText,
      sourceRefId: l.sourceRefId,
      rowNumber: l.rowNumber
    }));

    const shared = reconstructFromNonFullLists({
      leaves,
      effectiveStudents,
      semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
      confirmedEffectiveSet: true,
      fullListMeaningConfirmed: true
    });
    expect(shared.reconciles).toHaveLength(36);
    expect(shared.reconciles.every((r) => r.state === 'MATCH')).toBe(true);

    const wrapped = runListReconstructionWithSummary({
      leaves,
      effectiveStudents,
      semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED',
      confirmedEffectiveSet: true,
      fullListMeaningConfirmed: true
    });
    expect(wrapped.canCommitVerified).toBe(true);
    expect(wrapped.producedPairs).toBe(864);
    expect(wrapped.scores).toHaveLength(864);
    expect(wrapped.explicitNonFullTokens).toBe(500);
    expect(wrapped.reconciles.every((r) => r.state === 'MATCH')).toBe(true);

    // 与 golden.perStudentQuestions 逐人对账，不按 golden 构造输入而仅作独立核验。
    const partNameById = new Map(summaryRes.parseResult.participants.map((p) => [p.candidateId, p.name]));
    for (const psq of golden.perStudentQuestions) {
      const st = effectiveStudents.find((e) => e.displayName === psq.syntheticName)!;
      expect(st.officialRawU).toBe(psq.officialRawU);
      const rec = wrapped.reconciles.find((r) => r.studentKey === st.studentKey)!;
      expect(rec.leafSumU).toBe(psq.leafSumU);
      expect(rec.state).toBe('MATCH');
      for (const item of psq.items) {
        const qs = wrapped.scores.find((s) => s.studentKey === st.studentKey && s.externalCode === item.externalCode)!;
        expect(qs.pointsU).toBe(item.pointsU);
      }
      expect(partNameById.get(st.studentKey)).toBe(psq.syntheticName);
    }
  });
});

describe('T03-06 mapped.generic.v1 通用映射、建议与批量粘贴', () => {
  it.each(['unknown-format-a.xlsx', 'unknown-format-b.xlsx'])('%s 使用建议映射解析 20 人、各科分数与排名全部对应正确', async (file) => {
    const inspect = await handleParserRequest('inspectWorkbook', { filePath: fx(file) }) as WorkbookSummary & { mappingDrafts?: Array<{ adapterId: string; confidence: number }> };
    const genericDraft = (inspect.mappingDrafts || []).find((d) => d.adapterId === 'mapped.generic.v1') as { adapterId: string; confidence: number; mapping: ConfirmedMapping };
    expect(genericDraft).toBeTruthy();
    expect(genericDraft.confidence).toBeGreaterThanOrEqual(0.4);
    expect(genericDraft.confidence).toBeLessThanOrEqual(0.8);

    const { parseResult } = await parseFile(file, EXAM_TARGET, genericDraft.mapping);
    expect(parseResult.adapterId).toBe('mapped.generic.v1');
    expect(parseResult.participants).toHaveLength(20);
    expect(parseResult.scores).toHaveLength(120);
    expect(parseResult.ranks).toHaveLength(40);

    for (let i = 0; i < 20; i++) {
      const p = parseResult.participants[i];
      expect(p.name).toBe(`映射生${String(i + 1).padStart(2, '0')}`);
      expect(p.candidateNo || p.admissionNo).toBe(`KA-${String(i + 1).padStart(4, '0')}`);
      const expected: Record<string, number> = {
        chinese: 80 + (i % 15),
        math: 60 + (i % 30),
        english: 75 + (i % 20),
        politics: 55 + (i % 20),
        history: 58 + (i % 20),
        geography: 62 + (i % 20)
      };
      const pScores = parseResult.scores.filter((s) => s.participantCandidateId === p.candidateId);
      expect(pScores).toHaveLength(6);
      for (const [subjectCode, val] of Object.entries(expected)) {
        const sc = pScores.find((s) => s.subjectCode === subjectCode)!;
        expect(sc).toBeTruthy();
        expect(sc.metricCode).toBe(`subject:${subjectCode}:raw`);
        if (i === 3) {
          // 缺考标记 = '是' 经 options.statusDictionary 转 ABSENT。
          expect(sc.valueStatus).toBe('ABSENT');
          expect(sc.pointsU).toBeNull();
        } else {
          expect(sc.valueStatus).toBe('VALID');
          expect(sc.pointsU).toBe(val * 10000);
        }
      }
      expect(p.participantState).toBe(i === 3 ? 'ABSENT' : 'PARTICIPATING');
      const pRanks = parseResult.ranks.filter((r) => r.participantCandidateId === p.candidateId);
      expect(pRanks.map((r) => r.scopeType).sort()).toEqual(['CLASS', 'SCHOOL']);
      expect(pRanks.find((r) => r.scopeType === 'SCHOOL')!.rankValue).toBe(12 + i);
      expect(pRanks.find((r) => r.scopeType === 'CLASS')!.rankValue).toBe((i % 20) + 1);
    }
  });

  it('suggestGenericBindings 为常见别名给出 0.4~0.8 置信度与 EXACT/LIKELY 标记的建议草稿', () => {
    const headers = ['姓名全称', '准考证编号', '校内考号', '语文成绩', '英语学科', '校名次', '状态说明'];
    const cols = headers.map((h, i) => ({ columnIndex: i, columnLetter: XLSX.utils.encode_col(i), headerPath: [h], samples: [], confidence: 'EXACT' as const, sourceCells: [] }));
    const suggested = suggestGenericBindings(cols);
    for (const b of suggested) {
      expect(b.confidence).toBeGreaterThanOrEqual(0.4);
      expect(b.confidence).toBeLessThanOrEqual(0.8);
      expect(['EXACT', 'LIKELY']).toContain(b.matchLevel);
    }
    expect(suggested.find((b) => b.target === 'student.name')?.columnIndex).toBe(0);
    expect(suggested.find((b) => b.semantic.kind === 'ADMISSION_NO')?.columnIndex).toBe(1);
    expect(suggested.find((b) => b.semantic.subjectCode === 'chinese')?.semantic.subjectCode).toBe('chinese');
    expect(suggested.find((b) => b.target === 'rank')?.semantic.scopeType).toBe('SCHOOL');
    expect(suggested.find((b) => b.target === 'status')?.columnIndex).toBe(6);
  });

  it('手工显式 binding（含 scoreBasis、maxScore、metricCode）优先于默认推导并支持规则复用', async () => {
    const bindings: import('../../src/shared/contracts/import').FieldBinding[] = [
      { columnIndex: 1, headerPath: ['姓名全称'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 4, headerPath: ['语文成绩'], target: 'score', semantic: { subjectCode: 'chinese', scoreBasis: 'RAW', maxScore: '150' }, required: true },
      { columnIndex: 2, headerPath: ['政治成绩'], target: 'score', semantic: { subjectCode: 'politics', scoreBasis: 'ASSIGNED' }, required: true },
      { columnIndex: 10, headerPath: ['状态说明'], target: 'status', semantic: { statusColumn: 'true' }, required: false }
    ];
    const mapping = makeManualMapping({
      sheetSelectors: [{ sheetName: 'Sheet2' }],
      headerRows: [0],
      bindings,
      options: { statusDictionary: { 是: 'ABSENT' } }
    });
    const { parseResult } = await parseFile('unknown-format-b.xlsx', EXAM_TARGET, mapping);
    expect(parseResult.participants).toHaveLength(20);
    expect(parseResult.scores).toHaveLength(40);
    const p0 = parseResult.participants[0];
    const ch = parseResult.scores.find((s) => s.participantCandidateId === p0.candidateId && s.subjectCode === 'chinese')!;
    const pol = parseResult.scores.find((s) => s.participantCandidateId === p0.candidateId && s.subjectCode === 'politics')!;
    expect(ch.pointsU).toBe(80 * 10000);
    expect(ch.scoreBasis).toBe('RAW');
    expect(ch.maxU).toBe(150 * 10000);
    expect(pol.scoreBasis).toBe('ASSIGNED');
    expect(pol.pointsU).toBe(55 * 10000);

    // 未绑定姓名或分数时明确抛 NEEDS_MAPPING，绝不强行猜列。
    expect(() => parseTextMatrixToCandidates('数学\n80', EXAM_TARGET, makeManualMapping({
      bindings: [{ columnIndex: 0, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math' }, required: true }]
    }))).toThrowError(/姓名/);
    expect(() => parseTextMatrixToCandidates('姓名,数学\n张三,80', EXAM_TARGET, makeManualMapping({
      bindings: [{ columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true }]
    }))).toThrowError(/score|分数/);
  });

  it('parseTextMatrixToCandidates 支持 TSV/CSV、保留编号前导 0、区分离散状态且来源标 MANUAL', () => {
    const csv = '﻿学号,姓名,数学\n0001,"张,三",88\n0002,李四,0\n0003,王五,缺考\n0004,赵六,\n学号,姓名,数学';
    const mapping = makeManualMapping({
      fileKind: 'CSV',
      headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false },
        { columnIndex: 1, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 2, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', scoreBasis: 'RAW' }, required: true }
      ]
    });
    const res = parseTextMatrixToCandidates(csv, EXAM_TARGET, mapping);
    expect(res.participants.map((p) => p.studentNo)).toEqual(['0001', '0002', '0003', '0004']);
    expect(res.participants[0].name).toBe('张,三');
    const sByStudent = (studentNo: string) => res.scores.find((s) => res.participants.find((p) => p.candidateId === s.participantCandidateId)?.studentNo === studentNo)!;
    expect(sByStudent('0001').pointsU).toBe(880000);
    expect(sByStudent('0002').pointsU).toBe(0);
    expect(sByStudent('0002').valueStatus).toBe('VALID');
    expect(sByStudent('0003').valueStatus).toBe('ABSENT');
    expect(sByStudent('0003').pointsU).toBeNull();
    expect(sByStudent('0004').valueStatus).toBe('MISSING');
    expect(sByStudent('0004').pointsU).toBeNull();
    expect(res.sourceRefs.length).toBeGreaterThan(0);
    expect(res.sourceRefs.every((s) => s.sourceKind === 'MANUAL')).toBe(true);

    const tsv = '姓名\t学号\t语文\n甲\t001\t75\n乙\t002\t88.25\n乙缺\t003\t';
    const tsvMap = makeManualMapping({
      headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false },
        { columnIndex: 2, headerPath: ['语文'], target: 'score', semantic: { subjectCode: 'chinese', scoreBasis: 'RAW' }, required: true }
      ]
    });
    const tsvRes = parseTextMatrixToCandidates(tsv, EXAM_TARGET, tsvMap);
    expect(tsvRes.participants).toHaveLength(3);
    expect(tsvRes.participants.map((p) => p.studentNo)).toEqual(['001', '002', '003']);
    expect(tsvRes.scores.map((s) => s.pointsU)).toEqual([750000, 882500, null]);
    expect(tsvRes.scores[2].valueStatus).toBe('MISSING');
  });
});
