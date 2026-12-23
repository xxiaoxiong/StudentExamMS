import { useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Col, Collapse, Input, Modal, Row, Select, Space, Spin, Switch, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { PageHeader, QueryState, RevisionNote, SourceDrawer, StatusTag } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { formatDateTime, friendlyError } from '../../utils/format';
import { SUBJECT_DISPLAY_NAMES } from '../../../shared/contracts/domain';
import type { ScopeType } from '../../../shared/contracts/domain';
import { buildMetricOptions, pickDefaultMetricCode, StudentTrendSection } from './StudentTrendSection';
import type { StudentMetricKind } from './StudentTrendSection';
import { StudentFollowupSection } from './StudentFollowupSection';

function todayLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

const IDENT_KIND_LABEL: Record<string, string> = {
  STUDENT_NO: '学号', CANDIDATE_NO: '考号', ADMISSION_NO: '准考证号', OTHER: '其他编号'
};

export function StudentDetailPage() {
  const params = useParams<{ id: string }>();
  const rawId = params.id || '';
  const studentId = rawId;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [metricKind, setMetricKind] = useState<StudentMetricKind>(() => {
    const m = searchParams.get('metricKind');
    return m === 'POINTS' || m === 'RANK' ? m : 'SCORE_RATE';
  });
  const [metricCode, setMetricCode] = useState<string>(() => searchParams.get('metricCode') || '');
  const [rankScope, setRankScope] = useState<ScopeType>(() => {
    const r = searchParams.get('rankScope');
    return r === 'CLASS' || r === 'SCHOOL' || r === 'DISTRICT' || r === 'CITY' || r === 'PROVINCE' ? r : 'SCHOOL';
  });
  const [selectedExamId, setSelectedExamId] = useState('');

  const [sourceRefId, setSourceRefId] = useState<string | null>(null);

  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editGender, setEditGender] = useState('');
  const [editReason, setEditReason] = useState('教师编辑学生档案');

  const [noteOpen, setNoteOpen] = useState(false);
  const [noteKind, setNoteKind] = useState('GENERAL');
  const [noteText, setNoteText] = useState('');

  const [memOpen, setMemOpen] = useState(false);
  const [memClassId, setMemClassId] = useState('');
  const [memFromDate, setMemFromDate] = useState(todayLocal());
  const [memToDate, setMemToDate] = useState('');
  const [memSelection, setMemSelection] = useState('');
  const [memClosePrev, setMemClosePrev] = useState(true);
  const [memReason, setMemReason] = useState('调整学生班级/选科归属');

  const [unmergeOpen, setUnmergeOpen] = useState(false);
  const [unmergeRecordId, setUnmergeRecordId] = useState('');
  const [unmergeReason, setUnmergeReason] = useState('教师拆解误合并的学生档案');

  const [saving, setSaving] = useState(false);

  const stuQ = useQuery({
    queryKey: ['students', 'get', studentId],
    enabled: Boolean(studentId) && studentId !== 'new',
    queryFn: () => callApi<any>(() => window.studyAPI.students.get({ studentId }))
  });
  const profQ = useQuery({
    queryKey: ['analysis', 'studentProfile', studentId],
    enabled: Boolean(studentId) && studentId !== 'new',
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.studentProfile({
      studentId,
      scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' }
    }))
  });
  const classesQ = useQuery({
    queryKey: ['classes', 'student-detail-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 }))
  });
  const subjectsQ = useQuery({
    queryKey: ['classes', 'subjects-dict'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false }))
  });

  const stu = stuQ.data;
  const prof = profQ.data;
  const records: any[] = prof?.records || [];
  const classes: any[] = Array.isArray(classesQ.data) ? classesQ.data : classesQ.data?.items || [];

  const subjectDict = useMemo(() => {
    const out: Record<string, string> = { ...SUBJECT_DISPLAY_NAMES };
    const list: any[] = Array.isArray(subjectsQ.data) ? subjectsQ.data : subjectsQ.data?.items || [];
    for (const s of list) if (s?.code) out[s.code] = s.displayName || s.code;
    return out;
  }, [subjectsQ.data]);

  const metricOptions = useMemo(() => buildMetricOptions(records, subjectDict), [records, subjectDict]);
  const defaultMetricCode = useMemo(() => pickDefaultMetricCode(metricOptions), [metricOptions]);
  const activeMetricCode = metricCode || defaultMetricCode;
  const activeSubjectCode = metricOptions.find((o) => o.value === activeMetricCode)?.subjectCode || undefined;

  const currentMembership = useMemo(() => {
    const list: any[] = stu?.memberships || [];
    const active = list.filter((m: any) => m.status === 'ACTIVE' && !m.toDate);
    return active[active.length - 1] || list[list.length - 1] || null;
  }, [stu]);

  const latestRecord = records[records.length - 1];
  const contextExamId = selectedExamId || latestRecord?.examId || undefined;
  const followupExamOptions = useMemo(() => {
    const seen = new Map<string, { value: string; label: string }>();
    for (const r of records) if (!seen.has(r.examId)) seen.set(r.examId, { value: r.examId, label: `${r.examName}（${r.examDate}）` });
    return [...seen.values()];
  }, [records]);
  const currentClassId = currentMembership?.classId || stu?.currentClassId || undefined;
  const currentClassName = stu?.currentClassName || currentMembership?.className || (stu?.currentClassId ? classes.find((c: any) => c.id === stu.currentClassId)?.name : '') || '未分班';
  const selectionGroup = currentMembership?.selectionGroup || latestRecord?.selectionGroup || classes.find((c: any) => c.id === currentClassId)?.selectionGroup || '—';

  useRegisterPageContext({
    pageId: 'student-detail',
    studentId: rawId || undefined,
    classId: currentClassId || undefined,
    examId: contextExamId,
    subjectCode: activeSubjectCode || undefined,
    metricCode: activeMetricCode || undefined,
    rankScope,
    filters: { metricKind }
  });

  const itemCandidateExams = useMemo(() => {
    const seen = new Map<string, { examId: string; examName: string; examDate: string }>();
    for (const r of records) {
      if (r.examId && !seen.has(r.examId)) seen.set(r.examId, { examId: r.examId, examName: r.examName, examDate: r.examDate });
    }
    return [...seen.values()].sort((a, b) => String(b.examDate).localeCompare(String(a.examDate))).slice(0, 6);
  }, [records]);
  const latestExamIdForItems = itemCandidateExams[0]?.examId || '';
  const qSummaryQ = useQuery({
    queryKey: ['questions', 'student-item-summary', itemCandidateExams.map((x) => x.examId).join(','), studentId],
    enabled: Boolean(itemCandidateExams.length && studentId && studentId !== 'new'),
    retry: false,
    queryFn: async () => {
      let last: any = { studentScores: [], items: [] };
      for (const ex of itemCandidateExams) {
        const d = await callApi<any>(() => window.studyAPI.questions.analysis({ examId: ex.examId, studentId, page: 1, pageSize: 20 }));
        last = d;
        if (Array.isArray(d?.studentScores) && d.studentScores.length > 0) {
          return { ...d, foundExamId: ex.examId, foundExamName: ex.examName, foundExamDate: ex.examDate };
        }
      }
      return { ...last, foundExamId: latestExamIdForItems };
    }
  });

  const itemExamIdForLink = String(qSummaryQ.data?.foundExamId || latestExamIdForItems || '');
  const buildQuestionsUrl = (exId?: string, subCode?: string) => {
    const sp = new URLSearchParams();
    sp.set('tab', 'analysis');
    sp.set('studentId', studentId);
    if (exId) sp.set('examId', exId);
    const sc = subCode || itemSubjectCode || activeSubjectCode || '';
    if (sc) sp.set('subjectCode', sc);
    return `/questions?${sp.toString()}`;
  };
  const itemSubjectCode = String(qSummaryQ.data?.items?.find((i: any) => i?.subjectCode)?.subjectCode || qSummaryQ.data?.subjectCode || activeSubjectCode || '');

  if (rawId === 'new') {
    return <Navigate to="/students" replace />;
  }

  const afterMutation = async (res: any) => {
    if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
    await queryClient.invalidateQueries();
  };

  const handleErr = async (err: unknown) => {
    if (isStaleRevision(err)) {
      message.warning('数据已被其他操作更新，已刷新，请重试');
      await queryClient.invalidateQueries();
    } else {
      message.error(friendlyError(err));
    }
  };

  const syncFilterUrl = (patch: Record<string, string>) => {
    const sp = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v); else sp.delete(k);
    }
    setSearchParams(sp, { replace: true });
  };

  const openEditModal = () => {
    setEditName(stu?.displayName || '');
    setEditGender(stu?.gender || '');
    setEditReason('教师编辑学生档案');
    setEditOpen(true);
  };

  const submitEdit = async () => {
    if (!editName.trim()) { message.warning('姓名不能为空'); return; }
    if (editReason.trim().length < 2) { message.warning('请填写至少 2 个字的修改原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(editReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.update({
        id: studentId,
        patch: { displayName: editName.trim(), gender: editGender || null },
        guard
      }));
      await afterMutation(res);
      message.success('档案已保存');
      setEditOpen(false);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitNote = async () => {
    if (!noteText.trim()) { message.warning('备注内容不能为空'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.students.notes.add({
        studentId,
        kind: noteKind,
        text: noteText.trim(),
        guard
      }));
      await afterMutation(res);
      message.success('备注已保存（教师备注不进入外部 AI 默认外发范围）');
      setNoteOpen(false);
      setNoteText('');
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const openMemModal = () => {
    setMemClassId(currentClassId || '');
    setMemFromDate(todayLocal());
    setMemToDate('');
    setMemSelection(currentMembership?.selectionGroup || '');
    setMemClosePrev(true);
    setMemReason('调整学生班级/选科归属');
    setMemOpen(true);
  };

  const submitMembership = async () => {
    if (!memClassId) { message.warning('请选择归属班级'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(memFromDate)) { message.warning('归属开始日期格式须为 YYYY-MM-DD'); return; }
    if (memToDate && memToDate < memFromDate) { message.warning('归属结束日期不能早于开始日期'); return; }
    if (memReason.trim().length < 2) { message.warning('请填写至少 2 个字的归属调整原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(memReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.memberships.set({
        studentId,
        classId: memClassId,
        fromDate: memFromDate,
        toDate: memToDate || null,
        selectionGroup: memSelection.trim() || null,
        isPrimary: true,
        closePrevious: memClosePrev,
        guard
      }));
      await afterMutation(res);
      message.success('归属已更新；历史考试仍保留原考试时点班级归属');
      setMemOpen(false);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitUnmerge = async () => {
    if (!unmergeRecordId.trim()) { message.warning('请输入 mergeRecordId'); return; }
    if (unmergeReason.trim().length < 2) { message.warning('请填写至少 2 个字的拆解原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(unmergeReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.unmergeStudent({
        mergeRecordId: unmergeRecordId.trim(),
        guard
      }));
      await afterMutation(res);
      message.success(`已拆解误合并，恢复学生档案数：${(res?.restoredStudentIds || []).length + 1}`);
      setUnmergeOpen(false);
      setUnmergeRecordId('');
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const identifierColumns: any[] = [
    { title: '类型', dataIndex: 'kind', width: 100, render: (v: string) => IDENT_KIND_LABEL[v] || v },
    { title: '编号值', dataIndex: 'valueText', width: 140 },
    {
      title: '验证状态', dataIndex: 'verified', width: 120,
      render: (v: boolean) => <Tag color={v ? 'green' : 'default'}>{v ? '已验证 verified' : '未验证'}</Tag>
    },
    { title: '签发方', dataIndex: 'issuer', width: 120, render: (v: string) => v || '—' },
    {
      title: '有效期', key: 'valid', width: 190,
      render: (_: unknown, r: any) => `${r.validFrom || '—'} ~ ${r.validTo || '至今'}`
    },
    {
      title: '来源', dataIndex: 'sourceRefId', width: 80,
      render: (v: string | null) => v ? <Button type="link" size="small" onClick={() => setSourceRefId(v)}>来源</Button> : '—'
    }
  ];

  const membershipColumns: any[] = [
    { title: '开始日期 fromDate', dataIndex: 'fromDate', width: 130 },
    { title: '结束日期 toDate', dataIndex: 'toDate', width: 130, render: (v: string | null) => v || '至今' },
    { title: '班级 className', dataIndex: 'className', width: 160, render: (v: string, r: any) => v || classes.find((c: any) => c.id === r.classId)?.name || r.classId },
    { title: '选科组合 selectionGroup', dataIndex: 'selectionGroup', width: 150, render: (v: string | null) => v || '—' },
    { title: '状态', dataIndex: 'status', width: 100, render: (v: string) => <StatusTag value={v} /> }
  ];

  const itemScores: any[] = qSummaryQ.data?.studentScores || [];

  return (
    <div data-testid="student-detail-page">
      <PageHeader
        title={stu?.displayName ? `${stu.displayName} · 个人成长档案` : '学生个人成长档案'}
        subtitle="转班后个人历史连续，旧考试仍归当时班级；原始分、赋分、来源总分与排名范围独立展示。"
        extra={
          <>
            <Button onClick={() => navigate('/students')}>返回列表</Button>
            <Button data-testid="student-detail-go-questions" onClick={() => navigate(buildQuestionsUrl(itemExamIdForLink || contextExamId, itemSubjectCode || activeSubjectCode))}>去逐题分析</Button>
            <Button onClick={() => navigate(`/reports?studentId=${encodeURIComponent(studentId)}`)}>生成个人报告</Button>
            <Button onClick={openEditModal} disabled={!stu}>编辑档案</Button>
            <Button type="primary" onClick={() => { setNoteText(''); setNoteKind('GENERAL'); setNoteOpen(true); }}>添加备注/目标</Button>
          </>
        }
      />

      {stuQ.error ? (
        <Alert
          type="error" showIcon message="学生档案读取失败" description={friendlyError(stuQ.error)}
          action={<Space><Button size="small" onClick={() => void stuQ.refetch()}>重试</Button><Button size="small" onClick={() => navigate('/students')}>返回学生列表</Button></Space>}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {profQ.error ? (
        <Alert
          type="error" showIcon message="学情档案读取失败" description={friendlyError(profQ.error)}
          action={<Button size="small" onClick={() => void profQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }}
        />
      ) : null}

      <QueryState loading={stuQ.isLoading && !stu} error={null} empty={false}>
        {stu ? (
          <Card size="small" style={{ marginBottom: 12 }}>
            <Space size={16} wrap>
              <span>状态：<StatusTag value={stu.status} /></span>
              <span>当前班级：<strong>{currentClassName}</strong></span>
              <span>选科组合：<Tag>{selectionGroup}</Tag></span>
              <span>考试次数：<strong>{stu.examCount ?? records.length}</strong></span>
              {stu.gender ? <span>性别：{stu.gender}</span> : null}
              <RevisionNote revision={prof?.dataRevision} />
            </Space>
          </Card>
        ) : null}
      </QueryState>

      {stu?.status === 'MERGED' ? (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message="该档案已被合并（MERGED），不再作为独立主档统计"
          description={
            <Space wrap>
              <span>所有历史成绩与归属已并入主档。</span>
              {stu.mergedIntoId ? (
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/students/${stu.mergedIntoId}`)}>
                  跳转到主档（{stu.mergedIntoId}）
                </Button>
              ) : null}
            </Space>
          }
        />
      ) : null}

      {Array.isArray(prof?.warnings) && prof.warnings.length ? (
        <Alert type="info" showIcon style={{ marginBottom: 12 }} message="学情档案提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{prof.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
      ) : null}

      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={24} lg={12}>
          <Card size="small" title="身份信息与编号（已验证 / 未验证区分）">
            <Table
              rowKey="id"
              columns={identifierColumns}
              dataSource={stu?.identifiers || []}
              size="small"
              scroll={{ x: 'max-content' }}
              pagination={false}
              locale={{ emptyText: '未登记编号（可在编辑档案或导入花名册时补充；同名/重号不自动合并）' }}
            />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            title="历史班级归属（fromDate ~ toDate）"
            extra={<Button size="small" type="primary" onClick={openMemModal}>调整/新增归属</Button>}
          >
            <Alert type="info" showIcon style={{ marginBottom: 8, fontSize: 12 }} message="转班后个人历史连续，旧考试仍归当时班级（historicalClassId 与班级快照），不会因现在转班而改写旧考试班级排名群体。" />
            <Table
              rowKey="id"
              columns={membershipColumns}
              dataSource={stu?.memberships || []}
              size="small"
              scroll={{ x: 'max-content' }}
              pagination={false}
              locale={{ emptyText: '暂无班级归属记录，可点击右上“调整/新增归属”添加' }}
            />
          </Card>
        </Col>
      </Row>

      {stu?.notes?.length ? (
        <Card size="small" title={`教师备注与目标（仅本地可见，不外发 AI，共 ${stu.notes.length} 条）`} style={{ marginBottom: 12 }}>
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            {stu.notes.map((n: any) => (
              <li key={n.id} style={{ marginBottom: 4 }}>
                <Tag>{n.kind === 'GOAL' ? '阶段目标' : '备注'}</Tag>{n.text}
                <span style={{ fontSize: 12, color: '#64748b', marginLeft: 8 }}>{n.authorLabel} · {formatDateTime(n.createdAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <StudentTrendSection
        studentId={studentId}
        records={records}
        subjectDict={subjectDict}
        metricKind={metricKind}
        onMetricKindChange={(k) => { setMetricKind(k); syncFilterUrl({ metricKind: k }); }}
        metricCode={metricCode}
        onMetricCodeChange={(c) => { setMetricCode(c); syncFilterUrl({ metricCode: c }); }}
        rankScope={rankScope}
        onRankScopeChange={(s) => { setRankScope(s); syncFilterUrl({ rankScope: s }); }}
        onExamChange={(eid) => setSelectedExamId(eid)}
        onOpenQuestionExam={(exId, subCode) => navigate(buildQuestionsUrl(exId, subCode || activeSubjectCode))}
      />

      <Card size="small" title="题型与个人逐题摘要" style={{ marginBottom: 12 }}>
        {qSummaryQ.isLoading && latestExamIdForItems ? (
          <Space><Spin size="small" /><span style={{ fontSize: 12 }}>正在检查该生逐题得分数据…</span></Space>
        ) : itemScores.length > 0 ? (
          <Space direction="vertical" size={6}>
            <Typography.Text>该生已有逐题数据：最近含逐题记录考试“{qSummaryQ.data?.foundExamName || latestRecord?.examName}”（{qSummaryQ.data?.foundExamDate || latestRecord?.examDate}）下已有 <strong>{itemScores.length}</strong> 条逐题得分记录（含有效、缺考与未扫描状态）。</Typography.Text>
            <div><Button size="small" type="primary" onClick={() => navigate(buildQuestionsUrl(itemExamIdForLink, itemSubjectCode))}>进入逐题与题型分析</Button></div>
          </Space>
        ) : (
          <Space direction="vertical" size={6}>
            <Typography.Text type="secondary">尚未导入逐题/历史学科分析数据（或所选最近考试暂无该生逐题记录）。科目总分已在上表展示，不会用总分伪造小题分。</Typography.Text>
            <div><Button size="small" onClick={() => navigate(buildQuestionsUrl(latestExamIdForItems, itemSubjectCode))}>前往逐题与题型页</Button></div>
          </Space>
        )}
      </Card>

      <StudentFollowupSection
        studentId={studentId}
        classId={currentClassId}
        defaultExamId={contextExamId || null}
        examOptions={followupExamOptions}
      />

      <Collapse
        size="small"
        items={[
          {
            key: 'repair',
            label: '档案修复（误合并拆解：输入 mergeRecordId 执行 unmergeStudent）',
            children: (
              <Space direction="vertical" size={6}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  误合并必须凭审计 mergeRecordId 拆解；拆解会恢复被合并学生的独立身份与原归属/成绩关系，需填写原因并通过数据版本 guard 校验。
                </Typography.Text>
                <div><Button size="small" danger onClick={() => setUnmergeOpen(true)}>输入 mergeRecordId 拆解合并…</Button></div>
              </Space>
            )
          }
        ]}
      />

      {/* 编辑档案 */}
      <Modal
        title="编辑学生档案"
        open={editOpen}
        onCancel={() => setEditOpen(false)}
        onOk={() => void submitEdit()}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>姓名</div>
            <Input aria-label="详情编辑姓名" value={editName} onChange={(e) => setEditName(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>性别</div>
            <Select
              aria-label="详情编辑性别" showSearch optionFilterProp="label" allowClear style={{ width: '100%' }}
              value={editGender || undefined} onChange={(v) => setEditGender(v || '')}
              options={[{ value: '男', label: '男' }, { value: '女', label: '女' }]}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>修改原因（必填）</div>
            <Input aria-label="详情编辑原因" value={editReason} onChange={(e) => setEditReason(e.target.value)} />
          </div>
        </Space>
      </Modal>

      {/* 添加备注 */}
      <Modal
        title="添加教师备注 / 目标"
        open={noteOpen}
        onCancel={() => setNoteOpen(false)}
        onOk={() => void submitNote()}
        okText="保存备注"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="info" showIcon message="隐私提示：教师备注仅保存在本地档案中，不进入外部 AI 默认外发范围。" />
          <div>
            <div style={{ marginBottom: 4 }}>类型</div>
            <Select
              aria-label="备注类型" showSearch optionFilterProp="label" style={{ width: '100%' }} value={noteKind}
              onChange={(v) => setNoteKind(v)}
              options={[{ value: 'GENERAL', label: '一般备注' }, { value: 'GOAL', label: '阶段目标备注' }]}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>内容</div>
            <Input.TextArea rows={4} aria-label="备注内容" value={noteText} onChange={(e) => setNoteText(e.target.value)} />
          </div>
        </Space>
      </Modal>

      {/* 归属调整 */}
      <Modal
        title="调整 / 新增班级与选科归属"
        open={memOpen}
        onCancel={() => setMemOpen(false)}
        onOk={() => void submitMembership()}
        okText="保存归属"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="info" showIcon message="转班后个人历史连续，旧考试仍归当时班级；新归属只影响生效日期之后的归属判断。" />
          <div>
            <div style={{ marginBottom: 4 }}>归属班级</div>
            <Select
              aria-label="归属班级选择" showSearch optionFilterProp="label" style={{ width: '100%' }} placeholder="选择班级"
              value={memClassId || undefined} onChange={(v) => setMemClassId(v || '')}
              options={classes.filter((c: any) => c.status !== 'ARCHIVED').map((c: any) => ({ value: c.id, label: c.name }))}
            />
          </div>
          <Space size={12} style={{ width: '100%' }}>
            <div style={{ flex: 1 }}>
              <div style={{ marginBottom: 4 }}>开始日期 fromDate</div>
              <Input type="date" aria-label="归属开始日期输入" value={memFromDate} onChange={(e) => setMemFromDate(e.target.value)} />
            </div>
            <div style={{ flex: 1 }}>
              <div style={{ marginBottom: 4 }}>结束日期 toDate（可空）</div>
              <Input type="date" aria-label="归属结束日期输入" value={memToDate} onChange={(e) => setMemToDate(e.target.value)} />
            </div>
          </Space>
          <div>
            <div style={{ marginBottom: 4 }}>选科组合 selectionGroup（如 历政地）</div>
            <Input aria-label="归属选科组合" value={memSelection} onChange={(e) => setMemSelection(e.target.value)} placeholder="留空则沿用班级默认选科组" />
          </div>
          <Space>
            <Switch aria-label="结束先前归属" checked={memClosePrev} onChange={setMemClosePrev} />
            <span>自动结束先前主归属（closePrevious，转班建议开启）</span>
          </Space>
          <div>
            <div style={{ marginBottom: 4 }}>调整原因（至少 2 个字，必填）</div>
            <Input aria-label="归属调整原因" value={memReason} onChange={(e) => setMemReason(e.target.value)} />
          </div>
        </Space>
      </Modal>

      {/* 拆解误合并 */}
      <Modal
        title="拆解误合并（危险操作二次确认）"
        open={unmergeOpen}
        onCancel={() => setUnmergeOpen(false)}
        onOk={() => void submitUnmerge()}
        okText="确认拆解合并"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="拆解会依据合并审计记录恢复被合并的学生档案，并将后续变更一并校验。请确认 mergeRecordId 无误。" />
          <div>
            <div style={{ marginBottom: 4 }}>mergeRecordId（合并完成时返回的记录 ID）</div>
            <Input aria-label="mergeRecordId输入" value={unmergeRecordId} onChange={(e) => setUnmergeRecordId(e.target.value)} placeholder="粘贴 mergeRecordId 或对应 changeSetId" />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>拆解原因（至少 2 个字）</div>
            <Input aria-label="拆解合并原因" value={unmergeReason} onChange={(e) => setUnmergeReason(e.target.value)} />
          </div>
        </Space>
      </Modal>

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </div>
  );
}
