import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Col, Descriptions, Input, Modal, Row, Select, Space, Table, Tag, Typography, message } from 'antd';
import { UploadOutlined, BarChartOutlined } from '@ant-design/icons';
import { callApi, newWriteGuard } from '../../api';
import { MetricCard, PageHeader, QueryState, RevisionNote, ScopeTag, SourceDrawer, StatusTag } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { basisLabel, formatNum, formatDateTime, friendlyError } from '../../utils/format';
import { SUBJECT_DISPLAY_NAMES } from '../../../shared/contracts/domain';

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

const COVERAGE_KIND_LABEL: Record<string, string> = {
  SCORE: '成绩', RANK: '排名', QUESTION: '逐题', TAG: '题型标签', ROSTER: '名册'
};

const ATTACH_KIND_LABEL: Record<string, string> = {
  PAPER: '试卷', ANSWER: '答案', STATISTICS: '统计材料', OTHER: '其他材料'
};

const SCORE_BASIS_OPTIONS = [
  { value: 'RAW', label: 'RAW — 原始分' },
  { value: 'ASSIGNED', label: 'ASSIGNED — 赋分' },
  { value: 'SOURCE_COMPOSITE', label: 'SOURCE_COMPOSITE — 来源总分' },
  { value: 'OTHER', label: 'OTHER — 口径待确认' }
];

