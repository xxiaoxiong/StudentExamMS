import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Drawer, InputNumber, Modal, Radio, Select, Space,
  Table, Tabs, Tag, Typography, message
} from 'antd';
import ReactECharts from 'echarts-for-react';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { friendlyError, formatPoints, formatPct, statusLabel } from '../../utils/format';
import { PageHeader, QueryState, RevisionNote, ScoreCell, SourceDrawer, StatusTag } from '../../components/common';

const QUESTION_KIND_LABEL: Record<string, string> = {
  LEAF: 'LEAF 计分小题', GROUP: 'GROUP 父题', PAPER_SUMMARY: 'PAPER_SUMMARY 卷面汇总'
};

const SELECT_COMMON = { showSearch: true, optionFilterProp: 'label' as const, size: 'small' as const };

function normItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? res.items : [];
}

export function QuestionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const globalExamId = useContextStore((s) => s.globalExamId);
  const globalSubjectCode = useContextStore((s) => s.globalSubjectCode);

  const [examId, setExamId] = useState<string>(() => searchParams.get('examId') || globalExamId || '');
  const [subjectCode, setSubjectCode] = useState<string>(() => searchParams.get('subjectCode') || globalSubjectCode || '');
  const [classId, setClassId] = useState<string>(() => searchParams.get('classId') || '');
  const [studentId, setStudentId] = useState<string>(() => searchParams.get('studentId') || '');
  const [qScope, setQScope] = useState<'LEAF' | 'ALL'>(() => (searchParams.get('qScope') === 'ALL' ? 'ALL' : 'LEAF'));
  const [activeTab, setActiveTab] = useState<string>(() => searchParams.get('tab') || 'list');
  const [sectionKey, setSectionKey] = useState<string>(() => searchParams.get('sectionKey') || 'ALL');
  const [thresholdText, setThresholdText] = useState<string>(() => searchParams.get('threshold') || '');
  const [thresholdU, setThresholdU] = useState<number | undefined>(undefined);

  const [exams, setExams] = useState<any[]>([]);
  const [examDetail, setExamDetail] = useState<any>(null);
  const [subjects, setSubjects] = useState<any[]>([]);
  const [classes, setClasses] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [studentSearch, setStudentSearch] = useState('');

  const [listData, setListData] = useState<any>(null);
  const [listLoading, setListLoading] = useState(false);
  const [listError, setErrorState] = useState<unknown>(null);
  const [listPage, setListPage] = useState(1);

  const [typeTags, setTypeTags] = useState<any[]>([]);
  const [detailId, setDetailId] = useState<string | null>(() => searchParams.get('questionId') || null);
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [selectedTypeTag, setSelectedTypeTag] = useState<string | undefined>(undefined);
  const [rowTypeSelections, setRowTypeSelections] = useState<Record<string, string>>({});
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);

  const [analysisData, setAnalysisData] = useState<any>(null);
  const [analysisLoading, setAnalysisLoading] = useState(false);
  const [analysisError, setAnalysisError] = useState<unknown>(null);

  const [trendExamIds, setTrendExamIds] = useState<string[]>(() => {
    const raw = searchParams.get('trendExamIds');
    return raw ? raw.split(',').filter(Boolean) : [];
  });
  const [trendTagIds, setTrendTagIds] = useState<string[]>([]);
  const [trendData, setTrendData] = useState<any>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const [trendError, setTrendError] = useState<unknown>(null);

  const [recState, setRecState] = useState<string>('ALL');
  const [recData, setRecData] = useState<any>(null);
  const [recLoading, setRecLoading] = useState(false);
  const [recError, setRecError] = useState<unknown>(null);

  const [heatmapTagIds, setHeatmapTagIds] = useState<string[]>([]);
  const [heatData, setHeatData] = useState<any>(null);
  const [heatLoading, setHeatLoading] = useState(false);
  const [heatError, setHeatError] = useState<unknown>(null);
  const [heatCell, setHeatCell] = useState<any>(null);

  useRegisterPageContext({
    pageId: 'question-analysis',
    examId: examId || undefined,
    subjectCode: subjectCode || undefined,
    studentId: studentId || undefined,
    classId: classId || undefined,
    filters: { tab: activeTab, threshold: thresholdText || '未设置', scope: qScope }
  });

  const syncUrl = useCallback((patch: Record<string, string | undefined>) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  const loadBase = useCallback(async () => {
    try {
      const [exRes, clsRes, subRes, stuRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false })),
        callApi<any>(() => window.studyAPI.students.list({ page: 1, pageSize: 100, filter: { status: 'ACTIVE' } }))
      ]);
      const exItems = normItems(exRes).slice().sort((a, b) => String(b.examDate || '').localeCompare(String(a.examDate || '')));
      setExams(exItems);
      setClasses(normItems(clsRes));
      setSubjects(Array.isArray(subRes) ? subRes : normItems(subRes));
      setStudents(normItems(stuRes));
      setExamId((cur) => cur || exItems[0]?.id || '');
    } catch (err) {
      message.error(friendlyError(err));
    }
  }, []);

  useEffect(() => { void loadBase(); }, [loadBase]);

  useEffect(() => {
    let cancelled = false;
    if (!examId) { setExamDetail(null); return; }
    callApi<any>(() => window.studyAPI.exams.get({ examId }))
      .then((d) => {
        if (cancelled) return;
        setExamDetail(d);
        const subs = d?.subjects || [];
        setSubjectCode((cur) => {
          if (cur && subs.some((s: any) => s.subjectCode === cur)) return cur;
          return subs[0]?.subjectCode || cur || '';
        });
      })
      .catch((err) => { if (!cancelled) message.error(friendlyError(err)); });
    return () => { cancelled = true; };
  }, [examId]);

  const subjectOptions = useMemo(() => {
    const subs = examDetail?.subjects;
    if (Array.isArray(subs) && subs.length) {
      return subs.map((s: any) => ({ value: s.subjectCode, label: `${s.subjectName || s.displayName || s.subjectCode}（${s.subjectCode}）` }));
    }
    return subjects.map((s: any) => ({ value: s.code, label: `${s.displayName || s.code}（${s.code}）` }));
  }, [examDetail, subjects]);

  const examSubjectId = useMemo(() => {
    const subs = examDetail?.subjects || [];
    return subs.find((s: any) => s.subjectCode === subjectCode)?.id || '';
  }, [examDetail, subjectCode]);

  const loadStudents = useCallback(async (search: string, cid?: string) => {
    try {
      const filter: any = { status: 'ACTIVE' };
      if (search.trim()) filter.search = search.trim();
      if (cid) filter.classId = cid;
      const res = await callApi<any>(() => window.studyAPI.students.list({ filter, page: 1, pageSize: 100 }));
      setStudents(normItems(res));
    } catch { /* non-blocking search */ }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => { void loadStudents(studentSearch, classId || undefined); }, 250);
    return () => clearTimeout(timer);
  }, [studentSearch, classId, loadStudents]);

  const loadTypeCatalog = useCallback(async (sub: string) => {
    if (!sub) { setTypeTags([]); return; }
    try {
      const res = await callApi<any>(() => window.studyAPI.knowledge.catalog({ subjectCode: sub, namespace: 'QUESTION_TYPE', includeInactive: false }));
      setTypeTags(normItems(res));
    } catch {
      setTypeTags([]);
    }
  }, []);

  useEffect(() => { void loadTypeCatalog(subjectCode); }, [subjectCode, loadTypeCatalog]);

  const urlTab = searchParams.get('tab');
  const urlSubject = searchParams.get('subjectCode');
  const urlStudent = searchParams.get('studentId');
  const urlExam = searchParams.get('examId');
  const urlClass = searchParams.get('classId');
  const urlSection = searchParams.get('sectionKey') || 'ALL';
  useEffect(() => {
    if (urlTab) setActiveTab((cur) => (cur === urlTab ? cur : urlTab));
    if (urlSubject !== null) setSubjectCode((cur) => (cur === urlSubject ? cur : urlSubject));
    if (urlStudent !== null) setStudentId((cur) => (cur === urlStudent ? cur : urlStudent));
    if (urlExam) setExamId((cur) => (cur === urlExam ? cur : urlExam));
    if (urlClass !== null) setClassId((cur) => (cur === urlClass ? cur : urlClass));
    setSectionKey((cur) => (cur === urlSection ? cur : urlSection));
  }, [urlTab, urlSubject, urlStudent, urlExam, urlClass, urlSection]);

  const loadList = useCallback(async () => {
    if (!examId) { setListData(null); return; }
    setListLoading(true);
    setErrorState(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.questions.list({
        examId, subjectCode: subjectCode || undefined,
        includeSummaries: qScope === 'ALL', nodeKind: qScope === 'ALL' ? 'ALL' : 'LEAF',
        page: listPage, pageSize: 100
      }));
      setListData(res);
    } catch (err) {
      setErrorState(err);
    } finally {
      setListLoading(false);
    }
  }, [examId, subjectCode, qScope, listPage]);

  useEffect(() => {
    if (activeTab === 'list') void loadList();
  }, [activeTab, loadList]);

  const openDetail = useCallback(async (questionId: string) => {
    setDetailId(questionId);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    setSelectedTypeTag(undefined);
    syncUrl({ questionId });
    try {
      const res = await callApi<any>(() => window.studyAPI.questions.detail({ questionId }));
      setDetail(res);
    } catch (err) {
      setDetailError(err);
    } finally {
      setDetailLoading(false);
    }
  }, [syncUrl]);

  useEffect(() => {
    if (detailId) void openDetail(detailId);
    // Only on initial mount when URL carries questionId.
  }, []);

  const closeDetail = () => {
    setDetailId(null);
    setDetail(null);
    syncUrl({ questionId: undefined });
  };

  const loadAnalysis = useCallback(async (thrU?: number, cidOverride?: string) => {
    if (!examId) { setAnalysisData(null); return; }
    setAnalysisLoading(true);
    setAnalysisError(null);
    try {
      const params: any = {
        examId, subjectCode: subjectCode || undefined,
        classId: (cidOverride !== undefined ? cidOverride : classId) || undefined,
        studentId: studentId || undefined,
        page: 1, pageSize: 100
      };
      if (thrU !== undefined) params.studentAggregateThresholdU = thrU;
      if (sectionKey && sectionKey !== 'ALL') params.sectionKey = sectionKey;
      const res = await callApi<any>(() => window.studyAPI.questions.analysis(params));
      setAnalysisData(res);
    } catch (err) {
      setAnalysisError(err);
    } finally {
      setAnalysisLoading(false);
    }
  }, [examId, subjectCode, classId, studentId, sectionKey]);

  useEffect(() => {
    if (activeTab === 'analysis') void loadAnalysis(thresholdU);
  }, [activeTab, loadAnalysis, thresholdU]);

  const loadTypeTrend = useCallback(async () => {
    if (!subjectCode) { setTrendData(null); return; }
    setTrendLoading(true);
    setTrendError(null);
    try {
      const ids = trendExamIds.length ? trendExamIds : (examId ? [examId] : []);
      const res = await callApi<any>(() => window.studyAPI.questions.typeTrend({
        scope: {
          examIds: ids, classIds: classId ? [classId] : undefined,
          populationMode: 'EXAM_PARTICIPANTS'
        },
        subjectCode,
        tagIds: trendTagIds.length ? trendTagIds : undefined,
        studentId: studentId || undefined,
        classId: classId || undefined
      }));
      setTrendData(res);
    } catch (err) {
      setTrendError(err);
    } finally {
      setTrendLoading(false);
    }
  }, [subjectCode, trendExamIds, examId, classId, trendTagIds, studentId]);

  useEffect(() => {
    if (activeTab === 'typeTrend' && subjectCode) void loadTypeTrend();
  }, [activeTab, subjectCode]);

  const loadReconcile = useCallback(async () => {
    if (!examSubjectId) { setRecData(null); return; }
    setRecLoading(true);
    setRecError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.questions.reconcile({
        examSubjectId, state: recState === 'ALL' ? undefined : recState, page: 1, pageSize: 50
      }));
      setRecData(res);
    } catch (err) {
      setRecError(err);
    } finally {
      setRecLoading(false);
    }
  }, [examSubjectId, recState]);

  useEffect(() => {
    if (activeTab === 'reconcile') void loadReconcile();
  }, [activeTab, loadReconcile]);

  const loadHeatmap = useCallback(async () => {
    if (!subjectCode) { setHeatData(null); return; }
    setHeatLoading(true);
    setHeatError(null);
    try {
      const ids = trendExamIds.length ? trendExamIds : (examId ? [examId] : []);
      const res = await callApi<any>(() => window.studyAPI.questions.heatmap({
        scope: { examIds: ids, classIds: classId ? [classId] : undefined, populationMode: 'EXAM_PARTICIPANTS' },
        subjectCode,
        classId: classId || undefined,
        studentId: studentId || undefined,
        tagIds: heatmapTagIds.length ? heatmapTagIds : undefined
      }));
      setHeatData(res);
    } catch (err) {
      setHeatError(err);
    } finally {
      setHeatLoading(false);
    }
  }, [subjectCode, trendExamIds, examId, classId, studentId, heatmapTagIds]);

  useEffect(() => {
    if (activeTab === 'heatmap' && subjectCode) void loadHeatmap();
  }, [activeTab, loadHeatmap, subjectCode]);

  const goTypeFollowup = (tagId: string, examIdArg?: string) => {
    if (!tagId) { message.warning('缺少题型标签 ID，无法预填题型关注'); return; }
    const sp = new URLSearchParams();
    sp.set('create', '1');
    sp.set('kind', 'ITEM_RATE');
    sp.set('metricRef', 'ITEM_RATE');
    sp.set('tagId', tagId);
    if (subjectCode) sp.set('subjectCode', subjectCode);
    if (studentId) sp.set('studentId', studentId);
    if (classId) sp.set('classId', classId);
    const ex = examIdArg || examId;
    if (ex) sp.set('examId', ex);
    navigate(`/followups?${sp.toString()}`);
  };

  const handleSetType = async (questionId: string, tagId?: string) => {
    if (!tagId) { message.warning('请先选择要设置的题型标签'); return; }
    try {
      await callApi(async () => window.studyAPI.questions.setType({ questionId, tagId, guard: await newWriteGuard('教师确认主题型') }));
      message.success('已设为确认主题型（一题只有一个确认主题型，原主标签已自动改为 REJECTED 不再计入）');
      void loadList();
      if (detailId === questionId) void openDetail(questionId);
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') {
        message.warning('数据版本已变化（STALE_REVISION），已刷新列表，请核对后重新设置');
        void loadList();
      } else message.error(friendlyError(err));
    }
  };

  const handleQuickCreateTypeTag = async (code: 'objective' | 'subjective') => {
    if (!subjectCode) { message.warning('请先选择学科'); return; }
    const label = code === 'objective' ? '客观题' : '主观题';
    try {
      const res = await callApi<any>(async () => window.studyAPI.knowledge.upsertTag({
        data: { subjectCode, namespace: 'QUESTION_TYPE', code, label },
        guard: await newWriteGuard(`创建${label}标签`)
      }));
      message.success(`已创建题型标签「${label}」`);
      await loadTypeCatalog(subjectCode);
      const newId = res?.item?.id;
      if (newId) setSelectedTypeTag(newId);
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const applyThreshold = async () => {
    const val = Number(thresholdText);
    if (!thresholdText.trim() || !Number.isFinite(val) || val < 0) {
      message.warning('请输入有效的非负分值阈值（如 3）');
      return;
    }
    let cid = classId;
    if (!cid && classes.length) {
      cid = classes[0].id;
      setClassId(cid);
      message.info(`已自动选择班级「${classes[0].name}」以计算班级阈值汇总`);
    }
    if (!cid) {
      message.warning('请先选择班级后再计算班级阈值汇总（后端按班级统计低于阈值人数）');
      return;
    }
    const u = Math.round(val * 10000);
    setThresholdU(u);
    syncUrl({ threshold: String(val) });
    await loadAnalysis(u, cid);
  };

  const typeTagOptions = typeTags.map((t: any) => ({ value: t.id, label: `${t.label}（${t.code}）` }));

  const renderTags = (tags: any[] = []) => {
    const arr = Array.isArray(tags) ? tags : [];
    const primary = arr.filter((t) => t.status === 'CONFIRMED' && (t.role === 'PRIMARY' || !t.role));
    const otherConfirmed = arr.filter((t) => t.status === 'CONFIRMED' && t.role && t.role !== 'PRIMARY');
    const proposed = arr.filter((t) => t.status === 'PROPOSED');
    return (
      <Space size={4} wrap>
        {primary.map((t, i) => <Tag color="blue" key={`p-${i}`}>主：{t.label || t.code || t.tagId}</Tag>)}
        {otherConfirmed.map((t, i) => <Tag color="green" key={`c-${i}`}>{t.label || t.code || t.tagId}</Tag>)}
        {proposed.map((t, i) => <Tag color="orange" key={`pr-${i}`}>待确认：{t.label || t.code || t.tagId}</Tag>)}
        {!arr.length ? <span style={{ color: '#94a3b8' }}>未标注</span> : null}
      </Space>
    );
  };

  const renderTypeSetter = (qid: string, compact = false) => (
    <Space size={4} wrap onClick={(e) => e.stopPropagation()}>
      <Select
        {...SELECT_COMMON}
        style={{ width: compact ? 130 : 180 }}
        placeholder="选择题型标签"
        aria-label="选择题型标签"
        options={typeTagOptions}
        value={(compact ? rowTypeSelections[qid] : selectedTypeTag) || undefined}
        onChange={(v) => {
          if (compact) setRowTypeSelections((s) => ({ ...s, [qid]: v }));
          else setSelectedTypeTag(v);
        }}
      />
      <Button
        size="small"
        type="link"
        onClick={() => void handleSetType(qid, compact ? rowTypeSelections[qid] : selectedTypeTag)}
      >
        设为主题型
      </Button>
    </Space>
  );

  const listColumns: any[] = [
    { title: '外部编码', dataIndex: 'externalCode', key: 'externalCode', width: 100 },
    { title: '题号', dataIndex: 'displayNumber', key: 'displayNumber', width: 90 },
    {
      title: '节点类型', dataIndex: 'nodeKind', key: 'nodeKind', width: 200,
      render: (v: string, r: any) => (
        <span>
          <Tag color={v === 'LEAF' ? 'blue' : v === 'GROUP' ? 'purple' : 'orange'}>{QUESTION_KIND_LABEL[v] || v}</Tag>
          {v !== 'LEAF' ? <div style={{ fontSize: 11, color: '#b45309' }}>汇总行明确“不计入合计”</div> : null}
          {!r.countInTotal && v === 'LEAF' ? <span style={{ fontSize: 11, color: '#888' }}>（不计总分）</span> : null}
        </span>
      )
    },
    { title: '分区', dataIndex: 'sectionKey', key: 'sectionKey', width: 90, render: (v: string) => v || '—' },
    { title: '满分', dataIndex: 'maxU', key: 'maxU', width: 80, render: (v: number) => formatPoints(v) },
    { title: '已确认 / 待确认标签', key: 'tags', render: (_: any, r: any) => renderTags(r.tags) },
    {
      title: '题型标注', key: 'typeSet', width: 250,
      render: (_: any, r: any) => (
        <Space direction="vertical" size={2}>
          {renderTypeSetter(r.id, true)}
          {!typeTags.length ? (
            <Space size={4}>
              <Button size="small" type="link" style={{ padding: 0 }} onClick={() => void handleQuickCreateTypeTag('objective')}>创建客观题标签</Button>
              <Button size="small" type="link" style={{ padding: 0 }} onClick={() => void handleQuickCreateTypeTag('subjective')}>创建主观题标签</Button>
            </Space>
          ) : null}
        </Space>
      )
    },
    {
      title: '操作', key: 'op', width: 130,
      render: (_: any, r: any) => (
        <Space size={4}>
          <Button size="small" type="link" onClick={() => void openDetail(r.id)}>详情</Button>
          {r.sourceRefId ? <Button size="small" type="link" onClick={() => setSourceRefId(r.sourceRefId)}>来源</Button> : null}
        </Space>
      )
    }
  ];

  const analysisColumns: any[] = [
    { title: '题号 / 编码', key: 'q', width: 120, render: (_: any, r: any) => `${r.displayNumber || ''}（${r.externalCode || ''}）` },
    { title: '分区', dataIndex: 'sectionKey', key: 'sectionKey', width: 105, render: (v: string | null) => (v === 'OBJECTIVE' ? '客观题区' : v === 'SUBJECTIVE' ? '主观题区' : v || '—') },
    { title: '满分', dataIndex: 'maxU', key: 'maxU', width: 80, render: (v: number) => formatPoints(v) },
    { title: '均分', dataIndex: 'meanU', key: 'meanU', width: 90, render: (v: number | null) => formatPoints(v) },
    { title: '得分率', dataIndex: 'scoreRate', key: 'scoreRate', width: 90, render: (v: number | null) => formatPct(v) },
    { title: '失分合计', dataIndex: 'lossU', key: 'lossU', width: 90, render: (v: number | null) => formatPoints(v) },
    { title: '满分人数', dataIndex: 'fullScoreCount', key: 'fullScoreCount', width: 90 },
    { title: '未满分人数', key: 'nonFull', width: 90, render: (_: any, r: any) => r.nonFullCount ?? r.nonFull ?? '—' },
    { title: '有效人数', dataIndex: 'validCount', key: 'validCount', width: 80 },
    { title: '核对', dataIndex: 'verificationState', key: 'ver', width: 100, render: (v: string) => <StatusTag value={v === 'NO_DATA' ? 'MISSING' : v} /> },
    {
      title: '操作', key: 'op', width: 120,
      render: (_: any, r: any) => (
        <Space size={4}>
          <Button size="small" type="link" onClick={() => void openDetail(r.id)}>详情</Button>
          {r.sourceRefIds?.[0] || r.sourceRefId ? (
            <Button size="small" type="link" onClick={() => setSourceRefId(r.sourceRefIds?.[0] || r.sourceRefId)}>来源</Button>
          ) : null}
        </Space>
      )
    }
  ];

  const detailStats = detail?.stats || {};
  const detailItem = detail?.item || detail?.question || detail || {};
  const optionStats = detail?.optionStats;
  const hasOptionStats = Array.isArray(optionStats) && optionStats.length > 0;
  const studentScores = Array.isArray(analysisData?.studentScores) ? analysisData.studentScores : null;
  const stSummary = analysisData?.studentThresholdSummary;
  const belowCount = stSummary ? (stSummary.belowCount ?? stSummary.belowStudentCount ?? 0) : 0;
  const validStudentCount = stSummary ? (stSummary.validStudentCount ?? stSummary.validCount ?? 0) : 0;

  const trendItems: any[] = Array.isArray(trendData?.items) ? trendData.items : [];
  const trendTagNames = Array.from(new Set(trendItems.map((it) => it.tagLabel || it.tagCode || it.tagId)));
  const examDates = Array.from(new Set(trendItems.map((it) => `${it.examDate || ''} ${it.examName || it.examId}`))).sort();
  const chartSeries: any[] = [];
  for (const label of trendTagNames) {
    const rows = trendItems.filter((it) => (it.tagLabel || it.tagCode || it.tagId) === label);
    const comparableData = examDates.map((xLabel) => {
      const found = rows.find((it) => `${it.examDate || ''} ${it.examName || it.examId}` === xLabel);
      return found && found.comparable && found.rate !== null && found.rate !== undefined ? Number(found.rate) : null;
    });
    const nonComparablePoints = rows
      .filter((it) => !it.comparable && it.rate !== null && it.rate !== undefined)
      .map((it) => [`${it.examDate || ''} ${it.examName || it.examId}`, Number(it.rate)]);
    chartSeries.push({ name: label, type: 'line', connectNulls: false, data: comparableData, symbolSize: 8 });
    if (nonComparablePoints.length) {
      chartSeries.push({
        name: `${label}（不可比点-仅标注不连线）`, type: 'scatter', data: nonComparablePoints,
        itemStyle: { color: '#d97706' }, symbolSize: 10
      });
    }
  }

  const recCounts = recData?.counts || {};

  // Heatmap pivot
  const heatRowsRaw: any[] = Array.isArray(heatData?.items) ? heatData.items : (Array.isArray(heatData?.rows) ? heatData.rows : []);
  const heatExams = Array.from(new Map(heatRowsRaw.map((r) => [r.examId, { examId: r.examId, examName: r.examName || r.examId, examDate: r.examDate }])).values()) as any[];
  heatExams.sort((a, b) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
  const heatTags = Array.from(new Map(heatRowsRaw.map((r) => [r.tagId, { tagId: r.tagId, tagLabel: r.tagLabel || r.tagCode || r.tagId }])).values()) as any[];
  const heatColumns: any[] = [
    { title: '题型标签', dataIndex: 'tagLabel', key: 'tagLabel', fixed: 'left', width: 150 },
    ...heatExams.map((ex: any) => ({
      title: `${ex.examName}`, key: ex.examId, width: 150,
      render: (_: any, row: any) => {
        const cell = row.cells?.[ex.examId];
        if (!cell) return <span style={{ color: '#94a3b8' }}>未考查</span>;
        const cov = cell.coverage === null || cell.coverage === undefined ? null : cell.coverage * 100;
        const ok = Boolean(cell.comparable) && cell.scoreRate !== null && cell.scoreRate !== undefined;
        const alpha = ok ? Math.max(0.12, Math.min(0.7, Number(cell.scoreRate) / 130)) : 0;
        const bg = ok ? `rgba(22, 163, 74, ${alpha.toFixed(2)})` : 'rgba(245, 158, 11, 0.14)';
        return (
          <div
            role="button"
            tabIndex={0}
            data-testid={`heatmap-cell-${row.tagId}-${ex.examId}`}
            onClick={() => setHeatCell(cell)}
            onKeyDown={(e) => { if (e.key === 'Enter') setHeatCell(cell); }}
            style={{ background: bg, padding: '6px 8px', borderRadius: 4, cursor: 'pointer', border: '1px solid rgba(0,0,0,0.06)' }}
          >
            <div style={{ fontWeight: 600 }}>{cell.scoreRate !== null && cell.scoreRate !== undefined ? `${Number(cell.scoreRate).toFixed(1)}%` : '—'}</div>
            <div style={{ fontSize: 11 }}>覆盖 {cov !== null ? `${cov.toFixed(0)}%` : '—'}</div>
            {!ok ? <Tag color="orange" style={{ fontSize: 10, marginTop: 2 }}>部分覆盖/不可比</Tag> : null}
          </div>
        );
      }
    }))
  ];
  const heatTableData = heatTags.map((t) => ({
    tagId: t.tagId, tagLabel: t.tagLabel,
    cells: Object.fromEntries(heatRowsRaw.filter((r) => r.tagId === t.tagId).map((r) => [r.examId, r]))
  }));

  return (
    <div data-testid="questions-page">
      <PageHeader
        title="逐题与题型分析"
        subtitle="基于已导入的逐题得分与教师确认题型标签统计；汇总行不计入合计，对账差异不改写官方原始分"
        extra={<RevisionNote revision={listData?.dataRevision ?? analysisData?.dataRevision} />}
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={12}>
          <span>考试
            <Select
              {...SELECT_COMMON}
              aria-label="逐题考试"
              style={{ width: 230, marginLeft: 6 }}
              placeholder="选择考试"
              value={examId || undefined}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v) => {
                setExamId(v);
                setListPage(1);
                syncUrl({ examId: v });
              }}
            />
          </span>
          <span>学科
            <Select
              {...SELECT_COMMON}
              aria-label="逐题学科"
              style={{ width: 170, marginLeft: 6 }}
              placeholder="选择学科"
              value={subjectCode || undefined}
              options={subjectOptions}
              onChange={(v) => {
                setSubjectCode(v);
                setListPage(1);
                syncUrl({ subjectCode: v });
              }}
            />
          </span>
          <span>班级
            <Select
              {...SELECT_COMMON}
              allowClear
              aria-label="逐题班级"
              style={{ width: 160, marginLeft: 6 }}
              placeholder="全部班级（可选）"
              value={classId || undefined}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => { setClassId(v || ''); }}
            />
          </span>
          <span>学生
            <Select
              {...SELECT_COMMON}
              allowClear
              aria-label="逐题学生"
              filterOption={false}
              onSearch={setStudentSearch}
              style={{ width: 180, marginLeft: 6 }}
              placeholder="搜索姓名或学生ID"
              value={studentId || undefined}
              options={
                (studentId && !students.some((s) => s.id === studentId)
                  ? [{ value: studentId, label: `学生 ${studentId}` }]
                  : []).concat(students.map((s: any) => ({ value: s.id, label: `${s.displayName}（${s.id.slice(0, 8)}）` })))
              }
              onChange={(v) => {
                const nv = v || '';
                setStudentId(nv);
                syncUrl({ studentId: nv || undefined });
              }}
            />
          </span>
          <span>题目范围
            <Radio.Group
              size="small"
              style={{ marginLeft: 6 }}
              value={qScope}
              onChange={(e) => { setQScope(e.target.value); setListPage(1); syncUrl({ qScope: e.target.value === 'ALL' ? 'ALL' : undefined }); }}
              options={[
                { value: 'LEAF', label: '仅计分小题' },
                { value: 'ALL', label: '含汇总与父题' }
              ]}
            />
          </span>
        </Space>
      </Card>

      <Tabs
        activeKey={activeTab}
        onChange={(k) => { setActiveTab(k); syncUrl({ tab: k === 'list' ? undefined : k }); }}
        items={[
          {
            key: 'list', label: '逐题列表',
            children: (
              <div>
                <QueryState
                  loading={listLoading} error={listError} onRetry={() => void loadList()}
                  empty={!examId || (!listLoading && !listError && normItems(listData).length === 0)}
                  emptyText="当前考试/学科暂无题目结构。请先在数据中心导入含逐题数据的文件，或切换「含汇总与父题」查看。"
                >
                  <Table
                    size="small" rowKey="id" columns={listColumns} dataSource={normItems(listData)}
                    scroll={{ x: 'max-content' }}
                    onRow={(r) => ({ onClick: () => void openDetail(r.id), style: { cursor: 'pointer' } })}
                    pagination={{
                      current: listPage, pageSize: 100, total: Number(listData?.total || 0),
                      onChange: (p) => setListPage(p), showTotal: (t) => `共 ${t} 题`
                    }}
                  />
                </QueryState>
              </div>
            )
          },
          {
            key: 'analysis', label: '逐题诊断',
            children: (
              <div>
                <Space wrap style={{ marginBottom: 12 }}>
                  <span>分区筛选
                    <Select
                      {...SELECT_COMMON} aria-label="逐题分区筛选" style={{ width: 170, marginLeft: 4 }}
                      value={sectionKey}
                      onChange={(v) => { setSectionKey(v); syncUrl({ sectionKey: v === 'ALL' ? undefined : v }); }}
                      options={[
                        { value: 'ALL', label: '全部分区（不区分）' },
                        { value: 'OBJECTIVE', label: '客观题区 OBJECTIVE' },
                        { value: 'SUBJECTIVE', label: '主观题区 SUBJECTIVE' },
                        ...(!['ALL', 'OBJECTIVE', 'SUBJECTIVE'].includes(sectionKey) ? [{ value: sectionKey, label: sectionKey }] : [])
                      ]}
                    />
                  </span>
                  <span>低于阈值（分）：
                    <InputNumber
                      size="small" min={0} step={0.5} aria-label="逐题阈值分值"
                      style={{ width: 120, marginLeft: 4 }}
                      placeholder="如 3"
                      value={thresholdText === '' ? undefined : Number(thresholdText)}
                      onChange={(v) => setThresholdText(v === null || v === undefined ? '' : String(v))}
                    />
                  </span>
                  <Button size="small" type="primary" onClick={() => void applyThreshold()} loading={analysisLoading}>应用阈值统计</Button>
                  {thresholdU !== undefined ? (
                    <Button size="small" onClick={() => { setThresholdU(undefined); setThresholdText(''); syncUrl({ threshold: undefined }); }}>清除阈值</Button>
                  ) : null}
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    说明：班级阈值汇总按所选班级（未选时自动取首个班级）学生有效计分题得分总和计算。
                  </Typography.Text>
                </Space>

                <QueryState loading={analysisLoading} error={analysisError} onRetry={() => void loadAnalysis(thresholdU)} empty={!examId} emptyText="请先选择考试">
                  {analysisData ? (
                    <div>
                      {Array.isArray(analysisData.warnings) && analysisData.warnings.length > 0 ? (
                        <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="统计口径提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{analysisData.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
                      ) : null}
                      <Space wrap style={{ marginBottom: 12 }}>
                        <Tag>计分题数：{analysisData.total ?? normItems(analysisData).length}</Tag>
                        <Tag color="green">对账一致 MATCH：{analysisData.reconcileSummary?.MATCH ?? 0}</Tag>
                        <Tag color="red">不一致 MISMATCH：{analysisData.reconcileSummary?.MISMATCH ?? 0}</Tag>
                        <Tag color="orange">不完整 INCOMPLETE：{analysisData.reconcileSummary?.INCOMPLETE ?? 0}</Tag>
                        <Tag>不可核对 UNCOMPARABLE：{analysisData.reconcileSummary?.UNCOMPARABLE ?? 0}</Tag>
                        <span style={{ fontSize: 12, color: '#64748b' }}>{analysisData.questionScopeDescription}</span>
                      </Space>

                      {stSummary ? (
                        <Card size="small" title="阈值汇总（低于指定总分的有效学生人数 / 有效人数）" style={{ marginBottom: 12, background: '#fffdf7' }}>
                          <Space wrap size={16} style={{ marginBottom: 10 }}>
                            <Tag color="orange" style={{ fontSize: 14, padding: '4px 10px' }}>低于阈值人数：{belowCount}</Tag>
                            <Tag color="blue" style={{ fontSize: 14, padding: '4px 10px' }}>有效人数：{validStudentCount}</Tag>
                            <span>阈值：{formatPoints(stSummary.thresholdU)} 分；不低于阈值 {stSummary.atOrAboveCount ?? '—'} 人；无有效题分排除 {stSummary.excludedNoDataCount ?? 0} 人</span>
                          </Space>
                          <Table
                            size="small" rowKey="studentId" scroll={{ x: 'max-content' }}
                            dataSource={Array.isArray(stSummary.students) ? stSummary.students : []}
                            pagination={{ pageSize: 10 }}
                            columns={[
                              { title: '学生ID', dataIndex: 'studentId' },
                              { title: '有效题合计得分', dataIndex: 'sumPointsU', render: (v: number) => formatPoints(v) },
                              { title: '有效题满分', dataIndex: 'sumMaxU', render: (v: number) => formatPoints(v) },
                              { title: '得分率', dataIndex: 'scoreRate', render: (v: number | null) => formatPct(v) },
                              { title: '有效题数', dataIndex: 'validQuestionCount' },
                              { title: '是否低于阈值', dataIndex: 'below', render: (b: boolean) => (b ? <Tag color="orange">低于阈值</Tag> : <Tag color="green">不低于</Tag>) }
                            ]}
                          />
                        </Card>
                      ) : null}

                      {studentId ? (
                        <Card size="small" title="当前指定学生逐题得分表" style={{ marginBottom: 12 }}>
                          <Table
                            size="small" rowKey="questionId" scroll={{ x: 'max-content' }}
                            dataSource={studentScores || []}
                            pagination={{ pageSize: 20 }}
                            locale={{ emptyText: '该生在当前筛选下暂无逐题得分记录（缺考/未导入均不补 0）' }}
                            columns={[
                              { title: '题号', dataIndex: 'displayNumber', width: 90 },
                              { title: '外部编码', dataIndex: 'externalCode', width: 100 },
                              {
                                title: '得分', key: 'score', width: 130,
                                render: (_: any, r: any) => <ScoreCell pointsU={r.pointsU} status={r.status} maxU={r.maxU} sourceRefId={r.sourceRefId} onSource={setSourceRefId} />
                              },
                              { title: '状态', dataIndex: 'status', render: (s: string) => statusLabel(s) },
                              { title: '来源方式', dataIndex: 'origin', render: (v: string) => v === 'RECONSTRUCTED' ? <Tag color="purple">名单推断</Tag> : v || '—' },
                              { title: '质量', dataIndex: 'quality', render: (q: string) => <StatusTag value={q} /> }
                            ]}
                          />
                        </Card>
                      ) : null}

                      <Typography.Title level={5}>逐题诊断明细</Typography.Title>
                      <Table
                        size="small" rowKey="id" columns={analysisColumns} dataSource={normItems(analysisData)}
                        scroll={{ x: 'max-content' }} pagination={false}
                      />
                      {Array.isArray(analysisData.summaryRows) && analysisData.summaryRows.length > 0 ? (
                        <div style={{ marginTop: 16 }}>
                          <Alert type="info" showIcon style={{ marginBottom: 8 }} message="以下为卷面汇总行（PAPER_SUMMARY），仅作来源对照，明确不计入合计" />
                          <Table
                            size="small" rowKey="id" columns={analysisColumns} dataSource={analysisData.summaryRows}
                            scroll={{ x: 'max-content' }} pagination={false}
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </QueryState>
              </div>
            )
          },
          {
            key: 'typeTrend', label: '题型趋势',
            children: (
              <div>
                <Space wrap style={{ marginBottom: 12 }}>
                  <span>统计考试多选
                    <Select
                      {...SELECT_COMMON} mode="multiple" aria-label="题型趋势考试范围" style={{ width: 360, marginLeft: 6 }}
                      placeholder="不选则使用当前考试（可跨多次考试比较）"
                      value={trendExamIds}
                      options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
                      onChange={setTrendExamIds}
                    />
                  </span>
                  <span>题型标签
                    <Select
                      {...SELECT_COMMON} mode="multiple" aria-label="题型趋势标签" style={{ width: 260, marginLeft: 6 }}
                      placeholder="默认全部已确认主题型"
                      value={trendTagIds} options={typeTagOptions} onChange={setTrendTagIds}
                    />
                  </span>
                  <Button type="primary" size="small" onClick={() => void loadTypeTrend()} loading={trendLoading}>查询题型趋势</Button>
                </Space>
                <Alert
                  type="info" showIcon style={{ marginBottom: 12 }}
                  message="仅统计 CONFIRMED（已确认）PRIMARY 题型标签；得分率为 0..100%，覆盖率 coverage 为 0..1 小数（此处乘100显示%）。不可比或低覆盖点不做连线强调，缺失不补 0。"
                />
                <QueryState loading={trendLoading} error={trendError} onRetry={() => void loadTypeTrend()} empty={!subjectCode} emptyText="请先选择学科">
                  {trendData?.warnings?.length ? <Alert type="warning" style={{ marginBottom: 10 }} message={trendData.warnings.join('；')} /> : null}
                  {trendItems.length ? (
                    <Card size="small" title="题型得分率趋势（连线仅连接可比点；橙点表示不可比点，不强行连线）" style={{ marginBottom: 12 }}>
                      <ReactECharts
                        style={{ height: 320 }}
                        option={{
                          tooltip: { trigger: 'axis' },
                          legend: { type: 'scroll' },
                          grid: { left: 50, right: 24, top: 48, bottom: 70 },
                          xAxis: { type: 'category', data: examDates, axisLabel: { rotate: 20 } },
                          yAxis: { type: 'value', name: '得分率(%)', min: 0, max: 100 },
                          series: chartSeries
                        }}
                      />
                    </Card>
                  ) : null}
                  <Table
                    size="small" rowKey={(r: any) => `${r.tagId}-${r.examId}`} scroll={{ x: 'max-content' }}
                    dataSource={trendItems} pagination={{ pageSize: 30 }}
                    locale={{ emptyText: '暂无已确认题型标签的逐题统计数据。请先在「逐题列表」或「知识点体系」设置并确认题型标签。' }}
                    columns={[
                      { title: '题型标签', key: 'tag', render: (_: any, r: any) => `${r.tagLabel || ''}（${r.tagCode || ''}）` },
                      { title: '考试', key: 'exam', render: (_: any, r: any) => `${r.examName || r.examId}（${r.examDate || ''}）` },
                      { title: '得分率', dataIndex: 'rate', render: (v: number | null) => formatPct(v) },
                      { title: '得分 / 满分', key: 'obs', render: (_: any, r: any) => `${formatPoints(r.observedScoreU)} / ${formatPoints(r.observedMaxU)}` },
                      { title: '失分', dataIndex: 'lossU', render: (v: number) => formatPoints(v) },
                      { title: '有效题数 / 题数', key: 'cnt', render: (_: any, r: any) => `${r.validItemCount} / ${r.expectedItemCount}` },
                      { title: '覆盖率', dataIndex: 'coverage', render: (v: number | null) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`) },
                      {
                        title: '可比性', dataIndex: 'comparable',
                        render: (c: boolean, r: any) => (c ? <Tag color="green">可比</Tag> : <Tag color="orange">{r.coverage !== null && r.coverage < 1 ? '部分覆盖/不可比' : '不可比'}</Tag>)
                      },
                      { title: '原因说明', dataIndex: 'reasons', render: (rs: string[]) => (rs || []).join('；') },
                      {
                        title: '操作', key: 'op', width: 130, fixed: 'right',
                        render: (_: any, r: any) => (
                          <Button size="small" type="link" data-testid={`type-trend-followup-${r.tagId}`} onClick={() => goTypeFollowup(r.tagId, r.examId)}>发起题型关注</Button>
                        )
                      }
                    ]}
                  />
                </QueryState>
              </div>
            )
          },
          {
            key: 'reconcile', label: '逐题对账',
            children: (
              <div>
                <Alert type="warning" showIcon style={{ marginBottom: 12 }} message="核对差异仅提示，不自动改写官方原始历史分。逐题合计与官方原始分不一致时，请到「逐题诊断」核查逐题来源与推断链。" />
                <Space wrap style={{ marginBottom: 12 }}>
                  <span>核对状态
                    <Select
                      {...SELECT_COMMON} aria-label="对账状态筛选" style={{ width: 180, marginLeft: 6 }}
                      value={recState} onChange={setRecState}
                      options={[
                        { value: 'ALL', label: '全部状态' }, { value: 'MATCH', label: '一致 MATCH' },
                        { value: 'MISMATCH', label: '不一致 MISMATCH' }, { value: 'INCOMPLETE', label: '不完整 INCOMPLETE' },
                        { value: 'UNCOMPARABLE', label: '不可核对 UNCOMPARABLE' }
                      ]}
                    />
                  </span>
                  <Button size="small" onClick={() => void loadReconcile()}>刷新</Button>
                  {!examSubjectId ? <Tag color="orange">当前考试未找到该学科的 examSubjectId，无法查询对账</Tag> : null}
                </Space>
                <QueryState loading={recLoading} error={recError} onRetry={() => void loadReconcile()} empty={!examSubjectId} emptyText="请选择包含该学科的考试">
                  <Space wrap style={{ marginBottom: 12 }}>
                    <Tag color="green">MATCH：{recCounts.MATCH ?? 0}</Tag>
                    <Tag color="red">MISMATCH：{recCounts.MISMATCH ?? 0}</Tag>
                    <Tag color="orange">INCOMPLETE：{recCounts.INCOMPLETE ?? 0}</Tag>
                    <Tag>UNCOMPARABLE：{recCounts.UNCOMPARABLE ?? 0}</Tag>
                  </Space>
                  <Table
                    size="small" rowKey="id" scroll={{ x: 'max-content' }} dataSource={normItems(recData)}
                    columns={[
                      { title: '学生姓名', dataIndex: 'studentName', render: (v: string, r: any) => v || r.studentId || '—' },
                      { title: '逐题合计(leafSumU)', dataIndex: 'leafSumU', render: (v: number | null) => formatPoints(v) },
                      { title: '官方原始分(officialRawU)', dataIndex: 'officialRawU', render: (v: number | null) => formatPoints(v) },
                      { title: '差值(deltaU)', dataIndex: 'deltaU', render: (v: number | null) => formatPoints(v) },
                      { title: '状态', dataIndex: 'state', render: (s: string) => <StatusTag value={s} /> },
                      {
                        title: '操作', key: 'op',
                        render: (_: any, r: any) => (
                          <Space size={4}>
                            <Button size="small" type="link" onClick={() => { setStudentId(r.studentId || ''); setActiveTab('analysis'); syncUrl({ tab: 'analysis', studentId: r.studentId || undefined }); }}>去逐题诊断</Button>
                          </Space>
                        )
                      }
                    ]}
                  />
                </QueryState>
              </div>
            )
          },
          {
            key: 'heatmap', label: '题型热力',
            children: (
              <div>
                <Space wrap style={{ marginBottom: 12 }}>
                  <span>题型标签（可选）
                    <Select
                      {...SELECT_COMMON} mode="multiple" aria-label="热力题型标签" style={{ width: 280, marginLeft: 6 }}
                      placeholder="默认全部已确认主题型" value={heatmapTagIds} options={typeTagOptions} onChange={setHeatmapTagIds}
                    />
                  </span>
                  <Button size="small" type="primary" onClick={() => void loadHeatmap()} loading={heatLoading}>刷新热力矩阵</Button>
                  <span style={{ fontSize: 12, color: '#64748b' }}>绿色深浅代表得分率；橙色底表示部分覆盖/不可比。点击单元格查看原因。</span>
                </Space>
                <QueryState loading={heatLoading} error={heatError} onRetry={() => void loadHeatmap()} empty={!subjectCode} emptyText="请先选择学科">
                  {heatData?.warnings?.length ? <Alert type="warning" style={{ marginBottom: 10 }} message={heatData.warnings.join('；')} /> : null}
                  <Table
                    size="small" rowKey="tagId" columns={heatColumns} dataSource={heatTableData}
                    scroll={{ x: 'max-content' }} pagination={false}
                    locale={{ emptyText: '暂无题型热力数据（可能尚无已确认题型标签或跨考试题目）' }}
                  />
                </QueryState>
              </div>
            )
          }
        ]}
      />

      <Drawer
        title={detail ? `题目详情：${detailItem.displayNumber || ''}（${detailItem.externalCode || ''}）` : '题目详情'}
        width={760} open={Boolean(detailId)} onClose={closeDetail}
      >
        {detailLoading ? <div style={{ padding: 24 }}>正在读取题目详情…</div> : detailError ? (
          <QueryState loading={false} error={detailError} onRetry={() => detailId && void openDetail(detailId)}>{null}</QueryState>
        ) : detail ? (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <div>
              <Space wrap>
                <Tag>节点：{QUESTION_KIND_LABEL[detailItem.nodeKind] || detailItem.nodeKind}</Tag>
                <Tag>满分：{formatPoints(detailItem.maxU)}</Tag>
                {detailItem.sectionKey ? <Tag>分区：{detailItem.sectionKey}</Tag> : null}
                {detailItem.sourceRefId ? <Button size="small" onClick={() => setSourceRefId(detailItem.sourceRefId)}>查看来源</Button> : null}
                {Array.isArray(detail.sourceRefIds) && detail.sourceRefIds.length && !detailItem.sourceRefId ? (
                  <Button size="small" onClick={() => setSourceRefId(detail.sourceRefIds[0])}>统计数据来源</Button>
                ) : null}
              </Space>
            </div>
            <div>{renderTags(detail.tags || detailItem.tags)}</div>

            <Card size="small" title="题目统计（基于有效逐题得分）">
              <Space wrap size={16}>
                <span>有效人数：<strong>{detailStats.validCount ?? '—'}</strong></span>
                <span>均分：<strong>{formatPoints(detailStats.meanU)}</strong></span>
                <span>得分率：<strong>{formatPct(detailStats.scoreRate)}</strong></span>
                <span>失分合计：<strong>{formatPoints(detailStats.lossU)}</strong></span>
                <span>满分人数：<strong>{detailStats.fullScoreCount ?? '—'}</strong></span>
                <span>未满分人数：<strong>{detailStats.nonFullCount ?? detailStats.nonFull ?? '—'}</strong></span>
                <span>缺考：{detailStats.absentCount ?? 0}</span>
                <span>未选考：{detailStats.notSelectedCount ?? 0}</span>
                <span>核对状态：<StatusTag value={detailStats.verificationState === 'NO_DATA' ? 'MISSING' : detailStats.verificationState} /></span>
              </Space>
              {detailItem.grainLimited || detailItem.nodeKind !== 'LEAF' ? <div style={{ marginTop: 6, color: '#b45309', fontSize: 12 }}>非计分叶节点，统计粒度有限，不与子题重复计入合计。</div> : null}
            </Card>

            <Card size="small" title="题型标注（一题只有一个确认主题型）">
              <Space wrap>
                {renderTypeSetter(detailId || '', false)}
              </Space>
              <div style={{ marginTop: 8 }}>
                <Space size={8} wrap>
                  <Button size="small" onClick={() => void handleQuickCreateTypeTag('objective')}>创建客观题标签</Button>
                  <Button size="small" onClick={() => void handleQuickCreateTypeTag('subjective')}>创建主观题标签</Button>
                </Space>
              </div>
            </Card>

            <Card size="small" title="选项统计">
              {hasOptionStats ? (
                <div>
                  <Table
                    size="small" rowKey="id" dataSource={optionStats} pagination={false} scroll={{ x: 'max-content' }}
                    columns={[
                      { title: '统计范围', key: 'scope', render: (_: any, r: any) => `${r.scopeLabel || r.scopeType || ''}` },
                      { title: '选项', dataIndex: 'option', render: (v: any) => (v === null ? '—' : String(v)) },
                      { title: '数值', key: 'val', render: (_: any, r: any) => r.valueNum ?? r.value ?? '—' },
                      { title: '单位/口径', dataIndex: 'unit' },
                      { title: '指标类型', dataIndex: 'metricKind' },
                      { title: '有效人数', dataIndex: 'validCount' }
                    ]}
                  />
                  <div style={{ marginTop: 6, fontSize: 12, color: '#64748b' }}>注：以上选项比例/人数严格来自源表统计行（含其标注的学校/班级来源范围），不是按个人逐题分猜测。</div>
                </div>
              ) : (
                <Alert type="info" showIcon message="来源未提供选项统计，不推测选错选项" description={detail?.optionNote ? undefined : '个人逐题得分只反映得分高低，不能反推学生具体选了哪个错误选项。'} />
              )}
            </Card>

            {Array.isArray(detailStats.nonFullStudents) && detailStats.nonFullStudents.length > 0 ? (
              <Card size="small" title={`未满分学生分数列表（前 ${Math.min(50, detailStats.nonFullStudents.length)} 条）`}>
                <Table
                  size="small" rowKey={(r: any) => `${r.studentId}-${r.participantId || ''}`} pagination={{ pageSize: 10 }} scroll={{ x: 'max-content' }}
                  dataSource={detailStats.nonFullStudents.slice(0, 50)}
                  columns={[
                    { title: '学生ID', dataIndex: 'studentId' },
                    {
                      title: '得分', key: 'pts',
                      render: (_: any, r: any) => <ScoreCell pointsU={r.pointsU} maxU={r.maxU} sourceRefId={r.sourceRefId} onSource={setSourceRefId} />
                    },
                    { title: '满分', dataIndex: 'maxU', render: (v: number) => formatPoints(v) },
                    { title: '来源方式', dataIndex: 'origin', render: (v: string) => (v === 'RECONSTRUCTED' ? '名单推断' : v || '—') },
                    { title: '核对质量', dataIndex: 'quality', render: (q: string) => <StatusTag value={q} /> }
                  ]}
                />
              </Card>
            ) : null}

            {Array.isArray(detail.studentScores) && detail.studentScores.length > 0 ? (
              <Card size="small" title="学生分数列表">
                <Table size="small" rowKey={(r: any) => r.id || r.participantId} dataSource={detail.studentScores} columns={[{ title: '学生', key: 's', render: (_: any, r: any) => r.studentName || r.studentId }, { title: '得分', dataIndex: 'pointsU', render: (v: number) => formatPoints(v) }]} pagination={{ pageSize: 10 }} />
              </Card>
            ) : null}
          </Space>
        ) : null}
      </Drawer>

      <Modal
        title={`热力单元格：${heatCell?.tagLabel || ''} - ${heatCell?.examName || ''}`}
        open={Boolean(heatCell)} onCancel={() => setHeatCell(null)} footer={null}
      >
        {heatCell ? (
          <Space direction="vertical" style={{ width: '100%' }}>
            <div>得分率：<strong>{formatPct(heatCell.scoreRate)}</strong></div>
            <div>覆盖率：{heatCell.coverage !== null && heatCell.coverage !== undefined ? `${(heatCell.coverage * 100).toFixed(1)}%` : '—'}</div>
            <div>失分占比：{heatCell.lossRatio !== null && heatCell.lossRatio !== undefined ? formatPct(heatCell.lossRatio * 100) : '—'}（失分 {formatPoints(heatCell.lossU)} 分对应分制）</div>
            <div>有效题数：{heatCell.validItemCount ?? '—'} / {heatCell.expectedItemCount ?? '—'}</div>
            <div>可比性：{heatCell.comparable ? <Tag color="green">可比</Tag> : <Tag color="orange">部分覆盖/不可比</Tag>}</div>
            <Card size="small" title="原因与口径说明">
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {(heatCell.reasons || []).map((r: string, i: number) => <li key={i}>{r}</li>)}
              </ul>
            </Card>
            <Space wrap>
              <Button
                type="primary"
                onClick={() => {
                  const targetExam = heatCell.examId;
                  if (targetExam) { setExamId(targetExam); syncUrl({ examId: targetExam }); }
                  setHeatCell(null);
                  setActiveTab('analysis');
                  syncUrl({ tab: 'analysis' });
                }}
              >
                去“逐题诊断”看具体题目
              </Button>
              <Button data-testid="heatmap-followup-btn" onClick={() => { const tc = heatCell.tagId; const ex = heatCell.examId; setHeatCell(null); goTypeFollowup(tc, ex); }}>
                发起该题型关注
              </Button>
            </Space>
          </Space>
        ) : null}
      </Modal>

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </div>
  );
}
