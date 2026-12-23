// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, within, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { ConfigProvider, message } from 'antd';
import { ComparePage, formatCompareCellText } from '../../src/renderer/pages/compare/ComparePage';
import { StudentsPage } from '../../src/renderer/pages/students/StudentsPage';
import { StudentDetailPage } from '../../src/renderer/pages/students/StudentDetailPage';
import { buildStudentTrendModel } from '../../src/renderer/pages/students/StudentTrendSection';
import { DashboardPage } from '../../src/renderer/pages/dashboard/DashboardPage';
import { ClassAnalysisPage } from '../../src/renderer/pages/class/ClassAnalysisPage';
import { useContextStore } from '../../src/renderer/stores/context';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  })) as unknown as typeof window.matchMedia;
}

class ResizeObserverMock {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock);
const rawGetComputedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = ((elt: Element, pseudo?: string | null) => {
  void pseudo;
  return rawGetComputedStyle(elt);
}) as typeof window.getComputedStyle;
window.scrollTo = vi.fn() as any;
Element.prototype.scrollTo = vi.fn() as any;
HTMLElement.prototype.scrollIntoView = vi.fn() as any;

// jsdom has no canvas; replace only third-party chart renderer, never the page components under test.
vi.mock('echarts-for-react', () => ({
  default: (props: any) => (
    <div data-testid="echarts-instance" data-option={JSON.stringify(props.option)}>
      {props.onEvents?.click ? (
        <button type="button" data-testid="echarts-click-0" onClick={() => props.onEvents.click({ dataIndex: 0 })}>模拟点击第一个点</button>
      ) : null}
    </div>
  )
}));

const okRes = (data: any) => ({ ok: true, data, requestId: 't' });

function createApiMock() {
  const fn = (data: any) => vi.fn(async (_input?: any) => okRes(data));
  return {
    system: {
      getStorageSummary: fn({ dataRevision: 7 }),
      selectSavePath: fn({ canceled: false, saveToken: 'save-tok-1', displayName: '全班进退步对比.xlsx' })
    },
    classes: {
      list: fn({ items: [], total: 0, page: 1, pageSize: 200 }),
      listSubjects: fn([])
    },
    students: {
      list: fn({ items: [], total: 0, page: 1, pageSize: 20 }),
      get: fn(null),
      create: fn({ item: { id: 'new-s' }, dataRevision: 8, warnings: [] }),
      update: fn({ item: {}, dataRevision: 8 }),
      archive: fn({ item: {}, dataRevision: 8 }),
      memberships: { set: fn({ item: {}, dataRevision: 8 }) },
      previewMerge: fn({ mergeToken: 'mt-1', canAutoMerge: true }),
      commitMerge: fn({ mergeRecordId: 'mr-1', dataRevision: 8 }),
      unmergeStudent: fn({ mergeRecordId: 'mr-1', restoredStudentIds: [], dataRevision: 8 }),
      notes: { add: fn({ item: {}, dataRevision: 8 }) }
    },
    exams: {
      list: fn({ items: [], total: 0, page: 1, pageSize: 200 }),
      get: fn({ id: 'e2', name: '考试2', examDate: '2026-11-01', subjects: [], metrics: [], cohorts: [] }),
      create: fn({ item: {}, dataRevision: 8 }),
      update: fn({ item: {}, dataRevision: 8 }),
      archive: fn({ item: {}, dataRevision: 8 }),
      configure: fn({ canApply: true, item: {}, preview: {} }),
      coverage: fn({ examId: 'e1', expectedParticipants: null, participantRecords: 0, knownAbsent: 0, unknownNotInTable: null, items: [], summary: { complete: 0, partial: 0, missing: 0, unverified: 0 }, dataRevision: 7 }),
      attachments: { list: fn([]), add: fn({ item: {} }), extractText: fn({ text: '试卷文本', truncated: false, charCount: 4 }) },
      selectAttachmentFile: fn({ canceled: false, fileToken: 'ft-1', displayName: 'paper.pdf' })
    },
    imports: {
      listBatches: fn({ items: [], total: 0, page: 1, pageSize: 10 })
    },
    analysis: {
      dashboard: fn({ hasData: false, cards: [], trend: [], attention: { total: 0, items: [] }, coverage: { overallPercent: null, complete: 0, partial: 0, missing: 0 }, dataRevision: 7 }),
      studentProfile: fn({ studentId: 's', displayName: '学生', dataRevision: 7, metricVersion: '1', memberships: [], records: [], followups: [] }),
      compare: fn({ metricKeys: ['RANK'], items: [], total: 0, dataRevision: 7, resolvedColumns: [] }),
      classStats: fn({ classId: null, examId: null, items: [], dataRevision: 7, populationMode: 'EXAM_PARTICIPANTS', memberChanges: { commonCount: 0, currentOnlyCount: 0, previousOnlyCount: 0 } }),
      classTrend: fn({ series: [], dataRevision: 7, memberChanges: { commonCount: 0, currentOnlyCount: 0, previousOnlyCount: 0 } }),
      cohortCompare: fn({ items: [], localItems: [], hasExternalData: false, warnings: ['无同口径学校来源统计，不虚构横向对比'], dataRevision: 7 }),
      attention: fn({ items: [], total: 0, page: 1, pageSize: 20 }),
      source: fn(null)
    },
    followups: {
      list: fn({ items: [], total: 0, page: 1, pageSize: 20 }),
      create: fn({ item: {}, dataRevision: 8 }),
      addEntry: fn({ item: {}, dataRevision: 8 }),
      updateState: fn({ item: {}, dataRevision: 8 }),
      review: fn({ comparable: false, sufficient: false, message: '数据不足', reasons: [], teacherDecisionRequired: true })
    },
    questions: {
      analysis: fn({ items: [], total: 0, studentScores: [], dataRevision: 7 })
    },
    reports: {
      preview: fn({ snapshotId: 'snap-1', totalRows: 1, dataRevision: 7, rows: [], warnings: [], filterSummary: 'COMPARE' }),
      export: fn({ saved: true, displayName: '全班进退步对比.xlsx', sizeBytes: 2048, sha256: 'abcdef1234567890', dataRevision: 7 })
    }
  };
}

