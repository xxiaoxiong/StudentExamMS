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

interface AppContextState {
  workspaceId: string;
  dataRevision: number;
  globalClassId: string | null;
  globalExamId: string | null;
  globalSubjectCode: string;
  pageContext: PageContext;
  pageScrollPositions: Record<string, number>;
  setWorkspace: (workspaceId: string, dataRevision: number) => void;
  setDataRevision: (r: number, exact?: boolean) => void;
  setGlobalClassId: (id: string | null) => void;
  setGlobalExamId: (id: string | null) => void;
  setGlobalSubjectCode: (code: string) => void;
  setPageContext: (ctx: PageContext) => void;
  setScrollPosition: (key: string, top: number) => void;
}

const initialPageContext: PageContext = {
  pageId: 'dashboard',
  workspaceId: 'initializing',
  filters: {},
  dataRevision: 0,
  capturedAt: new Date().toISOString()
};

export const useContextStore = create<AppContextState>((set) => ({
  workspaceId: 'initializing',
  dataRevision: 0,
  globalClassId: null,
  globalExamId: null,
  globalSubjectCode: '',
  pageContext: initialPageContext,
  pageScrollPositions: {},
  setWorkspace: (workspaceId, dataRevision) => set({ workspaceId, dataRevision }),
  setDataRevision: (r, exact = false) => set((s) => ({ dataRevision: exact || r > s.dataRevision ? Math.max(0, r) : s.dataRevision })),
  setGlobalClassId: (globalClassId) => set({ globalClassId }),
  setGlobalExamId: (globalExamId) => set({ globalExamId }),
  setGlobalSubjectCode: (globalSubjectCode) => set({ globalSubjectCode }),
  setPageContext: (pageContext) => set({ pageContext }),
  setScrollPosition: (key, top) => set((s) => ({ pageScrollPositions: { ...s.pageScrollPositions, [key]: top } }))
}));

/** Register live page context with AppShell/AI panel; filters and entity selection are frozen at send time. */
export function useRegisterPageContext(input: PageContextInput): void {
  const workspaceId = useContextStore((s) => s.workspaceId);
  const dataRevision = useContextStore((s) => s.dataRevision);
  const setPageContext = useContextStore((s) => s.setPageContext);
  const serialized = JSON.stringify({
    ...input,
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
