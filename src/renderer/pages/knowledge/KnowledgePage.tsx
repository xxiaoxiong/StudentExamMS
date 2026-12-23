import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Col, Input, Modal, Radio, Row, Select, Space, Table, Tabs, Tag, Tree, Typography, message
} from 'antd';
import ReactECharts from 'echarts-for-react';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { friendlyError, formatPoints, formatPct } from '../../utils/format';
import { PageHeader, QueryState, StatusTag } from '../../components/common';

type NamespaceKind = 'KNOWLEDGE' | 'SKILL' | 'QUESTION_TYPE';

const SELECT_COMMON = { showSearch: true, optionFilterProp: 'label' as const, size: 'small' as const };

function normItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? res.items : [];
}

function toTreeNodes(nodes: any[]): any[] {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((n) => ({
    key: n.id, title: `${n.label}（${n.code}）`,
    children: Array.isArray(n.children) && n.children.length ? toTreeNodes(n.children) : []
  }));
}

export function KnowledgePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const globalSubjectCode = useContextStore((s) => s.globalSubjectCode);

  const [subjectCode, setSubjectCode] = useState<string>(() => searchParams.get('subjectCode') || globalSubjectCode || 'history');
  const [namespace, setNamespace] = useState<NamespaceKind>(() => {
    const ns = searchParams.get('namespace');
    return ns === 'SKILL' || ns === 'QUESTION_TYPE' || ns === 'KNOWLEDGE' ? ns : 'KNOWLEDGE';
  });
  const [taxonomyVersion, setTaxonomyVersion] = useState<string>(() => searchParams.get('taxonomyVersion') || '1');
  const [versions, setVersions] = useState<string[]>(['1']);

  const [subjects, setSubjects] = useState<any[]>([]);
  const [catalog, setCatalog] = useState<{ items: any[]; tree: any[]; versions: string[] }>({ items: [], tree: [], versions: [] });
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogError, setCatalogError] = useState<unknown>(null);
  const [selectedTag, setSelectedTag] = useState<any>(null);

  const [newCode, setNewCode] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newParentId, setNewParentId] = useState<string | undefined>(undefined);
  const [newVersion, setNewVersion] = useState('1');
  const [savingTag, setSavingTag] = useState(false);
  const [archiveModalOpen, setArchiveModalOpen] = useState(false);
  const [archiveReason, setArchiveReason] = useState('');

  const [exams, setExams] = useState<any[]>([]);
  const [qExamId, setQExamId] = useState<string>(() => searchParams.get('examId') || '');
  const [questionOptions, setQuestionOptions] = useState<any[]>([]);
  const [questionId, setQuestionId] = useState<string>(() => searchParams.get('questionId') || '');
  const [qDetail, setQDetail] = useState<any>(null);
  const [qDetailLoading, setQDetailLoading] = useState(false);
  const [qDetailError, setQDetailError] = useState<unknown>(null);

  const [manualTagIds, setManualTagIds] = useState<string[]>([]);
  const [mapStatus, setMapStatus] = useState<'CONFIRMED' | 'PROPOSED'>('CONFIRMED');
  const [mapSaving, setMapSaving] = useState(false);
  const [rejectTarget, setRejectTarget] = useState<any>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [rightTab, setRightTab] = useState<string>('map');

  const [trendCatalogItems, setTrendCatalogItems] = useState<any[]>([]);
  const [trendTagIds, setTrendTagIds] = useState<string[]>([]);
  const [trendExamIds, setTrendExamIds] = useState<string[]>([]);
  const [trendClassId, setTrendClassId] = useState<string>('');
  const [trendStudentId, setTrendStudentId] = useState<string>('');
  const [classes, setClasses] = useState<any[]>([]);
  const [students, setStudents] = useState<any[]>([]);
  const [trendData, setTrendData] = useState<any>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const [trendError, setTrendError] = useState<unknown>(null);

  const [excerpt, setExcerpt] = useState('');
  const [answerExcerpt, setAnswerExcerpt] = useState('');
  const [locator, setLocator] = useState('');
  const [textStatus, setTextStatus] = useState('CONFIRMED');
  const [textSaving, setTextSaving] = useState(false);
  const [attachments, setAttachments] = useState<any[]>([]);
  const [attachmentId, setAttachmentId] = useState<string | undefined>(undefined);
  const [extracting, setExtracting] = useState(false);
  const [aiProfiles, setAiProfiles] = useState<any[]>([]);
  const [aiProfileId, setAiProfileId] = useState<string | undefined>(undefined);
  const [egressConsentId, setEgressConsentId] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiResult, setAiResult] = useState<any>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  const [curSubject, setCurSubject] = useState(subjectCode);
  const [curVersion, setCurVersion] = useState('2022课标v1');
  const [curSourceLabel, setCurSourceLabel] = useState('');
  const [curJson, setCurJson] = useState('');
  const [curPreview, setCurPreview] = useState<any>(null);
  const [curError, setCurError] = useState<string | null>(null);
  const [curReason, setCurReason] = useState('');
  const [curCommitting, setCurCommitting] = useState(false);
  const [curCommitResult, setCurCommitResult] = useState<any>(null);

  useRegisterPageContext({
    pageId: 'knowledge',
    examId: qExamId || undefined,
    subjectCode: subjectCode || undefined,
    filters: { namespace, tab: rightTab, taxonomyVersion }
  });

  const loadBase = useCallback(async () => {
    try {
      const [subRes, exRes, clsRes, stuRes, aiRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false })),
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.students.list({ page: 1, pageSize: 200, filter: { status: 'ACTIVE' } })),
        callApi<any>(() => window.studyAPI.ai.listProfiles({})).catch(() => [])
      ]);
      setSubjects(Array.isArray(subRes) ? subRes : normItems(subRes));
      const exItems = normItems(exRes).slice().sort((a, b) => String(b.examDate || '').localeCompare(String(a.examDate || '')));
      setExams(exItems);
      setClasses(normItems(clsRes));
      setStudents(normItems(stuRes));
      const profiles = normItems(aiRes).length ? normItems(aiRes) : (Array.isArray(aiRes) ? aiRes : []);
      setAiProfiles(profiles);
      const nonDet = profiles.filter((p: any) => p.id !== 'local-deterministic');
      if (nonDet.length) setAiProfileId((cur) => cur || nonDet[0].id);
      setQExamId((cur) => cur || exItems[0]?.id || '');
    } catch (err) {
      message.error(friendlyError(err));
    }
  }, []);

  useEffect(() => { void loadBase(); }, [loadBase]);

  const loadCatalog = useCallback(async () => {
    setCatalogLoading(true);
    setCatalogError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.knowledge.catalog({
        subjectCode, namespace, taxonomyVersion: taxonomyVersion || undefined, includeInactive: false
      }));
      const vs = Array.isArray(res?.versions) && res.versions.length ? res.versions : ['1'];
      setVersions(vs.includes(taxonomyVersion) || !taxonomyVersion ? vs : [taxonomyVersion, ...vs]);
      setCatalog({ items: normItems(res), tree: Array.isArray(res?.tree) ? res.tree : [], versions: vs });
    } catch (err) {
      setCatalogError(err);
    } finally {
      setCatalogLoading(false);
    }
  }, [subjectCode, namespace, taxonomyVersion]);

  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  useEffect(() => { setNewVersion(taxonomyVersion || '1'); }, [taxonomyVersion]);

  useEffect(() => { setCurSubject(subjectCode); }, [subjectCode]);

  useEffect(() => {
    setTrendCatalogItems([]);
    callApi<any>(() => window.studyAPI.knowledge.catalog({ subjectCode, namespace: 'KNOWLEDGE', includeInactive: false }))
      .then((r) => setTrendCatalogItems(normItems(r)))
      .catch(() => setTrendCatalogItems([]));
    // Refresh KNOWLEDGE options when subject changes
  }, [subjectCode]);

  useEffect(() => {
    if (!qExamId) { setQuestionOptions([]); return; }
    callApi<any>(() => window.studyAPI.questions.list({
      examId: qExamId, subjectCode: subjectCode || undefined, nodeKind: 'ALL', includeSummaries: false, page: 1, pageSize: 200
    }))
      .then((r) => setQuestionOptions(normItems(r)))
      .catch(() => setQuestionOptions([]));
  }, [qExamId, subjectCode]);

  useEffect(() => {
    if (!qExamId) { setAttachments([]); return; }
    callApi<any>(() => window.studyAPI.exams.attachments.list({ examId: qExamId }))
      .then((r) => setAttachments(normItems(r)))
      .catch(() => setAttachments([]));
  }, [qExamId]);

  const loadQuestionDetail = useCallback(async (qid: string) => {
    if (!qid) { setQDetail(null); return; }
    setQDetailLoading(true);
    setQDetailError(null);
    try {
      const d = await callApi<any>(() => window.studyAPI.questions.detail({ questionId: qid }));
      setQDetail(d);
      setExcerpt(d?.text?.excerpt || '');
      setAnswerExcerpt(d?.text?.answerExcerpt || '');
      setLocator(d?.text?.locator || '');
      setTextStatus(d?.text?.status || 'CONFIRMED');
    } catch (err) {
      setQDetailError(err);
    } finally {
      setQDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (questionId) void loadQuestionDetail(questionId);
    else setQDetail(null);
  }, [questionId, loadQuestionDetail]);

  const selectQuestion = (qid: string) => {
    setQuestionId(qid || '');
    setAiResult(null);
    setAiError(null);
    const next = new URLSearchParams(searchParams);
    if (qid) next.set('questionId', qid); else next.delete('questionId');
    setSearchParams(next, { replace: true });
  };

  const treeData = useMemo(() => {
    if (catalog.tree.length) return toTreeNodes(catalog.tree);
    // Fallback build from flat items
    const map = new Map<string, any>();
    catalog.items.forEach((it) => map.set(it.id, { ...it, children: [] }));
    const roots: any[] = [];
    for (const node of map.values()) {
      if (node.parentId && map.has(node.parentId)) map.get(node.parentId).children.push(node);
      else roots.push(node);
    }
    return toTreeNodes(roots);
  }, [catalog]);

  const handleCreateTag = async () => {
    if (!newCode.trim() || !newLabel.trim()) { message.warning('请填写标签 code 与中文名称'); return; }
    setSavingTag(true);
    try {
      await callApi(async () => window.studyAPI.knowledge.upsertTag({
        data: {
          subjectCode, namespace, code: newCode.trim(), label: newLabel.trim(),
          parentId: newParentId || null, taxonomyVersion: newVersion.trim() || taxonomyVersion || '1'
        },
        guard: await newWriteGuard(`新增标签节点：${newLabel.trim()}`)
      }));
      message.success('标签节点已创建');
      setNewCode(''); setNewLabel(''); setNewParentId(undefined);
      void loadCatalog();
    } catch (err) {
      message.error(`创建失败：${friendlyError(err)}（防环与跨学科/跨版本限制由系统强制校验）`);
    } finally {
      setSavingTag(false);
    }
  };

  const handleArchiveTag = async () => {
    if (!selectedTag) return;
    if (archiveReason.trim().length < 2) { message.warning('归档原因至少2个字'); return; }
    try {
      await callApi(async () => window.studyAPI.knowledge.archiveTag({
        tagId: selectedTag.id, guard: await newWriteGuard(`归档标签：${archiveReason.trim()}`)
      }));
      message.success('标签已归档（历史映射保留）');
      setArchiveModalOpen(false);
      setArchiveReason('');
      setSelectedTag(null);
      void loadCatalog();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const handleConfirmTag = async (tagId: string, decision: 'CONFIRM' | 'REJECT', reasonText?: string) => {
    if (!questionId) { message.warning('请先选择题目'); return; }
    try {
      const reason = decision === 'CONFIRM' ? '教师确认标签' : (reasonText && reasonText.trim().length >= 2 ? `教师拒绝标签：${reasonText.trim()}` : '教师拒绝标签建议');
      await callApi(async () => window.studyAPI.knowledge.confirm({
        questionId, tagId, decision, guard: await newWriteGuard(reason)
      }));
      message.success(decision === 'CONFIRM' ? '标签已确认，将进入正式统计' : '已拒绝该标签建议');
      void loadQuestionDetail(questionId);
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') message.warning('数据版本已变化，已重新读取题目标签，请重试');
      else message.error(friendlyError(err));
      void loadQuestionDetail(questionId);
    }
  };

  const handleManualMap = async () => {
    if (!questionId) { message.warning('请先选择考试与题目'); return; }
    if (!manualTagIds.length) { message.warning('请至少选择1个要映射的标签'); return; }
    setMapSaving(true);
    try {
      await callApi(async () => window.studyAPI.knowledge.map({
        questionId, tagIds: manualTagIds, status: mapStatus, origin: 'MANUAL',
        role: namespace === 'QUESTION_TYPE' ? 'PRIMARY' : 'SECONDARY',
        guard: await newWriteGuard('手工映射题目标签')
      }));
      message.success(mapStatus === 'CONFIRMED' ? '手工标签已直接确认并进入正式统计' : '已保存为待确认草稿（PROPOSED），不会进入正式统计');
      setManualTagIds([]);
      void loadQuestionDetail(questionId);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setMapSaving(false);
    }
  };

  const handleTrend = async () => {
    if (!trendTagIds.length) { message.warning('请至少选择 1 个知识点标签'); return; }
    if (!trendExamIds.length) { message.warning('请至少选择 1 次考试'); return; }
    setTrendLoading(true);
    setTrendError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.knowledge.trend({
        scope: {
          examIds: trendExamIds,
          classIds: trendClassId ? [trendClassId] : undefined,
          studentIds: trendStudentId ? [trendStudentId] : undefined,
          subjectCodes: subjectCode ? [subjectCode] : undefined,
          populationMode: 'EXAM_PARTICIPANTS'
        },
        tagIds: trendTagIds,
        studentId: trendStudentId || undefined,
        classId: trendClassId || undefined,
        minItems: 5, minExams: 2
      }));
      setTrendData(res);
    } catch (err) {
      setTrendError(err);
    } finally {
      setTrendLoading(false);
    }
  };

  const handleSaveText = async () => {
    if (!questionId) { message.warning('请先选择题目'); return; }
    setTextSaving(true);
    try {
      await callApi(async () => window.studyAPI.exams.saveQuestionText({
        questionId, excerpt: excerpt || null, answerExcerpt: answerExcerpt || null,
        locator: locator || null, status: 'CONFIRMED',
        ...(attachmentId ? { sourceAttachmentId: attachmentId } : {}),
        guard: await newWriteGuard('保存题干与答案片段')
      }));
      message.success('题干/答案片段已保存（状态：已确认）');
      void loadQuestionDetail(questionId);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setTextSaving(false);
    }
  };

  const handleExtractAttachment = async () => {
    if (!attachmentId) { message.warning('请先选择关联试卷附件'); return; }
    setExtracting(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.exams.attachments.extractText({ attachmentId, maxChars: 20000 }));
      if (res?.text) {
        setExcerpt((prev) => (prev.trim() ? `${prev}\n\n${res.text}` : res.text));
        message.success(`已提取 ${res.charCount ?? res.text.length} 字符填入题干片段文本框，请教师编辑核对后再点击保存`);
      } else {
        message.warning(res?.warning || '附件未提取到文本（扫描件无文本层需手工录入）');
      }
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setExtracting(false);
    }
  };

  const handleSuggestTags = async () => {
    if (!questionId) { message.warning('请先选择题目'); return; }
    if (!aiProfileId) { message.warning('尚未配置获准模型服务，可先配置或仅手工标注（不会伪造AI建议）'); return; }
    setAiLoading(true);
    setAiError(null);
    setAiResult(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.knowledge.suggestTags({
        questionId, profileId: aiProfileId,
        ...(egressConsentId.trim() ? { egressConsentId: egressConsentId.trim() } : {})
      }));
      if (res?.source === 'UNAVAILABLE' || res?.ok === false || (!res?.suggestions && res?.error)) {
        setAiError(res?.error?.message || res?.message || '模型服务未返回有效建议（可能未配置密钥或未获出站授权），未生成任何标签');
      } else {
        setAiResult(res);
        void loadQuestionDetail(questionId);
      }
    } catch (err) {
      setAiError(friendlyError(err));
    } finally {
      setAiLoading(false);
    }
  };

  const handleFillCurriculumExample = () => {
    const example = {
      version: curVersion || '示例v1',
      sourceLabel: curSourceLabel || '教师手工合成示例',
      tree: [
        { code: 'HIS_01', label: '示例主题一', parentCode: null },
        { code: 'HIS_01_1', label: '示例子目', parentCode: 'HIS_01' }
      ]
    };
    setCurVersion(example.version);
    setCurSourceLabel(example.sourceLabel);
    setCurJson(JSON.stringify(example, null, 2));
    setCurPreview(null);
    setCurError(null);
  };

  const parseCurriculumInput = (): { version: string; sourceLabel: string; tree: any[] } | null => {
    let parsed: any;
    try {
      parsed = JSON.parse(curJson);
    } catch (e) {
      setCurError(`JSON 格式解析失败：${friendlyError(e)}`);
      return null;
    }
    const tree = Array.isArray(parsed) ? parsed : parsed?.tree;
    const version = (curVersion || parsed?.version || '').trim();
    const sourceLabel = (curSourceLabel || parsed?.sourceLabel || '').trim();
    if (!version) { setCurError('请填写版本 version（如 2022课标v1）'); return null; }
    if (!sourceLabel) { setCurError('请填写资料来源与版权授权说明 sourceLabel'); return null; }
    if (!Array.isArray(tree) || !tree.length) { setCurError('JSON 中需要非空 tree 数组'); return null; }
    const cleanTree = tree.map((n: any) => ({
      code: String(n?.code ?? '').trim(),
      label: String(n?.label ?? '').trim(),
      parentCode: n?.parentCode === undefined || n?.parentCode === null || String(n.parentCode).trim() === '' ? null : String(n.parentCode).trim(),
      ...(n?.description !== undefined && String(n.description).trim() ? { description: String(n.description).slice(0, 200) } : {})
    }));
    return { version: version.slice(0, 40), sourceLabel: sourceLabel.slice(0, 120), tree: cleanTree };
  };

  const handleCurriculumPreview = async () => {
    setCurError(null);
    setCurCommitResult(null);
    const parsed = parseCurriculumInput();
    if (!parsed) return;
    try {
      const res = await callApi<any>(() => window.studyAPI.knowledge.curriculumPreview({
        subjectCode: curSubject || subjectCode, namespace: 'KNOWLEDGE',
        version: parsed.version, sourceLabel: parsed.sourceLabel, tree: parsed.tree
      }));
      setCurPreview(res);
    } catch (err) {
      setCurError(friendlyError(err));
    }
  };

  const handleCurriculumCommit = async () => {
    if (!curPreview?.previewToken || !curPreview?.valid) { message.warning('请先预览且确保校验通过'); return; }
    if (curReason.trim().length < 2) { message.warning('请输入至少2个字的导入原因'); return; }
    setCurCommitting(true);
    setCurError(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.knowledge.curriculumCommit({
        previewToken: curPreview.previewToken, mode: 'CREATE_TAGS_DRAFT',
        guard: await newWriteGuard(`确认导入课程体系新版本：${curReason.trim()}`)
      }));
      setCurCommitResult(res);
      setCurPreview(null);
      setCurReason('');
      message.success('新版本标签已创建，旧考试标签与历史统计未改动，新题映射需教师确认');
      if (res?.taxonomyVersion) setTaxonomyVersion(String(res.taxonomyVersion));
      void loadCatalog();
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') {
        setCurError('数据版本已变化（STALE_REVISION），请重新点击「预览差异」后再提交。');
      } else setCurError(friendlyError(err));
    } finally {
      setCurCommitting(false);
    }
  };

  const qTagList: any[] = Array.isArray(qDetail?.tags) ? qDetail.tags : [];
  const nonDeterministicProfiles = aiProfiles.filter((p: any) => p.id !== 'local-deterministic');
  const diff = curPreview?.diff || {};
  const byExamRows: any[] = Array.isArray(trendData?.byExam) ? trendData.byExam : [];
  const trendItems: any[] = Array.isArray(trendData?.items) ? trendData.items : (Array.isArray(trendData?.tagSummaries) ? trendData.tagSummaries : []);

  const mapTagColumns: any[] = [
    { title: '标签', key: 'tag', render: (_: any, r: any) => <span>{r.label || r.code || r.tagId}{r.code ? <Tag style={{ marginLeft: 6 }}>{r.code}</Tag> : null}</span> },
    { title: '角色', dataIndex: 'role', width: 100, render: (v: string) => (v === 'PRIMARY' ? '主题型' : '次标签') },
    { title: '来源', dataIndex: 'origin', width: 100, render: (v: string) => <Tag color={v === 'AI' ? 'purple' : 'blue'}>{v === 'AI' ? 'AI 建议' : v === 'MANUAL' ? '手工' : v || '—'}</Tag> },
    { title: '状态', dataIndex: 'status', width: 100, render: (s: string) => <StatusTag value={s} /> },
    {
      title: '操作', key: 'op', width: 230,
      render: (_: any, r: any) => (
        <Space size={4}>
          {r.status === 'PROPOSED' ? (
            <>
              <Button
                size="small" type="primary" data-testid={`confirm-tag-${r.tagId}`}
                onClick={() => void handleConfirmTag(r.tagId, 'CONFIRM')}
              >
                确认（通过正式统计）
              </Button>
              <Button size="small" danger onClick={() => { setRejectTarget(r); setRejectReason(''); }}>拒绝</Button>
            </>
          ) : r.status === 'CONFIRMED' ? <span style={{ fontSize: 12, color: '#16a34a' }}>已计入正式统计</span> : <span style={{ fontSize: 12, color: '#94a3b8' }}>已拒绝不计入</span>}
        </Space>
      )
    }
  ];

  const questionSelectNode = (
    <Space wrap style={{ marginBottom: 12 }}>
      <span>考试
        <Select
          {...SELECT_COMMON} aria-label="标签映射考试" style={{ width: 230, marginLeft: 6 }}
          placeholder="选择考试" value={qExamId || undefined}
          options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
          onChange={(v) => { setQExamId(v); selectQuestion(''); }}
        />
      </span>
      <span>题目
        <Select
          {...SELECT_COMMON} aria-label="标签映射题目" style={{ width: 260, marginLeft: 6 }}
          placeholder="选择题目（支持搜索编码）" value={questionId || undefined}
          options={
            (questionId && !questionOptions.some((q) => q.id === questionId)
              ? [{ value: questionId, label: `题目 ${questionId.slice(0, 12)}` }]
              : []).concat(questionOptions.map((q: any) => ({ value: q.id, label: `${q.displayNumber} 题（编码 ${q.externalCode}）` })))
          }
          onChange={selectQuestion}
        />
      </span>
      {qExamId && qDetail?.item?.examSubjectId ? <Link to={`/exams/${qExamId}`}>前往考试详情管理试卷附件</Link> : null}
    </Space>
  );

  const rightTabItems = [
    {
      key: 'map', label: '题目标签映射与确认',
      children: (
        <div data-testid="knowledge-map-panel">
          {questionSelectNode}
          <Alert
            type="info" showIcon style={{ marginBottom: 12 }}
            message="只有 CONFIRMED（已确认）标签才进入正式统计！AI 建议或手工保存的 PROPOSED（待确认）标签不会进入正式分析，须教师逐条点击确认。"
          />
          <QueryState loading={qDetailLoading} error={qDetailError} onRetry={() => questionId && void loadQuestionDetail(questionId)} empty={!questionId} emptyText="请先选择考试与题目查看当前题目标签">
            <Table size="small" rowKey={(r: any) => r.tagId} columns={mapTagColumns} dataSource={qTagList} pagination={false} scroll={{ x: 'max-content' }} style={{ marginBottom: 16 }} />
          </QueryState>

          <Card size="small" title="手工多选标签映射">
            <Space direction="vertical" style={{ width: '100%' }}>
              <Select
                {...SELECT_COMMON} mode="multiple" aria-label="手工选择标签"
                style={{ width: '100%' }} placeholder={`从当前「${namespace}」字典选择标签（最多20个）`}
                value={manualTagIds} onChange={(v) => setManualTagIds(v.slice(0, 20))}
                options={catalog.items.map((t: any) => ({ value: t.id, label: `${t.label}（${t.code}）` }))}
              />
              <Radio.Group value={mapStatus} onChange={(e) => setMapStatus(e.target.value)} aria-label="映射保存状态">
                <Radio value="CONFIRMED">CONFIRMED 手工直接确认（进入正式统计）</Radio>
                <Radio value="PROPOSED">PROPOSED 保存待确认草稿</Radio>
              </Radio.Group>
              <div>
                <Button type="primary" loading={mapSaving} onClick={() => void handleManualMap()}>保存标签映射</Button>
              </div>
            </Space>
          </Card>
        </div>
      )
    },
    {
      key: 'trend', label: '知识点表现与趋势',
      children: (
        <div>
          <Space wrap style={{ marginBottom: 12 }}>
            <span>知识点标签
              <Select
                {...SELECT_COMMON} mode="multiple" aria-label="趋势知识点标签" style={{ width: 260, marginLeft: 6 }}
                placeholder="选择 KNOWLEDGE 标签" value={trendTagIds} onChange={setTrendTagIds}
                options={trendCatalogItems.map((t: any) => ({ value: t.id, label: `${t.label}（${t.code}）` }))}
              />
            </span>
            <span>考试多选
              <Select
                {...SELECT_COMMON} mode="multiple" aria-label="趋势考试范围" style={{ width: 300, marginLeft: 6 }}
                placeholder="选择若干次考试" value={trendExamIds} onChange={setTrendExamIds}
                options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              />
            </span>
          </Space>
          <Space wrap style={{ marginBottom: 12 }}>
            <span>班级
              <Select
                {...SELECT_COMMON} allowClear aria-label="趋势班级" style={{ width: 160, marginLeft: 6 }}
                placeholder="全部班级" value={trendClassId || undefined} onChange={(v) => setTrendClassId(v || '')}
                options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              />
            </span>
            <span>指定学生（可选）
              <Select
                {...SELECT_COMMON} allowClear aria-label="趋势学生" style={{ width: 180, marginLeft: 6 }}
                placeholder="不选则统计全班/班级群体" value={trendStudentId || undefined} onChange={(v) => setTrendStudentId(v || '')}
                options={students.map((s: any) => ({ value: s.id, label: s.displayName }))}
              />
            </span>
            <Button type="primary" size="small" loading={trendLoading} onClick={() => void handleTrend()}>查询知识点趋势</Button>
          </Space>
          <Alert type="info" showIcon style={{ marginBottom: 12 }} message="知识点指标为「得分率」（得分/满分），不是掌握概率；样本不足时标注待验证。" />
          <QueryState loading={trendLoading} error={trendError} onRetry={() => void handleTrend()} empty={!trendData} emptyText="请选择标签与考试后点击「查询知识点趋势」（需至少1个标签、1次考试）">
            {trendData && (trendData.hasConfirmedTags === false || trendItems.every((it) => it.totalItemOccurrences === 0)) ? (
              <Alert type="warning" showIcon message="暂无已确认标签，不出具诊断" description="请先在「题目标签映射与确认」中为题目确认知识点标签，再进行知识点趋势分析。" />
            ) : trendData ? (
              <div>
                {trendData.overlapWarning || trendData.overlap?.overlapWarning ? (
                  <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={trendData.overlapWarning || trendData.overlap?.overlapWarning || '标签可重叠，不可跨标签累加失分'} description="同一道题可能属于多个知识点标签，各标签失分直接相加会重复计算。系统去重后的总失分见下方统计。" />
                ) : null}
                {Array.isArray(trendData.warnings) && trendData.warnings.length ? (
                  <Alert type="info" style={{ marginBottom: 12 }} message={trendData.warnings.join('；')} />
                ) : null}
                <Space wrap style={{ marginBottom: 12 }}>
                  <Tag>未映射知识点题目数：{trendData.unmappedQuestionCount ?? 0}</Tag>
                  <Tag>去重总失分（points_u 折算）：{formatPoints(trendData.totalLossU)} 分</Tag>
                </Space>
                <Table
                  size="small" rowKey="tagId" scroll={{ x: 'max-content' }} pagination={false}
                  dataSource={trendItems}
                  columns={[
                    { title: '知识点标签', key: 'tag', render: (_: any, r: any) => `${r.tagLabel}（${r.tagCode}）` },
                    { title: '得分率（非掌握概率）', dataIndex: 'scoreRate', render: (v: number | null) => formatPct(v) },
                    { title: '题目数', dataIndex: 'questionCount' },
                    { title: '考查次数（考试数）', dataIndex: 'examCount' },
                    { title: '失分（分）', dataIndex: 'lossU', render: (v: number) => formatPoints(v) },
                    { title: '覆盖率', dataIndex: 'coverage', render: (v: number | null) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`) },
                    { title: '样本状态', key: 'sample', render: (_: any, r: any) => (r.sampleInsufficient ? <Tag color="orange">样本不足·待验证</Tag> : <Tag color="green">参考样本达标</Tag>) }
                  ]}
                />
                {byExamRows.length ? (
                  <Card size="small" title="跨考试知识点得分率趋势（%）" style={{ marginTop: 16 }}>
                    <ReactECharts
                      style={{ height: 300 }}
                      option={{
                        tooltip: { trigger: 'axis' }, legend: { type: 'scroll' },
                        grid: { left: 50, right: 20, top: 40, bottom: 60 },
                        xAxis: {
                          type: 'category',
                          data: Array.from(new Set(byExamRows.map((r) => `${r.examDate || ''} ${r.examName || r.examId}`))).sort()
                        },
                        yAxis: { type: 'value', name: '得分率(%)', min: 0, max: 100 },
                        series: trendItems.map((t) => ({
                          name: t.tagLabel, type: 'line', connectNulls: false,
                          data: Array.from(new Set(byExamRows.map((r) => `${r.examDate || ''} ${r.examName || r.examId}`))).sort().map((xl) => {
                            const hit = byExamRows.find((r) => r.tagId === t.tagId && `${r.examDate || ''} ${r.examName || r.examId}` === xl);
                            return hit && hit.scoreRate !== null && hit.scoreRate !== undefined ? Number(hit.scoreRate) : null;
                          })
                        }))
                      }}
                    />
                  </Card>
                ) : null}
              </div>
            ) : null}
          </QueryState>
        </div>
      )
    },
    {
      key: 'textAi', label: '题干材料与 AI 辅助标注',
      children: (
        <div>
          {questionSelectNode}
          <Row gutter={16}>
            <Col xs={24} lg={13}>
              <Card size="small" title="题干与答案片段（教师确认后保存）">
                {questionId ? (
                  <Space direction="vertical" style={{ width: '100%' }} size={10}>
                    <div>
                      <div style={{ marginBottom: 4 }}>题干片段 excerpt</div>
                      <Input.TextArea rows={4} aria-label="题干片段" value={excerpt} onChange={(e) => setExcerpt(e.target.value)} placeholder="粘贴或手工录入题干文本（纯文本处理）" />
                    </div>
                    <div>
                      <div style={{ marginBottom: 4 }}>标准答案片段 answerExcerpt</div>
                      <Input.TextArea rows={3} aria-label="标准答案片段" value={answerExcerpt} onChange={(e) => setAnswerExcerpt(e.target.value)} placeholder="标准答案或评分参考片段" />
                    </div>
                    <div>
                      <div style={{ marginBottom: 4 }}>来源定位说明 locator</div>
                      <Input aria-label="来源定位说明" value={locator} onChange={(e) => setLocator(e.target.value)} placeholder="如：试卷第3页第12题 / 附件名称" maxLength={300} />
                    </div>
                    <div>当前状态：<StatusTag value={textStatus} />（保存后设为 CONFIRMED）</div>
                    <Space wrap>
                      <Button type="primary" loading={textSaving} onClick={() => void handleSaveText()}>保存题干片段</Button>
                    </Space>
                  </Space>
                ) : <Typography.Text type="secondary">请先选择考试与题目</Typography.Text>}

                <Card size="small" type="inner" title="关联试卷附件与本地文本提取" style={{ marginTop: 14 }}>
                  <Space direction="vertical" style={{ width: '100%' }}>
                    <div style={{ fontSize: 12, color: '#64748b' }}>
                      支持 PDF/DOCX/TXT/MD 受限文本提取。若考试还没有附件，请<Link to={qExamId ? `/exams/${qExamId}` : '/exams'}>去考试详情上传 PDF/DOCX/TXT</Link>。
                    </div>
                    <Space wrap>
                      <Select
                        {...SELECT_COMMON} aria-label="选择试卷附件" style={{ width: 280 }}
                        placeholder="选择考试已关联附件" value={attachmentId} onChange={setAttachmentId}
                        options={attachments.map((a: any) => ({ value: a.id, label: `${a.fileName || a.displayName || a.kind || '附件'}（${a.kind || ''}）` }))}
                      />
                      <Button loading={extracting} onClick={() => void handleExtractAttachment()}>提取文字到题干片段</Button>
                    </Space>
                    <div style={{ fontSize: 12, color: '#b45309' }}>提取的文字只会填入上方文本框供教师编辑核对，不会自动保存。</div>
                  </Space>
                </Card>
              </Card>
            </Col>
            <Col xs={24} lg={11}>
              <Card size="small" title="AI 建议知识点（仅写 PROPOSED 待确认草稿）">
                {nonDeterministicProfiles.length === 0 ? (
                  <Alert
                    type="info" showIcon style={{ marginBottom: 12 }}
                    message="尚未配置获准模型服务，可先配置或仅手工标注"
                    description={<span>本地内置离线规则助手不做开放式知识点命名生成。<Link to="/settings?tab=ai">前往设置配置获准模型服务</Link></span>}
                  />
                ) : (
                  <Space direction="vertical" style={{ width: '100%' }} size={10}>
                    <Select
                      {...SELECT_COMMON} aria-label="AI 标注模型" style={{ width: '100%' }}
                      placeholder="选择模型配置" value={aiProfileId} onChange={setAiProfileId}
                      options={nonDeterministicProfiles.map((p: any) => ({ value: p.id, label: `${p.name}（${p.model} / ${p.serviceMode}）` }))}
                    />
                    <Input
                      size="small" aria-label="出站授权凭证（可选）" placeholder="可选：已有出站授权 consentToken（外部模型授权后可填）"
                      value={egressConsentId} onChange={(e) => setEgressConsentId(e.target.value)}
                    />
                    <Button type="primary" loading={aiLoading} disabled={!questionId} onClick={() => void handleSuggestTags()}>请求 AI 标签建议</Button>
                  </Space>
                )}
                {aiError ? (
                  <Alert
                    type="warning" showIcon style={{ marginTop: 12 }}
                    message="AI 标签建议未完成（未生成伪造建议）"
                    description={<div><div>{aiError}</div><div style={{ fontSize: 12, marginTop: 4 }}>外部模型需学校许可、个人数据与题干出站授权，或模型地址/密钥未配置。请检查后重试，或使用手工标注。</div></div>}
                  />
                ) : null}
                {aiResult ? (
                  <div style={{ marginTop: 12 }}>
                    {aiResult.source === 'UNAVAILABLE' ? (
                      <Alert type="warning" showIcon message="模型服务返回不可用（UNAVAILABLE），未生成建议" />
                    ) : (
                      <>
                        <Space wrap style={{ marginBottom: 10 }}>
                          <Tag color="orange">已写入待确认草稿（savedProposed）：{aiResult.savedProposed ?? 0}</Tag>
                          <Tag>跳过已确认不覆盖（skippedAlreadyConfirmed）：{aiResult.skippedAlreadyConfirmed ?? 0}</Tag>
                          <Tag>剔除未知标签（droppedUnknownTagCount）：{aiResult.droppedUnknownTagCount ?? 0}</Tag>
                        </Space>
                        <Table
                          size="small" rowKey={(r: any, idx: any) => `${r.tagId}-${idx}`} pagination={false} scroll={{ x: 'max-content' }}
                          dataSource={Array.isArray(aiResult.suggestions) ? aiResult.suggestions : []}
                          columns={[
                            { title: '建议标签', key: 'tag', render: (_: any, r: any) => r.label || r.tagLabel || trendCatalogItems.find((t) => t.id === r.tagId)?.label || r.tagId },
                            { title: '理由 rationale', dataIndex: 'rationale' },
                            { title: '不确定性 uncertainty', dataIndex: 'uncertainty' }
                          ]}
                        />
                        <Alert type="info" showIcon style={{ marginTop: 10 }} message="AI 建议不会自动生效。请到上方「题目标签映射与确认」逐条点击「确认」后才进入正式统计。" />
                      </>
                    )}
                  </div>
                ) : null}
              </Card>
            </Col>
          </Row>
        </div>
      )
    },
    {
      key: 'curriculum', label: '课程标准/知识体系导入',
      children: (
        <div data-testid="curriculum-panel">
          <Alert type="info" showIcon style={{ marginBottom: 12 }} message="导入课程标准/知识体系只在新的 taxonomy_version 下创建标签，绝不修改旧考试已映射标签或历史统计。JSON 文件仅通过浏览器 FileReader 本地读取，不上传网络。" />
          <Row gutter={12} style={{ marginBottom: 12 }}>
            <Col span={6}>
              <div style={{ marginBottom: 4 }}>学科 subjectCode</div>
              <Select
                {...SELECT_COMMON} aria-label="课程体系学科" style={{ width: '100%' }}
                value={curSubject || undefined} onChange={setCurSubject}
                options={subjects.map((s: any) => ({ value: s.code, label: `${s.displayName}（${s.code}）` }))}
              />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4 }}>版本 version（将作为 taxonomy_version）</div>
              <Input aria-label="课程体系版本" maxLength={40} value={curVersion} onChange={(e) => setCurVersion(e.target.value)} placeholder="如 2022课标v1" />
            </Col>
            <Col span={10}>
              <div style={{ marginBottom: 4 }}>来源说明 sourceLabel（资料来源与版权授权说明）</div>
              <Input aria-label="课程体系来源说明" maxLength={120} value={curSourceLabel} onChange={(e) => setCurSourceLabel(e.target.value)} placeholder="如：教师依据课程标准手工整理 / 已取得授权的校本资料" />
            </Col>
          </Row>
          <Space wrap style={{ marginBottom: 8 }}>
            <Button size="small" onClick={handleFillCurriculumExample}>填入合成示例</Button>
            <label>
              <span style={{ marginRight: 6, fontSize: 12 }}>本地 JSON 文件：</span>
              <input
                type="file" accept=".json" aria-label="选择课程体系JSON文件"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    const text = String(reader.result || '');
                    setCurJson(text);
                    try {
                      const p = JSON.parse(text);
                      if (p?.version) setCurVersion(String(p.version).slice(0, 40));
                      if (p?.sourceLabel) setCurSourceLabel(String(p.sourceLabel).slice(0, 120));
                    } catch { /* leave text for validation */ }
                    setCurPreview(null);
                    setCurError(null);
                  };
                  reader.onerror = () => setCurError('本地文件读取失败');
                  reader.readAsText(file, 'utf-8');
                }}
              />
            </label>
          </Space>
          <Input.TextArea
            rows={10} aria-label="课程体系JSON文本" style={{ fontFamily: 'monospace', marginBottom: 12 }}
            value={curJson} onChange={(e) => { setCurJson(e.target.value); setCurPreview(null); }}
            placeholder='粘贴结构化 JSON：{"version":"...","sourceLabel":"...","tree":[{"code":"HIS_01","label":"示例主题一","parentCode":null}]}'
          />
          {curError ? <Alert type="error" showIcon style={{ marginBottom: 12 }} message={curError} /> : null}
          <Space wrap style={{ marginBottom: 12 }}>
            <Button type="primary" onClick={() => void handleCurriculumPreview()}>预览差异</Button>
            <span style={{ fontSize: 12, color: '#64748b' }}>已导入版本（catalog versions）：{versions.join('、') || '1'}</span>
          </Space>

          {curPreview ? (
            <Card size="small" title="课程体系差异预览" style={{ marginBottom: 12 }}>
              <Space wrap style={{ marginBottom: 10 }}>
                <Tag color={curPreview.valid ? 'green' : 'red'}>{curPreview.valid ? '校验通过 valid' : '校验未通过'}</Tag>
                <Tag>节点数：{curPreview.nodeCount ?? 0}</Tag>
                <Tag color="green">新增 added：{Array.isArray(diff.added) ? diff.added.length : 0}</Tag>
                <Tag color="red">移除 removed：{Array.isArray(diff.removed) ? diff.removed.length : 0}</Tag>
                <Tag>未变 unchanged：{Array.isArray(diff.unchanged) ? diff.unchanged.length : 0}</Tag>
                <Tag color={Array.isArray(diff.conflicts) && diff.conflicts.length ? 'orange' : 'default'}>冲突 conflicts：{Array.isArray(diff.conflicts) ? diff.conflicts.length : 0}</Tag>
                {Array.isArray(diff.changed) && diff.changed.length ? <Tag color="orange">属性变化 changed：{diff.changed.length}</Tag> : null}
              </Space>
              {Array.isArray(curPreview.errors) && curPreview.errors.length ? (
                <Alert type="error" style={{ marginBottom: 10 }} message="校验错误" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{curPreview.errors.map((e: string, i: number) => <li key={i}>{e}</li>)}</ul>} />
              ) : null}
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 10 }}>
                基准版本：{diff.baseVersion || '（无既有版本）'}；目标新版本：{curPreview.version}。移除项不会删除旧版本标签，仅在历史中标记基准版本差异。
              </Typography.Paragraph>
              <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
                <Input
                  aria-label="课程导入原因" placeholder="填写导入原因（至少2字）后确认导入"
                  value={curReason} onChange={(e) => setCurReason(e.target.value)}
                />
                <div>
                  <Button
                    type="primary" disabled={!curPreview.valid || curReason.trim().length < 2} loading={curCommitting}
                    data-testid="curriculum-commit-btn" onClick={() => void handleCurriculumCommit()}
                  >
                    确认导入新版本
                  </Button>
                </div>
              </Space>
            </Card>
          ) : null}

          {curCommitResult ? (
            <Alert
              type="success" showIcon message="课程体系新版本导入完成"
              description={
                <div>
                  <div>packageId：<code>{curCommitResult.packageId}</code>；新版本（taxonomyVersion）：{curCommitResult.taxonomyVersion}</div>
                  <div>新建标签数 createdCount：{curCommitResult.createdCount}（关联标签总数 {Array.isArray(curCommitResult.tagIds) ? curCommitResult.tagIds.length : '—'}）；数据版本 R{curCommitResult.dataRevision}</div>
                  <div>新版本标签已创建，旧考试标签与历史统计未改动，新题映射需教师确认。</div>
                </div>
              }
            />
          ) : null}
          <div style={{ marginTop: 10, fontSize: 12, color: '#64748b' }}>
            提示：目录中的标签版本列表可通过上方「版本」下拉切换查看；当前学科已有版本：{catalog.versions.join('、') || '暂无'}。
            {catalog.items.length ? <span>（最近标签示例更新时间以本地标签树为准）</span> : null}
          </div>
        </div>
      )
    }
  ];

  return (
    <div data-testid="knowledge-page">
      <PageHeader
        title="知识点体系与标签确认"
        subtitle="管理知识点/学科能力/题型标签树，确认题目标签映射，录入题干材料与导入课程标准新版本"
      />
      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={16} align="center">
          <span>学科
            <Select
              {...SELECT_COMMON} aria-label="知识点学科" style={{ width: 170, marginLeft: 6 }}
              value={subjectCode || undefined}
              options={subjects.map((s: any) => ({ value: s.code, label: `${s.displayName}（${s.code}）` }))}
              onChange={(v) => { setSubjectCode(v); setSelectedTag(null); }}
            />
          </span>
          <span>版本 taxonomyVersion
            <Select
              {...SELECT_COMMON} aria-label="标签版本" style={{ width: 140, marginLeft: 6 }}
              value={taxonomyVersion || undefined}
              options={Array.from(new Set([...(taxonomyVersion ? [taxonomyVersion] : []), ...versions, '1'])).map((v) => ({ value: v, label: v }))}
              onChange={setTaxonomyVersion}
            />
          </span>
          <Tag>namespace：{namespace}</Tag>
        </Space>
      </Card>

      <Tabs
        activeKey={namespace}
        onChange={(k) => { setNamespace(k as NamespaceKind); setSelectedTag(null); setManualTagIds([]); }}
        items={[
          { key: 'KNOWLEDGE', label: '知识点（KNOWLEDGE）' },
          { key: 'SKILL', label: '学科能力（SKILL）' },
          { key: 'QUESTION_TYPE', label: '题型标签（QUESTION_TYPE）' }
        ]}
      />

      <Row gutter={16}>
        <Col xs={24} lg={8} xl={7}>
          <Card
            size="small" title="标签目录树"
            extra={selectedTag ? <Button size="small" danger onClick={() => setArchiveModalOpen(true)}>归档</Button> : null}
            style={{ marginBottom: 12 }}
          >
            <QueryState loading={catalogLoading} error={catalogError} onRetry={() => void loadCatalog()} empty={!treeData.length} emptyText="当前学科/namespace/版本下暂无标签，可在下方新增节点或导入课程标准。">
              <div style={{ maxHeight: 360, overflow: 'auto', marginBottom: 12 }}>
                <Tree
                  treeData={treeData} defaultExpandAll showLine
                  selectedKeys={selectedTag ? [selectedTag.id] : []}
                  onSelect={(keys) => {
                    const key = keys[0] as string | undefined;
                    setSelectedTag(key ? catalog.items.find((it: any) => it.id === key) || null : null);
                  }}
                />
              </div>
            </QueryState>

            <Card size="small" type="inner" title="新增标签节点">
              <Space direction="vertical" style={{ width: '100%' }} size={8}>
                <Input size="small" aria-label="标签code" placeholder="code（英文/数字/下划线，如 HIS_02）" value={newCode} onChange={(e) => setNewCode(e.target.value)} />
                <Input size="small" aria-label="标签名称" placeholder="label 中文名称" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} />
                <Select
                  {...SELECT_COMMON} allowClear aria-label="父级标签"
                  style={{ width: '100%' }} placeholder="父级标签 parentId（可选，顶级留空）"
                  value={newParentId} onChange={setNewParentId}
                  options={catalog.items.map((t: any) => ({ value: t.id, label: `${t.label}（${t.code}）` }))}
                />
                <Input size="small" aria-label="新增标签版本" placeholder="taxonomyVersion" value={newVersion} onChange={(e) => setNewVersion(e.target.value)} />
                <Button type="primary" size="small" block loading={savingTag} onClick={() => void handleCreateTag()}>创建标签节点</Button>
                {selectedTag ? <div style={{ fontSize: 12, color: '#64748b' }}>当前选中：{selectedTag.label}（{selectedTag.code}）</div> : null}
              </Space>
            </Card>
          </Card>
        </Col>
        <Col xs={24} lg={16} xl={17}>
          <Card size="small">
            <Tabs activeKey={rightTab} onChange={setRightTab} items={rightTabItems} />
          </Card>
        </Col>
      </Row>

      <Modal
        title="归档标签节点" open={archiveModalOpen} onCancel={() => setArchiveModalOpen(false)}
        onOk={() => void handleArchiveTag()} okText="确认归档" okButtonProps={{ disabled: archiveReason.trim().length < 2, danger: true }}
      >
        <p>归档后标签不再用于新映射，但历史映射保留。归档标签：{selectedTag?.label}</p>
        <Input.TextArea rows={2} aria-label="归档原因" placeholder="填写归档原因（至少2字）" value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} />
      </Modal>

      <Modal
        title="拒绝标签建议" open={Boolean(rejectTarget)} onCancel={() => setRejectTarget(null)}
        onOk={() => {
          if (rejectReason.trim().length < 2) { message.warning('请填写至少2字的拒绝原因'); return; }
          void handleConfirmTag(rejectTarget.tagId, 'REJECT', rejectReason);
          setRejectTarget(null);
        }}
        okText="确认拒绝" okButtonProps={{ danger: true }}
      >
        <p>拒绝标签：{rejectTarget?.label || rejectTarget?.tagId}（拒绝后不进入正式统计）</p>
        <Input.TextArea rows={2} aria-label="拒绝原因" placeholder="填写拒绝原因（至少2字）" value={rejectReason} onChange={(e) => setRejectReason(e.target.value)} />
      </Modal>
    </div>
  );
}
