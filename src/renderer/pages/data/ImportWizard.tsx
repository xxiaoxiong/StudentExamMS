import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Checkbox, Col, Collapse, Input, InputNumber, Modal, Popconfirm, Progress,
  Radio, Result, Row, Select, Space, Steps, Table, Tag, Typography, message
} from 'antd';
import { DeleteOutlined, FolderOpenOutlined, PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore } from '../../stores/context';
import { friendlyError, formatDateTime } from '../../utils/format';
import { MetricCard, StatusTag } from '../../components/common';
import {
  ADAPTER_LABELS, SELECT_COMMON, SUBJECT_ALIAS_MAP, SUBJECT_MAX_POINTS, colLetter, extractRuleMapping,
  formatBytes, formatDisplayObject, formatLocator, isBusyPhase, normItems, parseJsonSafe, sanitizeMapping
} from './import-shared';

const ACTION_LABEL: Record<string, string> = {
  INSERT: '新增 INSERT', UPDATE: '更新 UPDATE', UNCHANGED: '未变 UNCHANGED', SKIP: '跳过 SKIP'
};

interface PendingSource { token: string; displayName: string; sizeBytes?: number }

interface EditorBindingRow {
  key: string;
  columnIndex: number;
  header: string;
  target: string;
  idKind: string;
  subjectCode: string;
  scoreBasis: string;
  maxScore: string;
  scopeType: string;
  metricCode: string;
  required: boolean;
}

function defaultBindingRows(kind: 'EXAM' | 'ROSTER'): EditorBindingRow[] {
  const base = { idKind: 'CANDIDATE_NO', subjectCode: 'math', scoreBasis: 'RAW', maxScore: '150', scopeType: 'SCHOOL', metricCode: '', required: false };
  if (kind === 'ROSTER') {
    return [
      { ...base, key: 'b-name', columnIndex: 0, header: '姓名', target: 'student.name', required: true },
      { ...base, key: 'b-id', columnIndex: 1, header: '考号', target: 'student.identifier', idKind: 'CANDIDATE_NO' },
      { ...base, key: 'b-cls', columnIndex: 2, header: '班级', target: 'classLabel' }
    ];
  }
  return [
    { ...base, key: 'b-name', columnIndex: 0, header: '姓名', target: 'student.name', required: true },
    { ...base, key: 'b-math', columnIndex: 1, header: '数学', target: 'score', subjectCode: 'math', maxScore: '150' },
    { ...base, key: 'b-chs', columnIndex: 2, header: '语文', target: 'score', subjectCode: 'chinese', maxScore: '150' }
  ];
}

function defaultPasteMapping(kind: 'EXAM' | 'ROSTER') {
  return {
    schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0',
    fileKind: kind === 'ROSTER' ? 'ROSTER' : 'SCORES',
    sheetSelectors: [], headerRows: [0],
    bindings: kind === 'ROSTER' ? [
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['考号'], target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false }
    ] : [
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['数学'], target: 'score', semantic: { kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxScore: '150' }, required: false },
      { columnIndex: 2, headerPath: ['语文'], target: 'score', semantic: { kind: 'SUBJECT', subjectCode: 'chinese', scoreBasis: 'RAW', maxScore: '150' }, required: false }
    ],
    options: { scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED' } }
  };
}

