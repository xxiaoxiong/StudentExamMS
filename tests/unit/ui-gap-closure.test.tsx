// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { ConfigProvider } from 'antd';
import { ExamsPage } from '../../src/renderer/pages/exams/ExamsPage';
import { ExamDetailPage } from '../../src/renderer/pages/exams/ExamDetailPage';
import { SettingsPage } from '../../src/renderer/pages/settings/SettingsPage';
import { useContextStore } from '../../src/renderer/stores/context';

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
vi.mock('echarts-for-react', () => ({ default: (props: any) => <div data-testid="echarts-instance" data-option={JSON.stringify(props.option)} /> }));

const okRes = (data: any) => ({ ok: true, data, requestId: 't' });
const fn = (data: any) => vi.fn(async (_input?: any) => okRes(data));
const CLASSES = [{ id: 'c1', name: '高二1班' }];

const EXAMS = [
  { id: 'e3', name: '历史月考三', examDate: '2026-11-25', examType: '历史考试', status: 'ACTIVE', hasHistorySubject: true, hasHistoryScores: true, metricCode: 'subject:history:raw', metricBasis: 'RAW', maxU: null, maxPoints: null, maxConfirmed: false, validCount: 3, absentCount: 0, participantCount: 3, expectedCount: 3, unknownCount: 0, questionStatus: 'NONE', questionCount: 0, rankAvailable: false, revision: 1 },
  { id: 'eMath', name: '数学周测', examDate: '2026-10-25', examType: 'EXAM', status: 'ACTIVE', hasHistorySubject: false, hasHistoryScores: false, metricCode: null, metricBasis: null, maxU: null, maxPoints: null, maxConfirmed: false, validCount: 0, absentCount: 0, participantCount: 2, expectedCount: 2, unknownCount: 0, questionStatus: 'NONE', questionCount: 0, rankAvailable: false, revision: 1 },
  { id: 'e2', name: '历史月考二', examDate: '2026-10-20', examType: '历史考试', status: 'ACTIVE', hasHistorySubject: true, hasHistoryScores: true, metricCode: 'subject:history:raw', metricBasis: 'RAW', maxU: 1000000, maxPoints: 100, maxConfirmed: true, validCount: 2, absentCount: 1, participantCount: 3, expectedCount: 3, unknownCount: 0, questionStatus: 'COMPLETE', questionCount: 2, rankAvailable: true, revision: 1 }
];

function overview() {
  return {
    examId: 'e2', examName: '历史月考二', examDate: '2026-10-20', classId: 'c1', className: '高二1班', hasHistory: true, dataRevision: 7,
    metric: { metricCode: 'subject:history:raw', displayName: '历史原始分', scoreBasis: 'RAW', maxU: 1000000, maxPoints: 100, maxConfirmed: true, meanPoints: 72.5, meanScoreRate: 72.5, validCount: 2, absentCount: 1, notSelectedCount: 0, unknownCount: 0, expectedCount: 3, histogram: [{ label: '70-79', count: 1, minU: 700000, maxU: 800000 }, { label: '80-89', count: 1, minU: 800000, maxU: 900000 }], thresholds: {} },
    comparison: { available: true, reason: null, baselineExamId: 'e1', baselineExamName: '历史月考一', baselineExamDate: '2026-09-20', metricKey: 'subject:history:raw:SCORE_RATE', populationMode: 'COMMON_STUDENTS', commonStudentCount: 3, baseOnlyCount: 0, currentOnlyCount: 0, improveCount: 1, declineCount: 1, flatCount: 0, comparableCount: 2, notComparableCount: 1, deltaRate: 2.5, deltaPoints: 2.5 },
    cohorts: [], practice: { questionCount: 2, questionStatus: 'COMPLETE', confirmedTypeTags: 1, confirmedKnowledgeTags: 1, rankAvailable: true, coverage: { score: { available: 2, expected: 3, complete: false }, rank: { available: 2, expected: 3, status: 'COMPLETE' }, questions: { status: 'COMPLETE' }, tags: { confirmedType: 1, confirmedKnowledge: 1, proposed: 1 } } },
    todos: []
  };
}

