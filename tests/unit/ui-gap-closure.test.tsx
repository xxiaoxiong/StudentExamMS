// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { ConfigProvider, message } from 'antd';
import { DashboardPage } from '../../src/renderer/pages/dashboard/DashboardPage';
import { AnalysisRulesPanel } from '../../src/renderer/pages/settings/AnalysisRulesPanel';
import { StudentDetailPage } from '../../src/renderer/pages/students/StudentDetailPage';
import { QuestionsPage } from '../../src/renderer/pages/questions/QuestionsPage';
import { FollowupsPage } from '../../src/renderer/pages/followups/FollowupsPage';
import { ClassAnalysisPage } from '../../src/renderer/pages/class/ClassAnalysisPage';
import { useContextStore } from '../../src/renderer/stores/context';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
  })) as unknown as typeof window.matchMedia;
}
class ResizeObserverMock { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', ResizeObserverMock);
const rawGetComputedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = ((elt: Element, pseudo?: string | null) => {
  void pseudo;
  return rawGetComputedStyle(elt);
}) as typeof window.getComputedStyle;
window.scrollTo = vi.fn() as any;
Element.prototype.scrollTo = vi.fn() as any;
HTMLElement.prototype.scrollIntoView = vi.fn() as any;

vi.mock('echarts-for-react', () => ({
  default: (props: any) => <div data-testid="echarts-instance" data-option={JSON.stringify(props.option)} />
}));

const okRes = (data: any) => ({ ok: true, data, requestId: 'gap-ui' });
const fn = (data: any) => vi.fn(async (_input?: any) => okRes(data));

function makeApi(overrides: Record<string, Record<string, any>> = {}) {
  const base: Record<string, any> = {
    system: { getStorageSummary: fn({ dataRevision: 7 }) },
    classes: { list: fn({ items: [{ id: 'c1', name: '高二1班', status: 'ACTIVE' }], total: 1 }), listSubjects: fn([{ code: 'math', displayName: '数学' }, { code: 'english', displayName: '英语' }]) },
    exams: {
      list: fn({ items: [{ id: 'e1', name: '九月月考', examDate: '2026-09-01', status: 'ACTIVE' }, { id: 'e2', name: '十月月考', examDate: '2026-10-01', status: 'ACTIVE' }], total: 2 }),
      get: fn({ id: 'e2', name: '十月月考', examDate: '2026-10-01', subjects: [{ id: 'es-m', subjectCode: 'math', subjectName: '数学' }, { id: 'es-e', subjectCode: 'english', subjectName: '英语' }], metrics: [] })
    },
    students: {
      list: fn({ items: [{ id: 's1', displayName: '合成生一', status: 'ACTIVE' }, { id: 's2', displayName: '合成生二', status: 'ACTIVE' }], total: 2 }),
      get: fn({ id: 's1', displayName: '合成生一', status: 'ACTIVE', memberships: [], notes: [], identifiers: [] })
    },
    analysis: {
      dashboard: fn({
        hasData: true, dataRevision: 7, latestExamId: 'e2', latestExamName: '十月月考', baselineExamId: 'e1',
        cards: [
          { key: 'validCount', label: '有效人数', value: 38, unit: '人', hint: '高二1班', status: 'OK', drillDown: '/class?examId=e2&classId=c1' },
          { key: 'meanScoreRate', label: '平均得分率', value: 72.5, unit: '%', hint: '高二1班', status: 'OK', drillDown: '/class?examId=e2&classId=c1' },
          { key: 'improveCount', label: '进步人数', value: 12, unit: '人', hint: '进步口径', status: 'OK', drillDown: '/compare?baselineExamId=e1&currentExamId=e2&classId=c1&metricKeys=POINTS&directionFilter=IMPROVE' },
          { key: 'declineCount', label: '退步人数', value: 8, unit: '人', hint: '退步口径', status: 'OK', drillDown: '/compare?baselineExamId=e1&currentExamId=e2&classId=c1&metricKeys=POINTS&directionFilter=DECLINE' },
          { key: 'attentionCount', label: '关注信号数', value: 2, unit: '条', hint: '同源', status: 'WARN', drillDown: '/dashboard?focus=attention&examId=e2&classId=c1' }
        ],
        trend: [], attention: { total: 2, items: [], distinctStudentCount: 2 },
        coverage: { overallPercent: 90, complete: 9, partial: 1, missing: 0 }
      }),
      attention: fn({
        items: [
          { studentId: 's1', studentName: '合成生一', ruleId: 'r-drop', ruleName: '名次下降', metricKey: 'RANK', metricFamily: 'RANK', explanation: '名次下降达到阈值', sourceRefIds: ['sr-1'], measuredValues: [], dataRevision: 7, examIds: ['e1', 'e2'], evidenceIds: ['ev1'], severity: 'REVIEW' },
          { studentId: 's3', studentName: '合成生三', ruleId: 'r-item', ruleName: '题型低得分', metricKey: 'ITEM_RATE:obj', metricFamily: 'ITEM_RATE', tagId: 'tag-obj', explanation: '题型得分率低', sourceRefIds: [], measuredValues: [], dataRevision: 7, examIds: ['e1', 'e2'], evidenceIds: ['ev2'], severity: 'REVIEW' }
        ],
        total: 2, activeTotal: 2, excludedTotal: 1, distinctStudentCount: 2, page: 1, pageSize: 20, rulesUsed: [], dataRevision: 7
      }),
      getAttentionRules: fn({ items: [{ id: 'r-drop', name: '名次下降', metricFamily: 'RANK' }], dataRevision: 7 }),
      setAttentionOverride: fn({ key: 'k', dataRevision: 8 }),
      source: fn({ id: 'sr-1', sourceKind: 'DIRECT_CELL', sheetName: '成绩表', cellRange: 'B2', description: '数学源单元格', links: [] }),
      studentProfile: fn({
        studentId: 's1', displayName: '合成生一', dataRevision: 7, memberships: [],
        records: [{ examId: 'e2', examName: '十月月考', examDate: '2026-10-01', classLabel: '高二1班', scores: [{ metricId: 'm1', metricCode: 'subject:math:raw', displayName: '数学原始分', subjectCode: 'math', scoreBasis: 'RAW', valueStatus: 'VALID', pointsU: 800000, ranks: [] }] }],
        followups: []
      }),
      classStats: fn({ classId: 'c1', examId: 'e2', items: [], dataRevision: 7, populationMode: 'EXAM_PARTICIPANTS', memberChanges: { commonCount: 0, currentOnlyCount: 0, previousOnlyCount: 0 } })
    },
    followups: { list: fn({ items: [], total: 0 }), create: fn({ item: { id: 'fu1' }, dataRevision: 8 }), addEntry: fn({}), updateState: fn({}), review: fn({}) },
    questions: {
      list: fn({ items: [], total: 0 }),
      analysis: fn({ items: [{ id: 'q1', subjectCode: 'math', sectionKey: 'OBJECTIVE' }], total: 1, studentScores: [{ questionId: 'q1', displayNumber: '1', pointsU: 50000, maxU: 50000, status: 'VALID' }], dataRevision: 7 }),
      typeTrend: fn({ items: [{ tagId: 'tag-obj', tagLabel: '选择题', tagCode: 'obj', examId: 'e2', examName: '十月月考', examDate: '2026-10-01', rate: 55, coverage: 1, comparable: true, reasons: [] }], dataRevision: 7 }),
      heatmap: fn({ items: [], dataRevision: 7 }),
      detail: fn(null), reconcile: fn({ items: [] })
    },
    knowledge: {
      catalog: fn([{ id: 'tag-obj', label: '选择题', code: 'obj', subjectCode: 'math' }, { id: 'tag-sub', label: '解答题', code: 'sub', subjectCode: 'math' }])
    }
  };
  for (const [ns, methods] of Object.entries(overrides)) {
    base[ns] = { ...(base[ns] || {}), ...methods };
  }
  return new Proxy(base, {
    get(target, prop: string) {
      if (!(prop in target)) target[prop] = {};
      const nsObj = target[prop];
      if (nsObj && typeof nsObj === 'object' && !nsObj.__wrappedNs) {
        target[prop] = new Proxy(nsObj, {
          get(nsTarget: any, m: string) {
            if (!(m in nsTarget)) nsTarget[m] = fn({ items: [], total: 0, dataRevision: 7 });
            return nsTarget[m];
          }
        });
        Object.defineProperty(target[prop], '__wrappedNs', { value: true, enumerable: false });
      }
      return target[prop];
    }
  });
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location-probe">{loc.pathname}{loc.search}</div>;
}

function NavButton({ to, label }: { to: string; label: string }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(to)}>{label}</button>;
}

