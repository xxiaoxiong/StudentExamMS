// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup, act } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { ConfigProvider } from 'antd';
import { DashboardPage } from '../../src/renderer/pages/dashboard/DashboardPage';
import { StudentsPage } from '../../src/renderer/pages/students/StudentsPage';
import { StudentDetailPage } from '../../src/renderer/pages/students/StudentDetailPage';
import { FollowupsPage } from '../../src/renderer/pages/followups/FollowupsPage';
import { useContextStore } from '../../src/renderer/stores/context';
import { useHistoryScope } from '../../src/renderer/hooks/useHistoryScope';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn()
  })) as unknown as typeof window.matchMedia;
}
class ResizeObserverMock { observe() {} unobserve() {} disconnect() {} }
vi.stubGlobal('ResizeObserver', ResizeObserverMock);
const rawGetComputedStyle = window.getComputedStyle.bind(window);
window.getComputedStyle = ((elt: Element, pseudo?: string | null) => { void pseudo; return rawGetComputedStyle(elt); }) as typeof window.getComputedStyle;
window.scrollTo = vi.fn() as any;
Element.prototype.scrollTo = vi.fn() as any;
HTMLElement.prototype.scrollIntoView = vi.fn() as any;
vi.mock('echarts-for-react', () => ({
  default: (props: any) => <div data-testid="echarts-instance" data-option={JSON.stringify(props.option)} />
}));

const okRes = (data: any) => ({ ok: true, data, requestId: 't' });
const fn = (data: any) => vi.fn(async (_input?: any) => okRes(data));

const CLASSES = [{ id: 'c1', name: '高二1班' }, { id: 'c2', name: '高二2班' }];

