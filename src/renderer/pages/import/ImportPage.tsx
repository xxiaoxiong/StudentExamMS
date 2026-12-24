import React, { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Result, Space, Steps, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useRegisterPageContext, useContextStore } from '../../stores/context';
import { V2PageHeader } from '../../components/history-ui';
import { friendlyError } from '../../utils/format';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT } from '../../../shared/history-domain';
import { StageSelect, type NewClassFields, type NewExamFields } from './StageSelect';
import { StageReview } from './StageReview';
import { StageConfirm } from './StageConfirm';
import { useImportJob } from './useImportJob';
import { buildHistoryPasteMapping, defaultAcademicYear, todayLocalIso, type PendingSource } from './import-helpers';
import { IMPORT_TEMPLATES, type ImportTemplateKind } from '../../../shared/import-templates';

const DRAFT_PREFIX = 'draft:';

export function ImportPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const urlExamId = searchParams.get('examId') || '';
  const urlClassId = searchParams.get('classId') || '';
  const urlKindParam = searchParams.get('kind') || '';
  const urlKind = urlKindParam === 'roster' ? 'ROSTER' : 'EXAM';

  const classes = useContextStore((s) => s.classes);
  const setClasses = useContextStore((s) => s.setClasses);

  const [kind, setKind] = useState<'EXAM' | 'ROSTER'>(urlKind);
  const [promptKind, setPromptKind] = useState<ImportTemplateKind>(urlKindParam === 'roster' ? 'ROSTER' : urlKindParam === 'questions' ? 'QUESTIONS' : 'SCORES');
  const [classId, setClassId] = useState(urlClassId);
  const [newClassOpen, setNewClassOpen] = useState(false);
  const [newClass, setNewClass] = useState<NewClassFields>({ schoolName: '', academicYear: defaultAcademicYear(), grade: '', classCode: '', name: '' });
  const [examId, setExamId] = useState(urlExamId);
  const [newExamOpen, setNewExamOpen] = useState(!urlExamId);
  const [newExam, setNewExam] = useState<NewExamFields>({ name: '', examDate: todayLocalIso(), maxPoints: '' });

  const [sources, setSources] = useState<PendingSource[]>([]);
  const [pasteText, setPasteText] = useState('');
  const [step, setStep] = useState<0 | 1 | 2 | 3>(0);
  const [stageBusy, setStageBusy] = useState(false);
  const [templateBusy, setTemplateBusy] = useState<ImportTemplateKind | null>(null);
  const [stageError, setStageError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [previewing, setPreviewing] = useState(false);
  const [blockerNotice, setBlockerNotice] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [checked, setChecked] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [commitStale, setCommitStale] = useState(false);
  const [commitResult, setCommitResult] = useState<any>(null);
  const autoExamRef = useRef<string | null>(null);
  const committedRef = useRef(false);
  const job = useImportJob();

  const examListQ = useQuery({
    queryKey: ['history', 'examList', 'ALL'],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.historyExamList({}))
  });
  const historyExams: any[] = examListQ.data?.items || [];

  useRegisterPageContext({
    pageId: 'data', classId: classId || undefined, examId: examId || undefined, subjectCode: 'history', metricCode: HISTORY_RAW_METRIC,
    filters: { step: String(step), kind }
  });

  useEffect(() => {
    if (!classId && classes.length > 0) setClassId(classes[0].id);
  }, [classes, classId]);

  useEffect(() => {
    if (urlExamId && !examId && historyExams.some((e) => e.id === urlExamId)) setExamId(urlExamId);
  }, [urlExamId, examId, historyExams]);

  useEffect(() => {
    // Clean up an auto-created DRAFT exam if the teacher leaves the import flow before commit.
    return () => {
      const aid = autoExamRef.current;
      if (aid && !committedRef.current) {
        autoExamRef.current = null;
        void (async () => {
          try {
            const guard = await newWriteGuard('离开导入流程，归档未提交的草稿考试');
            await callApi(() => window.studyAPI.exams.archive({ examId: aid, guard: { ...guard, reason: '离开导入流程，清理未提交的草稿考试' } }));
          } catch { /* cleanup is best-effort; draft never becomes an active formal exam */ }
        })();
      }
    };
  }, []);

  const refreshClasses = async () => {
    const res = await callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 }));
    const items = (res.items || []).map((c: any) => ({ id: String(c.id), name: String(c.name || '未命名班级') }));
    setClasses(items);
    return items;
  };

  const cleanupAutoExam = async () => {
    const aid = autoExamRef.current;
    if (!aid) return;
    autoExamRef.current = null;
    try {
      const guard = await newWriteGuard('取消导入，归档自动创建的草稿考试');
      await callApi(() => window.studyAPI.exams.archive({ examId: aid, guard: { ...guard, reason: '取消导入，清理自动创建的草稿考试' } }));
    } catch { /* draft remains hidden from V2 active lists */ }
    setExamId('');
    setNewExamOpen(true);
    await queryClient.invalidateQueries();
  };

  const ensureTargets = async (): Promise<{ examId: string | null; classId: string }> => {
    let cid = classId;
    if (!cid) {
      const f = newClass;
      if (!f.schoolName.trim() || !f.academicYear.trim() || !f.grade.trim() || !f.classCode.trim()) {
        throw new Error('请先选择班级，或在“新建班级”中填写学校、学年、年级和班级编号');
      }
      const guard = await newWriteGuard('导入时新建班级');
      const res = await callApi<any>(() => window.studyAPI.classes.create({
        data: { schoolName: f.schoolName.trim(), academicYear: f.academicYear.trim(), grade: f.grade.trim(), classCode: f.classCode.trim(), name: f.name.trim() || undefined, selectionGroup: HISTORY_SUBJECT },
        guard
      }));
      cid = String(res?.item?.id || res?.id || '');
      if (!cid) throw new Error('新建班级失败：未返回班级 ID');
      const list = await refreshClasses();
      if (!list.some((c: any) => c.id === cid)) { /* store refresh may lag; keep id */ }
      setClassId(cid);
      setNewClassOpen(false);
    }
    if (kind === 'EXAM') {
      if (examId && !examId.startsWith(DRAFT_PREFIX)) return { examId, classId: cid };
      const f = newExam;
      if (!f.name.trim()) throw new Error('请选择已有历史考试，或填写新建考试名称');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f.examDate)) throw new Error('请选择有效的考试日期');
      const maxPoints = f.maxPoints.trim() ? Number(f.maxPoints) : null;
      if (maxPoints !== null && (!Number.isFinite(maxPoints) || maxPoints <= 0)) throw new Error('历史满分必须为正数或留空（待确认）');
      const maxU = maxPoints !== null ? Math.round(maxPoints * 10000) : null;
      const guard = await newWriteGuard('导入时快速新建历史考试（草稿）');
      const res = await callApi<any>(() => window.studyAPI.exams.create({
        data: {
          name: f.name.trim(), examDate: f.examDate, examType: '历史考试', status: 'DRAFT',
          subjects: [{ subjectCode: HISTORY_SUBJECT, maxRawU: maxU }],
          metrics: [{ metricCode: HISTORY_RAW_METRIC, kind: 'SUBJECT', scoreBasis: 'RAW', maxU, subjectCode: HISTORY_SUBJECT, displayName: '历史原始分' }]
        },
        guard
      }));
      const id = String(res?.item?.id || res?.id || '');
      if (!id) throw new Error('新建考试失败：未返回考试 ID');
      autoExamRef.current = id;
      setExamId(id);
      await queryClient.invalidateQueries();
      return { examId: id, classId: cid };
    }
    return { examId: null, classId: cid };
  };

  const handleDownloadTemplate = async (tplKind: ImportTemplateKind) => {
    if (templateBusy) return;
    setTemplateBusy(tplKind);
    try {
      const spec = IMPORT_TEMPLATES[tplKind];
      const saved = await callApi<any>(() => window.studyAPI.system.selectSavePath({
        kind: 'TEMPLATE', suggestedName: `${spec.fileBaseName}.xlsx`, format: 'XLSX'
      }));
      if (saved?.canceled || !saved?.saveToken) return;
      const res = await callApi<any>(() => window.studyAPI.imports.exportTemplate({
        saveToken: saved.saveToken, templateKind: tplKind
      }));
      message.success(`模板已保存：${res?.displayName || `${spec.fileBaseName}.xlsx`}。用 Excel 按“填写说明”工作表逐行填写后，回到本页点“选择文件”或直接拖入即可。`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setTemplateBusy(null);
    }
  };

  const mergeSources = (items: PendingSource[]) => {
    setSources((prev) => {
      const map = new Map<string, PendingSource>();
      for (const s of prev) map.set(s.token, s);
      for (const s of items) if (s.token) map.set(s.token, s);
      return Array.from(map.values());
    });
  };

  const handleSelectFiles = async () => {
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.selectFiles({}));
      if (res?.canceled) return;
      const items: PendingSource[] = [];
      for (const f of (Array.isArray(res?.files) ? res.files : [])) {
        const token = f.fileToken || f.token;
        if (token) items.push({ token, displayName: f.displayName || f.name || '已选文件', sizeBytes: f.sizeBytes });
      }
      for (const t of (Array.isArray(res?.sourceTokens) ? res.sourceTokens : [])) {
        if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `已授权文件（${String(t).slice(0, 8)}）` });
      }
      mergeSources(items);
      if (!items.length) message.warning('未返回可用文件');
    } catch (err) { setStageError(friendlyError(err)); }
  };

  const handleSelectDirectory = async () => {
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.selectDirectory({}));
      if (res?.canceled) return;
      const items: PendingSource[] = [];
      if (res?.dirToken) items.push({ token: res.dirToken, displayName: `目录：${res.displayName || '所选目录'}` });
      for (const t of (Array.isArray(res?.sourceTokens) ? res.sourceTokens : [])) {
        if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `目录内文件（${String(t).slice(0, 8)}）` });
      }
      mergeSources(items);
    } catch (err) { setStageError(friendlyError(err)); }
  };

  const handleDropFiles = async (files: File[]) => {
    if (!files.length) return;
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.authorizeDroppedFiles(files));
      const items: PendingSource[] = [];
      for (const f of (Array.isArray(res?.files) ? res.files : [])) {
        if (f?.fileToken) items.push({ token: f.fileToken, displayName: f.displayName || '拖入文件', sizeBytes: f.sizeBytes });
      }
      for (const t of (Array.isArray(res?.sourceTokens) ? res.sourceTokens : [])) {
        if (t && !items.some((i) => i.token === t)) items.push({ token: t, displayName: `拖入文件（${String(t).slice(0, 8)}）` });
      }
      mergeSources(items);
      if (items.length) message.success(`已接收 ${items.length} 个文件（仅本机处理）`);
    } catch (err) { setStageError(friendlyError(err)); }
  };

  const handleStartDiscover = async () => {
    setStageError(null); setNotice(null);
    if (!sources.length) {
      setStageError(promptKind === 'QUESTIONS'
        ? '请先选择或拖入历史逐题分析表（.xlsx）；没有现成文件可先下载上方“历史逐题分析表模板”填写'
        : '请先选择、拖入文件，或使用下方粘贴表格文本');
      return;
    }
    setStageBusy(true);
    try {
      const target = await ensureTargets();
      const disc = await callApi<any>(() => window.studyAPI.imports.discover({
        sourceTokens: sources.map((s) => s.token),
        ...(kind === 'EXAM' && target.examId ? { targetExamId: target.examId } : {}),
        ...(kind === 'ROSTER' ? { rosterClassId: target.classId } : {}),
        kindHint: kind
      }));
      const jid = disc?.jobId || disc?.state?.jobId;
      if (!jid) throw new Error('识别接口未返回作业 ID');
      job.setJobId(jid);
      if (disc?.state) job.setJobState(disc.state);
      await job.pollUntilStable(jid);
      try {
        await job.setTargetOnJob(kind === 'ROSTER' ? { rosterClassId: target.classId } : { targetExamId: target.examId || undefined, targetClassId: target.classId });
      } catch { /* target binding is best-effort when already set at discover */ }
      setStep(1); setRefreshTick((x) => x + 1);
      setNotice(null);
    } catch (err) {
      setStageError(friendlyError(err));
      await cleanupAutoExam();
    } finally { setStageBusy(false); }
  };

  const handlePasteImport = async () => {
    setStageError(null); setNotice(null);
    if (promptKind === 'QUESTIONS') { setStageError('历史逐题分析表包含多列统计与答错名单，请使用模板填写后上传 .xlsx 文件'); return; }
    if (!pasteText.trim()) { setStageError('请先粘贴表格文本（首行为表头）'); return; }
    setStageBusy(true);
    try {
      const existingExam = kind === 'EXAM' ? historyExams.find((e) => e.id === examId) : null;
      const maxPoints = kind === 'EXAM'
        ? (existingExam?.maxPoints ?? (newExam.maxPoints.trim() ? Number(newExam.maxPoints) : null))
        : null;
      const built = buildHistoryPasteMapping(pasteText, { kind, maxPoints });
      const target = await ensureTargets();
      const res = await callApi<any>(() => window.studyAPI.imports.paste({
        target: { kind: kind === 'ROSTER' ? 'ROSTER' : 'EXAM', ...(target.examId ? { examId: target.examId } : {}), classId: target.classId },
        mapping: built.mapping, text: pasteText
      }));
      const jid = res?.jobId || res?.state?.jobId;
      if (!jid) throw new Error('粘贴识别未返回作业 ID');
      job.setJobId(jid);
      if (res?.state) job.setJobState(res.state);
      await job.pollUntilStable(jid);
      await job.refresh(jid);
      setStep(1); setRefreshTick((x) => x + 1);
      setNotice(`已识别粘贴内容（${res?.rowCount ?? built.recognized.length} 列/行候选），请核对下方结果`);
    } catch (err) {
      setStageError(friendlyError(err));
      await cleanupAutoExam();
    } finally { setStageBusy(false); }
  };

  const handlePreview = async () => {
    setPreviewing(true); setBlockerNotice(null); setStageError(null);
    try {
      await job.refresh();
      const p = await job.preview();
      if (p?.resolutionsRequired || Number(p?.issueCounts?.blocker || 0) > 0) {
        setPreview(null);
        setBlockerNotice(`仍存在 ${p?.issueCounts?.blocker ?? 0} 个阻断问题${p?.resolutionsRequired ? '或待确认项' : ''}。请先在上方处理异常，再点击“预览并确认”。`);
        await job.refresh();
        setRefreshTick((x) => x + 1);
        return;
      }
      setPreview(p); setChecked(false); setCommitError(null); setCommitStale(false); setStep(2);
    } catch (err) {
      setBlockerNotice(friendlyError(err));
      await job.refresh();
      setRefreshTick((x) => x + 1);
    } finally { setPreviewing(false); }
  };

  const handleCommit = async () => {
    if (!preview || !checked) return;
    setCommitting(true); setCommitError(null); setCommitStale(false);
    try {
      const res = await job.commit(preview);
      committedRef.current = true;
      const rev = Number(res?.dataRevision ?? res?.revision ?? 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      let finalExamId = kind === 'EXAM' ? examId : null;
      if (autoExamRef.current) {
        const aid = autoExamRef.current;
        try {
          const guard = await newWriteGuard('导入提交后启用历史考试');
          await callApi(() => window.studyAPI.exams.update({ examId: aid, patch: { status: 'ACTIVE' }, guard: { ...guard, reason: '导入提交后启用历史考试' } }));
        } catch { /* keep draft if activation fails; data commit already succeeded and can be activated from data tab */ }
        autoExamRef.current = null;
        finalExamId = aid;
      }
      setCommitResult({ ...res, examId: finalExamId, classId, kind });
      setStep(3);
      await queryClient.invalidateQueries();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'STALE_REVISION' || code === 'CONFLICT') { setCommitStale(true); setCommitError(friendlyError(err)); }
      else setCommitError(friendlyError(err));
    } finally { setCommitting(false); }
  };

  const handleCancelAndBack = async () => {
    if (committing) return;
    try {
      if (job.jobId) {
        const res = await job.cancelJob();
        if (res && res.cancelled === false) {
          message.warning(`取消未生效：作业可能正在提交或已结束（${res.state || res.message || ''}）`);
          return;
        }
      }
    } catch { /* still allow local reset; backend job may already be terminal */ }
    await cleanupAutoExam();
    job.resetJob();
    setPreview(null); setChecked(false); setCommitError(null); setCommitStale(false); setBlockerNotice(null);
    setStep(0);
    setNotice('已取消本次导入；原有正式数据未被修改，可以重新选择文件开始。');
    setRefreshTick((x) => x + 1);
  };

  const currentStep = step === 3 ? 2 : step;
  const currentExamName = examId
    ? (historyExams.find((e) => e.id === examId)?.name
      || (examId.startsWith(DRAFT_PREFIX) ? '' : commitResult?.examName || (newExam.name || null))
      || null)
    : null;
  const className = classes.find((c) => c.id === classId)?.name || (newClass.name || (newClass.grade && newClass.classCode ? `${newClass.grade}${newClass.classCode}班` : '新建班级'));
  const examMaxPoints = kind === 'EXAM'
    ? (historyExams.find((e) => e.id === examId)?.maxPoints ?? (newExam.maxPoints.trim() ? Number(newExam.maxPoints) : null))
    : null;

  return (
    <div data-testid="history-import-page">
      <V2PageHeader
        title={promptKind === 'QUESTIONS' ? '补充历史逐题数据' : '导入历史考试'}
        description={promptKind === 'QUESTIONS'
          ? '三步完成：下载/填写历史逐题分析表 → 核对题目、满分与答错名单 → 确认并生成逐题分析。模板与文件只在本机处理，不会上传网络。'
          : '三步完成：下载模板或选择已有成绩单 → 核对识别结果（有异常才需要处理）→ 确认并开始分析。模板与文件只在本机处理，不会上传网络。'}
        actions={<Button onClick={() => navigate(-1)}>返回</Button>}
      />
      <div style={{ maxWidth: 640, margin: '0 auto 18px' }}>
        <Steps
          current={currentStep}
          size="small"
          items={[
            { title: '选择数据' },
            { title: '核对识别结果' },
            { title: '确认并开始分析' }
          ]}
        />
      </div>

      {step === 0 ? (
        <>
          {notice ? <Alert type="info" showIcon message={notice} style={{ marginBottom: 12 }} /> : null}
          <StageSelect
            kind={kind}
            promptKind={promptKind}
            onKindChange={(k) => { setKind(k); setPromptKind(k === 'ROSTER' ? 'ROSTER' : 'SCORES'); setStageError(null); }}
            classes={classes}
            classId={classId}
            onClassChange={(id) => { setClassId(id); setStageError(null); }}
            newClassOpen={newClassOpen}
            setNewClassOpen={setNewClassOpen}
            newClass={newClass}
            setNewClass={setNewClass}
            historyExams={historyExams.map((e) => ({ id: e.id, name: e.name, examDate: e.examDate, maxPoints: e.maxPoints, hasHistorySubject: e.hasHistorySubject }))}
            examId={examId}
            onExamChange={(id) => { setExamId(id); setStageError(null); }}
            newExamOpen={newExamOpen}
            setNewExamOpen={setNewExamOpen}
            newExam={newExam}
            setNewExam={setNewExam}
            sources={sources}
            onSelectFiles={() => void handleSelectFiles()}
            onSelectDirectory={() => void handleSelectDirectory()}
            onDropFiles={(files) => void handleDropFiles(files)}
            onRemoveSource={(token) => setSources((prev) => prev.filter((s) => s.token !== token))}
            pasteText={pasteText}
            setPasteText={setPasteText}
            onPasteImport={() => void handlePasteImport()}
            onDownloadTemplate={(k) => { if (kind === 'EXAM') setPromptKind(k); void handleDownloadTemplate(k); }}
            templateBusy={templateBusy}
            busy={stageBusy}
            error={stageError}
            notice={null}
            onStart={() => { if (pasteText.trim() && !sources.length) void handlePasteImport(); else void handleStartDiscover(); }}
          />
        </>
      ) : null}

      {step === 1 ? (
        <StageReview
          controller={job}
          kind={kind}
          promptKind={promptKind}
          examMaxPoints={examMaxPoints}
          refreshTick={refreshTick}
          onPreview={handlePreview}
          onCancelAndBack={() => void handleCancelAndBack()}
          previewing={previewing}
          blockerNotice={blockerNotice}
        />
      ) : null}

      {step === 2 && preview ? (
        <StageConfirm
          preview={preview}
          examName={currentExamName}
          className={className}
          kind={kind}
          checked={checked}
          setChecked={setChecked}
          committing={committing}
          error={commitError}
          stale={commitStale}
          onCommit={() => void handleCommit()}
          onBack={() => { setStep(1); setBlockerNotice(null); setRefreshTick((x) => x + 1); }}
          onRepreview={() => void handlePreview()}
          onCancelAndBack={() => void handleCancelAndBack()}
        />
      ) : null}

      {step === 3 && commitResult ? (
        <div data-testid="import-success">
        <Result
          status="success"
          title={promptKind === 'QUESTIONS' ? '历史逐题数据已导入并开始分析' : kind === 'ROSTER' ? '学生名册已导入' : '历史成绩已导入并开始分析'}
          subTitle={
            kind === 'ROSTER'
              ? `已写入本地工作区（新增 ${commitResult.counts?.insert ?? 0}、更新 ${commitResult.counts?.update ?? 0}、未变化 ${commitResult.counts?.unchanged ?? 0}、跳过 ${commitResult.counts?.skip ?? 0}）。`
              : `已写入本地工作区并保留原始来源与审计（新增 ${commitResult.counts?.insert ?? 0}、更新 ${commitResult.counts?.update ?? 0}、未变化 ${commitResult.counts?.unchanged ?? 0}、跳过 ${commitResult.counts?.skip ?? 0}）。`
          }
          extra={
            <Space wrap size={12}>
              {kind === 'EXAM' && commitResult.examId ? (
                <Button
                  type="primary" size="large"
                  onClick={() => navigate(`/exams/${encodeURIComponent(commitResult.examId)}?${new URLSearchParams({ ...(promptKind === 'QUESTIONS' ? { tab: 'questions' } : {}), ...(commitResult.classId ? { classId: commitResult.classId } : {}) }).toString()}`)}
                  data-testid="import-success-primary"
                >
                  {promptKind === 'QUESTIONS' ? '查看本次逐题分析' : '查看本次历史考试分析'}
                </Button>
              ) : (
                <Button type="primary" size="large" onClick={() => navigate(`/students${commitResult.classId ? `?classId=${encodeURIComponent(commitResult.classId)}` : ''}`)} data-testid="import-success-primary">
                  查看学生列表
                </Button>
              )}
              {kind === 'EXAM' && commitResult.examId && promptKind !== 'QUESTIONS' ? (
                <Button size="large" onClick={() => navigate(`/exams/import?${new URLSearchParams({ examId: commitResult.examId, ...(commitResult.classId ? { classId: commitResult.classId } : {}), kind: 'questions' }).toString()}`)}>
                  补充逐题数据
                </Button>
              ) : kind === 'ROSTER' ? (
                <Button size="large" onClick={() => { setStep(0); setKind('EXAM'); setPromptKind('SCORES'); setSources([]); setCommitResult(null); setNotice('继续导入历史成绩：请选择成绩单文件；已导入的名册会用于识别学生身份。'); }}>继续导入历史成绩</Button>
              ) : null}
              <Button size="large" onClick={() => navigate(`/dashboard${commitResult.classId ? `?classId=${encodeURIComponent(commitResult.classId)}${commitResult.examId ? `&examId=${encodeURIComponent(commitResult.examId)}` : ''}` : ''}`)}>
                回到工作台
              </Button>
            </Space>
          }
        />
        </div>
      ) : null}
    </div>
  );
}
