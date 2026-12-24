import { useCallback, useEffect, useRef, useState } from 'react';
import { callApi } from '../../api';
import { friendlyError } from '../../utils/format';
import { isBusyPhase } from './import-helpers';

export interface ImportJobController {
  jobId: string | null;
  jobState: any | null;
  jobError: string | null;
  setJobId: (id: string | null) => void;
  setJobState: (st: any) => void;
  setJobError: (msg: string | null) => void;
  refresh: (id?: string | null) => Promise<any>;
  pollUntilStable: (id: string, timeoutMs?: number) => Promise<any>;
  setTargetOnJob: (input: { targetExamId?: string; targetClassId?: string; rosterClassId?: string }) => Promise<any>;
  resolve: (resolutions: any[]) => Promise<any>;
  applyMapping: (input: { fileId?: string; mapping: any; ruleId?: string; allowChangedFingerprint?: boolean }) => Promise<any>;
  saveRule: (mapping: any, ruleName: string) => Promise<any>;
  preview: () => Promise<any>;
  commit: (preview: any) => Promise<any>;
  cancelJob: () => Promise<any>;
  resetJob: () => void;
}

/** Import job state controller: event-driven refresh + polling while worker is busy. */
export function useImportJob(): ImportJobController {
  const [jobId, setJobIdState] = useState<string | null>(null);
  const [jobState, setJobState] = useState<any | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const abortRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; abortRef.current = true; };
  }, []);

  const setJobId = useCallback((id: string | null) => {
    jobIdRef.current = id;
    setJobIdState(id);
  }, []);

  const refresh = useCallback(async (id?: string | null) => {
    const jid = id || jobIdRef.current;
    if (!jid) return null;
    try {
      const st = await callApi<any>(() => window.studyAPI.imports.getState({ jobId: jid }));
      if (mountedRef.current) setJobState(st);
      return st;
    } catch (err) {
      if (mountedRef.current) setJobError(friendlyError(err));
      return null;
    }
  }, []);

  useEffect(() => {
    const events = window.studyAPI?.events;
    if (!events || typeof events.onImportJob !== 'function') return;
    const unsub = events.onImportJob((payload: any) => {
      const current = jobIdRef.current;
      if (!current) return;
      if (payload?.jobId && payload.jobId !== current) return;
      void refresh(current);
    });
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [refresh]);

  useEffect(() => {
    if (!jobId || !isBusyPhase(jobState?.phase)) return;
    const timer = setInterval(() => { void refresh(jobId); }, 1200);
    return () => clearInterval(timer);
  }, [jobId, jobState?.phase, refresh]);

  const pollUntilStable = useCallback(async (id: string, timeoutMs = 120_000) => {
    const start = Date.now();
    abortRef.current = false;
    let st = await refresh(id);
    while (mountedRef.current && !abortRef.current && isBusyPhase(st?.phase) && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 700));
      st = await refresh(id);
    }
    return st;
  }, [refresh]);

  const setTargetOnJob = useCallback(async (input: { targetExamId?: string; targetClassId?: string; rosterClassId?: string }) => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    const res = await callApi<any>(() => window.studyAPI.imports.setTarget({ jobId: jid, ...input }));
    if (res?.phase) setJobState(res); else await refresh(jid);
    if (isBusyPhase(res?.phase)) await pollUntilStable(jid);
    return res;
  }, [pollUntilStable, refresh]);

  const resolve = useCallback(async (resolutions: any[]) => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    const res = await callApi<any>(() => window.studyAPI.imports.resolve({ jobId: jid, resolutions }));
    await pollUntilStable(jid);
    return res;
  }, [pollUntilStable]);

  const applyMapping = useCallback(async (input: { fileId?: string; mapping: any; ruleId?: string; allowChangedFingerprint?: boolean }) => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    const res = await callApi<any>(() => window.studyAPI.imports.applyMapping({ jobId: jid, ...input }));
    if (res && Array.isArray(res.files) && res.phase) setJobState(res);
    await pollUntilStable(jid);
    return res;
  }, [pollUntilStable]);

  const saveRule = useCallback(async (mapping: any, ruleName: string) => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    return callApi<any>(() => window.studyAPI.imports.saveRule({ jobId: jid, mapping, ruleName }));
  }, []);

  const preview = useCallback(async () => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    return callApi<any>(() => window.studyAPI.imports.preview({ jobId: jid }));
  }, []);

  const commit = useCallback(async (previewData: any) => {
    const jid = jobIdRef.current;
    if (!jid) throw new Error('当前没有进行中的导入作业');
    return callApi<any>(() => window.studyAPI.imports.commit({
      jobId: jid, previewToken: previewData.previewToken, expectedRevision: previewData.baseRevision, confirmation: true
    }));
  }, []);

  const cancelJob = useCallback(async () => {
    const jid = jobIdRef.current;
    if (!jid) return null;
    return callApi<any>(() => window.studyAPI.imports.cancel({ jobId: jid }));
  }, []);

  const resetJob = useCallback(() => {
    setJobId(null);
    setJobState(null);
    setJobError(null);
  }, [setJobId]);

  return { jobId, jobState, jobError, setJobId, setJobState, setJobError, refresh, pollUntilStable, setTargetOnJob, resolve, applyMapping, saveRule, preview, commit, cancelJob, resetJob };
}