function createApiMock() {
  return {
    system: {
      getStorageSummary: fn({ dataRevision: 7 }),
      getSettings: fn({ thresholds: { pass: 60, excellent: 80, low: 30 } }),
      updateSettings: fn({ dataRevision: 8 }),
      selectSavePath: fn({ canceled: true }),
      initialize: fn({ workspaceId: 'ws-1', dataRevision: 7 })
    },
    classes: { list: fn({ items: CLASSES, total: 2, page: 1, pageSize: 200 }) },
    students: {
      list: fn({ items: [{ id: 's1', displayName: '学生甲' }], total: 1, page: 1, pageSize: 200 }),
      get: fn({ id: 's1', displayName: '学生甲', status: 'ACTIVE', identifiers: [{ id: 'id1', kind: 'CANDIDATE_NO', valueText: '2026000001', verified: true }], memberships: [{ id: 'm1', className: '高二1班', classId: 'c1', fromDate: '2025-09-01', toDate: null }] })
    },
    analysis: {
      historyDashboard: fn({
        workspaceId: 'ws-1', dataRevision: 7, generatedAt: '2026-12-23T00:00:00.000Z', hasData: true,
        scope: { subject: 'history', subjectName: '历史', classId: 'c1', className: '高二1班', classIds: ['c1'], examId: 'e2', examName: '历史月考二', examDate: '2026-10-20', metricCode: 'subject:history:raw', metricBasis: 'RAW', maxU: 1000000, maxPoints: 100, maxConfirmed: true, populationMode: 'EXAM_PARTICIPANTS' },
        metrics: { validCount: 2, expectedCount: 3, absentCount: 1, unknownCount: 0, notSelectedCount: 0, meanPoints: 72.5, meanScoreRate: 72.5, maxPoints: 100, maxStatus: 'CONFIRMED', baselineExamId: 'e1', baselineExamName: '历史月考一', deltaRate: 2.5, deltaUnit: 'pp', comparisonAvailable: true, comparisonReason: null, improveCount: 1, declineCount: 1, flatCount: 0, comparableCount: 2, notComparableCount: 1, reviewCount: 1 },
        attendee: { validCount: 2, expectedCount: 3 },
        trend: [{ examId: 'e1', examName: '历史月考一', examDate: '2026-09-20', meanRate: 46.7, meanPoints: 46.7, validCount: 3, maxPoints: 100, maxConfirmed: true }, { examId: 'e2', examName: '历史月考二', examDate: '2026-10-20', meanRate: 72.5, meanPoints: 72.5, validCount: 2, maxPoints: 100, maxConfirmed: true }],
        practice: { questionCount: 2, questionStatus: 'COMPLETE', confirmedTypeTags: 1, confirmedKnowledgeTags: 0, rankAvailable: true, coverage: { score: { available: 2, expected: 3, complete: false }, rank: { available: 2, expected: 3, status: 'COMPLETE' }, questions: { status: 'COMPLETE' }, tags: { confirmedType: 1, confirmedKnowledge: 0, proposed: 1 } } },
        attention: { activeTotal: 1, distinctStudentCount: 1, items: [] },
        todos: [{ kind: 'REVIEW_SIGNAL', title: '复核 学生乙', detail: '历史得分率明显下降：-10pp', targetExamId: 'e2', targetStudentId: 's2', targetRoute: '/students/s2?examId=e2', severity: 'WARN' }],
        recentExams: [{ id: 'e2', name: '历史月考二', examDate: '2026-10-20', examType: 'EXAM', status: 'ACTIVE', hasHistorySubject: true, hasHistoryScores: true, metricCode: 'subject:history:raw', metricBasis: 'RAW', maxU: 1000000, maxPoints: 100, maxConfirmed: true, validCount: 2, absentCount: 1, participantCount: 3, expectedCount: 3, unknownCount: 0, questionStatus: 'COMPLETE', questionCount: 2, rankAvailable: true, revision: 1 }]
      }),
      historyExamList: fn({ items: [{ id: 'e1', name: '历史月考一', examDate: '2026-09-20', examType: 'EXAM' }, { id: 'e2', name: '历史月考二', examDate: '2026-10-20', examType: 'EXAM' }], total: 2, dataRevision: 7, latestHistoryExamId: 'e2' }),
      historyStudents: fn({
        items: [{
          id: 's1', displayName: '学生甲', currentClassName: '高二1班',
          latest: { examId: 'e2', valueStatus: 'VALID' }, latestValid: { examId: 'e2', examName: '历史月考二', examDate: '2026-10-20', points: 75, maxPoints: 100, maxConfirmed: true, valueStatus: 'VALID' },
          deltaRate: 15, deltaPoints: null, comparisonReason: null, rank: 4, rankScope: 'SCHOOL', rankPopulationN: 100,
          reviewSignals: [{ ruleId: 'history-rank-drop', ruleName: '历史校排名明显下降', explanation: '下降 6 名' }], followupOpenCount: 0, followupLatestState: null
        }],
        total: 1, page: 1, pageSize: 50, reviewCount: 1, dataRevision: 7
      }),
      historyStudentTimeline: fn({
        studentId: 's1', displayName: '学生甲', currentClassId: 'c1', currentClassName: '高二1班', dataRevision: 7,
        records: [
          { examId: 'e1', examName: '历史月考一', examDate: '2026-09-20', historicalClassId: 'c1', participationState: 'PARTICIPATING', metricCode: 'subject:history:raw', metricBasis: 'RAW', pointsU: 600000, points: 60, maxU: 1000000, maxPoints: 100, maxConfirmed: true, valueStatus: 'VALID', scoreRate: 60, rank: 10, rankScope: 'SCHOOL', rankCohortLabel: '全体历史考生', rankPopulationN: 100, sourceRefId: 'sr1', quality: 'VERIFIED' },
          { examId: 'e2', examName: '历史月考二', examDate: '2026-10-20', historicalClassId: 'c1', participationState: 'PARTICIPATING', metricCode: 'subject:history:raw', metricBasis: 'RAW', pointsU: 750000, points: 75, maxU: 1000000, maxPoints: 100, maxConfirmed: true, valueStatus: 'VALID', scoreRate: 75, rank: 4, rankScope: 'SCHOOL', rankCohortLabel: '全体历史考生', rankPopulationN: 100, sourceRefId: 'sr2', quality: 'VERIFIED' }
        ],
        latest: { examId: 'e2', examName: '历史月考二', points: 75, maxPoints: 100, valueStatus: 'VALID' },
        previousComparable: { examId: 'e1', examName: '历史月考一', points: 60, maxPoints: 100 },
        deltaRate: 15, deltaPoints: 15, comparisonReason: null,
        followups: [{ id: 'f1', state: 'OPEN', reason: '材料题失分，计划讲评', metricRef: 'subject:history:raw', target: { kind: 'SCORE_RATE' } }],
        warnings: []
      }),
      source: fn({ id: 'sr2', sourceKind: 'DIRECT_CELL', sheetName: '历史', cellRange: 'B2', fileDisplayName: '历史成绩.xlsx', description: '合成来源' })
    },
    questions: {
      historyAnalysis: fn({
        subjectCode: 'history', total: 2, items: [
          { id: 'q1', displayNumber: 'Q1', maxU: 400000, validCount: 2, expectedParticipantCount: 3, meanU: 275000, scoreRate: 68.8, lossU: 250000, nonFullCount: 2, absentCount: 1, notSelectedCount: 0, unverifiedCount: 0, verificationState: 'VERIFIED', tags: [{ tagId: 't1', namespace: 'QUESTION_TYPE', role: 'PRIMARY', status: 'CONFIRMED', label: '选择题', code: 'choice' }], sourceRefIds: ['sr2'] },
          { id: 'q2', displayNumber: 'Q2', maxU: 600000, validCount: 2, expectedParticipantCount: 3, meanU: 450000, scoreRate: 75, lossU: 300000, nonFullCount: 2, absentCount: 1, notSelectedCount: 0, unverifiedCount: 0, verificationState: 'VERIFIED', tags: [{ tagId: 't2', namespace: 'KNOWLEDGE', role: 'SECONDARY', status: 'PROPOSED', label: '近代史', code: 'modern' }], sourceRefIds: ['sr2'] }
        ],
        studentScores: [
          { questionId: 'q1', displayNumber: 'Q1', pointsU: 300000, maxU: 400000, status: 'VALID', quality: 'VERIFIED' },
          { questionId: 'q2', displayNumber: 'Q2', pointsU: 250000, maxU: 600000, status: 'VALID', quality: 'VERIFIED' }
        ],
        dataRevision: 7
      })
    },
    followups: {
      list: fn({
        items: [{
          id: 'f1', studentId: 's1', studentName: '学生甲', classId: 'c1', examId: 'e1', metricRef: 'subject:history:raw', reason: '材料题失分，计划讲评', target: { kind: 'SCORE_RATE', targetValue: 70 }, state: 'OPEN',
          reviewPreview: { state: 'READY_FOR_REVIEW', message: '已找到可比历史证据', comparison: { delta: 10, unit: 'pp', direction: 'IMPROVE', comparability: 'COMPARABLE' }, baselineExamId: 'e1', reviewExamId: 'e2' }
        }],
        total: 1, page: 1, pageSize: 100, dataRevision: 7
      }),
      review: fn({ followupId: 'f1', state: 'OPEN', baselineExamId: 'e1', reviewExamId: 'e2', comparison: { base: { value: 60 }, current: { value: 75 }, delta: 15, unit: 'pp', direction: 'IMPROVE', comparability: 'COMPARABLE', reasons: ['同口径历史得分率'] }, comparable: true, sufficient: true, teacherDecisionRequired: true, message: '同口径可比：+15pp', reasons: [], evidenceSourceRefs: ['sr2'] }),
      create: fn({ item: { id: 'f2' }, dataRevision: 8 }),
      updateState: fn({ item: {}, dataRevision: 8 }),
      addEntry: fn({ item: {}, dataRevision: 8 })
    },
    exams: { coverage: fn({ items: [], participantRecords: 0, matchedStudents: 0, effectiveParticipants: 0, knownAbsent: 0, dataRevision: 7 }) },
    imports: { listBatches: fn({ items: [], total: 0, page: 1, pageSize: 50 }), getBatch: fn({}) },
    knowledge: { catalog: fn([]) },
    reports: { preview: fn({ snapshotId: 's', rows: [], columns: [], notes: [], warnings: [], totalRows: 0, dataRevision: 7 }), export: fn({}) }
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
  useContextStore.setState({ classes: CLASSES, classExams: [], recentClassId: null, recentExamId: null, activeScope: { classId: null, className: '', examId: null, examName: null, examDate: null } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('V2 UI core pages', () => {
  it('DashboardPage empty clean DB shows single primary import action and no empty card ocean', async () => {
    api.classes.list = fn({ items: [], total: 0, page: 1, pageSize: 200 });
    useContextStore.setState({ classes: [], recentClassId: null, recentExamId: null });
    renderAt(<DashboardPage />, '/dashboard', '/dashboard', <Route path="/exams/import" element={<LocationProbe />} />);
    expect(await screen.findByText('开始分析历史考试')).toBeTruthy();
    expect(screen.getByRole('button', { name: '导入历史成绩' })).toBeTruthy();
    expect(screen.queryByTestId('card-valid-count')).toBeNull();
    expect(screen.queryByTestId('card-mean-score')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '导入历史成绩' }));
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toBe('/exams/import'));
  });

  it('DashboardPage with data renders 4 core metrics, todo, trend and passes history scope', async () => {
    renderAt(<DashboardPage />, '/dashboard', '/dashboard?classId=c1&examId=e2', <Route path="/exams/:id" element={<LocationProbe />} />);
    expect(await screen.findByText('今日工作台')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('card-mean-score').textContent).toContain('72.5'));
    expect(screen.getByTestId('card-valid-count').textContent).toContain('2');
    expect(screen.getByTestId('card-delta').textContent).toContain('+2.5pp');
    expect(screen.getByTestId('card-delta').textContent).toContain('进步');
    expect(screen.getByTestId('card-review').textContent).toContain('1');
    expect(screen.getByTestId('dashboard-todos').textContent).toContain('复核 学生乙');
    expect(screen.getByTestId('echarts-instance')).toBeTruthy();
    const dashCall = (api.analysis.historyDashboard as any).mock.calls[0][0];
    expect(dashCall.scope.metricCode).toBe('subject:history:raw');
    expect(dashCall.scope.classIds).toEqual(['c1']);
    expect(dashCall.scope.examId).toBe('e2');
    fireEvent.click(screen.getByRole('button', { name: '查看本次分析' }));
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toContain('/exams/e2'));
  });

  it('StudentsPage uses historyStudents summary, review filter and jumps to student with scope', async () => {
    renderAt(<StudentsPage />, '/students', '/students?classId=c1&examId=e2', <Route path="/students/:id" element={<LocationProbe />} />);
    expect(await screen.findByText('学生甲')).toBeTruthy();
    expect(screen.getByText('75 / 100')).toBeTruthy();
    expect(screen.getByText('待复核 1')).toBeTruthy();
    expect(screen.getByText(/4 名/)).toBeTruthy();
    expect(screen.getByText(/N=100/)).toBeTruthy();
    const call = (api.analysis.historyStudents as any).mock.calls[0][0];
    expect(call.classId).toBe('c1');
    fireEvent.click(screen.getByTestId('students-review-only'));
    await waitFor(() => expect((api.analysis.historyStudents as any).mock.calls.some((c: any[]) => c[0].reviewOnly === true)).toBe(true));
    expect(await screen.findByText('学生甲')).toBeTruthy();
    fireEvent.click(screen.getAllByText('学生甲')[0]);
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toContain('/students/s1?classId=c1'));
  });

  it('StudentDetailPage shows history trend first, creates followup with history metric, and keeps identity in drawer', async () => {
    renderAt(<StudentDetailPage />, '/students/:id', '/students/s1?classId=c1&examId=e2');
    expect(await screen.findByText('学生甲')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('echarts-instance')).toBeTruthy());
    expect(screen.getByText('75')).toBeTruthy();
    expect(screen.getByText('进步 +15pp')).toBeTruthy();
    expect(screen.queryByText('2026000001')).toBeNull();
    fireEvent.click(screen.getByTestId('student-add-followup'));
    expect(await screen.findByText('添加历史教学跟进')).toBeTruthy();
    fireEvent.change(screen.getByTestId('followup-reason'), { target: { value: '材料题失分，计划讲评并复查' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建跟进' }));
    await waitFor(() => expect(api.followups.create).toHaveBeenCalled());
    const payload = (api.followups.create as any).mock.calls[0][0];
    expect(payload.data.metricRef).toBe('subject:history:raw');
    expect(payload.data.target.subjectCode).toBe('history');
    expect(payload.data.target.kind).toBe('SCORE_RATE');
    fireEvent.click(screen.getByRole('button', { name: '档案与编号' }));
    expect(await screen.findByText('2026000001')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /报\s*告/ }));
    await waitFor(() => expect(api.reports.preview).toHaveBeenCalled());
    const reportArg = (api.reports.preview as any).mock.calls.at(-1)[0];
    expect(reportArg.reportType).toBe('STUDENT');
    expect(reportArg.studentIds).toEqual(['s1']);
    expect(reportArg.scope.examIds).toEqual(['e1', 'e2']);
  });

  it('FollowupsPage shows new comparable evidence and requires explicit teacher decision to resolve', async () => {
    renderAt(<FollowupsPage />, '/followups', '/followups?classId=c1');
    expect(await screen.findByText('有可比新证据')).toBeTruthy();
    expect(screen.getByText('材料题失分，计划讲评')).toBeTruthy();
    expect(api.followups.updateState).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '查看复查' }));
    expect(await screen.findByText('已找到可比的历史证据')).toBeTruthy();
    expect(screen.getAllByText(/\+15pp/).length).toBeGreaterThanOrEqual(1);
    fireEvent.change(screen.getByTestId('followup-decision-note'), { target: { value: '教师确认已改善并完成本次跟进' } });
    fireEvent.click(screen.getByTestId('followup-confirm-complete'));
    await waitFor(() => expect(api.followups.updateState).toHaveBeenCalled());
    const payload = (api.followups.updateState as any).mock.calls[0][0];
    expect(payload.state).toBe('RESOLVED');
    expect(payload.guard.expectedRevision).toBe(7);
    expect(payload.note).toContain('教师确认');
    fireEvent.click(screen.getByTestId('followups-export-btn'));
    await waitFor(() => expect(api.reports.preview).toHaveBeenCalled());
    const reportArg = (api.reports.preview as any).mock.calls.at(-1)[0];
    expect(reportArg.reportType).toBe('FOLLOWUP_SUMMARY');
    expect(Array.isArray(reportArg.scope.examIds)).toBe(true);
    expect(reportArg.scope.examIds).toEqual(['e1', 'e2']);
  });

  it('useHistoryScope resets stale URL exam to current class latest history exam and clears exam on class switch', async () => {
    api.analysis.historyExamList = vi.fn(async (input: any) => okRes({
      items: input?.classId === 'c2'
        ? [{ id: 'e9', name: '二班历史考', examDate: '2026-11-01', examType: 'EXAM' }]
        : [{ id: 'e1', name: '历史月考一', examDate: '2026-09-20', examType: 'EXAM' }, { id: 'e2', name: '历史月考二', examDate: '2026-10-20', examType: 'EXAM' }],
      total: 1, dataRevision: 7,
      latestHistoryExamId: input?.classId === 'c2' ? 'e9' : 'e2'
    }));
    function Probe() {
      const s = useHistoryScope();
      return (
        <div>
          <div data-testid="resolved">{s.classId}|{s.examId}|{s.examName}|{s.resetNotice || ''}</div>
          <button type="button" onClick={() => s.setClass('c2')}>switch-class</button>
          <LocationProbe />
        </div>
      );
    }
    renderAt(<Probe />, '*', '/probe?classId=c1&examId=stale-exam');
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toContain('c1|e2|历史月考二'));
    expect(screen.getByTestId('resolved').textContent).toContain('已切换到最近的历史考试');
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toBe('/probe?classId=c1&examId=e2'));
    fireEvent.click(screen.getByRole('button', { name: 'switch-class' }));
    await waitFor(() => expect(screen.getByTestId('resolved').textContent).toContain('c2|e9|二班历史考'));
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toBe('/probe?classId=c2&examId=e9'));
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  });
});