function renderAt(ui: ReactElement, routePath: string, initialEntry: string, extraRoutes?: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });
  return render(
    <ConfigProvider>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialEntry]}>
          <Routes>
            <Route path={routePath} element={ui} />
            {extraRoutes}
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </ConfigProvider>
  );
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname}{loc.search}</div>;
}

let api: ReturnType<typeof createApiMock>;

beforeEach(() => {
  api = createApiMock();
  (window as any).studyAPI = api;
  useContextStore.getState().setGlobalClassId(null);
  useContextStore.getState().setGlobalExamId(null);
  useContextStore.getState().setGlobalSubjectCode('');
});

afterEach(() => {
  message.destroy();
  cleanup();
  vi.restoreAllMocks();
});

describe('UI-A 核心学情页面组件测试', () => {
  it('ComparePage：渲染进步与 30、校区混比不可比、缺考/未参评绝不显示 0，并传递严格 scope 参数', async () => {
    api.exams.list.mockResolvedValue(okRes({
      items: [
        { id: 'e1', name: '九月月考', examDate: '2026-10-01', status: 'ACTIVE' },
        { id: 'e2', name: '十月期中', examDate: '2026-11-01', status: 'ACTIVE' }
      ],
      total: 2
    }));
    api.exams.get.mockResolvedValue(okRes({
      id: 'e2', name: '十月期中', examDate: '2026-11-01',
      metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', displayName: '数学成绩', maxU: 1500000 }]
    }));
    api.analysis.compare.mockResolvedValue(okRes({
      baselineExamId: 'e1', currentExamId: 'e2', baselineExamName: '九月月考', currentExamName: '十月期中',
      metricKeys: ['RANK', 'POINTS'],
      resolvedColumns: [
        { key: 'RANK', label: '总分·名次(SCHOOL)', mode: 'RANK', rankScope: 'SCHOOL' },
        { key: 'POINTS', label: '总分·分数', mode: 'POINTS' }
      ],
      populationMode: 'COMMON_STUDENTS', commonStudentCount: 2, baseOnlyCount: 0, currentOnlyCount: 1,
      total: 3, page: 1, pageSize: 50, dataRevision: 12,
      items: [
        {
          studentId: 's-a', studentName: '张三', participationBase: true, participationCurrent: true,
          metrics: {
            RANK: { baseValue: 80, currentValue: 50, delta: 30, unit: 'rank', direction: 'IMPROVE', comparability: 'COMPARABLE', reasons: [], sourceRefIds: [] },
            POINTS: { baseValue: 70, currentValue: 85, delta: 15, unit: 'point', direction: 'IMPROVE', comparability: 'CAUTION', reasons: ['试卷难度差异'], sourceRefIds: [] }
          }
        },
        {
          studentId: 's-b', studentName: '李四', participationBase: true, participationCurrent: true,
          metrics: {
            RANK: { baseValue: 30, currentValue: 40, delta: null, unit: 'rank', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['校区混比：排名群体语义不一致'], sourceRefIds: [] },
            POINTS: { baseValue: 60, currentValue: 70, delta: null, unit: 'point', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['满分不同不可比'], sourceRefIds: [] }
          }
        },
        {
          studentId: 's-c', studentName: '王五', participationBase: false, participationCurrent: true, baseStatus: 'ABSENT_IN_EXAM', currentStatus: 'ABSENT',
          metrics: {
            RANK: { baseValue: null, currentValue: null, delta: null, unit: 'rank', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['当次考试无参与记录（未参加）'], sourceRefIds: [] },
            POINTS: { baseValue: null, currentValue: null, delta: null, unit: 'point', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['成绩状态为 ABSENT，不作为有效分数'], sourceRefIds: [] }
          }
        }
      ]
    }));

    renderAt(<ComparePage />, '/compare', '/compare');
    await screen.findByText('张三', {}, { timeout: 5000 });
    expect(screen.getByTestId('compare-baseline-select')).toBeTruthy();
    expect(screen.getByTestId('compare-current-select')).toBeTruthy();
    expect(screen.getByTestId('compare-baseline-select').tagName).toBeTruthy();

    const arg = api.analysis.compare.mock.calls[0][0] as any;
    expect(arg.baselineExamId).toBe('e1');
    expect(arg.currentExamId).toBe('e2');
    expect(arg.scope.populationMode).toBe('COMMON_STUDENTS');
    expect(arg.scope.cohort).toEqual({ scopeType: 'SCHOOL' });
    expect(arg.rankScope).toBe('SCHOOL');
    expect(arg.directionFilter).toBe('ALL');
    expect(arg.sort).toBe('delta_desc');
    expect(arg.pageSize).toBe(50);

    expect(screen.getAllByText(/进步/).length).toBeGreaterThan(0);
    expect(screen.getByText(/\+30/).textContent).toContain('30');
    expect(screen.getAllByText('不可比').length).toBeGreaterThanOrEqual(2);

    const rowLi = screen.getByText('李四').closest('tr')!;
    expect(within(rowLi).getAllByTitle(/校区混比/).length).toBeGreaterThan(0);

    const rowWang = screen.getByText('王五').closest('tr')!;
    expect(rowWang.textContent).toMatch(/未参评|缺考/);
    expect(rowWang.textContent).not.toContain('0');

    const summary = screen.getByTestId('compare-scope-summary');
    expect(summary.textContent).toContain('commonStudentCount：2');
    expect(summary.textContent).toContain('baseOnlyCount：0');
    expect(summary.textContent).toContain('数据版本 12');
    await waitFor(() => expect(useContextStore.getState().pageContext.pageId).toBe('compare'));

    // Pure check: true missing/absent states never turn into numeric 0.
    expect(formatCompareCellText({ currentStatus: 'ABSENT', baseStatus: 'ABSENT' }, { baseValue: null, currentValue: null, unit: 'point', reasons: ['ABSENT'] }, 'POINTS')).toBe('缺考');
    expect(formatCompareCellText({}, { baseValue: 0, currentValue: 0, unit: 'point' }, 'POINTS')).toBe('0 / 0');
  });

  it('ComparePage：点击导出按 preview → selectSavePath → export(confirmation:true) 顺序执行并展示文件名与 SHA-256 前 12 位', async () => {
    api.exams.list.mockResolvedValue(okRes({
      items: [
        { id: 'e1', name: '九月月考', examDate: '2026-10-01', status: 'ACTIVE' },
        { id: 'e2', name: '十月期中', examDate: '2026-11-01', status: 'ACTIVE' }
      ],
      total: 2
    }));
    api.analysis.compare.mockResolvedValue(okRes({
      baselineExamId: 'e1', currentExamId: 'e2', baselineExamName: '九月月考', currentExamName: '十月期中',
      metricKeys: ['RANK', 'POINTS'], populationMode: 'COMMON_STUDENTS',
      commonStudentCount: 1, baseOnlyCount: 0, currentOnlyCount: 0, total: 1, page: 1, pageSize: 50, dataRevision: 7,
      items: [{
        studentId: 's-a', studentName: '张三', participationBase: true, participationCurrent: true,
        metrics: {
          RANK: { baseValue: 5, currentValue: 3, delta: 2, unit: 'rank', direction: 'IMPROVE', comparability: 'COMPARABLE', reasons: [], sourceRefIds: [] },
          POINTS: { baseValue: 80, currentValue: 88, delta: 8, unit: 'point', direction: 'IMPROVE', comparability: 'COMPARABLE', reasons: [], sourceRefIds: [] }
        }
      }]
    }));

    const order: string[] = [];
    api.reports.preview.mockImplementation(async () => {
      order.push('preview');
      return okRes({ snapshotId: 'snap-99', totalRows: 1, dataRevision: 7, rows: [], warnings: [], filterSummary: 'COMPARE' });
    });
    api.system.selectSavePath.mockImplementation(async () => {
      order.push('selectSavePath');
      return okRes({ canceled: false, saveToken: 'save-token-xyz', displayName: '全班进退步对比.xlsx' });
    });
    api.reports.export.mockImplementation(async () => {
      order.push('export');
      return okRes({ saved: true, displayName: '全班进退步对比.xlsx', sizeBytes: 3072, sha256: '0123456789abcdef', dataRevision: 7 });
    });

    renderAt(<ComparePage />, '/compare', '/compare?baselineExamId=e1&examId=e2');
    await screen.findByText('张三');

    await act(async () => {
      fireEvent.click(screen.getByTestId('export-compare-btn'));
    });

    await waitFor(() => expect(order).toEqual(['preview', 'selectSavePath', 'export']), { timeout: 5000 });
    expect(api.reports.preview).toHaveBeenCalledWith(expect.objectContaining({
      reportType: 'COMPARE',
      fieldSelection: { includeName: true }
    }));
    expect((api.reports.preview.mock.calls[0][0] as any).scope.examIds).toEqual(['e1', 'e2']);
    expect(api.system.selectSavePath).toHaveBeenCalledWith({ kind: 'REPORT', suggestedName: '全班进退步对比.xlsx', format: 'XLSX' });
    expect(api.reports.export).toHaveBeenCalledWith({
      snapshotId: 'snap-99', saveToken: 'save-token-xyz', confirmation: true, format: 'XLSX'
    });
    expect(await screen.findByText('0123456789ab')).toBeTruthy();
  });

  it('StudentsPage：搜索与筛选参数传给 students.list，手动建档 Modal 打开并带最新 revision guard 提交', async () => {
    api.classes.list.mockResolvedValue(okRes({
      items: [{ id: 'c1', name: '高二1班', status: 'ACTIVE', selectionGroup: '历政地' }],
      total: 1
    }));
    api.students.list.mockResolvedValue(okRes({
      items: [{
        id: 'st-1', displayName: '王小明', gender: '男', status: 'ACTIVE', mergedIntoId: null,
        currentClassId: 'c1', currentClassName: '高二1班', examCount: 3, followupCount: 1, revision: 1,
        identifiers: [{ id: 'i1', studentId: 'st-1', kind: 'STUDENT_NO', valueText: '20260101', verified: true }]
      }],
      total: 1, page: 1, pageSize: 20, dataRevision: 7
    }));

    renderAt(<StudentsPage />, '/students', '/students');
    await screen.findByText('王小明');
    expect(screen.getByTestId('students-page')).toBeTruthy();

    fireEvent.change(screen.getByTestId('student-search-input'), { target: { value: '王小明' } });
    await waitFor(() => {
      const calls = api.students.list.mock.calls;
      const last = calls[calls.length - 1][0] as any;
      expect(last.filter.search).toBe('王小明');
      expect(last.filter.status).toBe('ACTIVE');
      expect(last.page).toBe(1);
      expect(last.pageSize).toBe(20);
    });
    const lastFilter = (api.students.list.mock.calls.at(-1)![0] as any).filter;
    for (const k of Object.keys(lastFilter)) {
      expect(['search', 'classId', 'status']).toContain(k);
    }

    fireEvent.click(screen.getByTestId('student-create-btn'));
    const nameInput = await screen.findByTestId('student-create-name');
    const submitBtn = screen.getByTestId('student-create-submit');
    fireEvent.change(nameInput, { target: { value: '李新同学' } });
    fireEvent.click(submitBtn);

    await waitFor(() => expect(api.students.create).toHaveBeenCalledTimes(1), { timeout: 5000 });
    expect(api.system.getStorageSummary).toHaveBeenCalled();
    const payload = api.students.create.mock.calls[0][0] as any;
    expect(payload.data.displayName).toBe('李新同学');
    expect(payload.data.gender).toBeNull();
    expect(payload.data.fromDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(payload.guard.expectedRevision).toBe(7);
    for (const k of Object.keys(payload.data)) {
      expect(['displayName', 'gender', 'classId', 'fromDate', 'identifiers']).toContain(k);
    }
  });

  it('StudentDetailPage：无考试记录显示明确空态而不展示假成绩、context 含 studentId；有缺失分数时趋势以 null 断线且可点开来源抽屉', async () => {
    api.students.get.mockResolvedValue(okRes({
      id: 's-empty', displayName: '无考记录生', gender: null, status: 'ACTIVE', mergedIntoId: null,
      currentClassId: null, currentClassName: null, examCount: 0, followupCount: 0, revision: 1,
      identifiers: [{ id: 'id1', studentId: 's-empty', issuer: '学校', kind: 'STUDENT_NO', valueText: '0099', validFrom: null, validTo: null, examId: null, verified: false }],
      memberships: [], notes: []
    }));
    api.analysis.studentProfile.mockResolvedValue(okRes({
      studentId: 's-empty', displayName: '无考记录生', dataRevision: 7, metricVersion: '1.0.0',
      memberships: [], records: [], followups: []
    }));

    const first = renderAt(<StudentDetailPage />, '/students/:id', '/students/s-empty');
    await screen.findByText('无考记录生 · 个人成长档案');
    expect(screen.getByText(/暂无该生的历史考试或该指标成绩记录/)).toBeTruthy();
    expect(screen.getByText(/该生暂无考试参与或成绩记录（不代表 0 分）/)).toBeTruthy();
    expect(screen.getByText(/尚未导入逐题\/历史学科分析数据/)).toBeTruthy();
    expect(screen.getByText(/至少需要 2 次|需要至少 2 次考试记录/)).toBeTruthy();
    expect(screen.getByText('0099')).toBeTruthy();
    expect(screen.getByText('未验证')).toBeTruthy();
    expect(screen.queryAllByTestId('echarts-instance')).toHaveLength(0);
    expect(first.container.textContent).not.toMatch(/\b\d{2}\.\d+\b/);

    await waitFor(() => {
      const ctx = useContextStore.getState().pageContext;
      expect(ctx.pageId).toBe('student-detail');
      expect(ctx.studentId).toBe('s-empty');
    });

    const profileArg = api.analysis.studentProfile.mock.calls[0][0] as any;
    expect(profileArg.studentId).toBe('s-empty');
    expect(profileArg.scope).toEqual({ examIds: [], populationMode: 'EXAM_PARTICIPANTS' });

    cleanup();

    // Second scenario: three exams with middle exam ABSENT -> null breakpoint, and click opens real SourceDrawer.
    const scoreMath = (status: string, pointsU: number | null, sourceRefId: string | null) => ({
      metricId: 'm-math', metricCode: 'subject:math:raw', displayName: '数学成绩', kind: 'SUBJECT', subjectCode: 'math',
      scoreBasis: 'RAW', maxU: 1000000, pointsU, valueStatus: status, quality: 'VERIFIED',
      scoreRate: pointsU === null ? null : (pointsU / 1000000) * 100, sourceRefId,
      ranks: [{ cohortId: 'co1', scopeType: 'SCHOOL', scopeLabel: '校排', populationKey: 'SCHOOL:1', rankValue: status === 'VALID' ? 5 : null, status: status === 'VALID' ? 'VALID' : status, validCount: 100, countBasis: 'COMPUTED_COMPLETE', sourceRefId }]
    });
    const records = [
      { examId: 'ex1', examName: '第一次月考', examDate: '2026-09-01', historicalClassId: 'c1', classLabel: '高二1班', selectionGroup: null, participationState: 'PARTICIPATING', scores: [scoreMath('VALID', 800000, 'src-cell-1')] },
      { examId: 'ex2', examName: '第二次月考', examDate: '2026-10-01', historicalClassId: 'c1', classLabel: '高二1班', selectionGroup: null, participationState: 'ABSENT', scores: [scoreMath('ABSENT', null, null)] },
      { examId: 'ex3', examName: '第三次月考', examDate: '2026-11-01', historicalClassId: 'c2', classLabel: '高二2班', selectionGroup: null, participationState: 'PARTICIPATING', scores: [scoreMath('VALID', 900000, 'src-cell-3')] }
    ];
    api.students.get.mockResolvedValue(okRes({
      id: 's-real', displayName: '真实趋势生', gender: null, status: 'ACTIVE', mergedIntoId: null,
      currentClassId: 'c2', currentClassName: '高二2班', examCount: 3, followupCount: 0, revision: 1,
      identifiers: [], memberships: [{ id: 'cm2', studentId: 's-real', classId: 'c2', className: '高二2班', fromDate: '2026-10-15', toDate: null, selectionGroup: null, status: 'ACTIVE' }], notes: []
    }));
    api.analysis.studentProfile.mockResolvedValue(okRes({
      studentId: 's-real', displayName: '真实趋势生', dataRevision: 9, metricVersion: '1.0.0', memberships: [], records, followups: []
    }));
    api.analysis.source.mockResolvedValue(okRes({
      id: 'src-cell-1', sourceKind: 'DIRECT_CELL', sheetName: '成绩汇总', cellRange: 'C2', columnLabel: '数学', fileDisplayName: 'exam1.xlsx', links: []
    }));

    renderAt(<StudentDetailPage />, '/students/:id', '/students/s-real');
    await screen.findByText('真实趋势生 · 个人成长档案');
    await waitFor(() => expect(screen.getAllByTestId('echarts-instance').length).toBeGreaterThanOrEqual(1));

    const trendOption = JSON.parse(screen.getAllByTestId('echarts-instance')[0].getAttribute('data-option')!);
    expect(trendOption.series[0].data).toEqual([80, null, 90]);
    expect(trendOption.series[0].connectNulls).toBe(false);

    fireEvent.click(screen.getByTestId('echarts-click-0'));
    await waitFor(() => expect(api.analysis.source).toHaveBeenCalledWith({ sourceRefId: 'src-cell-1' }));
    expect(await screen.findByText(/成绩汇总 ! C2/)).toBeTruthy();

    // Pure model checks: rank axis inverted and missing rank in selected scope never cross-falls back to another scope.
    const rankModel = buildStudentTrendModel(records, 'subject:math:raw', 'RANK', 'CLASS');
    expect(rankModel.option.yAxis.inverse).toBe(true);
    expect(rankModel.option.series[0].data).toEqual([null, null, null]);
  });

  it('DashboardPage：新库无数据展示引导卡片、考试/班级选择器及导入/建考跳转', async () => {
    api.classes.list.mockResolvedValue(okRes({ items: [{ id: 'c1', name: '高一1班', status: 'ACTIVE' }], total: 1 }));
    api.exams.list.mockResolvedValue(okRes({ items: [], total: 0 }));
    api.analysis.dashboard.mockResolvedValue(okRes({
      workspaceId: 'w1', dataRevision: 3, generatedAt: '', classId: null, latestExamId: null, baselineExamId: null,
      hasData: false,
      cards: [
        { key: 'validCount', label: '有效人数', value: null, unit: '人', hint: '暂无有效成绩数据', status: 'EMPTY' },
        { key: 'meanScoreRate', label: '平均得分率', value: null, unit: '%', hint: '暂无', status: 'EMPTY' }
      ],
      trend: [], attention: { total: 0, items: [] },
      coverage: { overallPercent: null, complete: 0, partial: 0, missing: 0 }
    }));

    renderAt(
      <DashboardPage />,
      '/dashboard',
      '/dashboard',
      <>
        <Route path="/data" element={<LocationProbe />} />
        <Route path="/exams" element={<LocationProbe />} />
      </>
    );

    await screen.findByTestId('dashboard-empty-guide');
    expect(screen.getByText('班主任工作台')).toBeTruthy();
    expect(screen.getByText('尚未有可用于工作台的有效成绩数据')).toBeTruthy();

    fireEvent.click(screen.getByTestId('dashboard-import-btn'));
    await screen.findByTestId('location-probe');
    expect(screen.getByTestId('location-probe').textContent).toBe('/data');
  });

  it('ClassAnalysisPage：阈值修改触发带 thresholds 的 classStats 重算，均分 null 显示 —，COMMON_STUDENTS 与无学校来源数据提示正确', async () => {
    api.classes.list.mockResolvedValue(okRes({ items: [{ id: 'c1', name: '高三1班', status: 'ACTIVE' }], total: 1 }));
    api.exams.list.mockResolvedValue(okRes({ items: [{ id: 'e1', name: '高三一模', examDate: '2026-03-01', status: 'ACTIVE' }], total: 1 }));
    api.analysis.classStats.mockImplementation(async (input: any) => {
      const pass = input.thresholds?.pass ?? 60;
      return okRes({
        classId: input.scope.classIds?.[0] || null,
        examId: input.scope.examIds?.[0] || 'e1',
        dataRevision: 15, metricVersion: '1.0.0', populationMode: input.scope.populationMode,
        memberChanges: { commonCount: 38, currentOnlyCount: 2, previousOnlyCount: 1 },
        items: [{
          metricId: 'mt1', metricCode: 'total:source:general', displayName: '总分', subjectCode: null, maxU: 7500000,
          scoreBasis: 'SOURCE_COMPOSITE', validCount: 40, knownAbsentCount: 2, notSelectedCount: 1,
          meanU: null, minU: null, maxValueU: null, meanScoreRate: null, stddevU: null,
          passRate: pass === 60 ? 50 : 80, excellentRate: 10, lowRate: 5,
          histogram: [{ label: '0-60%', minU: 0, maxU: 4500000, count: pass === 60 ? 20 : 8 }],
          thresholds: { pass, excellent: 80, low: 30, basis: 'SCORE_RATE' }
        }],
        trend: [], warnings: []
      });
    });

    renderAt(<ClassAnalysisPage />, '/class', '/class?classId=c1&examId=e1');
    await waitFor(() => expect(screen.getAllByText('总分').length).toBeGreaterThan(0));

    const row = screen.getByText('total:source:general').closest('tr')!;
    expect(row.textContent).toContain('—'); // meanU=null shows — not 0
    expect(row.textContent).toContain('50.0%');

    fireEvent.change(screen.getByTestId('threshold-pass'), { target: { value: '70' } });
    await waitFor(() => {
      const calls = api.analysis.classStats.mock.calls;
      const last = calls[calls.length - 1][0] as any;
      expect(last.thresholds).toEqual({ pass: 70, excellent: 80, low: 30 });
    });
    await waitFor(() => expect(screen.getByText('total:source:general').closest('tr')!.textContent).toContain('80.0%'));

    fireEvent.click(screen.getByText('共同学生 COMMON_STUDENTS'));
    await screen.findByTestId('common-students-notice');
    expect(screen.getByTestId('common-students-notice').textContent).toContain('仅统计各次均有有效成绩的共同学生');
    await waitFor(() => {
      const calls = api.analysis.classStats.mock.calls;
      const last = calls[calls.length - 1][0] as any;
      expect(last.scope.populationMode).toBe('COMMON_STUDENTS');
    });

    expect(screen.getByTestId('no-school-compare-alert').textContent).toContain('当前没有可比的同口径学校来源统计，系统不虚构横向对比');
  });
});