export function ExamDetailPage() {
  const { id = '' } = useParams<{ id: string }>();
  const examId = id;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const globalClassId = useContextStore((s) => s.globalClassId);

  useRegisterPageContext({
    pageId: 'exam-detail',
    examId: examId || undefined,
    classId: globalClassId || undefined,
    filters: {}
  });

  const [editOpen, setEditOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editReason, setEditReason] = useState('修正考试元信息');

  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveReason, setArchiveReason] = useState('');

  const [cfgOpen, setCfgOpen] = useState(false);
  const [cfgSubjectScores, setCfgSubjectScores] = useState<Record<string, string>>({});
  const [cfgMetricBasis, setCfgMetricBasis] = useState<Record<string, string>>({});
  const [cfgNewCohort, setCfgNewCohort] = useState({ scopeType: 'CLASS', scopeLabel: '', populationKey: '' });
  const [cfgPreview, setCfgPreview] = useState<any | null>(null);
  const [cfgReason, setCfgReason] = useState('教师确认调整考试满分与计分口径');
  const [cfgLoading, setCfgLoading] = useState(false);

  const [attachOpen, setAttachOpen] = useState(false);
  const [attachKind, setAttachKind] = useState<'PAPER' | 'ANSWER' | 'STATISTICS' | 'OTHER'>('PAPER');
  const [attachFile, setAttachFile] = useState<{ fileToken: string; displayName: string } | null>(null);
  const [attachPicking, setAttachPicking] = useState(false);

  const [textModal, setTextModal] = useState<any | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const examQ = useQuery({
    queryKey: ['exams', 'get', examId],
    enabled: Boolean(examId),
    queryFn: () => callApi<any>(() => window.studyAPI.exams.get({ examId }))
  });
  const covQ = useQuery({
    queryKey: ['exams', 'coverage', examId],
    enabled: Boolean(examId),
    queryFn: () => callApi<any>(() => window.studyAPI.exams.coverage({ examId }))
  });
  const attQ = useQuery({
    queryKey: ['exams', 'attachments', examId],
    enabled: Boolean(examId),
    queryFn: () => callApi<any>(() => window.studyAPI.exams.attachments.list({ examId }))
  });
  const batchesQ = useQuery({
    queryKey: ['imports', 'batches', 'exam', examId],
    enabled: Boolean(examId),
    retry: false,
    queryFn: () => callApi<any>(() => window.studyAPI.imports.listBatches({ filter: { examId }, page: 1, pageSize: 10 }))
  });

  const exam = examQ.data;
  const cov = covQ.data;
  const subjects: any[] = exam?.subjects || [];
  const metrics: any[] = exam?.metrics || [];
  const cohorts: any[] = exam?.cohorts || [];
  const attachments: any[] = Array.isArray(attQ.data) ? attQ.data : attQ.data?.items || [];
  const batches: any[] = batchesQ.data?.items || [];
  const batchTotal = Number(batchesQ.data?.total ?? batches.length);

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

  const openEdit = () => {
    setEditName(exam?.name || '');
    setEditDate(exam?.examDate || '');
    setEditReason('修正考试元信息');
    setEditOpen(true);
  };

  const submitEdit = async () => {
    if (!editName.trim()) { message.warning('考试名称不能为空'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(editDate)) { message.warning('考试日期格式须为 YYYY-MM-DD'); return; }
    if (editReason.trim().length < 2) { message.warning('请填写至少 2 个字的修改原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(editReason.trim());
      const res = await callApi<any>(() => window.studyAPI.exams.update({
        examId,
        patch: { name: editName.trim(), examDate: editDate },
        guard
      }));
      await afterMutation(res);
      message.success('考试元信息已更新');
      setEditOpen(false);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitArchive = async () => {
    if (archiveReason.trim().length < 2) { message.warning('请填写至少 2 个字的归档原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(archiveReason.trim());
      const res = await callApi<any>(() => window.studyAPI.exams.archive({
        examId,
        guard
      }));
      await afterMutation(res);
      message.success('考试已归档');
      setArchiveOpen(false);
      setArchiveReason('');
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const openConfig = () => {
    setCfgSubjectScores(Object.fromEntries(subjects.map((s) => [s.subjectCode, s.maxRawU !== null && s.maxRawU !== undefined ? String(s.maxRawU / 10000) : ''])));
    setCfgMetricBasis(Object.fromEntries(metrics.map((m) => [m.id, m.scoreBasis || 'OTHER'])));
    setCfgNewCohort({ scopeType: 'CLASS', scopeLabel: '', populationKey: '' });
    setCfgPreview(null);
    setCfgReason('教师确认调整考试满分与计分口径');
    setCfgOpen(true);
  };

  const buildConfigPayload = () => {
    const subjectsPayload = subjects.map((s) => {
      const raw = cfgSubjectScores[s.subjectCode];
      const num = raw === '' || raw === undefined ? null : Number(raw);
      return { subjectCode: s.subjectCode, maxRawU: num !== null && Number.isFinite(num) && num > 0 ? Math.round(num * 10000) : null };
    });
    const metricsPayload = metrics.map((m) => ({
      id: m.id,
      metricCode: m.metricCode,
      kind: m.kind,
      scoreBasis: (cfgMetricBasis[m.id] || m.scoreBasis || 'OTHER'),
      maxU: m.maxU,
      ...(m.subjectCode ? { subjectCode: m.subjectCode } : {}),
      displayName: m.displayName
    }));
    const payload: Record<string, any> = { examId, subjects: subjectsPayload, metrics: metricsPayload };
    if (cfgNewCohort.populationKey.trim()) {
      const scopeLabel = cfgNewCohort.scopeLabel.trim() || cfgNewCohort.populationKey.trim();
      payload.cohorts = [
        ...cohorts.map((c) => ({ id: c.id, scopeType: c.scopeType, scopeLabel: c.scopeLabel, populationKey: c.populationKey })),
        { scopeType: cfgNewCohort.scopeType, scopeLabel, populationKey: cfgNewCohort.populationKey.trim() }
      ];
    }
    return payload;
  };

  const runConfigPreview = async () => {
    setCfgLoading(true);
    try {
      const guard = await newWriteGuard('预览口径修改');
      const res = await callApi<any>(() => window.studyAPI.exams.configure({
        ...buildConfigPayload(),
        previewOnly: true,
        guard
      }));
      setCfgPreview(res);
    } catch (err) {
      await handleErr(err);
    } finally {
      setCfgLoading(false);
    }
  };

  const commitConfig = async () => {
    if (!cfgPreview) { message.warning('请先点击“预览影响”生成配置预览'); return; }
    if (cfgReason.trim().length < 2) { message.warning('请填写至少 2 个字的确认原因'); return; }
    setCfgLoading(true);
    try {
      const guard = await newWriteGuard(cfgReason.trim());
      const res = await callApi<any>(() => window.studyAPI.exams.configure({
        ...buildConfigPayload(),
        previewOnly: false,
        guard
      }));
      await afterMutation(res);
      message.success('满分与口径配置已写入，已有分数值不被改写，口径历史已快照');
      setCfgOpen(false);
      setCfgPreview(null);
    } catch (err) {
      await handleErr(err);
    } finally {
      setCfgLoading(false);
    }
  };

  const pickAttachment = async () => {
    setAttachPicking(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.exams.selectAttachmentFile({}));
      if (res?.canceled) return;
      if (res?.fileToken) setAttachFile({ fileToken: res.fileToken, displayName: res.displayName || '已选择附件' });
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setAttachPicking(false);
    }
  };

  const addAttachment = async () => {
    if (!attachFile) { message.warning('请先选择本地附件文件'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.exams.attachments.add({
        examId,
        fileToken: attachFile.fileToken,
        kind: attachKind,
        guard
      }));
      await afterMutation(res);
      message.success('附件已关联到本考试');
      setAttachOpen(false);
      setAttachFile(null);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const extractAttachmentText = async (r: any) => {
    setTextLoading(true);
    setTextModal({ loadingTitle: r.fileName, text: '', warning: '' });
    try {
      const res = await callApi<any>(() => window.studyAPI.exams.attachments.extractText({ attachmentId: r.id, maxChars: 12000 }));
      setTextModal({ ...res, fileName: r.fileName });
    } catch (err) {
      message.error(friendlyError(err));
      setTextModal(null);
    } finally {
      setTextLoading(false);
    }
  };

  const subjectNameOf = (s: any) => s.subjectName || s.displayName || SUBJECT_DISPLAY_NAMES[s.subjectCode] || s.subjectCode;

  const coverageColumns: any[] = [
    { title: '项目 label', dataIndex: 'label', width: 220 },
    { title: '类型 kind', dataIndex: 'kind', width: 110, render: (v: string) => <Space size={4}><Tag>{COVERAGE_KIND_LABEL[v] || v}</Tag></Space> },
    { title: '有效人数 availableCount', dataIndex: 'availableCount', width: 130, render: (v: number) => v ?? 0 },
    { title: '期望人数 expectedCount', dataIndex: 'expectedCount', width: 140, render: (v: number | null) => (v === null || v === undefined ? '未知' : v) },
    { title: '缺考 knownMissing', dataIndex: 'knownMissing', width: 115, render: (v: number) => v ?? 0 },
    { title: '未选考 notSelected', dataIndex: 'notSelected', width: 120, render: (v: number | undefined) => v ?? 0 },
    { title: '未核对/口径待定', dataIndex: 'unverifiedCount', width: 130, render: (v: number) => v ?? 0 },
    { title: '状态 verificationStatus', dataIndex: 'verificationStatus', width: 150, render: (v: string) => <StatusTag value={v} /> }
  ];

  const subjectColumns: any[] = [
    { title: '学科', key: 'name', render: (_: unknown, r: any) => `${subjectNameOf(r)}（${r.subjectCode}）` },
    { title: '满分 maxRawU（分）', dataIndex: 'maxRawU', render: (v: number | null) => (v !== null && v !== undefined ? formatNum(v / 10000) : '未知') },
    { title: '试卷名 paperName', dataIndex: 'paperName', render: (v: string | null) => v || '—' },
    { title: '状态', dataIndex: 'status', render: (v: string) => <StatusTag value={v} /> }
  ];

  const metricColumns: any[] = [
    { title: '指标名称', dataIndex: 'displayName', width: 170 },
    { title: 'metricCode', dataIndex: 'metricCode', width: 200, render: (v: string) => <Tag>{v}</Tag> },
    { title: 'kind', dataIndex: 'kind', width: 110 },
    { title: '计分口径 scoreBasis', dataIndex: 'scoreBasis', width: 150, render: (v: string) => <Tag color={v === 'OTHER' ? 'orange' : 'blue'}>{basisLabel(v)}</Tag> },
    { title: '满分 maxU（分）', dataIndex: 'maxU', width: 120, render: (v: number | null) => (v !== null && v !== undefined ? formatNum(v / 10000) : '未知') }
  ];

  const cohortColumns: any[] = [
    { title: '范围 scopeType', dataIndex: 'scopeType', width: 120, render: (v: string) => <ScopeTag scopeType={v} /> },
    { title: '范围标签 scopeLabel', dataIndex: 'scopeLabel', width: 200 },
    { title: 'populationKey', dataIndex: 'populationKey', width: 230, render: (v: string) => <Tag>{v}</Tag> },
    { title: '选科/科类', key: 'sg', width: 130, render: (_: unknown, r: any) => r.selectionGroup || r.stream || '—' },
    { title: '排名规则', dataIndex: 'rankPolicy', width: 170 }
  ];

  const attachColumns: any[] = [
    { title: '文件名', dataIndex: 'fileName', width: 240 },
    { title: '附件类型', dataIndex: 'kind', width: 110, render: (v: string) => ATTACH_KIND_LABEL[v] || v },
    { title: '大小', dataIndex: 'sizeBytes', width: 100, render: (v: number | null) => (v !== null && v !== undefined ? `${(v / 1024).toFixed(1)} KB` : '—') },
    { title: '上传时间', dataIndex: 'createdAt', width: 160, render: (v: string) => formatDateTime(v) },
    {
      title: '来源', dataIndex: 'sourceRefId', width: 80,
      render: (v: string | null) => v ? <Button size="small" type="link" onClick={() => setSourceRefId(v)}>来源</Button> : '—'
    },
    {
      title: '操作', key: 'act', width: 150,
      render: (_: unknown, r: any) => <Button size="small" onClick={() => void extractAttachmentText(r)}>提取/查看文本</Button>
    }
  ];

  const covItems: any[] = cov?.items || [];

  return (
    <div data-testid="exam-detail-page">
      <PageHeader
        title={exam ? `考试详情 · ${exam.name}` : '考试详情'}
        subtitle="元信息、指标口径、群体定义与数据覆盖实时核查；缺考、未选考与未扫描独立计数，不在名单不等于 0 分。"
        extra={
          <>
            <Button icon={<BarChartOutlined />} onClick={() => navigate(`/compare?examId=${encodeURIComponent(examId)}`)}>查看进退步矩阵</Button>
            <Button type="primary" icon={<UploadOutlined />} data-testid="exam-detail-go-import" onClick={() => navigate(`/data?examId=${encodeURIComponent(examId)}`)}>导入/补录到此考试</Button>
          </>
        }
      />

      {examQ.error ? (
        <Alert
          type="error" showIcon message="考试详情读取失败" description={friendlyError(examQ.error)}
          action={<Space><Button size="small" onClick={() => void examQ.refetch()}>重试</Button><Button size="small" onClick={() => navigate('/exams')}>返回考试列表</Button></Space>}
          style={{ marginBottom: 12 }}
        />
      ) : null}

      <QueryState loading={examQ.isLoading} error={null} empty={!examQ.isLoading && !examQ.error && !exam} emptyText="考试不存在或已被移除。">
        {exam ? (
          <Card
            size="small"
            title="考试元信息"
            style={{ marginBottom: 12 }}
            extra={
              <Space wrap>
                <Button size="small" onClick={openEdit}>编辑日期/名称</Button>
                <Button size="small" onClick={openConfig} data-testid="exam-config-btn">满分与口径配置</Button>
                <Button size="small" danger disabled={exam.status === 'ARCHIVED'} onClick={() => setArchiveOpen(true)}>归档</Button>
              </Space>
            }
          >
            <Descriptions size="small" column={{ xs: 1, sm: 2, md: 4 }}>
              <Descriptions.Item label="名称">{exam.name}</Descriptions.Item>
              <Descriptions.Item label="考试日期">{exam.examDate}</Descriptions.Item>
              <Descriptions.Item label="学期">{exam.academicTerm || '—'}</Descriptions.Item>
              <Descriptions.Item label="类型">{exam.examType}</Descriptions.Item>
              <Descriptions.Item label="状态"><StatusTag value={exam.status} /></Descriptions.Item>
              <Descriptions.Item label="组织范围">{exam.organizer || '—'}</Descriptions.Item>
              <Descriptions.Item label="参考人数 / 有效成绩数">{exam.participantCount ?? 0} / {exam.validScoreCount ?? 0}</Descriptions.Item>
              <Descriptions.Item label="数据版本"><RevisionNote revision={cov?.dataRevision} /></Descriptions.Item>
            </Descriptions>
            {batchTotal > 0 ? (
              <Alert
                style={{ marginTop: 10 }} type="info" showIcon
                message={`关联导入批次 ${batchTotal} 个（当前显示 ${batches.length} 个）`}
                action={<Button size="small" type="link" onClick={() => navigate(`/data?examId=${encodeURIComponent(examId)}`)}>去数据中心查看批次</Button>}
              />
            ) : null}
          </Card>
        ) : null}
      </QueryState>

      {/* 数据覆盖表 */}
      <Card size="small" title="数据覆盖表（FR-EXAM-04 实时计算，空考试全部 MISSING）" style={{ marginBottom: 12 }}>
        {covQ.error ? (
          <Alert type="error" showIcon message="覆盖数据读取失败" description={friendlyError(covQ.error)} action={<Button size="small" onClick={() => void covQ.refetch()}>重试</Button>} style={{ marginBottom: 10 }} />
        ) : null}
        <QueryState loading={covQ.isLoading} error={null} empty={!covQ.isLoading && !covQ.error && !cov} emptyText="暂无覆盖摘要">
          {cov ? (
            <>
              <Row gutter={[10, 10]} style={{ marginBottom: 10 }}>
                <Col flex="1 1 170px">
                  <MetricCard title="期望参评人数 expectedParticipants" value={cov.expectedParticipants === null || cov.expectedParticipants === undefined ? '未知参评人数' : `${cov.expectedParticipants} 人`} hint="来自关联名册有效归属估算；未知时不虚构分母" />
                </Col>
                <Col flex="1 1 170px">
                  <MetricCard title="参与记录 participantRecords" value={`${cov.participantRecords ?? 0} 条`} hint={`匹配学生 ${cov.matchedStudents ?? 0} 人，有效成绩覆盖人数 ${cov.effectiveParticipants ?? 0} 人`} />
                </Col>
                <Col flex="1 1 170px">
                  <MetricCard title="已知缺考 knownAbsent" value={`${cov.knownAbsent ?? 0} 人`} hint="明确标记 ABSENT 的人数，不按 0 分计入均分" />
                </Col>
                <Col flex="1 1 190px">
                  <MetricCard
                    title="不在名单人数 unknownNotInTable"
                    value={cov.unknownNotInTable === null || cov.unknownNotInTable === undefined ? '未知' : `${cov.unknownNotInTable} 人`}
                    hint="不在名单 ≠ 0 分，也≠已确认缺考；需教师核对名单"
                    status={cov.unknownNotInTable ? 'WARN' : undefined}
                  />
                </Col>
              </Row>
              <Space wrap style={{ marginBottom: 10 }} size={8}>
                <Tag color="green">完整 {cov.summary?.complete ?? 0}</Tag>
                <Tag color="orange">部分 {cov.summary?.partial ?? 0}</Tag>
                <Tag color="red">缺失 {cov.summary?.missing ?? 0}</Tag>
                <Tag>待核对 {cov.summary?.unverified ?? 0}</Tag>
                <span style={{ fontSize: 12, color: '#64748b' }}>汇总为科目×数据类型检查项计数；非百分比分母。</span>
              </Space>
            </>
          ) : null}
        </QueryState>
        <Table
          rowKey="key"
          columns={coverageColumns}
          dataSource={covItems}
          size="small"
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{ emptyText: '当前考试无科目/排名/逐题覆盖检查项（可能尚未配置科目或导入任何数据，状态按缺失处理，绝不显示 100%）' }}
        />
      </Card>

      <Card size="small" title={`科目定义（subjects：${subjects.length}）`} style={{ marginBottom: 12 }}>
        <Table rowKey="id" columns={subjectColumns} dataSource={subjects} size="small" scroll={{ x: 'max-content' }} pagination={false} />
      </Card>

      <Card size="small" title={`指标与计分口径（metrics：${metrics.length}；原始分/赋分/来源总分独立）`} style={{ marginBottom: 12 }}>
        <Table rowKey="id" columns={metricColumns} dataSource={metrics} size="small" scroll={{ x: 'max-content' }} pagination={{ pageSize: 20, hideOnSinglePage: true }} />
      </Card>

      <Card size="small" title={`排名群体（cohorts：${cohorts.length}，不同 scope/populationKey 不混比）`} style={{ marginBottom: 12 }}>
        <Table rowKey="id" columns={cohortColumns} dataSource={cohorts} size="small" scroll={{ x: 'max-content' }} pagination={{ pageSize: 20, hideOnSinglePage: true }} />
      </Card>

      {/* 附件材料区 */}
      <Card
        size="small"
        title="附件材料（试卷 / 答案 / 统计材料）"
        style={{ marginBottom: 12 }}
        extra={<Button size="small" type="primary" onClick={() => { setAttachFile(null); setAttachKind('PAPER'); setAttachOpen(true); }}>上传附件</Button>}
      >
        {attQ.error ? (
          <Alert type="warning" showIcon message="附件列表读取失败" description={friendlyError(attQ.error)} action={<Button size="small" onClick={() => void attQ.refetch()}>重试</Button>} style={{ marginBottom: 8 }} />
        ) : null}
        <Table
          rowKey="id"
          columns={attachColumns}
          dataSource={attachments}
          size="small"
          scroll={{ x: 'max-content' }}
          pagination={false}
          locale={{ emptyText: '暂未关联试卷或答案附件。支持 .pdf/.docx/.txt/.md（系统内安全副本存储）。' }}
        />
      </Card>

      {/* 编辑元信息 */}
      <Modal
        title="编辑考试名称 / 日期"
        open={editOpen}
        onCancel={() => setEditOpen(false)}
        onOk={() => void submitEdit()}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div><div style={{ marginBottom: 4 }}>名称</div><Input aria-label="详情编辑考试名称" value={editName} onChange={(e) => setEditName(e.target.value)} /></div>
          <div><div style={{ marginBottom: 4 }}>考试日期</div><Input type="date" aria-label="详情编辑考试日期" value={editDate} onChange={(e) => setEditDate(e.target.value)} /></div>
          <div><div style={{ marginBottom: 4 }}>修改原因（至少 2 字）</div><Input aria-label="详情考试修改原因" value={editReason} onChange={(e) => setEditReason(e.target.value)} /></div>
        </Space>
      </Modal>

      {/* 归档 */}
      <Modal
        title="归档考试确认"
        open={archiveOpen}
        onCancel={() => setArchiveOpen(false)}
        onOk={() => void submitArchive()}
        okText="确认归档"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="归档保留所有成绩与来源引用，仅改变默认列表可见性。请填写归档原因。" />
          <Input.TextArea rows={3} aria-label="详情考试归档原因" value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} placeholder="归档原因（至少 2 个字）" />
        </Space>
      </Modal>

      {/* 满分与口径配置（preview -> commit） */}
      <Modal
        title="满分与计分口径配置（先预览影响，再确认写入）"
        open={cfgOpen}
        onCancel={() => setCfgOpen(false)}
        footer={
          <Space wrap>
            <Button onClick={() => setCfgOpen(false)}>取消</Button>
            <Button loading={cfgLoading} onClick={() => void runConfigPreview()} data-testid="exam-config-preview-btn">1. 预览影响</Button>
            <Button
              type="primary"
              loading={cfgLoading}
              disabled={!cfgPreview || cfgPreview.canApply === false}
              onClick={() => void commitConfig()}
              data-testid="exam-config-commit-btn"
            >
              2. 确认写入
            </Button>
          </Space>
        }
        width={820}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="修改满分或口径不会改写学生已有分数数值，但会影响得分率与跨考可比性解释。必须先预览影响人数与风险提示。" />

          <div>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>科目满分（单位：分，存储为整数 points_u = 分 × 10000）</div>
            <Row gutter={[10, 8]}>
              {subjects.map((s) => (
                <Col span={8} key={s.id || s.subjectCode}>
                  <Space size={4}>
                    <span style={{ fontSize: 12, width: 72 }}>{subjectNameOf(s)}</span>
                    <Input
                      type="number"
                      aria-label={`配置${subjectNameOf(s)}满分`}
                      value={cfgSubjectScores[s.subjectCode] ?? ''}
                      onChange={(e) => { setCfgSubjectScores((p) => ({ ...p, [s.subjectCode]: e.target.value })); setCfgPreview(null); }}
                    />
                  </Space>
                </Col>
              ))}
            </Row>
          </div>

          <div>
            <div style={{ fontWeight: 600, marginBottom: 6 }}>指标计分口径（scoreBasis）</div>
            <Table
              rowKey="id"
              size="small"
              pagination={false}
              scroll={{ x: 'max-content' }}
              dataSource={metrics}
              columns={[
                { title: '指标', dataIndex: 'displayName', width: 170 },
                { title: 'metricCode', dataIndex: 'metricCode', width: 190 },
                {
                  title: 'scoreBasis', dataIndex: 'scoreBasis', width: 230,
                  render: (v: string, r: any) => (
                    <Select
                      aria-label={`指标口径${r.metricCode}`} showSearch optionFilterProp="label" style={{ width: 220 }}
                      value={cfgMetricBasis[r.id] || v || 'OTHER'}
                      options={SCORE_BASIS_OPTIONS}
                      onChange={(val) => { setCfgMetricBasis((p) => ({ ...p, [r.id]: val })); setCfgPreview(null); }}
                    />
                  )
                },
                { title: '满分（分）', dataIndex: 'maxU', render: (v: number | null) => (v !== null && v !== undefined ? formatNum(v / 10000) : '未知') }
              ]}
            />
          </div>

          <Card size="small" type="inner" title="可选：新增排名群体 cohort（留空 populationKey 则不新增）">
            <Space wrap>
              <Select
                aria-label="新cohort范围类型" showSearch optionFilterProp="label" style={{ width: 130 }} value={cfgNewCohort.scopeType}
                onChange={(v) => { setCfgNewCohort((p) => ({ ...p, scopeType: v })); setCfgPreview(null); }}
                options={[
                  { value: 'CLASS', label: 'CLASS 班级' }, { value: 'SCHOOL', label: 'SCHOOL 学校' },
                  { value: 'DISTRICT', label: 'DISTRICT 区县' }, { value: 'CITY', label: 'CITY 市' }, { value: 'PROVINCE', label: 'PROVINCE 省' }
                ]}
              />
              <Input aria-label="新cohort范围标签" style={{ width: 170 }} placeholder="scopeLabel 显示标签" value={cfgNewCohort.scopeLabel} onChange={(e) => { setCfgNewCohort((p) => ({ ...p, scopeLabel: e.target.value })); setCfgPreview(null); }} />
              <Input aria-label="新cohort群体键" style={{ width: 230 }} placeholder="populationKey 如 SCHOOL:历史:自定义" value={cfgNewCohort.populationKey} onChange={(e) => { setCfgNewCohort((p) => ({ ...p, populationKey: e.target.value })); setCfgPreview(null); }} />
            </Space>
          </Card>

          {cfgPreview ? (
            <Card size="small" type="inner" title="预览结果（previewOnly: true）" style={{ borderColor: cfgPreview.canApply ? '#86efac' : '#fca5a5' }}>
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space wrap>
                  <Tag color={cfgPreview.canApply ? 'green' : 'red'}>{cfgPreview.canApply ? 'canApply：可写入' : 'canApply：存在阻止风险，不可写入'}</Tag>
                  <Tag>影响成绩事实数 affectedScoreCount：{cfgPreview.affectedScoreCount ?? 0}</Tag>
                  <Tag>影响排名事实数 affectedRankCount：{cfgPreview.affectedRankCount ?? 0}</Tag>
                </Space>
                {cfgPreview.risks?.length ? (
                  <Alert type="error" showIcon message="阻止风险 risks" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{cfgPreview.risks.map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>} />
                ) : null}
                {cfgPreview.warnings?.length ? (
                  <Alert type="warning" showIcon message="口径与满分提示 warnings" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{cfgPreview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
                ) : null}
                <div>
                  <div style={{ marginBottom: 4 }}>写入原因（reason，写入审计）</div>
                  <Input aria-label="口径配置写入原因" value={cfgReason} onChange={(e) => setCfgReason(e.target.value)} />
                </div>
              </Space>
            </Card>
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>尚未预览。修改任意满分或口径后请点击“1. 预览影响”。</Typography.Text>
          )}
        </Space>
      </Modal>

      {/* 上传附件 */}
      <Modal
        title="上传 / 关联考试附件"
        open={attachOpen}
        onCancel={() => setAttachOpen(false)}
        onOk={() => void addAttachment()}
        okText="确认关联"
        okButtonProps={{ disabled: !attachFile }}
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>附件类型 kind</div>
            <Select
              aria-label="附件类型" showSearch optionFilterProp="label" style={{ width: '100%' }} value={attachKind}
              onChange={(v) => setAttachKind(v)}
              options={[
                { value: 'PAPER', label: 'PAPER — 试卷' },
                { value: 'ANSWER', label: 'ANSWER — 参考答案' },
                { value: 'STATISTICS', label: 'STATISTICS — 统计材料' },
                { value: 'OTHER', label: 'OTHER — 其他材料' }
              ]}
            />
          </div>
          <Space wrap>
            <Button loading={attachPicking} onClick={() => void pickAttachment()} data-testid="select-attachment-file-btn">1. 选择本地文件（颁发 fileToken）</Button>
            <span>{attachFile ? `已选：${attachFile.displayName}` : '未选择文件'}</span>
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>支持 .pdf / .docx / .txt / .md（最大 50MB），不含宏文档。</Typography.Text>
        </Space>
      </Modal>

      {/* 提取文本 */}
      <Modal
        title={`附件文本：${textModal?.fileName || textModal?.loadingTitle || ''}`}
        open={Boolean(textModal)}
        onCancel={() => setTextModal(null)}
        footer={<Button onClick={() => setTextModal(null)}>关闭</Button>}
        width={820}
        destroyOnHidden
      >
        {textLoading ? (
          <div style={{ padding: 24, textAlign: 'center' }}>正在受限提取附件文本…</div>
        ) : textModal ? (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {textModal.warning || !String(textModal.text || '').trim() ? (
              <Alert
                type="warning" showIcon
                message="提取文本提示 / 扫描件需人工录入（OCR 不承诺）"
                description={textModal.warning || '未提取到文本内容：若为扫描图片版试卷，系统不承诺 OCR 识别结果，请教师人工查看原件录入关键题目或数据。'}
              />
            ) : null}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              字符数 {textModal.charCount ?? String(textModal.text || '').length}
              {textModal.pages !== undefined ? ` · 页数 ${textModal.pages}` : ''}
              {textModal.truncated ? ' · 已按上限截断显示（前 12000 字符）' : ''}
            </Typography.Text>
            <Input.TextArea rows={18} readOnly aria-label="附件提取文本" value={textModal.text || '（无可用文本）'} style={{ fontFamily: 'monospace', fontSize: 12 }} />
          </Space>
        ) : null}
      </Modal>

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </div>
  );
}