function createApiMock() {
  const compareItems = [
    { studentId: 's1', studentName: '学生甲', currentStatus: 'VALID', metrics: { 'subject:history:raw:SCORE_RATE': { baseValue: 60, currentValue: 75, delta: 15, unit: 'pp', direction: 'IMPROVE', comparability: 'COMPARABLE', reasons: ['同口径得分率可比'] } } },
    { studentId: 's2', studentName: '学生乙', currentStatus: 'VALID', metrics: { 'subject:history:raw:SCORE_RATE': { baseValue: 80, currentValue: 70, delta: -10, unit: 'pp', direction: 'DECLINE', comparability: 'COMPARABLE', reasons: ['同口径得分率可比'] } } },
    { studentId: 's3', studentName: '学生丙', currentStatus: 'ABSENT', metrics: { 'subject:history:raw:SCORE_RATE': { baseValue: 0, currentValue: null, delta: null, unit: 'pp', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['当前考试缺考，不算退步'] } } }
  ];
  return {
    system: {
      getStorageSummary: fn({ dataRevision: 7 }),
      getSettings: fn({ thresholds: { pass: 60, excellent: 80, low: 30 } }),
      updateSettings: fn({ dataRevision: 8 }),
      selectSavePath: fn({ canceled: true }),
      getAboutInfo: fn({
        appVersion: '2.0.0', buildId: '2.0.0+bb3f93138d0a-modified', commit: 'bb3f93138d0a', commitDirty: true,
        mode: 'PACKAGED', userDataDir: 'C:\\Demo\\config', workspaceDir: 'C:\\Demo\\workspace', workspaceId: 'ws-1',
        electron: '37.10.3', chrome: '138.0.0.0', node: '22.21.1'
      }),
      getAccessLockStatus: fn({ enabled: false, unlocked: true }),
      getStorageInfo: fn({
        workspaceDir: 'C:\\Demo\\workspace', workspaceId: 'ws-1', dbSizeBytes: 1024, diskFreeBytes: 1024 ** 3 * 10,
        summary: { dataRevision: 7, counts: { student: 1, exam: 2, score_fact: 2, question_score: 2, followup: 0 } }
      }),
      getDiagnostics: fn({ lines: ['[info] runtime_ready'] })
    },
    classes: { list: fn({ items: CLASSES, total: 1, page: 1, pageSize: 100 }) },
    exams: { create: fn({ item: { id: 'new-e' }, dataRevision: 8 }), coverage: fn({ examId: 'e2', participantRecords: 3, matchedStudents: 3, effectiveParticipants: 3, knownAbsent: 1, items: [{ key: 'score:history', label: '历史原始分', kind: 'SCORE', subjectCode: 'history', metricCode: 'subject:history:raw', expectedCount: 3, availableCount: 2, knownMissing: 0, unverifiedCount: 0, verificationStatus: 'PARTIAL' }], summary: { complete: 0, partial: 1, missing: 0, unverified: 0 }, dataRevision: 7 }) },
    imports: { listBatches: fn({ items: [{ id: 'batch123456789', kind: 'EXAM', state: 'COMMITTED', commitRevision: 5, createdAt: '2026-10-20T08:00:00.000Z' }], total: 1, page: 1, pageSize: 50 }), getBatch: fn({ id: 'batch123456789' }), previewUndo: fn({ canUndo: true, undoToken: 'u1', affectedCount: 3, dependencies: [], warnings: [], summary: '可安全撤回' }), commitUndo: fn({ dataRevision: 9 }) },
    analysis: {
      historyExamList: fn({ items: EXAMS, total: 3, dataRevision: 7, latestHistoryExamId: 'e3' }),
      historyExamOverview: fn(overview()),
      historyCompare: fn({ comparable: true, reasons: ['同口径'], baselineExamId: 'e1', currentExamId: 'e2', classId: 'c1', metricKey: 'subject:history:raw:SCORE_RATE', metricBase: 'subject:history:raw', populationMode: 'COMMON_STUDENTS', commonStudentCount: 3, baseOnlyCount: 0, currentOnlyCount: 0, improveCount: 1, declineCount: 1, flatCount: 0, comparableCount: 2, notComparableCount: 1, items: compareItems, total: 3, page: 1, pageSize: 200, dataRevision: 7 }),
      getHistoryAttentionRules: fn({ items: [{ id: 'history-rate-drop', name: '历史得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true, subjectCode: 'history' }], legacyRules: [{ id: 'rate-drop', name: '得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE' }], dataRevision: 7 }),
      saveHistoryAttentionRules: fn({ rules: [], dataRevision: 8 })
    },
    questions: {
      historyAnalysis: fn({
        subjectCode: 'history', total: 2, dataRevision: 7,
        items: [
          { id: 'q1', displayNumber: 'Q1', maxU: 400000, validCount: 2, expectedParticipantCount: 3, meanU: 275000, scoreRate: 68.8, lossU: 250000, sumMaxU: 800000, sumPointsU: 550000, nonFullCount: 2, absentCount: 1, notSelectedCount: 0, unverifiedCount: 0, verificationState: 'VERIFIED', tags: [{ tagId: 't1', namespace: 'QUESTION_TYPE', role: 'PRIMARY', status: 'CONFIRMED', label: '选择题', code: 'choice' }], sourceRefIds: ['sr2'] },
          { id: 'q2', displayNumber: 'Q2', maxU: 600000, validCount: 2, expectedParticipantCount: 3, meanU: 450000, scoreRate: 75, lossU: 300000, sumMaxU: 1200000, sumPointsU: 900000, nonFullCount: 2, absentCount: 1, notSelectedCount: 0, unverifiedCount: 0, verificationState: 'VERIFIED', tags: [{ tagId: 't2', namespace: 'KNOWLEDGE', role: 'SECONDARY', status: 'CONFIRMED', label: '近代史', code: 'modern' }], sourceRefIds: ['sr2'] }
        ],
        studentScores: []
      }),
      setType: fn({ dataRevision: 8 })
    },
    knowledge: {
      catalog: fn([
        { id: 't1', namespace: 'QUESTION_TYPE', code: 'choice', label: '选择题', active: true, taxonomyVersion: 'v1' },
        { id: 't2', namespace: 'KNOWLEDGE', code: 'modern', label: '近代史', active: true, taxonomyVersion: 'v1' },
        { id: 't3', namespace: 'KNOWLEDGE', code: 'timeline', label: '时间线/时序', active: true, taxonomyVersion: 'v1' }
      ]),
      upsertTag: fn({ dataRevision: 8 }),
      archiveTag: fn({ dataRevision: 8 }),
      map: fn({ dataRevision: 8 })
    },
    followups: { list: fn({ items: [], total: 0, page: 1, pageSize: 100, dataRevision: 7 }) }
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
  useContextStore.setState({ classes: CLASSES, classExams: [{ id: 'e1', name: '历史月考一', examDate: '2026-09-20' }, { id: 'e2', name: '历史月考二', examDate: '2026-10-20' }], recentClassId: 'c1', recentExamId: 'e2', activeScope: { classId: null, className: '', examId: null, examName: null, examDate: null } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('V2 exam / settings UI closure', () => {
  it('ExamsPage lists history status/max/valid/coverage, marks math-only exam missing history, and creates history-only empty exam', async () => {
    renderAt(<ExamsPage />, '/exams', '/exams?classId=c1', <Route path="/exams/:id" element={<LocationProbe />} />);
    expect(await screen.findByText('历史月考三')).toBeTruthy();
    expect(screen.getByText('数学周测')).toBeTruthy();
    expect(screen.getByText('缺历史数据')).toBeTruthy();
    expect(screen.getAllByText('满分待确认').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('已齐（2 题）')).toBeTruthy();
    fireEvent.click(screen.getByTestId('exams-import-btn'));
    await waitFor(() => expect(screen.getByTestId('location-probe').textContent).toBe('/exams/import?classId=c1'));
  });

  it('ExamsPage quick create empty exam sends only history subject + metric', async () => {
    renderAt(<ExamsPage />, '/exams', '/exams?classId=c1', <Route path="/exams/:id" element={<LocationProbe />} />);
    await screen.findByText('历史月考三');
    fireEvent.click(screen.getByRole('button', { name: '创建空考试' }));
    expect(await screen.findByText('创建空历史考试')).toBeTruthy();
    fireEvent.change(screen.getByTestId('create-exam-name'), { target: { value: '历史十二月月考' } });
    fireEvent.click(screen.getByRole('button', { name: '创建并补充数据' }));
    await waitFor(() => expect(api.exams.create).toHaveBeenCalled());
    const payload = (api.exams.create as any).mock.calls[0][0].data;
    expect(payload.subjects).toEqual([{ subjectCode: 'history', maxRawU: null }]);
    expect(payload.metrics).toHaveLength(1);
    expect(payload.metrics[0].metricCode).toBe('subject:history:raw');
    expect(payload.metrics[0].maxU).toBeNull();
  });

  it('Exam workspace single scope: overview -> students compare -> questions loss -> knowledge -> data', async () => {
    renderAt(<ExamDetailPage />, '/exams/:id', '/exams/e2?classId=c1');
    expect(await screen.findByTestId('exam-workspace-header')).toBeTruthy();
    expect(screen.getByTestId('exam-workspace-header').textContent).toContain('历史月考二');
    expect(screen.getByTestId('exam-workspace-header').textContent).toContain('满分 100 分 · 已确认');
    await waitFor(() => expect(screen.getByTestId('exam-tab-overview')).toBeTruthy());
    expect(screen.getByText('历史成绩分布')).toBeTruthy();
    expect(screen.getByText(/共同可比 2 人/)).toBeTruthy();
    const ovCall = (api.analysis.historyExamOverview as any).mock.calls[0][0];
    expect(ovCall).toMatchObject({ examId: 'e2', classId: 'c1' });
    fireEvent.click(screen.getByRole('tab', { name: '学生表现' }));
    await waitFor(() => expect(screen.getByTestId('exam-tab-students')).toBeTruthy());
    expect(await screen.findByText(/\+15pp/)).toBeTruthy();
    expect(screen.getByText(/-10pp/)).toBeTruthy();
    expect(screen.getByText(/当前考试缺考，不算退步/)).toBeTruthy();
    const cmpCall = (api.analysis.historyCompare as any).mock.calls[0][0];
    expect(cmpCall.currentExamId).toBe('e2');
    expect(cmpCall.populationMode).toBe('COMMON_STUDENTS');
    fireEvent.click(screen.getByRole('tab', { name: '题目分析' }));
    await waitFor(() => expect(screen.getByTestId('exam-tab-questions')).toBeTruthy());
    expect(await screen.findByText('Q1')).toBeTruthy();
    expect(screen.getByText('Q2')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '知识与讲评' }));
    await waitFor(() => expect(screen.getByTestId('exam-tab-knowledge')).toBeTruthy());
    expect(await screen.findByText('近代史')).toBeTruthy();
    expect(screen.getByText(/待确认标签建议/)).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '数据详情' }));
    await waitFor(() => expect(screen.getByTestId('exam-tab-data')).toBeTruthy());
    expect(await screen.findByText('历史原始分')).toBeTruthy();
    expect(screen.getByText('导入批次与安全撤回（高级）')).toBeTruthy();
  });

  it('Settings history resources templates only add missing history dimension tags and rules show legacy disabled read-only', async () => {
    renderAt(<SettingsPage />, '/settings', '/settings?tab=resources&sub=tags');
    expect(await screen.findByText('历史教学资料：题型 / 知识点 / 教学维度')).toBeTruthy();
    await screen.findByText('选择题');
    fireEvent.click(screen.getByRole('button', { name: '按历史学科维度模板补充' }));
    await waitFor(() => expect(api.knowledge.upsertTag).toHaveBeenCalled());
    const added = (api.knowledge.upsertTag as any).mock.calls.map((c: any[]) => c[0].data.code);
    expect(added).not.toContain('timeline');
    expect(added).toEqual(expect.arrayContaining(['historical_source', 'causal_compare', 'material_analysis', 'argumentation']));
    expect((api.knowledge.upsertTag as any).mock.calls.every((c: any[]) => c[0].data.subjectCode === 'history')).toBe(true);
  });

  it('Settings history rules keep legacy non-history rules isolated and save only history rules', async () => {
    renderAt(<SettingsPage />, '/settings', '/settings?tab=rules');
    expect(await screen.findByText('历史关注规则（仅历史学科，自动提示需教师复核）')).toBeTruthy();
    await waitFor(() => expect(screen.getByDisplayValue('历史得分率明显下降（同口径）')).toBeTruthy());
    expect(screen.getByText('非历史 · 已停用（只读保留）')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存历史规则' }));
    await waitFor(() => expect(api.analysis.saveHistoryAttentionRules).toHaveBeenCalled());
    const payload = (api.analysis.saveHistoryAttentionRules as any).mock.calls[0][0];
    expect(payload.rules.every((r: any) => r.subjectCode === 'history')).toBe(true);
  });

  it('Settings diagnostics About panel shows version, build id, mode and local paths without developer-only data revision', async () => {
    renderAt(<SettingsPage />, '/settings', '/settings?tab=data&sub=security');
    const about = await screen.findByTestId('about-info');
    await waitFor(() => expect(about.textContent).toContain('2.0.0+bb3f93138d0a-modified'));
    expect(about.textContent).toContain('2.0.0');
    expect(about.textContent).toContain('安装/打包版');
    expect(about.textContent).toContain('C:\\Demo\\workspace');
    expect(about.textContent).toContain('bb3f93138d0a');
    expect(about.textContent).not.toContain('数据版本');
    expect(api.system.getAboutInfo).toHaveBeenCalled();
  });
});