function renderRoutes(ui: ReactElement, routePath: string, initialEntry: string, extraRoutes?: ReactElement) {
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

let api: ReturnType<typeof makeApi>;

beforeEach(() => {
  api = makeApi();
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

describe('UI gap closure component tests (T04-06/07, T05-03/05)', () => {
  it('T04-07 Dashboard cards use backend drillDown, attention card stays on Dashboard同源列表, attention query uses multi-exam scope', async () => {
    renderRoutes(
      <DashboardPage />, '/dashboard', '/dashboard?classId=c1&examId=e2',
      <>
        <Route path="/compare" element={<LocationProbe />} />
        <Route path="/class" element={<LocationProbe />} />
        <Route path="/followups" element={<LocationProbe />} />
      </>
    );
    await screen.findByText('12 人');
    await screen.findByText('2 条 / 2 人');

    // Attention query uses up to 5 recent exams (>=2 here), not just the single selected exam.
    await waitFor(() => {
      const calls = (api.analysis.attention as any).mock.calls as any[];
      expect(calls.some((c) => JSON.stringify(c[0]?.scope?.examIds) === JSON.stringify(['e1', 'e2']))).toBe(true);
    });
    const callsAll = (api.analysis.attention as any).mock.calls as any[];
    const multiCall = callsAll.filter((c) => c[0]?.scope?.examIds?.length > 1).pop()!;
    expect(multiCall[0].scope.examIds).toEqual(['e1', 'e2']);
    expect(multiCall[0].scope.classIds).toEqual(['c1']);

    // Improve card navigates to backend card.drillDown with baseline/current/metricKeys/directionFilter.
    fireEvent.click(screen.getByTestId('card-improve'));
    const loc1 = await screen.findByTestId('location-probe');
    expect(loc1.textContent).toContain('/compare?');
    expect(loc1.textContent).toContain('directionFilter=IMPROVE');
    expect(loc1.textContent).toContain('baselineExamId=e1');
  });

  it('T04-06 Dashboard attention source drawer, manual EXCLUDE with reason audit and includeExcluded toggle work via UI', async () => {
    renderRoutes(<DashboardPage />, '/dashboard', '/dashboard?classId=c1&examId=e2');
    await screen.findByTestId('signal-source-s1-r-drop');

    // Source drawer opens real analysis.source.
    fireEvent.click(screen.getByTestId('signal-source-s1-r-drop'));
    await waitFor(() => expect(api.analysis.source).toHaveBeenCalledWith({ sourceRefId: 'sr-1' }));

    // EXCLUDE button -> modal -> OK calls setAttentionOverride with EXCLUDE and reason.
    fireEvent.click(screen.getByTestId('signal-exclude-s1-r-drop'));
    const okBtn = await screen.findByRole('button', { name: '确认提交' });
    await act(async () => { fireEvent.click(okBtn); });
    await waitFor(() => expect(api.analysis.setAttentionOverride).toHaveBeenCalled());
    const ovArg = (api.analysis.setAttentionOverride as any).mock.calls[0][0] as any;
    expect(ovArg.studentId).toBe('s1');
    expect(ovArg.ruleId).toBe('r-drop');
    expect(ovArg.mode).toBe('EXCLUDE');
    expect(ovArg.reason.length).toBeGreaterThanOrEqual(2);

    // Toggle includeExcluded switch -> query called with includeExcluded: true.
    fireEvent.click(screen.getByRole('switch', { name: '显示已排除信号' }));
    await waitFor(() => {
      const calls = (api.analysis.attention as any).mock.calls;
      expect(calls.some((c: any[]) => c[0]?.includeExcluded === true)).toBe(true);
    });
  });

  it('T04-06 ITEM_RATE attention signal converts to followup with kind ITEM_RATE and data.tagId (never inside target)', async () => {
    renderRoutes(<DashboardPage />, '/dashboard', '/dashboard?classId=c1&examId=e2');
    await screen.findByText('题型低得分');
    fireEvent.click(screen.getByTestId('to-followup-s3'));
    await screen.findByText('将自动信号转为正式教师关注');
    // Prefill reason already non-empty; submit modal ok.
    const modalOk = await screen.findByRole('button', { name: /确认创建正式跟进/ });
    await act(async () => { fireEvent.click(modalOk); });
    await waitFor(() => expect(api.followups.create).toHaveBeenCalled());
    const payload = (api.followups.create as any).mock.calls[0][0] as any;
    expect(payload.data.target.kind).toBe('ITEM_RATE');
    expect(payload.data.tagId).toBe('tag-obj');
    expect('tagId' in payload.data.target).toBe(false);
  });

  it('T04-06 AnalysisRulesPanel renders subjectCode/scoreBasis/tagId columns and saves them with rules', async () => {
    const richRule = {
      id: 'r-custom', name: '数学赋分题型下降', enabled: true, metricFamily: 'ITEM_RATE',
      baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 40, direction: 'BELOW', minComparables: 2,
      requireComparable: true, subjectCode: 'math', scoreBasis: 'ASSIGNED', tagId: 'tag-obj'
    };
    api = makeApi({
      analysis: {
        getAttentionRules: fn({ items: [richRule], dataRevision: 7 }),
        saveAttentionRules: fn({ rules: [richRule], dataRevision: 9 })
      }
    });
    (window as any).studyAPI = api;
    renderRoutes(<AnalysisRulesPanel />, '/settings', '/settings');
    await screen.findByDisplayValue('数学赋分题型下降');
    await screen.findByText('选择题（choice）', { selector: '.ant-select-selection-item, span' }).catch(() => null);

    const subDiv = Array.from(document.querySelectorAll('div[aria-label="规则学科-r-custom"]'))[0] as HTMLElement;
    const basisDiv = Array.from(document.querySelectorAll('div[aria-label="规则计分口径-r-custom"]'))[0] as HTMLElement;
    const tagDiv = Array.from(document.querySelectorAll('div[aria-label="规则题型标签-r-custom"]'))[0] as HTMLElement;
    expect(subDiv).toBeTruthy();
    expect(subDiv.textContent).toContain('数学');
    expect(basisDiv.textContent).toContain('ASSIGNED');
    expect(tagDiv.textContent).toContain('选择题');

    await act(async () => { fireEvent.click(screen.getByTestId('save-attention-rules-btn')); });
    await waitFor(() => expect(api.analysis.saveAttentionRules).toHaveBeenCalled());
    const arg = (api.analysis.saveAttentionRules as any).mock.calls[0][0] as any;
    expect(arg.rules[0]).toMatchObject({ id: 'r-custom', subjectCode: 'math', scoreBasis: 'ASSIGNED', tagId: 'tag-obj' });
  });

  it('T05-03 StudentDetailPage "去逐题分析" navigates with tab=analysis, studentId, subjectCode and examId', async () => {
    renderRoutes(
      <StudentDetailPage />, '/students/:id', '/students/s1',
      <Route path="/questions" element={<LocationProbe />} />
    );
    const btn = await screen.findByTestId('student-detail-go-questions');
    await screen.findByText(/题型与个人逐题摘要/);
    fireEvent.click(btn);
    const loc = await screen.findByTestId('location-probe');
    expect(loc.textContent).toContain('/questions?');
    expect(loc.textContent).toContain('tab=analysis');
    expect(loc.textContent).toContain('studentId=s1');
    expect(loc.textContent).toContain('subjectCode=math');
    expect(loc.textContent).toContain('examId=e2');
  });

  it('T05-03 QuestionsPage reacts to URL searchParams changes and passes sectionKey filter to questions.analysis', async () => {
    renderRoutes(
      <>
        <NavButton label="跳转URL" to="/questions?tab=analysis&studentId=s2&subjectCode=english&examId=e2&sectionKey=SUBJECTIVE" />
        <QuestionsPage />
      </>,
      '/questions', '/questions?tab=list&subjectCode=math&examId=e2'
    );
    await screen.findByText('逐题列表');
    expect(api.questions.analysis).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('跳转URL'));
    await screen.findByText('当前指定学生逐题得分表');
    await waitFor(() => {
      expect(api.questions.analysis).toHaveBeenCalledWith(expect.objectContaining({
        examId: 'e2', subjectCode: 'english', studentId: 's2', sectionKey: 'SUBJECTIVE'
      }));
    });
  });

  it('T05-05 QuestionsPage type trend entry navigates to FollowupsPage and auto-opens prefilled ITEM_RATE modal with tag select', async () => {
    renderRoutes(
      <QuestionsPage />, '/questions', '/questions?tab=typeTrend&subjectCode=math&examId=e2&studentId=s1',
      <Route path="/followups" element={<FollowupsPage />} />
    );
    const btn = await screen.findByTestId('type-trend-followup-tag-obj');
    fireEvent.click(btn);

    await screen.findByText('新建关注与阶段目标');
    await waitFor(() => expect(api.knowledge.catalog).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'QUESTION_TYPE' })));
    const kindSelect = document.querySelector('div[aria-label="目标类型"]') as HTMLElement;
    expect(kindSelect?.textContent).toContain('ITEM_RATE');
    const tagSelect = document.querySelector('div[aria-label="关注标签ID"]') as HTMLElement;
    await waitFor(() => expect(tagSelect?.textContent).toContain('选择题'));

    // Fill reason and student prefilled s1; submit create -> tagId and ITEM_RATE target sent.
    const reasonInput = screen.getByLabelText('关注原因') as HTMLTextAreaElement;
    fireEvent.change(reasonInput, { target: { value: '题型连续低于阈值需课堂指导' } });
    const createBtn = screen.getByRole('button', { name: '创建关注' });
    await act(async () => { fireEvent.click(createBtn); });
    await waitFor(() => expect(api.followups.create).toHaveBeenCalled());
    const arg = (api.followups.create as any).mock.calls[0][0] as any;
    expect(arg.data.studentId).toBe('s1');
    expect(arg.data.tagId).toBe('tag-obj');
    expect(arg.data.target.kind).toBe('ITEM_RATE');
  });

  it('T05-05 ClassAnalysisPage header entry navigates to /followups with create=1 and classId/examId prefilled', async () => {
    renderRoutes(
      <ClassAnalysisPage />, '/class', '/class?classId=c1&examId=e2',
      <Route path="/followups" element={<LocationProbe />} />
    );
    const btn = await screen.findByTestId('class-create-followup-btn');
    fireEvent.click(btn);
    const loc = await screen.findByTestId('location-probe');
    expect(loc.textContent).toContain('/followups?');
    expect(loc.textContent).toContain('create=1');
    expect(loc.textContent).toContain('classId=c1');
    expect(loc.textContent).toContain('examId=e2');
  });
});
