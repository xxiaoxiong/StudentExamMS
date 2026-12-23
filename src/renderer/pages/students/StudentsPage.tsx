import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Descriptions, Input, Modal, Radio, Select, Space, Table, Tag, Tooltip, Typography, message } from 'antd';
import { PlusOutlined, ReloadOutlined, TeamOutlined } from '@ant-design/icons';
import { callApi, newWriteGuard } from '../../api';
import { PageHeader, QueryState, RevisionNote, StatusTag } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { friendlyError } from '../../utils/format';

function todayLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

const IDENT_KIND_LABEL: Record<string, string> = {
  STUDENT_NO: '学号', CANDIDATE_NO: '考号', ADMISSION_NO: '准考证号', OTHER: '编号'
};

export function StudentsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [classId, setClassId] = useState(() => searchParams.get('classId') || '');
  const [status, setStatus] = useState<'ACTIVE' | 'ARCHIVED' | 'ALL'>(() => {
    const s = searchParams.get('status');
    return s === 'ARCHIVED' || s === 'ALL' ? s : 'ACTIVE';
  });
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mergeMode, setMergeMode] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createGender, setCreateGender] = useState('');
  const [createClassId, setCreateClassId] = useState('');
  const [createFromDate, setCreateFromDate] = useState(todayLocal());
  const [createIdentKind, setCreateIdentKind] = useState<'STUDENT_NO' | 'CANDIDATE_NO'>('STUDENT_NO');
  const [createIdentValue, setCreateIdentValue] = useState('');

  const [editTarget, setEditTarget] = useState<any | null>(null);
  const [editName, setEditName] = useState('');
  const [editGender, setEditGender] = useState('');
  const [editReason, setEditReason] = useState('教师编辑学生档案');

  const [archiveTarget, setArchiveTarget] = useState<any | null>(null);
  const [archiveReason, setArchiveReason] = useState('');

  const [mergePreview, setMergePreview] = useState<any | null>(null);
  const [mergePrimaryId, setMergePrimaryId] = useState('');
  const [mergePolicy, setMergePolicy] = useState<'ABORT' | 'KEEP_TARGET' | 'KEEP_SECONDARY'>('ABORT');
  const [mergeReason, setMergeReason] = useState('合并同一人的重复学生档案');
  const [lastMergeRecordId, setLastMergeRecordId] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useRegisterPageContext({
    pageId: 'student-list',
    classId: classId || undefined,
    filters: { search, status }
  });

  const syncUrl = (next: { search?: string; classId?: string; status?: string }) => {
    const sp = new URLSearchParams(searchParams);
    const s = next.search !== undefined ? next.search : search;
    const c = next.classId !== undefined ? next.classId : classId;
    const st = next.status !== undefined ? next.status : status;
    if (s) sp.set('search', s); else sp.delete('search');
    if (c) sp.set('classId', c); else sp.delete('classId');
    if (st && st !== 'ACTIVE') sp.set('status', st); else sp.delete('status');
    setSearchParams(sp, { replace: true });
  };

  const classesQ = useQuery({
    queryKey: ['classes', 'students-filter'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 }))
  });
  const classes = useMemo(() => {
    const d: any = classesQ.data;
    return Array.isArray(d) ? d : d?.items || [];
  }, [classesQ.data]);
  const classMap = useMemo(() => new Map<string, any>(classes.map((c: any) => [c.id, c])), [classes]);

  const listQ = useQuery({
    queryKey: ['students', 'list', search, classId, status, page],
    queryFn: () => callApi<any>(() => window.studyAPI.students.list({
      filter: {
        search: search.trim() ? search.trim() : undefined,
        classId: classId || undefined,
        status: status as any
      },
      page,
      pageSize
    }))
  });

  const rows: any[] = listQ.data?.items || [];
  const total = Number(listQ.data?.total ?? 0);

  const afterMutation = async (res: any) => {
    if (res?.dataRevision !== undefined) useContextStore.getState().setDataRevision(Number(res.dataRevision));
    await queryClient.invalidateQueries();
  };

  const handleMutationError = async (err: unknown) => {
    if (isStaleRevision(err)) {
      message.warning('数据已被其他操作更新，已刷新，请重试');
      await queryClient.invalidateQueries();
      await listQ.refetch();
    } else {
      message.error(friendlyError(err));
    }
  };

  const openCreateModal = () => {
    setCreateName('');
    setCreateGender('');
    setCreateClassId(classId || '');
    setCreateFromDate(todayLocal());
    setCreateIdentKind('STUDENT_NO');
    setCreateIdentValue('');
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (!createName.trim()) {
      message.warning('请填写学生姓名');
      return;
    }
    if (createFromDate && !/^\d{4}-\d{2}-\d{2}$/.test(createFromDate)) {
      message.warning('归属开始日期格式须为 YYYY-MM-DD');
      return;
    }
    setSubmitting(true);
    try {
      const identifiers = createIdentValue.trim()
        ? [{ kind: createIdentKind, value: createIdentValue.trim(), verified: false }]
        : [];
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.students.create({
        data: {
          displayName: createName.trim(),
          gender: createGender || null,
          classId: createClassId || null,
          fromDate: createFromDate || null,
          identifiers
        },
        guard
      }));
      await afterMutation(res);
      if (Array.isArray(res?.warnings) && res.warnings.length) {
        for (const w of res.warnings) message.warning(w);
      } else {
        message.success('已手动建立学生档案（未验证编号不会静默合并）');
      }
      setCreateOpen(false);
    } catch (err) {
      await handleMutationError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const openEdit = (r: any) => {
    setEditTarget(r);
    setEditName(r.displayName || '');
    setEditGender(r.gender || '');
    setEditReason('教师编辑学生档案');
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    if (!editName.trim()) {
      message.warning('姓名不能为空');
      return;
    }
    if (editReason.trim().length < 2) {
      message.warning('请填写至少 2 个字的修改原因');
      return;
    }
    setSubmitting(true);
    try {
      const guard = await newWriteGuard(editReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.update({
        id: editTarget.id,
        patch: { displayName: editName.trim(), gender: editGender || null },
        guard
      }));
      await afterMutation(res);
      message.success('学生档案已更新');
      setEditTarget(null);
    } catch (err) {
      await handleMutationError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const submitArchive = async () => {
    if (!archiveTarget) return;
    if (archiveReason.trim().length < 2) {
      message.warning('归档必须填写至少 2 个字的原因');
      return;
    }
    setSubmitting(true);
    try {
      const guard = await newWriteGuard(archiveReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.archive({
        id: archiveTarget.id,
        guard
      }));
      await afterMutation(res);
      message.success('学生档案已归档，历史考试与成绩保留');
      setArchiveTarget(null);
      setArchiveReason('');
    } catch (err) {
      await handleMutationError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const runPreviewMerge = async () => {
    if (selectedIds.length < 2 || selectedIds.length > 5) {
      setMergeMode(true);
      message.info('请先勾选 2~5 名需要合并的学生档案（同名不自动视为同一人）');
      return;
    }
    setSubmitting(true);
    try {
      const preview = await callApi<any>(() => window.studyAPI.students.previewMerge({ ids: selectedIds }));
      setMergePreview(preview);
      setMergePrimaryId(preview.suggestedPrimaryId || selectedIds[0]);
      setMergePolicy('ABORT');
      setMergeReason('确认合并同一人的重复学生档案');
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setSubmitting(false);
    }
  };

  const submitMerge = async () => {
    if (!mergePreview) return;
    if (!mergePrimaryId || !selectedIds.includes(mergePrimaryId)) {
      message.warning('请选择本次合并保留的主档学生');
      return;
    }
    if (!mergePreview.canAutoMerge && mergePolicy === 'ABORT') {
      message.warning('存在同考试冲突，默认阻止自动合并；请显式选择 KEEP_TARGET 或 KEEP_SECONDARY');
      return;
    }
    if (mergeReason.trim().length < 2) {
      message.warning('请填写至少 2 个字的合并原因');
      return;
    }
    setSubmitting(true);
    try {
      const guard = await newWriteGuard(mergeReason.trim());
      const res = await callApi<any>(() => window.studyAPI.students.commitMerge({
        mergeToken: mergePreview.mergeToken,
        primaryStudentId: mergePrimaryId,
        conflictPolicy: mergePolicy,
        guard
      }));
      await afterMutation(res);
      const rid = res?.mergeRecordId || '';
      setLastMergeRecordId(rid);
      setMergePreview(null);
      setSelectedIds([]);
      setMergeMode(false);
      message.success(`合并完成${rid ? `（mergeRecordId：${rid}）` : ''}，如需纠错可在学生详情中拆解合并`);
    } catch (err) {
      await handleMutationError(err);
    } finally {
      setSubmitting(false);
    }
  };

  const nameById = (id: string) => rows.find((r) => r.id === id)?.displayName || id;

  const columns: any[] = [
    {
      title: '姓名', dataIndex: 'displayName', width: 120, fixed: 'left',
      render: (v: string, r: any) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/students/${r.id}`)}>{v}</Button>
    },
    { title: '当前班级', dataIndex: 'currentClassName', width: 130, render: (v: string | null) => v || '—' },
    {
      title: '学号 / 考号摘要', dataIndex: 'identifiers', width: 250,
      render: (ids: any[]) => (
        <Space size={4} wrap>
          {(ids || []).slice(0, 3).map((id) => (
            <Tooltip key={id.id} title={`${IDENT_KIND_LABEL[id.kind] || id.kind}（编号可能重号，不以编号文本自动合并学生）· ${id.verified ? '已验证 verified' : '未验证'}`}>
              <Tag color={id.verified ? 'green' : 'default'} style={{ marginInlineEnd: 0 }}>
                {IDENT_KIND_LABEL[id.kind] || id.kind}:{id.valueText}{id.verified ? ' ✓已验证' : ' 未验证'}
              </Tag>
            </Tooltip>
          ))}
          {!ids?.length ? <span style={{ color: '#94a3b8' }}>未登记编号</span> : null}
        </Space>
      )
    },
    {
      title: '选科组合', key: 'selectionGroup', width: 130,
      render: (_: unknown, r: any) => {
        const m = (r.memberships || []).find((x: any) => !x.toDate) || (r.memberships || [])[0];
        return m?.selectionGroup || r.selectionGroup || classMap.get(r.currentClassId)?.selectionGroup || '—';
      }
    },
    { title: '状态', dataIndex: 'status', width: 90, render: (v: string) => <StatusTag value={v} /> },
    { title: '考试次数', dataIndex: 'examCount', width: 90, render: (v: number) => v ?? 0 },
    { title: '跟进中数', dataIndex: 'followupCount', width: 90, render: (v: number) => v ?? 0 },
    {
      title: '操作', key: 'actions', width: 190, fixed: 'right',
      render: (_: unknown, r: any) => (
        <Space size={4}>
          <Button size="small" type="link" onClick={() => navigate(`/students/${r.id}`)}>详情</Button>
          <Button size="small" type="link" onClick={() => openEdit(r)}>编辑</Button>
          <Button size="small" type="link" danger disabled={r.status !== 'ACTIVE'} onClick={() => { setArchiveTarget(r); setArchiveReason(''); }}>归档</Button>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="students-page">
      <PageHeader
        title="学生档案"
        subtitle="同名学生保留独立档案，不因姓名相同自动合并；未验证编号仅作线索，归档保留全部历史成绩。"
        extra={
          <>
            <Button data-testid="student-merge-btn" icon={<TeamOutlined />} loading={submitting && selectedIds.length >= 2} onClick={() => void runPreviewMerge()}>
              合并档案{selectedIds.length ? `（已选 ${selectedIds.length}）` : ''}
            </Button>
            <Button type="primary" icon={<PlusOutlined />} data-testid="student-create-btn" onClick={openCreateModal}>手动建档</Button>
          </>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={12}>
          <Input
            aria-label="学生搜索"
            data-testid="student-search-input"
            placeholder="搜索姓名或编号"
            allowClear
            style={{ width: 220 }}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); syncUrl({ search: e.target.value }); }}
          />
          <Select
            aria-label="学生列表班级筛选"
            showSearch
            optionFilterProp="label"
            allowClear
            placeholder="全部班级"
            style={{ width: 200 }}
            value={classId || undefined}
            options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
            onChange={(v) => { setClassId(v || ''); setPage(1); syncUrl({ classId: v || '' }); }}
          />
          <Select
            aria-label="学生状态筛选"
            showSearch
            optionFilterProp="label"
            style={{ width: 140 }}
            value={status}
            options={[
              { value: 'ACTIVE', label: '正常（ACTIVE）' },
              { value: 'ARCHIVED', label: '已归档（ARCHIVED）' },
              { value: 'ALL', label: '全部（含归档）' }
            ]}
            onChange={(v) => { setStatus(v); setPage(1); syncUrl({ status: v }); }}
          />
          <Button icon={<ReloadOutlined />} onClick={() => {
            setSearch(''); setClassId(''); setStatus('ACTIVE'); setPage(1);
            setSearchParams({}, { replace: true });
          }}>重置</Button>
          <RevisionNote revision={listQ.data?.dataRevision} />
        </Space>
      </Card>

      {lastMergeRecordId ? (
        <Alert
          type="success" showIcon closable style={{ marginBottom: 12 }}
          onClose={() => setLastMergeRecordId('')}
          message="档案合并已完成"
          description={
            <Space wrap>
              <Typography.Text copyable={{ text: lastMergeRecordId }}>mergeRecordId：{lastMergeRecordId}</Typography.Text>
              <span>如需拆解误合并，可进入任一原学生详情页“档案修复”输入该 ID。</span>
            </Space>
          }
        />
      ) : null}

      {mergeMode || selectedIds.length > 0 ? (
        <Alert
          type="info" showIcon style={{ marginBottom: 12 }}
          message={`已选择 ${selectedIds.length} 名学生（支持 2~5 名合并；同名不会自动判为同一人）`}
          action={
            <Space>
              <Button size="small" type="primary" data-testid="student-merge-preview-btn" disabled={selectedIds.length < 2 || selectedIds.length > 5} loading={submitting} onClick={() => void runPreviewMerge()}>
                预览合并
              </Button>
              <Button size="small" onClick={() => { setSelectedIds([]); setMergeMode(false); }}>取消选择</Button>
            </Space>
          }
        />
      ) : null}

      {listQ.error ? (
        <Alert
          type="error" showIcon message="学生列表读取失败" description={friendlyError(listQ.error)}
          action={<Button size="small" onClick={() => void listQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }}
        />
      ) : null}

      <QueryState
        loading={listQ.isLoading}
        error={null}
        empty={!listQ.isLoading && !listQ.error && rows.length === 0}
        emptyText={search || classId || status !== 'ACTIVE' ? '没有符合当前筛选条件的学生。可点击“重置”清除筛选，或点击“手动建档”新建档案。' : '当前库暂无学生档案。请先前往数据中心导入花名册，或点击右上“手动建档”创建首名学生。'}
        onRetry={() => void listQ.refetch()}
      >
        <Card size="small" styles={{ body: { padding: 0 } }}>
          <Table
            rowKey="id"
            columns={columns}
            dataSource={rows}
            size="small"
            scroll={{ x: 'max-content' }}
            rowSelection={{
              selectedRowKeys: selectedIds,
              onChange: (keys) => setSelectedIds(keys.map(String))
            }}
            pagination={{
              current: page,
              pageSize,
              total,
              showSizeChanger: false,
              showTotal: (t) => `共 ${t} 人`,
              onChange: (p) => setPage(p)
            }}
          />
        </Card>
      </QueryState>

      {/* 手动建档 */}
      <Modal
        title="手动建立学生档案"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void submitCreate()}
        okText="提交建档"
        cancelText="取消"
        confirmLoading={submitting}
        okButtonProps={{ 'data-testid': 'student-create-submit' } as any}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>姓名（必填，同名不自动合并）</div>
            <Input data-testid="student-create-name" aria-label="新建学生姓名" value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder="输入学生姓名" maxLength={50} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>性别（可选）</div>
            <Select
              aria-label="新建学生性别" showSearch optionFilterProp="label" allowClear placeholder="未填写" style={{ width: '100%' }}
              value={createGender || undefined} onChange={(v) => setCreateGender(v || '')}
              options={[{ value: '男', label: '男' }, { value: '女', label: '女' }]}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>当前班级（可选）</div>
            <Select
              aria-label="新建学生班级" showSearch optionFilterProp="label" allowClear placeholder="暂不指定班级" style={{ width: '100%' }}
              value={createClassId || undefined} onChange={(v) => setCreateClassId(v || '')}
              options={classes.filter((c: any) => c.status !== 'ARCHIVED').map((c: any) => ({ value: c.id, label: c.name }))}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>归属开始日期</div>
            <Input type="date" data-testid="student-create-from-date" aria-label="归属开始日期" value={createFromDate} onChange={(e) => setCreateFromDate(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>学号或考号（可选；编号默认未验证，不静默合并）</div>
            <Space.Compact style={{ width: '100%' }}>
              <Select
                aria-label="编号类型" showSearch optionFilterProp="label" style={{ width: 130 }}
                value={createIdentKind} onChange={(v) => setCreateIdentKind(v)}
                options={[{ value: 'STUDENT_NO', label: '学号' }, { value: 'CANDIDATE_NO', label: '考号' }]}
              />
              <Input data-testid="student-create-identifier" aria-label="编号值" value={createIdentValue} onChange={(e) => setCreateIdentValue(e.target.value)} placeholder="输入编号（可留空）" />
            </Space.Compact>
          </div>
        </Space>
      </Modal>

      {/* 编辑档案 */}
      <Modal
        title={`编辑学生档案：${editTarget?.displayName || ''}`}
        open={Boolean(editTarget)}
        onCancel={() => setEditTarget(null)}
        onOk={() => void submitEdit()}
        okText="保存修改"
        cancelText="取消"
        confirmLoading={submitting}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>姓名</div>
            <Input aria-label="编辑学生姓名" value={editName} onChange={(e) => setEditName(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>性别</div>
            <Select
              aria-label="编辑学生性别" showSearch optionFilterProp="label" allowClear placeholder="未填写" style={{ width: '100%' }}
              value={editGender || undefined} onChange={(v) => setEditGender(v || '')}
              options={[{ value: '男', label: '男' }, { value: '女', label: '女' }]}
            />
          </div>
          <Alert type="info" showIcon message="调整当前班级请在详情页“调整/新增归属”中办理，以保留转班日期与历史班级快照。" />
          <div>
            <div style={{ marginBottom: 4 }}>修改原因（必填，写入审计）</div>
            <Input aria-label="编辑修改原因" value={editReason} onChange={(e) => setEditReason(e.target.value)} />
          </div>
        </Space>
      </Modal>

      {/* 归档确认 */}
      <Modal
        title={`归档学生档案：${archiveTarget?.displayName || ''}`}
        open={Boolean(archiveTarget)}
        onCancel={() => setArchiveTarget(null)}
        onOk={() => void submitArchive()}
        okText="确认归档"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={submitting}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="归档后不再出现在默认在读列表，但历史考试、成绩与归属记录全部保留，可随时按 ARCHIVED 筛选查看。" />
          <div>
            <div style={{ marginBottom: 4 }}>归档原因（至少 2 个字，必填）</div>
            <Input.TextArea rows={3} aria-label="归档原因" value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} placeholder="如：学生毕业离校，保留历史档案" />
          </div>
        </Space>
      </Modal>

      {/* 合并预览与确认 */}
      <Modal
        title="合并学生档案预览（影响确认）"
        open={Boolean(mergePreview)}
        onCancel={() => setMergePreview(null)}
        onOk={() => void submitMerge()}
        okText="确认执行合并"
        cancelText="取消"
        confirmLoading={submitting}
        okButtonProps={{ disabled: Boolean(mergePreview && !mergePreview.canAutoMerge && mergePolicy === 'ABORT') }}
        width={720}
        destroyOnHidden
      >
        {mergePreview ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Space wrap>
              <span>建议主档：{nameById(mergePreview.suggestedPrimaryId)}</span>
              <Tag color={mergePreview.canAutoMerge ? 'green' : 'orange'}>{mergePreview.canAutoMerge ? 'canAutoMerge：无同考试冲突' : 'canAutoMerge=false：存在同考试冲突'}</Tag>
            </Space>
            {Array.isArray(mergePreview.warnings) && mergePreview.warnings.length ? (
              <Alert type="warning" showIcon message="合并风险提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{mergePreview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
            ) : null}
            <Descriptions size="small" bordered column={3} title="影响计数（提交后移动/重指向的本地记录数）">
              <Descriptions.Item label="编号 identifiers">{mergePreview.affected?.identifiers ?? 0}</Descriptions.Item>
              <Descriptions.Item label="归属 memberships">{mergePreview.affected?.memberships ?? 0}</Descriptions.Item>
              <Descriptions.Item label="考试参与 participants">{mergePreview.affected?.participants ?? 0}</Descriptions.Item>
              <Descriptions.Item label="成绩 scores">{mergePreview.affected?.scores ?? 0}</Descriptions.Item>
              <Descriptions.Item label="逐题成绩 questionScores">{mergePreview.affected?.questionScores ?? 0}</Descriptions.Item>
              <Descriptions.Item label="跟进 / 备注">{mergePreview.affected?.followups ?? 0} / {mergePreview.affected?.notes ?? 0}</Descriptions.Item>
            </Descriptions>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>同考试冲突列表（examConflicts：{mergePreview.examConflicts?.length || 0}）</div>
              {mergePreview.examConflicts?.length ? (
                <ul style={{ margin: 0, paddingLeft: 20, maxHeight: 140, overflow: 'auto' }}>
                  {mergePreview.examConflicts.map((c: any) => (
                    <li key={c.examId}>{c.examName || c.examId}（冲突指标数 {c.metricCount}）<Tag color="red" style={{ marginLeft: 6 }}>同考试重复参与</Tag></li>
                  ))}
                </ul>
              ) : <Typography.Text type="secondary">无同考试参与冲突，可按默认策略合并。</Typography.Text>}
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>保留主档（primaryStudentId）</div>
              <Select
                aria-label="合并主档选择" showSearch optionFilterProp="label" style={{ width: '100%' }}
                value={mergePrimaryId || undefined} onChange={(v) => setMergePrimaryId(v)}
                options={selectedIds.map((id) => ({ value: id, label: `${nameById(id)}（${id.slice(0, 8)}…）` }))}
              />
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>冲突处理策略（conflictPolicy；默认 ABORT 阻止带冲突自动合并）</div>
              <Radio.Group value={mergePolicy} onChange={(e) => setMergePolicy(e.target.value)}>
                <Space direction="vertical">
                  <Radio value="ABORT">ABORT — 默认策略：若有同考试冲突则阻止合并</Radio>
                  <Radio value="KEEP_TARGET">KEEP_TARGET — 教师显式选择：同考试冲突时保留主档值</Radio>
                  <Radio value="KEEP_SECONDARY">KEEP_SECONDARY — 教师显式选择：同考试冲突时保留次档值</Radio>
                </Space>
              </Radio.Group>
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>合并原因（必填，写入审计；返回的 mergeRecordId 可用于拆解）</div>
              <Input aria-label="合并原因" value={mergeReason} onChange={(e) => setMergeReason(e.target.value)} />
            </div>
          </Space>
        ) : null}
      </Modal>
    </div>
  );
}