function todayStr(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function ImportWizard(props: {
  onSwitchTab: (tab: string) => void;
  onMetaChange?: (meta: { wizardStep: number; targetKind: string; targetExamId?: string; targetClassId?: string }) => void;
}) {
  const { onSwitchTab, onMetaChange } = props;
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlExamId = searchParams.get('examId') || '';

  const [wizardStep, setWizardStep] = useState(0);
  const [targetKind, setTargetKind] = useState<'EXAM' | 'ROSTER'>('EXAM');
  const [targetExamId, setTargetExamId] = useState<string>(urlExamId);
  const [targetClassId, setTargetClassId] = useState<string>('');

  const [exams, setExams] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);

  const [sources, setSources] = useState<PendingSource[]>([]);
  const [discovering, setDiscovering] = useState(false);

  const [jobId, setJobId] = useState<string | null>(null);
  const [jobState, setJobState] = useState<any>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [cancelBusy, setCancelBusy] = useState(false);

  // Step 1 paste
  const [pasteText, setPasteText] = useState('');
  const [pasteMappingText, setPasteMappingText] = useState(() => JSON.stringify(defaultPasteMapping('EXAM'), null, 2));
  const [pasteLoading, setPasteLoading] = useState(false);

  // Quick create exam / class
  const [examModalOpen, setExamModalOpen] = useState(false);
  const [newExamName, setNewExamName] = useState('');
  const [newExamDate, setNewExamDate] = useState(todayStr());
  const [newExamSubjects, setNewExamSubjects] = useState<string[]>(['chinese', 'math', 'english', 'politics', 'history', 'geography']);
  const [quickExamSaving, setQuickExamSaving] = useState(false);

  const [classModalOpen, setClassModalOpen] = useState(false);
  const [newClassForm, setNewClassForm] = useState({ schoolName: '', academicYear: '2025-2026', grade: '', classCode: '', name: '' });
  const [quickClassSaving, setQuickClassSaving] = useState(false);

  // Step 2 mapping
  const [rules, setRules] = useState<any[]>([]);
  const [editorFileId, setEditorFileId] = useState<string | undefined>(undefined);
  const [editorAdapterId, setEditorAdapterId] = useState('mapped.generic.v1');
  const [editorSheetName, setEditorSheetName] = useState('Sheet1');
  const [editorHeaderRows, setEditorHeaderRows] = useState('0');
  const [editorBindings, setEditorBindings] = useState<EditorBindingRow[]>(() => defaultBindingRows('EXAM'));
  const [mappingBusy, setMappingBusy] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [selectedRuleId, setSelectedRuleId] = useState<string | undefined>(undefined);
  const [ruleBusy, setRuleBusy] = useState(false);
  const [fpWarning, setFpWarning] = useState<{ message: string; mapping: any; fileId?: string; ruleId?: string } | null>(null);
  const [rowStudentSelections, setRowStudentSelections] = useState<Record<string, string>>({});

  // Step 3 resolution & preview
  const [unresolvedData, setUnresolvedData] = useState<{ items: any[]; total: number }>({ items: [], total: 0 });
  const [issueData, setIssueData] = useState<{ items: any[]; total: number }>({ items: [], total: 0 });
  const [step3Loading, setStep3Loading] = useState(false);
  const [resolveBusy, setResolveBusy] = useState(false);
  const [step3Info, setStep3Info] = useState<string | null>(null);
  const [step3Blocker, setStep3Blocker] = useState<any>(null);
  const [checkPreviewInfo, setCheckPreviewInfo] = useState<any>(null);
  const [effectiveIdsText, setEffectiveIdsText] = useState('');

  const [linkModalTarget, setLinkModalTarget] = useState<{ candidateId: string; label: string } | null>(null);
  const [linkSearch, setLinkSearch] = useState('');
  const [linkCandidates, setLinkCandidates] = useState<any[]>([]);

  // Step 4 commit
  const [preview, setPreview] = useState<any>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<{ message: string; stale?: boolean; timeout?: boolean } | null>(null);
  const [previewPageRows, setPreviewPageRows] = useState<any[] | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Step 5 result
  const [commitResult, setCommitResult] = useState<any>(null);

  const jobIdRef = useRef<string | null>(null);
  jobIdRef.current = jobId;
  const mountedRef = useRef(true);
  const pollAbortRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; pollAbortRef.current = true; };
  }, []);

  useEffect(() => {
    if (urlExamId && !targetExamId) setTargetExamId(urlExamId);
  }, [urlExamId]);

  useEffect(() => {
    setPasteMappingText(JSON.stringify(defaultPasteMapping(targetKind), null, 2));
    setEditorBindings(defaultBindingRows(targetKind));
  }, [targetKind]);

  useEffect(() => {
    onMetaChange?.({ wizardStep, targetKind, targetExamId: targetExamId || undefined, targetClassId: targetClassId || undefined });
  }, [wizardStep, targetKind, targetExamId, targetClassId, onMetaChange]);

  const loadTargets = useCallback(async () => {
    try {
      const [exRes, clsRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 }))
      ]);
      const exItems = normItems(exRes).slice().sort((a: any, b: any) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
      setExams(exItems);
      setClasses(normItems(clsRes));
    } catch (err) {
      message.error(friendlyError(err));
    }
  }, []);

  useEffect(() => { void loadTargets(); }, [loadTargets]);

  const loadRules = useCallback(async () => {
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.listRules({ page: 1, pageSize: 100 }));
      setRules(normItems(res));
    } catch { setRules([]); }
  }, []);

  useEffect(() => {
    if (wizardStep === 1) void loadRules();
  }, [wizardStep, loadRules]);

  const refreshJobState = useCallback(async (jid?: string | null) => {
    const id = jid || jobIdRef.current;
    if (!id) return null;
    try {
      const st = await callApi<any>(() => window.studyAPI.imports.getState({ jobId: id }));
      if (mountedRef.current) setJobState(st);
      return st;
    } catch (err) {
      if (mountedRef.current) setJobError(friendlyError(err));
      return null;
    }
  }, []);

  // Subscribe import job progress events + clean up on unmount
  useEffect(() => {
    const events = window.studyAPI?.events;
    if (!events || typeof events.onImportJob !== 'function') return;
    const unsub = events.onImportJob((payload: any) => {
      const currentId = jobIdRef.current;
      if (!currentId) return;
      if (payload && payload.jobId && payload.jobId !== currentId) return;
      void refreshJobState(currentId);
    });
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [refreshJobState]);

  // Poll while busy phase
  useEffect(() => {
    if (!jobId || !isBusyPhase(jobState?.phase)) return;
    const timer = setInterval(() => { void refreshJobState(jobId); }, 1500);
    return () => clearInterval(timer);
  }, [jobId, jobState?.phase, refreshJobState]);

  const pollUntilStable = useCallback(async (id: string, timeoutMs = 120_000) => {
    const start = Date.now();
    pollAbortRef.current = false;
    let st = await refreshJobState(id);
    while (mountedRef.current && !pollAbortRef.current && isBusyPhase(st?.phase) && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 1000));
      st = await refreshJobState(id);
    }
    return st;
  }, [refreshJobState]);

  const applyJobApiResult = async (res: any, id: string) => {
    if (res && Array.isArray(res.files) && res.phase) {
      setJobState(res);
      if (isBusyPhase(res.phase)) await pollUntilStable(id);
    } else {
      const st = await refreshJobState(id);
      if (isBusyPhase(st?.phase)) await pollUntilStable(id);
    }
  };

  const targetLabel = useMemo(() => {
    if (targetKind === 'EXAM') {
      const ex = exams.find((e: any) => e.id === targetExamId);
      return ex ? `${ex.name}（${ex.examDate}）` : targetExamId ? `考试 ID：${targetExamId}` : '未选择目标考试';
    }
    const cl = classes.find((c: any) => c.id === targetClassId);
    return cl ? `班级：${cl.name}` : targetClassId ? `班级 ID：${targetClassId}` : '未选择花名册目标班级';
  }, [targetKind, targetExamId, targetClassId, exams, classes]);

  const pendingTokens = useMemo(() => Array.from(new Set(sources.map((s) => s.token).filter(Boolean))), [sources]);

  const mergeSources = (items: PendingSource[]) => {
    setSources((prev) => {
      const map = new Map<string, PendingSource>();
      for (const s of prev) if (s.token) map.set(s.token, s);
      for (const s of items) if (s.token && !map.has(s.token)) map.set(s.token, s);
      return Array.from(map.values());
    });
  };

  const handleSelectFiles = async () => {
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.selectFiles({}));
      if (res?.canceled) return;
      const items: PendingSource[] = [];
      const files = Array.isArray(res?.files) ? res.files : [];
      for (const f of files) {
        const token = f.fileToken || f.token || (typeof f === 'string' ? f : '');
        if (token) items.push({ token, displayName: f.displayName || f.name || String(token).slice(0, 12), sizeBytes: f.sizeBytes });
      }
      const toks = Array.isArray(res?.sourceTokens) ? res.sourceTokens : [];
      for (const t of toks) if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `已授权文件（${String(t).slice(0, 8)}）` });
      mergeSources(items);
      if (!items.length) message.warning('未返回可用文件令牌');
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleSelectDir = async () => {
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.selectDirectory({}));
      if (res?.canceled) return;
      const items: PendingSource[] = [];
      if (res?.dirToken) items.push({ token: res.dirToken, displayName: `目录：${res.displayName || '所选目录'}` });
      const toks = Array.isArray(res?.sourceTokens) ? res.sourceTokens : [];
      for (const t of toks) if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `目录令牌（${String(t).slice(0, 8)}）` });
      mergeSources(items);
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []);
    if (!files.length) return;
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.authorizeDroppedFiles(files));
      const items: PendingSource[] = [];
      for (const f of (Array.isArray(res?.files) ? res.files : [])) {
        if (f?.fileToken) items.push({ token: f.fileToken, displayName: f.displayName || '拖入文件', sizeBytes: f.sizeBytes });
      }
      for (const t of (Array.isArray(res?.sourceTokens) ? res.sourceTokens : [])) {
        if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `拖入授权令牌（${String(t).slice(0, 8)}）` });
      }
      mergeSources(items);
      message.success(`已授权 ${items.length} 个拖入来源`);
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleQuickCreateExam = async () => {
    if (!newExamName.trim()) { message.warning('请填写考试名称'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newExamDate)) { message.warning('请选择有效考试日期（YYYY-MM-DD）'); return; }
    if (!newExamSubjects.length) { message.warning('请至少勾选一门默认学科'); return; }
    setQuickExamSaving(true);
    try {
      const subjects = newExamSubjects.map((code) => ({ subjectCode: code, maxRawU: (SUBJECT_MAX_POINTS[code] || 100) * 10000 }));
      const res = await callApi<any>(async () => window.studyAPI.exams.create({
        data: { name: newExamName.trim(), examDate: newExamDate, subjects },
        guard: await newWriteGuard('快速新建考试')
      }));
      const newId = res?.item?.id || res?.id;
      await loadTargets();
      if (newId) {
        setTargetExamId(newId);
        setSearchParams((prev) => { const n = new URLSearchParams(prev); n.set('examId', newId); return n; }, { replace: true });
      }
      setExamModalOpen(false);
      setNewExamName('');
      message.success('考试已创建并设为当前导入目标');
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setQuickExamSaving(false);
    }
  };

  const handleQuickCreateClass = async () => {
    const f = newClassForm;
    if (!f.schoolName.trim() || !f.academicYear.trim() || !f.grade.trim() || !f.classCode.trim()) {
      message.warning('请完整填写学校、学年、年级与班级编码（均为必填）');
      return;
    }
    setQuickClassSaving(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.classes.create({
        data: {
          schoolName: f.schoolName.trim(), academicYear: f.academicYear.trim(), grade: f.grade.trim(),
          classCode: f.classCode.trim(), name: f.name.trim() || undefined
        },
        guard: await newWriteGuard('快速新建班级')
      }));
      await loadTargets();
      const id = res?.item?.id || res?.id;
      if (id) setTargetClassId(id);
      setClassModalOpen(false);
      setNewClassForm((prev) => ({ ...prev, classCode: '', name: '' }));
      message.success('班级已创建并设为花名册目标班级');
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setQuickClassSaving(false);
    }
  };

  const handlePastePreview = async () => {
    if (!pasteText.trim()) { message.warning('请先粘贴表格文本'); return; }
    if (targetKind === 'EXAM' && !targetExamId) { message.warning('请先选择目标考试'); return; }
    if (targetKind === 'ROSTER' && !targetClassId) { message.warning('请先选择花名册目标班级'); return; }
    const parsed = parseJsonSafe(pasteMappingText);
    if (!parsed || !Array.isArray(parsed.bindings)) { message.error('粘贴映射 JSON 无效：需要包含 bindings 数组的 ConfirmedMapping 对象'); return; }
    const mapping = sanitizeMapping(parsed);
    setPasteLoading(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.paste({
        target: {
          kind: targetKind === 'ROSTER' ? 'ROSTER' : 'EXAM',
          ...(targetExamId ? { examId: targetExamId } : {}),
          ...(targetClassId ? { classId: targetClassId } : {})
        },
        mapping, text: pasteText
      }));
      const jid = res?.jobId || res?.state?.jobId;
      setJobId(jid || null);
      setJobState(res?.state || (jid ? null : res));
      setPreview(null);
      setCommitResult(null);
      setStep3Blocker(null);
      if (jid) await refreshJobState(jid);
      setWizardStep(1);
      message.success(`已生成粘贴预览作业（${res?.rowCount ?? '—'} 行），进入识别与映射`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPasteLoading(false);
    }
  };

  const handleDiscover = async () => {
    if (targetKind === 'EXAM' && !targetExamId) { message.warning('请先选择目标考试（或点击快速新建考试）'); return; }
    if (targetKind === 'ROSTER' && !targetClassId) { message.warning('请先选择花名册目标班级'); return; }
    if (!pendingTokens.length) { message.warning('请先选择 Excel/CSV 文件、目录或拖入文件'); return; }
    setDiscovering(true);
    setJobError(null);
    setStep3Blocker(null);
    setPreview(null);
    setCommitResult(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.discover({
        sourceTokens: pendingTokens,
        targetExamId: targetKind === 'EXAM' ? targetExamId : undefined,
        rosterClassId: targetKind === 'ROSTER' ? targetClassId : undefined,
        kindHint: targetKind
      }));
      const jid = res?.jobId || res?.state?.jobId;
      if (!jid) throw new Error('识别接口未返回 jobId');
      setJobId(jid);
      setJobState(res?.state || null);
      message.info('正在后台隔离解析文件…完成后自动进入第2步（进度实时更新）');
      let st = res?.state || null;
      if (!st || isBusyPhase(st.phase)) st = await pollUntilStable(jid);
      else await refreshJobState(jid);
      if (mountedRef.current) setWizardStep(1);
    } catch (err) {
      setJobError(friendlyError(err));
      message.error(friendlyError(err));
    } finally {
      if (mountedRef.current) setDiscovering(false);
    }
  };

  const handleCancelJob = async () => {
    if (!jobId) return;
    setCancelBusy(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.cancel({ jobId }));
      if (res?.cancelled === false) {
        message.warning(`取消未生效：作业可能正在原子提交或已结束（${res?.state || res?.message || ''}），请以实际批次结果为准`);
      } else {
        message.success('已请求取消当前导入作业（不影响已提交历史数据）');
      }
      await refreshJobState(jobId);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setCancelBusy(false);
    }
  };

  const handleSetTargetOnJob = async () => {
    if (!jobId) return;
    try {
      const st = await callApi<any>(() => window.studyAPI.imports.setTarget({
        jobId, targetExamId: targetExamId || undefined, targetClassId: targetClassId || undefined,
        rosterClassId: targetKind === 'ROSTER' ? targetClassId : undefined
      }));
      if (st?.phase) setJobState(st);
      else await refreshJobState(jobId);
      message.success('已更新当前作业目标考试/班级并重新校验');
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const buildEditorMapping = useCallback(() => {
    const headerRows = editorHeaderRows.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n >= 0);
    const bindings = editorBindings.map((row) => {
      let semantic: Record<string, string> = {};
      if (row.target === 'student.identifier') semantic = { kind: row.idKind || 'CANDIDATE_NO' };
      else if (row.target === 'score') {
        const subject = row.subjectCode.trim();
        semantic = subject
          ? { kind: 'SUBJECT', subjectCode: subject, scoreBasis: row.scoreBasis || 'RAW', ...(row.maxScore.trim() ? { maxScore: row.maxScore.trim() } : {}) }
          : { kind: 'TOTAL', metricCode: row.metricCode.trim() || 'total:source:general', scoreBasis: row.scoreBasis || 'RAW', ...(row.maxScore.trim() ? { maxScore: row.maxScore.trim() } : {}) };
      } else if (row.target === 'rank') {
        semantic = { scopeType: row.scopeType || 'SCHOOL', ...(row.metricCode.trim() ? { metricCode: row.metricCode.trim() } : {}) };
      } else if (row.target === 'status') {
        semantic = { statusColumn: 'true' };
      }
      return {
        columnIndex: Math.max(0, Number(row.columnIndex) || 0),
        headerPath: [row.header.trim() || colLetter(row.columnIndex)],
        target: row.target, semantic, required: Boolean(row.required)
      };
    });
    const hr = headerRows.length ? headerRows : [0];
    const mapping: any = {
      schemaVersion: 1, adapterId: editorAdapterId || 'mapped.generic.v1', adapterVersion: '1.0.0',
      fileKind: targetKind === 'ROSTER' ? 'ROSTER' : 'SCORES',
      sheetSelectors: editorSheetName.trim() ? [{ sheetName: editorSheetName.trim(), headerRows: hr }] : [],
      headerRows: hr, bindings,
      options: { scoreBasisDefault: editorBindings.some((b) => b.target === 'score') ? 'RAW' : undefined }
    };
    if (editorBindings.some((b) => b.target === 'status')) {
      mapping.options.statusDictionary = { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED' };
    }
    return sanitizeMapping(mapping);
  }, [editorHeaderRows, editorBindings, editorAdapterId, editorSheetName, targetKind]);

  const editorMapping = useMemo(() => buildEditorMapping(), [buildEditorMapping]);

  const prefillFromDraft = useCallback((draft: any, fileId?: string) => {
    const m = draft?.mapping;
    if (!m) return;
    setEditorAdapterId(m.adapterId || 'mapped.generic.v1');
    const sheet = m.sheetSelectors?.[0]?.sheetName || 'Sheet1';
    setEditorSheetName(sheet);
    setEditorHeaderRows((m.headerRows?.length ? m.headerRows : m.sheetSelectors?.[0]?.headerRows || [0]).join(','));
    const rows: EditorBindingRow[] = (m.bindings || []).map((b: any, idx: number) => ({
      key: `pref-${idx}-${b.columnIndex}`, columnIndex: Number(b.columnIndex) || 0,
      header: Array.isArray(b.headerPath) && b.headerPath.length ? String(b.headerPath[b.headerPath.length - 1]) : colLetter(b.columnIndex),
      target: b.target, idKind: b.semantic?.kind || 'CANDIDATE_NO',
      subjectCode: b.semantic?.subjectCode || '', scoreBasis: b.semantic?.scoreBasis || m.options?.scoreBasisDefault || 'RAW',
      maxScore: b.semantic?.maxScore || '', scopeType: b.semantic?.scopeType || 'SCHOOL',
      metricCode: b.semantic?.metricCode || '', required: Boolean(b.required)
    }));
    if (rows.length) setEditorBindings(rows);
    if (fileId) setEditorFileId(fileId);
  }, []);

  const handleApplyMappingPayload = async (mapping: any, fileId?: string, ruleId?: string, allowChangedFingerprint = false) => {
    if (!jobId) { message.warning('当前无进行中的导入作业'); return; }
    setMappingBusy(true);
    setJobError(null);
    try {
      const clean = sanitizeMapping(mapping);
      const res = await callApi<any>(() => window.studyAPI.imports.applyMapping({
        jobId, ...(fileId ? { fileId } : {}), mapping: clean, ...(ruleId ? { ruleId } : {}),
        ...(allowChangedFingerprint ? { allowChangedFingerprint: true } : {})
      }));
      await applyJobApiResult(res, jobId);
      const latestSt = res && Array.isArray(res.files) ? res : await refreshJobState(jobId);
      const msgText = String(latestSt?.message || '');
      const stillUnmapped = Array.isArray(latestSt?.files) && latestSt.files.some((f: any) => f.state === 'NEEDS_MAPPING');
      if (!allowChangedFingerprint && (msgText.includes('allowChangedFingerprint') || msgText.includes('格式指纹'))) {
        setFpWarning({
          message: msgText || '规则保存时的表头格式指纹与当前文件不一致，系统已拒绝静默错配。',
          mapping, fileId, ruleId
        });
        message.warning('格式指纹发生变化，已拒绝静默套用规则（请在提示中确认是否强制应用）');
      } else if (!allowChangedFingerprint && stillUnmapped && (fileId ? latestSt.files.find((f: any) => f.fileId === fileId)?.state === 'NEEDS_MAPPING' : true) && msgText.includes('指纹')) {
        setFpWarning({ message: msgText, mapping, fileId, ruleId });
      } else {
        setFpWarning(null);
        message.success('已应用映射并重新解析校验，候选计数与异常已刷新');
      }
    } catch (err) {
      message.error(friendlyError(err));
      await refreshJobState(jobId);
    } finally {
      setMappingBusy(false);
    }
  };

  const handleSkipFile = async (file: any) => {
    if (!jobId) return;
    try {
      await callApi(() => window.studyAPI.imports.resolve({
        jobId, resolutions: [{ candidateId: file.fileId, action: 'skipFile', reason: '教师选择跳过该文件' }]
      }));
      await refreshJobState(jobId);
      message.success(`已跳过文件：${file.displayName}`);
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleSaveRule = async () => {
    if (!jobId || !ruleName.trim()) { message.warning('请填写规则名称（且需存在当前作业）'); return; }
    setRuleBusy(true);
    try {
      await callApi(() => window.studyAPI.imports.saveRule({ jobId, mapping: editorMapping, ruleName: ruleName.trim() }));
      message.success('映射规则已保存为新版本（旧版本保留，供历史批次追溯）');
      setRuleName('');
      void loadRules();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setRuleBusy(false);
    }
  };

  const handleApplyExistingRule = async () => {
    const ruleObj = rules.find((r) => r.id === selectedRuleId || (r.ruleId && r.ruleId === selectedRuleId));
    if (!ruleObj) { message.warning('请先下拉选择已有规则'); return; }
    const mapping = extractRuleMapping(ruleObj);
    if (!mapping) { message.error('所选规则记录中未找到有效 mapping 配置，无法应用'); return; }
    await handleApplyMappingPayload(mapping, editorFileId, ruleObj.id || ruleObj.ruleId);
  };

  // Step 3 helpers
  const loadStep3Data = useCallback(async () => {
    if (!jobId) return;
    setStep3Loading(true);
    try {
      const [uRes, iRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.imports.getPage({ jobId, kind: 'unresolved', page: 1, pageSize: 200 })).catch(() => ({ items: [], total: 0 })),
        callApi<any>(() => window.studyAPI.imports.getPage({ jobId, kind: 'issues', page: 1, pageSize: 200 })).catch(() => ({ items: [], total: 0 }))
      ]);
      setUnresolvedData({ items: normItems(uRes), total: Number(uRes?.total ?? normItems(uRes).length) });
      setIssueData({ items: normItems(iRes), total: Number(iRes?.total ?? normItems(iRes).length) });
      await refreshJobState(jobId);
    } finally {
      if (mountedRef.current) setStep3Loading(false);
    }
  }, [jobId, refreshJobState]);

  useEffect(() => {
    if (wizardStep === 2 && jobId) void loadStep3Data();
  }, [wizardStep, jobId, loadStep3Data]);

  const doResolve = async (resolutions: any[]) => {
    if (!jobId) return;
    setResolveBusy(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.resolve({ jobId, resolutions }));
      setStep3Blocker(null);
      await loadStep3Data();
      const rem = res?.remainingBlockers;
      setStep3Info(typeof rem === 'number' ? `本次处理 ${res?.resolvedCount ?? '—'} 项，剩余阻断问题 ${rem} 项。` : `处理完成，已刷新未决项与异常列表（${resolutions.length} 条指令）。`);
      message.success(typeof rem === 'number' ? `已提交处理决定，剩余阻断 ${rem} 项` : '已提交处理决定并重新校验');
    } catch (err) {
      const msg = friendlyError(err);
      const isBasis = resolutions.some((r) => r.action === 'confirmBasis');
      if (isBasis && msg.includes('未找到对应的指标')) {
        setStep3Info('当前作业没有待确认的单科口径指标（confirmBasis 未找到对应的指标），视为无需确认口径，不影响其它身份与冲突处理。已刷新最新状态。');
        await loadStep3Data();
      } else {
        message.error(msg);
        await loadStep3Data();
      }
    } finally {
      setResolveBusy(false);
    }
  };

  const handleSearchLinkStudents = async (kw: string) => {
    setLinkSearch(kw);
    try {
      const filter: any = { status: 'ALL' };
      if (kw.trim()) filter.search = kw.trim();
      const res = await callApi<any>(() => window.studyAPI.students.list({ filter, page: 1, pageSize: 30 }));
      setLinkCandidates(normItems(res));
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleCheckPreviewOnly = async () => {
    if (!jobId) return;
    try {
      const p = await callApi<any>(() => window.studyAPI.imports.preview({ jobId }));
      setCheckPreviewInfo(p);
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleGeneratePreview = async (targetStepIfOk = 3) => {
    if (!jobId) return;
    setPreviewLoading(true);
    try {
      const p = await callApi<any>(() => window.studyAPI.imports.preview({ jobId }));
      setPreview(p);
      setPreviewPageRows(null);
      const blockers = Number(p?.issueCounts?.blocker || 0);
      if (p?.resolutionsRequired || blockers > 0) {
        setStep3Blocker(p);
        setConfirmChecked(false);
        if (targetStepIfOk === 3) setWizardStep(2);
        return false;
      }
      setStep3Blocker(null);
      setConfirmChecked(false);
      setWizardStep(targetStepIfOk);
      return true;
    } catch (err) {
      message.error(friendlyError(err));
      return false;
    } finally {
      if (mountedRef.current) setPreviewLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!preview || !jobId || !confirmChecked) return;
    setCommitting(true);
    setCommitError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.commit({
        jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
      }));
      setCommitResult(res);
      const rev = Number(res?.dataRevision ?? res?.revision ?? 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      setWizardStep(4);
    } catch (err) {
      const code = (err as any)?.code;
      const rawMsg = friendlyError(err);
      if (code === 'STALE_REVISION' || code === 'CONFLICT') {
        setCommitError({ message: `数据版本已变化或候选已更新，请重新预览（${rawMsg}）`, stale: true });
      } else if (/timeout|超时/i.test(rawMsg)) {
        setCommitError({ message: `提交请求超时，结果可能仍在事务处理中。请先到「导入历史」核实是否已生成批次，切勿盲目重复点击提交。（${rawMsg}）`, timeout: true });
      } else {
        setCommitError({ message: rawMsg });
      }
    } finally {
      if (mountedRef.current) setCommitting(false);
    }
  };

  // Derived render data
  const allIssues = useMemo(() => {
    const base = issueData.items.length ? issueData.items : (Array.isArray(jobState?.issues) ? jobState.issues : []);
    return base;
  }, [issueData, jobState]);

  const needsEffectiveSet = allIssues.some((i: any) => String(i?.code || '').includes('EFFECTIVE_SET') || (Array.isArray(i?.allowedActions) && i.allowedActions.includes('confirmEffectiveSet')));
  const hasBasisBlocker = allIssues.some((i: any) => (i?.severity === 'BLOCKER' || !i?.severity) && (String(i?.code || '').includes('BASIS_CONFIRMATION') || (i?.code === undefined && String(i?.message || '').includes('口径尚未确认'))));

  const candidatesOfUnresolved = (item: any): string[] => {
    const disp = item.display && typeof item.display === 'object' ? item.display : {};
    if (Array.isArray(item.suggestedStudentIds)) return item.suggestedStudentIds;
    if (Array.isArray(disp.suggestedStudentIds)) return disp.suggestedStudentIds;
    if (Array.isArray(item.match?.candidates)) return item.match.candidates.map((c: any) => c.studentId).filter(Boolean);
    if (Array.isArray(item.candidates)) return item.candidates.map((c: any) => (typeof c === 'string' ? c : c?.studentId)).filter(Boolean);
    return [];
  };

  const unresolvedIdOf = (item: any): string | undefined =>
    item.candidateId || item.repCandidateId || (Array.isArray(item.candidateIds) ? item.candidateIds[0] : undefined) || item.display?.candidateId;

  const progressPercent = useMemo(() => {
    if (!jobState) return 0;
    const p = Number(jobState.processed || 0);
    const t = Number(jobState.total || 0);
    if (t > 0) return Math.max(0, Math.min(100, Math.round((p / t) * 100)));
    if (jobState.terminal || ['READY', 'NEEDS_RESOLUTION', 'NEEDS_MAPPING'].includes(jobState.phase)) return 100;
    return 0;
  }, [jobState]);

  const files = Array.isArray(jobState?.files) ? jobState.files : [];
  const drafts: any[] = Array.isArray(jobState?.mappingDrafts) ? jobState.mappingDrafts : [];
  const cc = jobState?.candidateCounts || {};

  // Auto-select first file in editor when entering step 2
  useEffect(() => {
    if (wizardStep === 1 && !editorFileId && files.length) {
      setEditorFileId(files[0].fileId);
      const d = drafts.find((dd: any) => dd.fileId === files[0].fileId) || (drafts.length === 1 ? drafts[0] : null);
      if (d?.mapping) prefillFromDraft(d, files[0].fileId);
    }
  }, [wizardStep, files.length]);

  const fileColumns: any[] = [
    { title: '文件名', dataIndex: 'displayName', width: 220 },
    { title: '识别适配器', dataIndex: 'adapterId', width: 210, render: (v: string) => v ? (ADAPTER_LABELS[v] || v) : <Tag>未识别/待映射</Tag> },
    {
      title: '置信度', dataIndex: 'adapterConfidence', width: 90,
      render: (v: number | undefined) => (v === undefined || v === null ? '—' : `${(v <= 1 ? v * 100 : v).toFixed(0)}%`)
    },
    { title: '状态', dataIndex: 'state', width: 130, render: (s: string) => <StatusTag value={s} /> },
    { title: '警告/原因', dataIndex: 'warning', width: 220, render: (w: string) => w ? <span style={{ color: '#b45309', fontSize: 12 }}>{w}</span> : '—' },
    {
      title: '操作', key: 'op', width: 190,
      render: (_: any, f: any) => (
        <Space size={4}>
          <Button size="small" type="link" onClick={() => { setEditorFileId(f.fileId); const d = drafts.find((dd: any) => dd.fileId === f.fileId); if (d) prefillFromDraft(d, f.fileId); }}>编辑映射</Button>
          {f.state !== 'SKIPPED' ? (
            <Button size="small" danger type="link" disabled={!jobId} onClick={() => void handleSkipFile(f)}>跳过此文件</Button>
          ) : <Tag>已跳过</Tag>}
        </Space>
      )
    }
  ];

  const unresolvedColumns: any[] = [
    {
      title: '人员 / 身份状态', key: 'label', width: 210,
      render: (_: any, it: any) => (
        <div>
          <div style={{ fontWeight: 600 }}>{it.displayName || it.name || it.label || it.display?.name || it.personKey || '待处理人员'}</div>
          {it.classLabel ? <div style={{ fontSize: 11, color: '#64748b' }}>班级来源：{it.classLabel}</div> : null}
          <Space size={4} wrap style={{ marginTop: 2 }}>
            {it.suggestedAction ? <Tag>{it.suggestedAction}</Tag> : null}
            {it.ambiguous ? <Tag color="red">同名歧义</Tag> : null}
            {it.hasBlockingConflict ? <Tag color="red">编号冲突</Tag> : null}
          </Space>
        </div>
      )
    },
    {
      title: '匹配候选与原因', key: 'cands', width: 240,
      render: (_: any, it: any) => {
        const cands = Array.isArray(it.candidates) ? it.candidates : [];
        const labels = Array.isArray(it.labels) ? it.labels : [];
        return (
          <div style={{ fontSize: 12 }}>
            {cands.length ? cands.slice(0, 4).map((c: any) => (
              <div key={c.studentId || c.id}>{c.displayName || ''}（<code>{String(c.studentId).slice(0, 8)}</code>）{c.ambiguous ? '·同名' : ''}</div>
            )) : labels.length ? <div>{labels.slice(0, 3).join('、')}</div> : <span style={{ color: '#94a3b8' }}>未匹配到既有学生（新人员）</span>}
            {Array.isArray(it.reasons) && it.reasons.length ? <div style={{ color: '#b45309', fontSize: 11, marginTop: 2 }}>{it.reasons.slice(0, 2).join('；')}</div> : null}
          </div>
        );
      }
    },
    { title: '代表候选ID', key: 'cid', width: 120, render: (_: any, it: any) => <code style={{ fontSize: 11 }}>{unresolvedIdOf(it) || '—'}</code> },
    {
      title: '身份处理（须核对后选择）', key: 'op', width: 440,
      render: (_: any, it: any) => {
        const cid = unresolvedIdOf(it);
        const sids: string[] = Array.isArray(it.suggestedStudentIds) ? it.suggestedStudentIds : candidatesOfUnresolved(it);
        if (!cid) return <span style={{ color: '#94a3b8' }}>缺少 candidateId</span>;
        const canOneClickLink = sids.length === 1 && !it.ambiguous && !it.hasBlockingConflict;
        const selectedSid = rowStudentSelections[cid];
        const selectOptions = (Array.isArray(it.candidates) ? it.candidates : []).map((c: any) => ({
          value: c.studentId, label: `${c.displayName || '学生'}（${String(c.studentId).slice(0, 8)}）`
        }));
        return (
          <Space size={4} wrap>
            {canOneClickLink ? (
              <Button size="small" type="primary" data-testid={`link-suggest-${cid}`} disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: '教师核对身份后关联' }])}>
                关联建议学生
              </Button>
            ) : (
              <Space size={2} wrap>
                <Select
                  {...SELECT_COMMON} allowClear aria-label={`选择关联学生-${cid.slice(0, 8)}`} style={{ width: 175 }}
                  placeholder="选择关联学生" value={selectedSid}
                  options={selectOptions.length ? selectOptions : sids.map((id) => ({ value: id, label: `学生 ${id.slice(0, 8)}` }))}
                  onChange={(v) => setRowStudentSelections((prev) => ({ ...prev, [cid]: v || '' }))}
                />
                <Button
                  size="small" disabled={!selectedSid || resolveBusy}
                  onClick={() => selectedSid && void doResolve([{ candidateId: cid, action: 'link', studentId: selectedSid, reason: '教师核对身份后关联' }])}
                >
                  确认关联
                </Button>
              </Space>
            )}
            <Button size="small" onClick={() => { setLinkModalTarget({ candidateId: cid, label: String(it.displayName || it.name || it.label || cid) }); setLinkSearch(''); void handleSearchLinkStudents(''); }}>搜索更多学生</Button>
            <Button size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'create' }])}>新建独立档案</Button>
            <Button size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'skip' }])}>跳过此人</Button>
          </Space>
        );
      }
    }
  ];

  const issueColumns: any[] = [
    { title: '级别', dataIndex: 'severity', width: 90, render: (s: string) => <Tag color={s === 'BLOCKER' ? 'red' : s === 'WARNING' ? 'orange' : 'blue'}>{s || 'INFO'}</Tag> },
    { title: '代码 code', dataIndex: 'code', width: 230, render: (c: string) => <code>{c}</code> },
    { title: '问题说明', dataIndex: 'message', render: (m: string, it: any) => m || it.description || JSON.stringify(it).slice(0, 200) },
    {
      title: '位置 / 候选', key: 'loc', width: 200,
      render: (_: any, it: any) => (
        <span style={{ fontSize: 12 }}>
          {it.locationText ? <span>{it.locationText} </span> : null}
          {it.fileName ? <Tag style={{ fontSize: 10 }}>{it.fileName}</Tag> : null}
          {!it.locationText && !it.fileName ? formatLocator(it.sourceLocator, it.locator) : ''}
          {it.candidateId && String(it.candidateId).length < 24 ? <code style={{ fontSize: 10 }}> {it.candidateId}</code> : null}
        </span>
      )
    },
    {
      title: '处理操作', key: 'op', width: 320,
      render: (_: any, it: any) => {
        const cid = it.candidateId;
        const code = String(it.code || '');
        const actions: React.ReactNode[] = [];
        if (code.includes('CONFLICT') && cid) {
          actions.push(
            <Button key="keep" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'useExisting' }])}>保留旧值</Button>,
            <Button key="new" size="small" type="primary" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'useNew', reason: '教师核对来源后采用新值' }])}>采用新值</Button>,
            <Button key="sk" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'skip' }])}>跳过该候选</Button>
          );
        }
        if (code === 'BASIS_CONFIRMATION_REQUIRED' && cid && hasBasisBlocker) {
          actions.push(
            <Button key="br" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'confirmBasis', scoreBasis: 'RAW' }])}>该项确认RAW</Button>,
            <Button key="bo" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'confirmBasis', scoreBasis: 'OTHER' }])}>该项保留OTHER</Button>
          );
        }
        if (code === 'FILE_MAPPING_REQUIRED' || (Array.isArray(it.allowedActions) && it.allowedActions.includes('applyMapping'))) {
          if (cid) {
            actions.push(
              <Button key="sf" size="small" danger disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'skipFile', reason: '教师选择跳过未映射文件' }])}>跳过此文件</Button>
            );
          }
          actions.push(<Button key="gom" size="small" onClick={() => setWizardStep(1)}>回第2步应用映射</Button>);
        }
        if (code.includes('EFFECTIVE_SET')) {
          actions.push(
            <Button
              key="ces" size="small" type="primary" disabled={resolveBusy}
              onClick={() => {
                const ids = effectiveIdsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
                void doResolve([{ action: 'confirmEffectiveSet', ...(ids.length ? { effectiveStudentIds: ids } : {}), reason: '教师确认实考集合 S' }]);
              }}
            >
              确认实考集合
            </Button>
          );
        }
        if (code.includes('EFFECTIVE_SET') || (Array.isArray(it.allowedActions) && it.allowedActions.includes('skipDerivedQuestions'))) {
          actions.push(
            <Button key="sdq" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ action: 'skipDerivedQuestions', reason: '教师明确放弃未核实推断逐题分，仅保留官方分与统计' }])}>
              放弃推断逐题分
            </Button>
          );
        }
        if (code === 'IDENTITY_CONFIRMATION_REQUIRED' && cid) {
          actions.push(
            <Button key="ic" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'create' }])}>新建档案</Button>,
            <Button key="isk" size="small" disabled={resolveBusy} onClick={() => void doResolve([{ candidateId: cid, action: 'skip' }])}>跳过此人</Button>
          );
        }
        return actions.length ? <Space size={4} wrap>{actions}</Space> : <span style={{ fontSize: 12, color: '#94a3b8' }}>—</span>;
      }
    }
  ];

  const previewRowsToShow = previewPageRows || (Array.isArray(preview?.sampleRows) ? preview.sampleRows : []);

  const renderStep1 = () => (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="导入目标">
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Radio.Group
            value={targetKind} onChange={(e) => setTargetKind(e.target.value)} aria-label="导入类型"
            options={[{ value: 'EXAM', label: '成绩/排名/逐题（导入到考试）' }, { value: 'ROSTER', label: '学生花名册（导入到班级）' }]}
          />
          {targetKind === 'EXAM' ? (
            <Space wrap>
              <span>目标考试
                <Select
                  {...SELECT_COMMON} aria-label="导入目标考试" data-testid="import-target-exam-select"
                  style={{ width: 300, marginLeft: 8 }} placeholder="选择目标考试"
                  value={targetExamId || undefined}
                  options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
                  onChange={(v) => { setTargetExamId(v); setSearchParams((prev) => { const n = new URLSearchParams(prev); n.set('examId', v); return n; }, { replace: true }); }}
                />
              </span>
              <Button size="small" onClick={() => setExamModalOpen(true)}>快速新建考试</Button>
            </Space>
          ) : (
            <Space wrap>
              <span>花名册目标班级
                <Select
                  {...SELECT_COMMON} aria-label="花名册目标班级" style={{ width: 260, marginLeft: 8 }}
                  placeholder="选择目标班级" value={targetClassId || undefined}
                  options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
                  onChange={setTargetClassId}
                />
              </span>
              <Button size="small" onClick={() => setClassModalOpen(true)}>快速新建班级</Button>
            </Space>
          )}
        </Space>
      </Card>

      <Card size="small" title="来源文件（本地授权令牌，文件不上传任何服务器）">
        <Space wrap style={{ marginBottom: 12 }}>
          <Button icon={<UploadOutlined />} data-testid="import-select-files" onClick={() => void handleSelectFiles()}>选择 Excel/CSV 文件</Button>
          <Button icon={<FolderOpenOutlined />} data-testid="import-select-dir" onClick={() => void handleSelectDir()}>选择考试目录</Button>
        </Space>
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => void handleDrop(e)}
          data-testid="import-drop-zone"
          style={{ border: '1.5px dashed #94a3b8', borderRadius: 8, padding: 18, textAlign: 'center', background: '#f8fafc', color: '#64748b', marginBottom: 12 }}
        >
          将 .xlsx / .xls / .csv 文件拖入此区域（仅支持本地授权路径，不支持网页外链）
        </div>
        {sources.length ? (
          <Table
            size="small" rowKey="token" pagination={false} dataSource={sources}
            columns={[
              { title: '待导入来源显示名', dataIndex: 'displayName' },
              { title: '大小', dataIndex: 'sizeBytes', width: 120, render: (v: number | undefined) => formatBytes(v) },
              {
                title: '操作', key: 'op', width: 100,
                render: (_: any, r: PendingSource) => <Button size="small" type="link" danger onClick={() => setSources((s) => s.filter((x) => x.token !== r.token))}>移除</Button>
              }
            ]}
          />
        ) : <Typography.Text type="secondary">尚未选择来源文件或目录。</Typography.Text>}

        <div style={{ marginTop: 16 }}>
          <Button
            type="primary" data-testid="import-discover-btn" loading={discovering} icon={<PlusOutlined />}
            onClick={() => void handleDiscover()}
          >
            {discovering ? '正在后台隔离解析文件…' : '识别所选来源'}
          </Button>
          {jobError ? <Alert type="error" showIcon style={{ marginTop: 12 }} message="识别或读取状态失败" description={jobError} /> : null}
        </div>
      </Card>

      <Collapse
        items={[{
          key: 'paste', label: '批量粘贴录入（同样走校验预览，不直接写库）',
          children: (
            <Space direction="vertical" style={{ width: '100%' }} size={10}>
              <Alert type="info" showIcon message="粘贴 Excel 制表符行或 CSV 文本（首行为表头）。系统使用通用映射解析为候选，与文件导入走同一套身份确认、校验、影响预览和事务提交流程。" />
              <Input.TextArea
                rows={5} data-testid="paste-input" aria-label="批量粘贴文本"
                placeholder={'姓名\t数学\t语文\n张三\t120\t115\n李四\t0\t缺考'}
                value={pasteText} onChange={(e) => setPasteText(e.target.value)}
              />
              <Space wrap>
                <Button
                  size="small"
                  onClick={() => {
                    const firstLine = (pasteText || '').split(/\r?\n/)[0] || '';
                    if (!firstLine.trim()) { message.warning('请先在上方粘贴包含表头的首行文本'); return; }
                    const headers = firstLine.split(firstLine.includes('\t') ? '\t' : ',').map((h) => h.trim());
                    const bindings: any[] = [];
                    headers.forEach((h, i) => {
                      if (!h || /^序号$|^编号$/.test(h)) return;
                      if (/姓名/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'student.name', semantic: {}, required: true });
                      else if (/考生号|考号/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false });
                      else if (/学号/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false });
                      else if (/准考证/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'student.identifier', semantic: { kind: 'ADMISSION_NO' }, required: false });
                      else if (/班级|班别/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'classLabel', semantic: {}, required: false });
                      else if (/状态|缺考/.test(h)) bindings.push({ columnIndex: i, headerPath: [h], target: 'status', semantic: { statusColumn: 'true' }, required: false });
                      else if (/排名|名次/.test(h)) {
                        const scopeType = h.includes('班') ? 'CLASS' : h.includes('市') ? 'CITY' : h.includes('区') || h.includes('县') ? 'DISTRICT' : h.includes('省') ? 'PROVINCE' : 'SCHOOL';
                        bindings.push({ columnIndex: i, headerPath: [h], target: 'rank', semantic: { scopeType, scopeLabel: h }, required: false });
                      } else if (/总分/.test(h)) {
                        const isRaw = h.includes('原始');
                        bindings.push({ columnIndex: i, headerPath: [h], target: 'score', semantic: { kind: 'TOTAL', metricCode: isRaw ? 'total:source:new_gaokao_raw' : 'total:source:general', scoreBasis: isRaw ? 'RAW' : 'SOURCE_COMPOSITE' }, required: false });
                      } else {
                        const hit = Object.keys(SUBJECT_ALIAS_MAP).find((k) => h.includes(k));
                        if (hit) {
                          const sc = SUBJECT_ALIAS_MAP[hit];
                          const basis = h.includes('赋分') ? 'ASSIGNED' : 'RAW';
                          bindings.push({
                            columnIndex: i, headerPath: [h], target: 'score',
                            semantic: { kind: 'SUBJECT', subjectCode: sc, scoreBasis: basis, metricCode: `subject:${sc}:${basis === 'ASSIGNED' ? 'assigned' : 'raw'}`, maxScore: String(SUBJECT_MAX_POINTS[sc] || 100) },
                            required: false
                          });
                        }
                      }
                    });
                    if (!bindings.some((b) => b.target === 'student.name')) bindings.unshift({ columnIndex: 0, headerPath: [headers[0] || '姓名'], target: 'student.name', semantic: {}, required: true });
                    const next = {
                      ...defaultPasteMapping(targetKind), fileKind: targetKind === 'ROSTER' ? 'ROSTER' : 'SCORES',
                      headerRows: [0], bindings
                    };
                    setPasteMappingText(JSON.stringify(next, null, 2));
                    message.success('已根据表头生成通用映射模板，请在下方核对后生成预览作业');
                  }}
                >
                  快速按常见表头生成映射
                </Button>
                <Button size="small" type="primary" loading={pasteLoading} onClick={() => void handlePastePreview()}>生成粘贴预览作业</Button>
              </Space>
              <div style={{ fontSize: 12, color: '#64748b' }}>可编辑 ConfirmedMapping JSON（columnIndex 为 0 起列索引；须包含 student.name，EXAM 成绩粘贴还需至少一个 score 绑定）：</div>
              <Input.TextArea
                rows={10} aria-label="粘贴映射JSON" style={{ fontFamily: 'monospace', fontSize: 12 }}
                value={pasteMappingText} onChange={(e) => setPasteMappingText(e.target.value)}
              />
            </Space>
          )
        }]}
      />
    </Space>
  );

  const renderStep2 = () => (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {jobState?.message ? <Alert type="info" showIcon message={`当前阶段 ${jobState.phase}：${jobState.message}`} /> : null}
      {fpWarning ? (
        <Alert
          type="warning" showIcon closable onClose={() => setFpWarning(null)} data-testid="fingerprint-warning-alert"
          message="规则格式指纹与当前文件不一致（系统拒绝静默错配）"
          description={
            <div>
              <div style={{ marginBottom: 8 }}>{fpWarning.message}</div>
              <Button size="small" type="primary" loading={mappingBusy} onClick={() => void handleApplyMappingPayload(fpWarning.mapping, fpWarning.fileId, fpWarning.ruleId, true)}>
                我已核对字段仍正确，确认强制套用（allowChangedFingerprint=true）
              </Button>
            </div>
          }
        />
      ) : null}
      <Card size="small" title="识别到的文件列表" extra={<Button size="small" onClick={() => void refreshJobState(jobId)}>刷新状态</Button>}>
        <Table size="small" rowKey="fileId" columns={fileColumns} dataSource={files} pagination={false} scroll={{ x: 'max-content' }} locale={{ emptyText: '暂无文件列表（可能来自粘贴或作业仍在加载）' }} />
      </Card>

      <Card size="small" title="候选计数摘要">
        <Row gutter={12}>
          {[
            { label: '名单候选', key: 'roster' }, { label: '参与者候选', key: 'participants' }, { label: '分数候选', key: 'scores' },
            { label: '排名候选', key: 'ranks' }, { label: '题目结构', key: 'questions' }, { label: '逐题分数', key: 'questionScores' }, { label: '群体统计', key: 'groupStats' }
          ].map((it) => (
            <Col flex="1 1 120px" key={it.key} style={{ marginBottom: 6 }}>
              <MetricCard title={it.label} value={cc[it.key] ?? 0} />
            </Col>
          ))}
        </Row>
      </Card>

      {drafts.length ? (
        <Card size="small" title={`建议映射草稿（${drafts.length}）`}>
          <Space direction="vertical" style={{ width: '100%' }}>
            {drafts.map((d: any, idx: number) => (
              <Card size="small" type="inner" key={idx} title={`${d.label || '建议映射'}（${ADAPTER_LABELS[d.adapterId] || d.adapterId || ''}）`} extra={<Button size="small" type="primary" loading={mappingBusy} onClick={() => { prefillFromDraft(d, d.fileId); void handleApplyMappingPayload(d.mapping, d.fileId); }}>采用此建议映射</Button>}>
                <div style={{ fontSize: 12, color: '#64748b' }}>置信度：{typeof d.confidence === 'number' ? `${Math.round(d.confidence * 100)}%` : '—'}；工作表：{d.mapping?.sheetSelectors?.map((s: any) => s.sheetName).join('、') || '（未指定）'}</div>
                {Array.isArray(d.warnings) && d.warnings.length ? <div style={{ fontSize: 12, color: '#b45309', marginTop: 4 }}>{d.warnings.join('；')}</div> : null}
              </Card>
            ))}
          </Space>
        </Card>
      ) : null}

      <Collapse
        defaultActiveKey={drafts.length && files.some((f: any) => f.state === 'NEEDS_MAPPING') ? ['editor'] : []}
        items={[{
          key: 'editor', label: '手动/自定义映射编辑器',
          children: (
            <Space direction="vertical" style={{ width: '100%' }} size={10}>
              <Space wrap>
                <span>目标文件
                  <Select
                    {...SELECT_COMMON} aria-label="映射目标文件" style={{ width: 260, marginLeft: 6 }}
                    placeholder="不选则应用到需映射文件" value={editorFileId}
                    options={files.filter((f: any) => f.state !== 'SKIPPED').map((f: any) => ({ value: f.fileId, label: f.displayName }))}
                    onChange={(v) => {
                      setEditorFileId(v);
                      const d = drafts.find((dd: any) => dd.fileId === v) || (drafts.length === 1 ? drafts[0] : null);
                      if (d?.mapping) prefillFromDraft(d, v);
                    }}
                  />
                </span>
                <span>适配器
                  <Select
                    {...SELECT_COMMON} aria-label="映射适配器" style={{ width: 230, marginLeft: 6 }} value={editorAdapterId}
                    onChange={setEditorAdapterId}
                    options={Object.keys(ADAPTER_LABELS).map((k) => ({ value: k, label: ADAPTER_LABELS[k] }))}
                  />
                </span>
              </Space>
              <Space wrap>
                <span>工作表名
                  <Input size="small" aria-label="工作表名" style={{ width: 180, marginLeft: 6 }} value={editorSheetName} onChange={(e) => setEditorSheetName(e.target.value)} placeholder="如 Sheet1；清空则应用到全部工作表" />
                </span>
                <span>表头行号（0起，逗号分隔）
                  <Input size="small" aria-label="表头行号（0起）" style={{ width: 130, marginLeft: 6 }} value={editorHeaderRows} onChange={(e) => setEditorHeaderRows(e.target.value)} placeholder="0 或 1,2" />
                </span>
                {drafts.length ? <Button size="small" onClick={() => prefillFromDraft(drafts.find((dd: any) => dd.fileId === editorFileId) || drafts[0], editorFileId)}>从建议映射预填 sheet 与表头</Button> : null}
              </Space>
              {files.length ? <div style={{ fontSize: 12, color: '#64748b' }}>提示：建议映射草稿提供真实工作表名与表头行；若工作表名不匹配导致“未选中区域”，可清空工作表名应用到全部工作表，或用草稿预填。</div> : null}

              <Table
                size="small" pagination={false} rowKey="key" dataSource={editorBindings} scroll={{ x: 'max-content' }}
                columns={[
                  {
                    title: '列索引 (0起)', key: 'col', width: 140,
                    render: (_: any, r: EditorBindingRow) => (
                      <Space size={4}>
                        <InputNumber size="small" min={0} max={511} aria-label={`列索引-${r.key}`} value={r.columnIndex} onChange={(v) => setEditorBindings((arr) => arr.map((x) => x.key === r.key ? { ...x, columnIndex: Number(v || 0) } : x))} style={{ width: 72 }} />
                        <Tag>{colLetter(r.columnIndex)}列</Tag>
                      </Space>
                    )
                  },
                  {
                    title: '表头标签', key: 'header', width: 120,
                    render: (_: any, r: EditorBindingRow) => <Input size="small" aria-label={`表头标签-${r.key}`} value={r.header} onChange={(e) => setEditorBindings((arr) => arr.map((x) => x.key === r.key ? { ...x, header: e.target.value } : x))} />
                  },
                  {
                    title: '字段角色 target', key: 'target', width: 165,
                    render: (_: any, r: EditorBindingRow) => (
                      <Select
                        {...SELECT_COMMON} aria-label={`字段角色-${r.key}`} style={{ width: 155 }} value={r.target}
                        onChange={(v) => setEditorBindings((arr) => arr.map((x) => x.key === r.key ? { ...x, target: v } : x))}
                        options={['student.name', 'student.identifier', 'score', 'rank', 'status', 'selectionGroup', 'classLabel'].map((t) => ({ value: t, label: t }))}
                      />
                    )
                  },
                  {
                    title: '语义参数', key: 'sem', width: 330,
                    render: (_: any, r: EditorBindingRow) => {
                      const upd = (patch: Partial<EditorBindingRow>) => setEditorBindings((arr) => arr.map((x) => x.key === r.key ? { ...x, ...patch } : x));
                      if (r.target === 'student.identifier') {
                        return (
                          <Select {...SELECT_COMMON} aria-label={`编号类型-${r.key}`} style={{ width: 200 }} value={r.idKind} onChange={(v) => upd({ idKind: v })}
                            options={[{ value: 'CANDIDATE_NO', label: 'CANDIDATE_NO 考生号' }, { value: 'STUDENT_NO', label: 'STUDENT_NO 学号' }, { value: 'ADMISSION_NO', label: 'ADMISSION_NO 准考证号' }]} />
                        );
                      }
                      if (r.target === 'score') {
                        return (
                          <Space size={4} wrap>
                            <Input size="small" style={{ width: 90 }} placeholder="学科代码(空=总分)" aria-label={`分数科目-${r.key}`} value={r.subjectCode} onChange={(e) => upd({ subjectCode: e.target.value })} />
                            <Select size="small" style={{ width: 92 }} aria-label={`分数口径-${r.key}`} value={r.scoreBasis} onChange={(v) => upd({ scoreBasis: v })}
                              options={[{ value: 'RAW', label: 'RAW' }, { value: 'ASSIGNED', label: 'ASSIGNED' }, { value: 'OTHER', label: 'OTHER' }, { value: 'SOURCE_COMPOSITE', label: 'SOURCE_COMPOSITE' }]} />
                            <Input size="small" style={{ width: 74 }} placeholder="满分(分)" aria-label={`分数满分-${r.key}`} value={r.maxScore} onChange={(e) => upd({ maxScore: e.target.value })} />
                            {!r.subjectCode ? <Input size="small" style={{ width: 150 }} placeholder="总分metricCode" aria-label={`总分编码-${r.key}`} value={r.metricCode} onChange={(e) => upd({ metricCode: e.target.value })} /> : null}
                          </Space>
                        );
                      }
                      if (r.target === 'rank') {
                        return (
                          <Space size={4}>
                            <Select size="small" style={{ width: 115 }} aria-label={`排名范围-${r.key}`} value={r.scopeType} onChange={(v) => upd({ scopeType: v })}
                              options={['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'].map((s) => ({ value: s, label: s }))} />
                            <Input size="small" style={{ width: 160 }} placeholder="关联metricCode(可选)" aria-label={`排名指标-${r.key}`} value={r.metricCode} onChange={(e) => upd({ metricCode: e.target.value })} />
                          </Space>
                        );
                      }
                      return <span style={{ fontSize: 12, color: '#64748b' }}>{r.target === 'status' ? '按 options.statusDictionary 转换状态' : '无需额外语义参数'}</span>;
                    }
                  },
                  {
                    title: '删除', key: 'del', width: 60,
                    render: (_: any, r: EditorBindingRow) => <Button size="small" type="text" danger icon={<DeleteOutlined />} onClick={() => setEditorBindings((arr) => arr.filter((x) => x.key !== r.key))} />
                  }
                ]}
              />
              <div>
                <Button size="small" icon={<PlusOutlined />} onClick={() => setEditorBindings((arr) => [...arr, { key: `add-${Date.now()}-${arr.length}`, columnIndex: arr.length, header: '', target: 'score', idKind: 'CANDIDATE_NO', subjectCode: 'english', scoreBasis: 'RAW', maxScore: '150', scopeType: 'SCHOOL', metricCode: '', required: false }])}>添加绑定行</Button>
              </div>
              <div style={{ fontSize: 12, color: '#64748b' }}>实时生成 ConfirmedMapping JSON 预览（0-based columnIndex，写入时保持 0-based）：</div>
              <pre data-testid="mapping-json-preview" style={{ background: '#0f172a', color: '#e2e8f0', padding: 12, borderRadius: 6, fontSize: 11, maxHeight: 240, overflow: 'auto', margin: 0 }}>{JSON.stringify(editorMapping, null, 2)}</pre>
              <Space wrap>
                <Button type="primary" loading={mappingBusy} onClick={() => void handleApplyMappingPayload(editorMapping, editorFileId || undefined)}>应用映射重新解析</Button>
              </Space>
            </Space>
          )
        }]}
      />

      <Card size="small" title="保存与复用映射规则">
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Space wrap>
            <Input size="small" aria-label="规则名称" placeholder="输入规则名称（如 高三期中异列序模板）" style={{ width: 260 }} value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
            <Button size="small" loading={ruleBusy} onClick={() => void handleSaveRule()}>保存当前映射为规则</Button>
          </Space>
          <Space wrap>
            <Select
              {...SELECT_COMMON} aria-label="选择已有映射规则" style={{ width: 320 }}
              placeholder="选择已有规则版本" value={selectedRuleId} onChange={setSelectedRuleId}
              options={rules.map((r: any) => ({ value: r.id || r.ruleId, label: `${r.ruleName || r.name || r.rule_name || '规则'}（v${r.version ?? r.rule_version ?? 1}）` }))}
            />
            <Button size="small" loading={mappingBusy} onClick={() => void handleApplyExistingRule()}>应用规则到选中文件</Button>
          </Space>
        </Space>
      </Card>

      <div style={{ textAlign: 'right' }}>
        <Button type="primary" data-testid="wizard-to-step3" onClick={() => setWizardStep(2)}>下一步：身份与异常处理</Button>
      </div>
    </Space>
  );

  const renderStep3 = () => (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {step3Blocker ? (
        <Alert
          type="error" showIcon data-testid="step3-blocker-alert"
          message={`仍有 ${Number(step3Blocker?.issueCounts?.blocker || 0)} 项阻断问题未解决（同名身份、未确认口径或分数冲突），不能提交，请处理或明确跳过`}
          description={
            <div>
              {step3Blocker.resolutionsRequired ? <div>预览标记 resolutionsRequired=true，必须完成目标与阻断项处理。</div> : null}
              {Array.isArray(step3Blocker.sampleRows) && step3Blocker.sampleRows.length ? (
                <Table
                  size="small" style={{ marginTop: 8 }} rowKey={(r: any) => r.candidateId || Math.random()} pagination={{ pageSize: 5 }}
                  dataSource={step3Blocker.sampleRows.filter((r: any) => r.issues?.length || r.status === 'PENDING').slice(0, 30)}
                  columns={[
                    { title: '阻断示例', dataIndex: 'label' },
                    { title: '值摘要', key: 'd', render: (_: any, r: any) => formatDisplayObject(r.display) },
                    { title: '问题说明', key: 'iss', render: (_: any, r: any) => (r.issues || []).map((i: any) => i.message || i.code).join('；') }
                  ]}
                />
              ) : null}
            </div>
          }
        />
      ) : null}
      {step3Info ? <Alert type="info" closable showIcon message={step3Info} onClose={() => setStep3Info(null)} /> : null}
      {checkPreviewInfo ? (
        <Alert
          type={checkPreviewInfo.resolutionsRequired || checkPreviewInfo.issueCounts?.blocker > 0 ? 'warning' : 'success'} showIcon closable onClose={() => setCheckPreviewInfo(null)}
          message={`预检结果：阻断 ${checkPreviewInfo.issueCounts?.blocker ?? 0} 项、警告 ${checkPreviewInfo.issueCounts?.warning ?? 0} 项、提示 ${checkPreviewInfo.issueCounts?.info ?? 0} 项${checkPreviewInfo.resolutionsRequired ? '（仍需处理阻断项）' : '（无阻断，可点击「生成影响预览」进入下一步）'}`}
        />
      ) : null}

      <Card
        size="small" title="批量处理规则（清晰口径与防误合并）"
        extra={<Space size={8}><Button size="small" loading={step3Loading} onClick={() => void loadStep3Data()}>刷新列表</Button><Button size="small" onClick={() => void handleCheckPreviewOnly()}>检查阻断并预览</Button></Space>}
      >
        <Space wrap size={10}>
          <span title={!hasBasisBlocker ? '当前没有待确认口径的单科阻断（BASIS_CONFIRMATION_REQUIRED），无需重复发送 confirmBasis' : ''}>
            <Button data-testid="resolve-basis-raw" disabled={!hasBasisBlocker} loading={resolveBusy} onClick={() => void doResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW' }])}>确认单科为原始分(RAW)</Button>
          </span>
          <span title={!hasBasisBlocker ? '当前没有待确认口径的单科阻断，无需重复发送 confirmBasis' : ''}>
            <Popconfirm
              title="保留 OTHER 口径待核" description="将以 score_basis=OTHER、quality=UNVERIFIED 诚实保留未确认口径，不冒充已核对原始分。确认？"
              onConfirm={() => void doResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'OTHER' }])}
            >
              <Button data-testid="resolve-basis-other" disabled={!hasBasisBlocker} loading={resolveBusy}>保留来源待核口径(OTHER)</Button>
            </Popconfirm>
          </span>
          <Popconfirm
            title="批量关联唯一同名候选" description="仅对无同名歧义、无编号冲突的唯一候选执行关联；同名多人或有冲突者不会被静默合并。继续？"
            onConfirm={() => void doResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }])}
          >
            <Button data-testid="resolve-link-unique" loading={resolveBusy}>关联所有唯一同名候选</Button>
          </Popconfirm>
          <Popconfirm
            title="确认未匹配人员新建档案" description="将为所有 NEW 未匹配人员新建独立学生档案，请确认名单与花名册已核对。继续？"
            onConfirm={() => void doResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create' }])}
          >
            <Button data-testid="resolve-create-new" loading={resolveBusy}>确认未匹配人员新建档案</Button>
          </Popconfirm>
        </Space>
        <div style={{ marginTop: 8, fontSize: 12, color: '#64748b' }}>
          说明：同名多人或编号冲突不会被批量关联；新课表/单科列口径 RAW（原始分）与 ASSIGNED（赋分）独立保存，OTHER 诚实标待核。
        </div>

        {needsEffectiveSet ? (
          <Card size="small" type="inner" title="实考集合 S 确认（历史名单推断相关）" style={{ marginTop: 12 }}>
            <Space direction="vertical" style={{ width: '100%' }} size={8}>
              <span style={{ fontSize: 12 }}>检测到 EFFECTIVE_SET 相关阻断。可留空学生ID由系统按当前考试该科有效历史分集合核对，或输入逗号分隔的指定 studentId 列表：</span>
              <Input aria-label="实考集合学生ID列表" placeholder="可选：逗号分隔的 studentId 列表（留空按默认规则）" value={effectiveIdsText} onChange={(e) => setEffectiveIdsText(e.target.value)} />
              <Button
                size="small" type="primary" disabled={resolveBusy}
                onClick={() => {
                  const ids = effectiveIdsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
                  void doResolve([{ action: 'confirmEffectiveSet', ...(ids.length ? { effectiveStudentIds: ids } : {}), reason: '教师确认按当前考试有效历史分集合实考核对' }]);
                }}
              >
                确认按当前考试有效历史分集合实考核对
              </Button>
            </Space>
          </Card>
        ) : null}
      </Card>

      <Card size="small" title={`未解决项（${unresolvedData.total || unresolvedData.items.length}）`}>
        <Table size="small" rowKey={(it: any, i: any) => `${unresolvedIdOf(it) || 'u'}-${i}`} columns={unresolvedColumns} dataSource={unresolvedData.items} loading={step3Loading} scroll={{ x: 'max-content' }} pagination={{ pageSize: 20 }} />
      </Card>

      <Card size="small" title={`校验异常与冲突（${issueData.total || allIssues.length}）`}>
        <Table size="small" rowKey={(it: any, i: any) => `${it.candidateId || it.code || 'iss'}-${i}`} columns={issueColumns} dataSource={allIssues} loading={step3Loading} scroll={{ x: 'max-content' }} pagination={{ pageSize: 20 }} />
      </Card>

      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
        <Button onClick={() => setWizardStep(1)}>上一步：识别与映射</Button>
        <Button type="primary" data-testid="wizard-to-step4" loading={previewLoading} onClick={() => void handleGeneratePreview(3)}>生成影响预览</Button>
      </div>
    </Space>
  );

  const renderStep4 = () => {
    if (!preview) {
      return (
        <Card size="small">
          <Alert type="warning" showIcon message="尚未生成有效的影响预览" action={<Button size="small" onClick={() => setWizardStep(2)}>返回第3步生成预览</Button>} />
        </Card>
      );
    }
    const pc = preview.proposedChanges || {};
    const ic = preview.issueCounts || {};
    const warns = (Array.isArray(jobState?.issues) ? jobState.issues : []).filter((i: any) => i.severity === 'WARNING');
    return (
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <Card size="small" title="影响预览统计">
          <Row gutter={12}>
            {[
              { title: '新增 insert', v: pc.insert ?? 0 }, { title: '更新 update', v: pc.update ?? 0 },
              { title: '未变 unchanged', v: pc.unchanged ?? 0 }, { title: '跳过 skip', v: pc.skip ?? 0 },
              { title: '涉及学生数', v: preview.affectedStudentCount ?? 0 }, { title: '影响考试数', v: Array.isArray(preview.affectedExamIds) ? preview.affectedExamIds.length : 0 },
              { title: '阻断 blocker', v: ic.blocker ?? 0, s: ic.blocker > 0 ? 'WARN' : undefined },
              { title: '警告 / 提示', v: `${ic.warning ?? 0} / ${ic.info ?? 0}` }
            ].map((it) => (
              <Col flex="1 1 140px" key={it.title} style={{ marginBottom: 8 }}>
                <MetricCard title={it.title} value={it.v} status={it.s} />
              </Col>
            ))}
          </Row>
          <Space wrap>
            <Tag color="geekblue">基础数据版本 baseRevision：R{preview.baseRevision}</Tag>
            <Tag>文件数：{preview.fileCount ?? 0}</Tag>
            <span style={{ fontSize: 12, color: '#64748b' }}>预览有效期至 {formatDateTime(preview.expiresAt)}（预览有效期 30 分钟，过期或外部数据变更需重新生成预览）</span>
          </Space>
          {preview.coverage && typeof preview.coverage === 'object' && Object.keys(preview.coverage).length ? (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>覆盖预估 coverage：</div>
              <Space size={6} wrap>
                {Object.entries(preview.coverage).map(([k, v]) => (
                  <Tag key={k}>{k}：{typeof v === 'object' ? JSON.stringify(v) : String(v)}</Tag>
                ))}
              </Space>
            </div>
          ) : null}
        </Card>

        {warns.length ? (
          <Alert
            type="warning" showIcon message="保留警告提示（不影响提交，但请知悉）"
            description={<ul style={{ margin: 0, paddingLeft: 18 }}>{warns.slice(0, 20).map((w: any, i: number) => <li key={i}>{w.message || w.code}{w.code ? `（${w.code}）` : ''}</li>)}</ul>}
          />
        ) : null}

        <Card
          size="small" title="候选变更示例表"
          extra={previewPageRows ? <Tag>已加载 previewRows 分页 {previewPageRows.length} 条</Tag> : <Button size="small" onClick={async () => { if (!jobId) return; const r = await callApi<any>(() => window.studyAPI.imports.getPage({ jobId, kind: 'previewRows', page: 1, pageSize: 200 })); setPreviewPageRows(normItems(r)); }}>加载完整预览行分页</Button>}
        >
          <Table
            size="small" rowKey={(r: any, i: any) => `${r.candidateId || 'row'}-${i}`} pagination={{ pageSize: 15 }} scroll={{ x: 'max-content' }}
            dataSource={previewRowsToShow}
            columns={[
              { title: '标签 label', dataIndex: 'label', width: 150 },
              { title: '类型 kind', dataIndex: 'kind', width: 100 },
              { title: '动作 action', dataIndex: 'action', width: 140, render: (a: string) => <Tag color={a === 'INSERT' ? 'green' : a === 'UPDATE' ? 'blue' : 'default'}>{ACTION_LABEL[a] || a}</Tag> },
              { title: '值摘要 display', key: 'display', render: (_: any, r: any) => <span style={{ fontSize: 12 }} title={formatDisplayObject(r.display)}>{formatDisplayObject(r.display).slice(0, 120)}</span> },
              { title: '状态', dataIndex: 'status', width: 120, render: (s: string) => <StatusTag value={s} /> },
              { title: '异常说明 issues', key: 'issues', render: (_: any, r: any) => (Array.isArray(r.issues) ? r.issues.map((i: any) => i.message || i.code).join('；') : '') }
            ]}
          />
        </Card>

        {commitError ? (
          <Alert
            type={commitError.stale ? 'warning' : 'error'} showIcon data-testid="commit-error-alert"
            message={commitError.stale ? '数据版本已变化或候选已更新，请重新预览' : commitError.timeout ? '提交超时需核实' : '提交未完成'}
            description={
              <div>
                <div>{commitError.message}</div>
                {commitError.stale ? (
                  <Button size="small" type="primary" style={{ marginTop: 8 }} loading={previewLoading} onClick={() => void handleGeneratePreview(3)}>重新生成预览</Button>
                ) : null}
                {commitError.timeout ? (
                  <Button size="small" style={{ marginTop: 8, marginLeft: 8 }} onClick={() => onSwitchTab('batches')}>查看导入历史核实批次</Button>
                ) : null}
              </div>
            }
          />
        ) : null}

        <Card size="small">
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Checkbox data-testid="import-confirm-check" checked={confirmChecked} onChange={(e) => setConfirmChecked(e.target.checked)}>
              我已核对本次导入的目标考试、身份匹配、口径与增改/跳过范围，确认写入本地档案。
            </Checkbox>
            <Space wrap>
              <Button type="primary" size="large" data-testid="import-commit-btn" loading={committing} disabled={!confirmChecked || Number(preview?.issueCounts?.blocker || 0) > 0} onClick={() => void handleCommit()}>
                确认提交入库
              </Button>
              <Button loading={previewLoading} onClick={() => void handleGeneratePreview(3)}>重新生成预览</Button>
              <Button onClick={() => { setConfirmChecked(false); setWizardStep(2); }}>返回第3步处理异常</Button>
            </Space>
          </Space>
        </Card>
      </Space>
    );
  };

  const renderStep5 = () => {
    const counts = commitResult?.counts || {};
    return (
      <div data-testid="import-commit-success">
        <Result
          status="success"
          title="导入批次已成功提交入库"
          subTitle={
            <Space direction="vertical" size={4}>
              <span>导入批次 batchId：<code>{commitResult?.batchId || '—'}</code></span>
              <span>提交后数据版本 commitRevision：R{commitResult?.dataRevision ?? commitResult?.revision ?? '—'}（已广播全局 revision 更新）</span>
              <span>
                计数明细：新增 {counts.insert ?? 0}、更新 {counts.update ?? 0}、未变 {counts.unchanged ?? counts?.unchanged ?? 0}、跳过 {counts.skip ?? 0}
                {commitResult?.unchanged !== undefined && counts.unchanged === undefined ? `、未变 ${commitResult.unchanged}` : ''}
              </span>
            </Space>
          }
          extra={
            <Space wrap>
              <Button type="primary" onClick={() => navigate('/dashboard')}>查看班主任工作台</Button>
              <Button onClick={() => navigate('/compare')}>查看全班进退步</Button>
              <Button
                onClick={() => {
                  setJobId(null); setJobState(null); setSources([]);
                  setPreview(null); setCommitResult(null); setStep3Blocker(null); setConfirmChecked(false);
                  setTargetKind('EXAM');
                  setWizardStep(0);
                }}
              >
                继续向此考试补导单科/排名/逐题
              </Button>
              <Button onClick={() => onSwitchTab('batches')}>查看导入历史/撤回</Button>
            </Space>
          }
        />
        <Alert type="info" showIcon message="持久化与可审计说明：原件已按内容哈希归档保存，全部变更写入 change_set 审计；后续如发现问题可在「导入历史」预览撤回（若存在后续依赖系统会拒绝盲撤）。" />
      </div>
    );
  };

  return (
    <div>
      <Card size="small" style={{ marginBottom: 12, background: '#f8fafc' }}>
        <Space wrap size={16} style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={12}>
            <span style={{ fontWeight: 600 }}>目标：{targetLabel}</span>
            <Tag color="geekblue">baseRevision：R{jobState?.baseRevision ?? '—'}</Tag>
            {jobState ? <Tag color={jobState.phase === 'COMMITTED' ? 'green' : isBusyPhase(jobState.phase) ? 'blue' : 'orange'}>作业状态：{jobState.phase}</Tag> : null}
            {jobState?.seq !== undefined ? <span style={{ fontSize: 12, color: '#64748b' }}>seq {jobState.seq}</span> : null}
          </Space>
          {jobId ? (
            <Space size={8} wrap>
              <Button size="small" onClick={() => void handleSetTargetOnJob()}>同步上方目标到当前作业</Button>
              <Button size="small" danger loading={cancelBusy} onClick={() => void handleCancelJob()}>取消当前作业</Button>
            </Space>
          ) : null}
        </Space>
        {jobState ? (
          <div style={{ marginTop: 10 }}>
            <Progress
              percent={progressPercent}
              status={jobState.phase === 'FAILED' ? 'exception' : jobState.phase === 'COMMITTED' ? 'success' : isBusyPhase(jobState.phase) ? 'active' : 'normal'}
            />
            <div style={{ fontSize: 12, color: '#52657a' }}>
              阶段 {jobState.phase}：{jobState.message || '—'}
              {jobState.total ? `（处理 ${jobState.processed ?? 0}/${jobState.total}）` : `（已处理 ${jobState.processed ?? 0} 项）`}
              {jobState.currentDisplayName ? `；当前文件：${jobState.currentDisplayName}` : ''}
            </div>
          </div>
        ) : null}
      </Card>

      <Steps
        current={wizardStep}
        size="small"
        style={{ marginBottom: 18 }}
        items={[
          { title: '目标与来源' }, { title: '识别与映射' }, { title: '身份与异常' }, { title: '影响预览' }, { title: '提交结果' }
        ]}
      />

      {wizardStep === 0 ? renderStep1() : null}
      {wizardStep === 1 ? renderStep2() : null}
      {wizardStep === 2 ? renderStep3() : null}
      {wizardStep === 3 ? renderStep4() : null}
      {wizardStep === 4 ? renderStep5() : null}

      {/* Quick create exam */}
      <Modal
        title="快速新建考试" open={examModalOpen} onCancel={() => setExamModalOpen(false)}
        onOk={() => void handleQuickCreateExam()} confirmLoading={quickExamSaving} okText="创建并选用"
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Input aria-label="新考试名称" placeholder="考试名称（如 高三12月月考）" value={newExamName} onChange={(e) => setNewExamName(e.target.value)} />
          <div>
            <span style={{ marginRight: 8 }}>考试日期</span>
            <Input type="date" aria-label="新考试日期" style={{ width: 180 }} value={newExamDate} onChange={(e) => setNewExamDate(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 6 }}>默认学科（满分按系统学科默认配置）</div>
            <Checkbox.Group
              value={newExamSubjects} onChange={(v) => setNewExamSubjects(v.map(String))}
              options={[
                { value: 'chinese', label: '语文' }, { value: 'math', label: '数学' }, { value: 'english', label: '英语' },
                { value: 'politics', label: '政治' }, { value: 'history', label: '历史' }, { value: 'geography', label: '地理' }
              ]}
            />
          </div>
        </Space>
      </Modal>

      {/* Quick create class */}
      <Modal
        title="快速新建班级" open={classModalOpen} onCancel={() => setClassModalOpen(false)}
        onOk={() => void handleQuickCreateClass()} confirmLoading={quickClassSaving} okText="创建并选用"
      >
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
          <Input aria-label="新班级学校名" placeholder="学校名称（必填）" value={newClassForm.schoolName} onChange={(e) => setNewClassForm((f) => ({ ...f, schoolName: e.target.value }))} />
          <Input aria-label="新班级学年" placeholder="学年（如 2025-2026）" value={newClassForm.academicYear} onChange={(e) => setNewClassForm((f) => ({ ...f, academicYear: e.target.value }))} />
          <Input aria-label="新班级年级" placeholder="年级（如 高三年级）" value={newClassForm.grade} onChange={(e) => setNewClassForm((f) => ({ ...f, grade: e.target.value }))} />
          <Input aria-label="新班级编码" placeholder="班级编码 classCode（必填，如 3）" value={newClassForm.classCode} onChange={(e) => setNewClassForm((f) => ({ ...f, classCode: e.target.value }))} />
          <Input aria-label="新班级名称" placeholder="班级显示名称（可选，如 高三3班）" value={newClassForm.name} onChange={(e) => setNewClassForm((f) => ({ ...f, name: e.target.value }))} />
        </Space>
      </Modal>

      {/* Student search link modal */}
      <Modal
        title={`搜索学生进行关联：${linkModalTarget?.label || ''}`}
        open={Boolean(linkModalTarget)} onCancel={() => setLinkModalTarget(null)} footer={null} width={620}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Space.Compact style={{ width: '100%' }}>
            <Input aria-label="关联学生搜索关键词" placeholder="输入姓名、学号或考生号搜索真实学生档案" value={linkSearch} onChange={(e) => setLinkSearch(e.target.value)} onPressEnter={() => void handleSearchLinkStudents(linkSearch)} />
            <Button type="primary" onClick={() => void handleSearchLinkStudents(linkSearch)}>搜索</Button>
          </Space.Compact>
          <Table
            size="small" rowKey="id" dataSource={linkCandidates} pagination={{ pageSize: 10 }}
            columns={[
              { title: '姓名', dataIndex: 'displayName' },
              { title: '学生ID', dataIndex: 'id', render: (v: string) => <code style={{ fontSize: 11 }}>{v.slice(0, 14)}…</code> },
              { title: '状态', dataIndex: 'status', render: (s: string) => <StatusTag value={s} /> },
              {
                title: '操作', key: 'op',
                render: (_: any, stu: any) => (
                  <Button
                    size="small" type="primary"
                    onClick={() => {
                      if (!linkModalTarget) return;
                      void doResolve([{ candidateId: linkModalTarget.candidateId, action: 'link', studentId: stu.id, reason: '教师核对身份后关联' }]);
                      setLinkModalTarget(null);
                    }}
                  >
                    关联到此学生
                  </Button>
                )
              }
            ]}
          />
        </Space>
      </Modal>
    </div>
  );
}
