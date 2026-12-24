import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { callApi } from '../api';
import { useContextStore, type ScopeNamedItem } from '../stores/context';
import { HISTORY_RAW_METRIC, type HistoryScope } from '../../shared/history-domain';

export interface ResolvedHistoryScope {
  classId: string | null;
  className: string;
  classIds: string[];
  examId: string | null;
  examName: string | null;
  examDate: string | null;
  baselineExamId: string | null;
  classes: ScopeNamedItem[];
  classExams: ScopeNamedItem[];
  latestHistoryExamId: string | null;
  scope: HistoryScope;
  loading: boolean;
  error: unknown;
  resetNotice: string | null;
  setClass: (classId: string) => void;
  setExam: (examId: string | null) => void;
  setBaseline: (baselineExamId: string | null) => void;
  refetchExams: () => void;
}

/**
 * V2 unified scope resolver: URL search params are authoritative for the page's explicit object,
 * persisted recent legal class/exam are the default, and stale/invalid params are explicitly reset
 * to the current class's latest history exam. Query keys include resolved scope + dataRevision.
 */
export function useHistoryScope(opts?: { requireExam?: boolean }): ResolvedHistoryScope {
  const requireExam = opts?.requireExam !== false;
  const [searchParams, setSearchParams] = useSearchParams();
  const classes = useContextStore((s) => s.classes);
  const recentClassId = useContextStore((s) => s.recentClassId);
  const recentExamId = useContextStore((s) => s.recentExamId);
  const setRecentScope = useContextStore((s) => s.setRecentScope);
  const setActiveScope = useContextStore((s) => s.setActiveScope);
  const setClassExams = useContextStore((s) => s.setClassExams);
  const setGlobalClassId = useContextStore((s) => s.setGlobalClassId);

  const urlClassId = searchParams.get('classId');
  const urlExamId = searchParams.get('examId');
  const urlBaseline = searchParams.get('baselineExamId');
  const [stickyResetNotice, setStickyResetNotice] = useState<string | null>(null);

  const classId = useMemo(() => {
    const validIds = new Set(classes.map((c) => c.id));
    if (urlClassId && validIds.has(urlClassId)) return urlClassId;
    if (recentClassId && validIds.has(recentClassId)) return recentClassId;
    return classes[0]?.id || null;
  }, [classes, urlClassId, recentClassId]);

  const classExamsQ = useQuery({
    queryKey: ['history', 'examList', classId || 'ALL'],
    enabled: Boolean(classId),
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.historyExamList({ classId: classId || undefined }))
  });

  const fetchedExams: ScopeNamedItem[] = useMemo(() => {
    const items = Array.isArray(classExamsQ.data?.items) ? classExamsQ.data.items : [];
    return items.map((e: any) => ({ id: e.id, name: e.name, examDate: e.examDate, examType: e.examType }));
  }, [classExamsQ.data]);
  const latestHistoryExamId: string | null = classExamsQ.data?.latestHistoryExamId ?? null;

  useEffect(() => {
    if (classId && classExamsQ.data) {
      setClassExams(fetchedExams, latestHistoryExamId);
    }
  }, [classId, classExamsQ.data, fetchedExams, latestHistoryExamId, setClassExams]);

  const examIdsInClass = useMemo(() => new Set(fetchedExams.map((e) => e.id)), [fetchedExams]);

  let resolvedExamId: string | null = null;
  let resetNotice: string | null = null;
  if (requireExam) {
    if (urlExamId) {
      if (classExamsQ.isLoading || !classExamsQ.data) {
        resolvedExamId = urlExamId;
      } else if (examIdsInClass.has(urlExamId)) {
        resolvedExamId = urlExamId;
      } else {
        resetNotice = '所选考试不在当前班级或已不可用，已切换到最近的历史考试';
        resolvedExamId = (recentExamId && examIdsInClass.has(recentExamId) && recentExamId !== urlExamId ? recentExamId : null)
          || (latestHistoryExamId && examIdsInClass.has(latestHistoryExamId) ? latestHistoryExamId : null)
          || fetchedExams[0]?.id || null;
      }
    } else if (classExamsQ.data) {
      resolvedExamId = (recentExamId && examIdsInClass.has(recentExamId) ? recentExamId : null)
        || (latestHistoryExamId && examIdsInClass.has(latestHistoryExamId) ? latestHistoryExamId : null)
        || fetchedExams[0]?.id || null;
    }
  } else if (urlExamId) {
    resolvedExamId = urlExamId;
  }

  const resolvedExam = useMemo(
    () => fetchedExams.find((e) => e.id === resolvedExamId) || null,
    [fetchedExams, resolvedExamId]
  );
  const resolvedClass = useMemo(() => classes.find((c) => c.id === classId) || null, [classes, classId]);
  const resolvedBaselineId = urlBaseline || null;

  // Persist legal scope and explicitly reset invalid URL params (双向一致).
  useEffect(() => {
    if (urlExamId && requireExam && classExamsQ.data && !examIdsInClass.has(urlExamId)) {
      setStickyResetNotice('所选考试不在当前班级或已不可用，已切换到最近的历史考试');
    }
    if (urlClassId && classes.length > 0 && urlClassId !== classId) {
      setStickyResetNotice('所选班级不存在或已归档，已切换到可用班级');
    }
  }, [urlExamId, urlClassId, requireExam, classExamsQ.data, examIdsInClass, classes.length, classId]);

  useEffect(() => {
    if (!classes.length || !classId) return;
    if (urlClassId === classId) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('classId', classId);
      if (urlExamId && !classExamsQ.isLoading && !classExamsQ.data) next.delete('examId');
      return next;
    }, { replace: true });
  }, [classes.length, classId, urlClassId]);

  useEffect(() => {
    if (!classId) return;
    if (requireExam) {
      if (!resolvedExamId || classExamsQ.isLoading || !classExamsQ.data) return;
      const nextExam = examIdsInClass.has(resolvedExamId) ? resolvedExamId : (latestHistoryExamId || fetchedExams[0]?.id || null);
      if (urlExamId === nextExam && urlClassId === classId) {
        setRecentScope(classId, nextExam);
        return;
      }
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('classId', classId);
        if (nextExam) next.set('examId', nextExam); else next.delete('examId');
        return next;
      }, { replace: true });
      setRecentScope(classId, nextExam);
    } else {
      setRecentScope(classId, urlExamId || recentExamId || null);
    }
  }, [classId, resolvedExamId, classExamsQ.isLoading, classExamsQ.data, requireExam]);

  useEffect(() => {
    setGlobalClassId(classId || null);
    setActiveScope({
      classId: classId || null,
      className: resolvedClass?.name || (classId ? '当前班级' : '全部班级'),
      examId: resolvedExamId || null,
      examName: resolvedExam?.name || (resolvedExamId ? '当前考试' : null),
      examDate: resolvedExam?.examDate || null
    });
  }, [classId, resolvedClass?.name, resolvedExamId, resolvedExam?.name, resolvedExam?.examDate]);

  const setClass = (nextClassId: string) => {
    setStickyResetNotice(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('classId', nextClassId);
      next.delete('examId');
      next.delete('baselineExamId');
      return next;
    }, { replace: true });
    setRecentScope(nextClassId, null);
  };

  const setExam = (nextExamId: string | null) => {
    setStickyResetNotice(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (nextExamId) next.set('examId', nextExamId); else next.delete('examId');
      return next;
    }, { replace: true });
    if (nextExamId) setRecentScope(classId, nextExamId);
  };

  const setBaseline = (baselineExamId: string | null) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (baselineExamId) next.set('baselineExamId', baselineExamId); else next.delete('baselineExamId');
      return next;
    }, { replace: true });
  };

  const scope: HistoryScope = useMemo(() => ({
    ...(classId ? { classIds: [classId] } : {}),
    ...(resolvedExamId ? { examId: resolvedExamId } : {}),
    ...(resolvedBaselineId ? { baselineExamId: resolvedBaselineId } : {}),
    metricCode: HISTORY_RAW_METRIC,
    populationMode: 'EXAM_PARTICIPANTS'
  }), [classId, resolvedExamId, resolvedBaselineId]);

  const refetchRef = useRef(classExamsQ.refetch);
  refetchRef.current = classExamsQ.refetch;

  return {
    classId: classId || null,
    className: resolvedClass?.name || '全部班级',
    classIds: classId ? [classId] : [],
    examId: resolvedExamId || null,
    examName: resolvedExam?.name || null,
    examDate: resolvedExam?.examDate || null,
    baselineExamId: resolvedBaselineId,
    classes,
    classExams: fetchedExams,
    latestHistoryExamId,
    scope,
    loading: classExamsQ.isLoading,
    error: classExamsQ.error,
    resetNotice: resetNotice || stickyResetNotice || (urlClassId && classes.length > 0 && urlClassId !== classId ? '所选班级不存在或已归档，已切换到可用班级' : null),
    setClass,
    setExam,
    setBaseline,
    refetchExams: () => { void refetchRef.current(); }
  };
}
