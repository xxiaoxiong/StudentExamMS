import { useEffect } from 'react';
import { create } from 'zustand';
import type { PageContext } from '../../shared/contracts/ai';

export interface PageContextInput {
  pageId: PageContext['pageId'];
  studentId?: string;
  classId?: string;
  examId?: string;
  baselineExamId?: string;
  subjectCode?: string;
  metricCode?: string;
  populationKey?: string;
  rankScope?: PageContext['rankScope'];
  filters?: PageContext['filters'];
}

export interface ScopeNamedItem {
  id: string;
  name: string;
  examDate?: string;
  examType?: string;
}

export interface ActiveScopeSummary {
  classId: string | null;
  className: string;
  examId: string | null;
  examName: string | null;
  examDate: string | null;
}

const SCOPE_STORAGE_KEY = 'studytrack.history.scope.v2';

function readPersistedScope(): { recentClassId: string | null; recentExamId: string | null } {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { recentClassId: null, recentExamId: null };
    const raw = window.localStorage.getItem(SCOPE_STORAGE_KEY);
    if (!raw) return { recentClassId: null, recentExamId: null };
    const parsed = JSON.parse(raw) as { recentClassId?: unknown; recentExamId?: unknown };
    return {
      recentClassId: typeof parsed.recentClassId === 'string' ? parsed.recentClassId : null,
      recentExamId: typeof parsed.recentExamId === 'string' ? parsed.recentExamId : null
    };
  } catch {
    return { recentClassId: null, recentExamId: null };
  }
}

function persistScope(recentClassId: string | null, recentExamId: string | null): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(SCOPE_STORAGE_KEY, JSON.stringify({ recentClassId, recentExamId }));
  } catch { /* storage unavailable: keep in-memory only */ }
}

interface AppContextState {
  workspaceId: string;
  dataRevision: number;
  globalClassId: string | null;
  globalExamId: string | null;
  globalSubjectCode: string;
  pageContext: PageContext;
  pageScrollPositions: Record<string, number>;
  /** V2 unified scope store (single source for class/exam lists + recent legal scope). */
  classes: ScopeNamedItem[];
  classExams: ScopeNamedItem[];
  allHistoryExams: ScopeNamedItem[];
  latestHistoryExamId: string | null;
  recentClassId: string | null;
  recentExamId: string | null;
  activeScope: ActiveScopeSummary;
  setWorkspace: (workspaceId: string, dataRevision: number) => void;
  setDataRevision: (r: number, exact?: boolean) => void;
  setGlobalClassId: (id: string | null) => void;
  setGlobalExamId: (id: string | null) => void;
  setGlobalSubjectCode: (code: string) => void;
  setPageContext: (ctx: PageContext) => void;
  setScrollPosition: (key: string, top: number) => void;
  setClasses: (items: ScopeNamedItem[]) => void;
  setClassExams: (items: ScopeNamedItem[], latestHistoryExamId: string | null) => void;
  setAllHistoryExams: (items: ScopeNamedItem[]) => void;
  setRecentScope: (classId: string | null, examId: string | null) => void;
  setActiveScope: (summary: ActiveScopeSummary) => void;
}

const initialPageContext: PageContext = {
  pageId: 'dashboard',
  workspaceId: 'initializing',
  filters: {},
  dataRevision: 0,
  capturedAt: new Date().toISOString()
};

const persisted = readPersistedScope();

export const useContextStore = create<AppContextState>((set, get) => ({
  workspaceId: 'initializing',
  dataRevision: 0,
  globalClassId: null,
  globalExamId: null,
  globalSubjectCode: '',
  pageContext: initialPageContext,
  pageScrollPositions: {},
  classes: [],
  classExams: [],
  allHistoryExams: [],
  latestHistoryExamId: null,
  recentClassId: persisted.recentClassId,
  recentExamId: persisted.recentExamId,
  activeScope: { classId: null, className: '', examId: null, examName: null, examDate: null },
  setWorkspace: (workspaceId, dataRevision) => set({ workspaceId, dataRevision }),
  setDataRevision: (r, exact = false) => set((s) => ({ dataRevision: exact || r > s.dataRevision ? Math.max(0, r) : s.dataRevision })),
  setGlobalClassId: (globalClassId) => set({ globalClassId }),
  setGlobalExamId: (globalExamId) => set({ globalExamId }),
  setGlobalSubjectCode: (globalSubjectCode) => set({ globalSubjectCode }),
  setPageContext: (pageContext) => set({ pageContext }),
  setScrollPosition: (key, top) => set((s) => ({ pageScrollPositions: { ...s.pageScrollPositions, [key]: top } })),
  setClasses: (classes) => set({ classes }),
  setClassExams: (classExams, latestHistoryExamId) => set({ classExams, latestHistoryExamId }),
  setAllHistoryExams: (allHistoryExams) => set({ allHistoryExams }),
  setRecentScope: (recentClassId, recentExamId) => {
    const prev = get();
    if (prev.recentClassId === recentClassId && prev.recentExamId === recentExamId) return;
    persistScope(recentClassId, recentExamId);
    set({ recentClassId, recentExamId });
  },
  setActiveScope: (activeScope) => {
    const prev = get().activeScope;
    if (
      prev.classId === activeScope.classId && prev.className === activeScope.className &&
      prev.examId === activeScope.examId && prev.examName === activeScope.examName && prev.examDate === activeScope.examDate
    ) return;
    set({ activeScope });
  }
}));

/** Register live page context with AppShell/AI panel; filters and entity selection are frozen at send time. */
export function useRegisterPageContext(input: PageContextInput): void {
  const workspaceId = useContextStore((s) => s.workspaceId);
  const dataRevision = useContextStore((s) => s.dataRevision);
  const setPageContext = useContextStore((s) => s.setPageContext);
  const serialized = JSON.stringify({
    ...input,
    subjectCode: input.subjectCode || 'history',
    metricCode: input.metricCode || 'subject:history:raw',
    filters: input.filters || {},
    workspaceId,
    dataRevision
  });
  useEffect(() => {
    const parsed = JSON.parse(serialized) as PageContextInput & { workspaceId: string; dataRevision: number };
    setPageContext({
      ...parsed,
      filters: parsed.filters || {},
      dataRevision: parsed.dataRevision,
      capturedAt: new Date().toISOString()
    });
  }, [serialized, setPageContext]);
}
