import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Card, Checkbox, Col, Input, Modal, Row, Select, Space, Table, Typography, message } from 'antd';
import { PlusOutlined, UploadOutlined } from '@ant-design/icons';
import { callApi, newWriteGuard } from '../../api';
import { PageHeader, QueryState, StatusTag } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { formatNum, friendlyError } from '../../utils/format';
import { SUBJECT_DEFAULTS, SUBJECT_DISPLAY_NAMES } from '../../../shared/contracts/domain';

function todayLocal(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

const DEFAULT_SELECTED_CODES = ['chinese', 'math', 'english', 'politics', 'history', 'geography'];
const EXAM_TYPE_OPTIONS = ['期末', '期中', '月考', '联考', '模拟'].map((v) => ({ value: v, label: v }));

function defaultMaxScore(code: string): number {
  if (code === 'chinese' || code === 'math' || code === 'english' || code === 'japanese' || code === 'russian') return 150;
  const found = SUBJECT_DEFAULTS.find((s) => s.code === code);
  return found ? found.maxU / 10000 : 100;
}

export function ExamsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();

  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [status, setStatus] = useState<'ACTIVE' | 'ARCHIVED' | 'ALL'>(() => {
    const s = searchParams.get('status');
    return s === 'ARCHIVED' || s === 'ALL' ? s : 'ACTIVE';
  });
  const [examType, setExamType] = useState(() => searchParams.get('examType') || '');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState('');
  const [createDate, setCreateDate] = useState(todayLocal());
  const [createTerm, setCreateTerm] = useState('');
  const [createType, setCreateType] = useState('期末');
  const [createOrganizer, setCreateOrganizer] = useState('');
  const [selectedSubjects, setSelectedSubjects] = useState<string[]>(DEFAULT_SELECTED_CODES);
  const [subjectScores, setSubjectScores] = useState<Record<string, number>>(() =>
    Object.fromEntries(DEFAULT_SELECTED_CODES.map((c) => [c, defaultMaxScore(c)]))
  );
  const [basisOther, setBasisOther] = useState(false);
  const [includeTotalMetric, setIncludeTotalMetric] = useState(false);

  const [editTarget, setEditTarget] = useState<any | null>(null);
  const [editName, setEditName] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editReason, setEditReason] = useState('修正考试名称或日期');

  const [archiveTarget, setArchiveTarget] = useState<any | null>(null);
  const [archiveReason, setArchiveReason] = useState('');
  const [saving, setSaving] = useState(false);

  useRegisterPageContext({
    pageId: 'exam-list',
    filters: { search, status, examType }
  });

  useEffect(() => {
    if (searchParams.get('create') === '1') setCreateOpen(true);
  }, [searchParams]);

  const syncUrl = (nextSearch: string, nextStatus: string, nextType = examType) => {
    const sp = new URLSearchParams(searchParams);
    if (nextSearch) sp.set('search', nextSearch); else sp.delete('search');
    if (nextStatus && nextStatus !== 'ACTIVE') sp.set('status', nextStatus); else sp.delete('status');
    if (nextType) sp.set('examType', nextType); else sp.delete('examType');
    setSearchParams(sp, { replace: true });
  };

  const subjectsQ = useQuery({
    queryKey: ['classes', 'subjects-dict'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false }))
  });
  const subjectDictItems: any[] = Array.isArray(subjectsQ.data) ? subjectsQ.data : subjectsQ.data?.items || [];
  const subjectNameOf = useMemo(() => {
    const m: Record<string, string> = { ...SUBJECT_DISPLAY_NAMES };
    for (const s of subjectDictItems) if (s.code) m[s.code] = s.displayName || s.code;
    return m;
  }, [subjectDictItems]);

  const subjectSelectOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const s of subjectDictItems) if (s.code) seen.set(s.code, s.displayName || s.code);
    for (const code of [...DEFAULT_SELECTED_CODES, ...selectedSubjects]) if (!seen.has(code)) seen.set(code, subjectNameOf[code] || code);
    return [...seen.entries()].map(([code, label]) => ({ value: code, label: `${label}（${code}）` }));
  }, [subjectDictItems, selectedSubjects, subjectNameOf]);

  const listQ = useQuery({
    queryKey: ['exams', 'list', search, status, examType, page],
    queryFn: () => callApi<any>(() => window.studyAPI.exams.list({
      filter: {
        search: search.trim() ? search.trim() : undefined,
        status,
        examType: examType || undefined
      },
      page,
      pageSize,
      sort: 'exam_date_asc'
    }))
  });

  const rows: any[] = listQ.data?.items || [];
  const total = Number(listQ.data?.total ?? 0);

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

  const openCreate = () => {
    setCreateName('');
    setCreateDate(todayLocal());
    setCreateTerm('');
    setCreateType('期末');
    setCreateOrganizer('');
    setSelectedSubjects(DEFAULT_SELECTED_CODES);
    setSubjectScores(Object.fromEntries(DEFAULT_SELECTED_CODES.map((c) => [c, defaultMaxScore(c)])));
    setBasisOther(false);
    setIncludeTotalMetric(false);
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (!createName.trim()) { message.warning('请填写考试名称'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(createDate)) { message.warning('请选择有效的考试日期（YYYY-MM-DD）'); return; }
    for (const code of selectedSubjects) {
      const sc = Number(subjectScores[code]);
      if (!Number.isFinite(sc) || sc <= 0) {
        message.warning(`请填写科目 ${subjectNameOf[code] || code} 的有效满分（大于 0）`);
        return;
      }
    }
    setSaving(true);
    try {
      const subjects = selectedSubjects.map((code) => ({
        subjectCode: code,
        maxRawU: Math.round(Number(subjectScores[code]) * 10000)
      }));
      const metrics: any[] = selectedSubjects.map((code) => ({
        metricCode: `subject:${code}:raw`,
        kind: 'SUBJECT',
        scoreBasis: basisOther ? 'OTHER' : 'RAW',
        maxU: Math.round(Number(subjectScores[code]) * 10000),
        subjectCode: code,
        displayName: `${subjectNameOf[code] || code}成绩`
      }));
      if (includeTotalMetric) {
        metrics.push({
          metricCode: 'total:source:new_gaokao',
          kind: 'TOTAL',
          scoreBasis: 'SOURCE_COMPOSITE',
          maxU: 750 * 10000,
          displayName: '新高考总分（来源）'
        });
      }
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.exams.create({
        data: {
          name: createName.trim(),
          examDate: createDate,
          academicTerm: createTerm.trim() || null,
          examType: createType,
          organizer: createOrganizer.trim() || null,
          subjects,
          metrics,
          cohorts: []
        },
        guard
      }));
      await afterMutation(res);
      message.success('已创建考试与单科基础指标（排名群体 cohorts 留空，由导入按真实源标签建立）');
      setCreateOpen(false);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    if (!editName.trim()) { message.warning('考试名称不能为空'); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(editDate)) { message.warning('考试日期格式须为 YYYY-MM-DD'); return; }
    if (editReason.trim().length < 2) { message.warning('请填写至少 2 个字的修改原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(editReason.trim());
      const res = await callApi<any>(() => window.studyAPI.exams.update({
        examId: editTarget.id,
        patch: { name: editName.trim(), examDate: editDate },
        guard
      }));
      await afterMutation(res);
      message.success('考试信息已更新');
      setEditTarget(null);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitArchive = async () => {
    if (!archiveTarget) return;
    if (archiveReason.trim().length < 2) { message.warning('归档必须填写至少 2 个字的原因'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard(archiveReason.trim());
      const res = await callApi<any>(() => window.studyAPI.exams.archive({
        examId: archiveTarget.id,
        guard
      }));
      await afterMutation(res);
      message.success('考试已归档，成绩数据保留可追溯');
      setArchiveTarget(null);
      setArchiveReason('');
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const columns: any[] = [
    {
      title: '名称', dataIndex: 'name', width: 200, fixed: 'left',
      render: (v: string, r: any) => <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/exams/${r.id}`)}>{v}</Button>
    },
    { title: '考试日期', dataIndex: 'examDate', width: 120 },
    { title: '学期', dataIndex: 'academicTerm', width: 130, render: (v: string | null) => v || '—' },
    { title: '类型', dataIndex: 'examType', width: 90 },
    { title: '科目数', dataIndex: 'subjectCount', width: 80, render: (v: number, r: any) => v ?? r.subjects?.length ?? 0 },
    { title: '参考人数', dataIndex: 'participantCount', width: 95, render: (v: number) => v ?? 0 },
    { title: '有效成绩数', dataIndex: 'validScoreCount', width: 105, render: (v: number) => v ?? 0 },
    { title: '状态', dataIndex: 'status', width: 95, render: (v: string) => <StatusTag value={v} /> },
    {
      title: '操作', key: 'action', width: 220, fixed: 'right',
      render: (_: unknown, r: any) => (
        <Space size={4}>
          <Button size="small" type="link" className="open-exam-link" data-exam-name={r.name} onClick={() => navigate(`/exams/${r.id}`)}>详情</Button>
          <Button size="small" type="link" onClick={() => { setEditTarget(r); setEditName(r.name); setEditDate(r.examDate); setEditReason('修正考试名称或日期'); }}>编辑</Button>
          <Button size="small" type="link" danger disabled={r.status === 'ARCHIVED'} onClick={() => { setArchiveTarget(r); setArchiveReason(''); }}>归档</Button>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="exams-page">
      <PageHeader
        title="考试管理"
        subtitle="按考试日期升序排列；新建考试仅预建科目与单科原始分指标，排名群体由导入文件的真实标签建立，避免与校排群体重复。"
        extra={
          <>
            <Button icon={<UploadOutlined />} onClick={() => navigate('/data')}>去数据中心批量导入</Button>
            <Button type="primary" icon={<PlusOutlined />} data-testid="exam-create-btn" onClick={openCreate}>新建考试</Button>
          </>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap size={12}>
          <Input
            aria-label="考试名称搜索" placeholder="搜索考试名称或组织方" allowClear style={{ width: 230 }}
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(1); syncUrl(e.target.value, status); }}
          />
          <Select
            aria-label="考试状态筛选" showSearch optionFilterProp="label" style={{ width: 150 }} value={status}
            onChange={(v) => { setStatus(v); setPage(1); syncUrl(search, v); }}
            options={[
              { value: 'ACTIVE', label: '进行中/有效（ACTIVE）' },
              { value: 'ARCHIVED', label: '已归档（ARCHIVED）' },
              { value: 'ALL', label: '全部（ALL）' }
            ]}
          />
          <Select
            aria-label="考试类型筛选" showSearch optionFilterProp="label" allowClear placeholder="全部类型" style={{ width: 150 }} value={examType || undefined}
            onChange={(v) => { setExamType(v || ''); setPage(1); syncUrl(search, status, v || ''); }}
            options={EXAM_TYPE_OPTIONS}
          />
          <Button onClick={() => { setSearch(''); setStatus('ACTIVE'); setExamType(''); setPage(1); setSearchParams({}, { replace: true }); }}>重置</Button>
        </Space>
      </Card>

      {listQ.error ? (
        <Alert type="error" showIcon message="考试列表读取失败" description={friendlyError(listQ.error)} action={<Button size="small" onClick={() => void listQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }} />
      ) : null}

      <QueryState
        loading={listQ.isLoading}
        error={null}
        empty={!listQ.isLoading && !listQ.error && rows.length === 0}
        emptyText={
          <Space direction="vertical" size={8}>
            <span>{search || examType || status !== 'ACTIVE' ? '没有符合筛选条件的考试，可点击“重置”清除筛选。' : '尚未创建考试。可点击“新建考试”手工建立考试框架，或直接从 Excel/CSV 导入成绩单自动建考。'}</span>
            <Space><Button size="small" type="primary" onClick={openCreate}>新建考试</Button><Button size="small" onClick={() => navigate('/data')}>去数据中心导入</Button></Space>
          </Space>
        }
        onRetry={() => void listQ.refetch()}
      >
        <Card size="small" styles={{ body: { padding: 0 } }}>
          <Table
            rowKey="id"
            columns={columns}
            dataSource={rows}
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={{
              current: page, pageSize, total, showSizeChanger: false,
              showTotal: (t) => `共 ${t} 场考试`,
              onChange: (p) => setPage(p)
            }}
          />
        </Card>
      </QueryState>

      {/* 新建考试 */}
      <Modal
        title="新建考试（预建科目与单科指标）"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void submitCreate()}
        okText="创建考试"
        cancelText="取消"
        confirmLoading={saving}
        okButtonProps={{ 'data-testid': 'exam-create-submit' } as any}
        width={760}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert
            type="info" showIcon
            message="cohorts（排名群体）留空由导入按真实源标签自动建立，避免手工 SCHOOL:default 与导入校排标签重复；也可稍后在考试详情 configure 添加。"
          />
          <Row gutter={12}>
            <Col span={14}>
              <div style={{ marginBottom: 4 }}>考试名称（必填）</div>
              <Input data-testid="exam-create-name" aria-label="新建考试名称" value={createName} onChange={(e) => setCreateName(e.target.value)} placeholder="如 2026 秋季高二上学期期中考试" maxLength={160} />
            </Col>
            <Col span={10}>
              <div style={{ marginBottom: 4 }}>考试日期</div>
              <Input type="date" data-testid="exam-create-date" aria-label="新建考试日期" value={createDate} onChange={(e) => setCreateDate(e.target.value)} />
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={8}>
              <div style={{ marginBottom: 4 }}>学期 academicTerm</div>
              <Input aria-label="学期" value={createTerm} onChange={(e) => setCreateTerm(e.target.value)} placeholder="如 2026-2027-1" />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4 }}>考试类型</div>
              <Select aria-label="新建考试类型" showSearch optionFilterProp="label" style={{ width: '100%' }} value={createType} onChange={setCreateType} options={EXAM_TYPE_OPTIONS} />
            </Col>
            <Col span={8}>
              <div style={{ marginBottom: 4 }}>组织范围 organizer</div>
              <Input aria-label="组织范围" value={createOrganizer} onChange={(e) => setCreateOrganizer(e.target.value)} placeholder="如 本校 / 联考联盟" />
            </Col>
          </Row>
          <div>
            <div style={{ marginBottom: 4 }}>默认考试科目（多选，默认语数英政史地）</div>
            <Select
              mode="multiple" aria-label="默认考试科目多选" showSearch optionFilterProp="label" style={{ width: '100%' }}
              value={selectedSubjects}
              options={subjectSelectOptions}
              onChange={(vals) => {
                setSelectedSubjects(vals);
                setSubjectScores((prev) => {
                  const next = { ...prev };
                  for (const c of vals) if (next[c] === undefined) next[c] = defaultMaxScore(c);
                  return next;
                });
              }}
              placeholder="选择考试科目"
            />
          </div>
          {selectedSubjects.length ? (
            <Card size="small" type="inner" title="各科满分设置（单位：分；语数英默认 150，其余默认 100）">
              <Row gutter={[10, 8]}>
                {selectedSubjects.map((code) => (
                  <Col span={8} key={code}>
                    <Space size={4}>
                      <span style={{ fontSize: 12, width: 62 }}>{subjectNameOf[code] || code}</span>
                      <Input
                        type="number"
                        aria-label={`${subjectNameOf[code] || code}满分`}
                        data-testid={`exam-subject-max-${code}`}
                        style={{ width: 90 }}
                        value={subjectScores[code]}
                        onChange={(e) => setSubjectScores((prev) => ({ ...prev, [code]: Number(e.target.value) }))}
                      />
                    </Space>
                  </Col>
                ))}
              </Row>
            </Card>
          ) : <Typography.Text type="secondary">未选择考试科目时可先创建空考试，再到详情页配置或导入。</Typography.Text>}
          <Space direction="vertical" size={4}>
            <Checkbox checked={basisOther} onChange={(e) => setBasisOther(e.target.checked)}>
              单科计分口径标为“口径待确认 OTHER”（适用于赋分/原始分尚未确认的情况，默认 RAW 原始分）
            </Checkbox>
            <Checkbox checked={includeTotalMetric} onChange={(e) => setIncludeTotalMetric(e.target.checked)}>
              可选预建示例来源总分指标 total:source:new_gaokao（SOURCE_COMPOSITE，满分 750）
            </Checkbox>
          </Space>
        </Space>
      </Modal>

      {/* 编辑考试 */}
      <Modal
        title="编辑考试名称 / 日期"
        open={Boolean(editTarget)}
        onCancel={() => setEditTarget(null)}
        onOk={() => void submitEdit()}
        okText="保存修改"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>考试名称</div>
            <Input aria-label="编辑考试名称" value={editName} onChange={(e) => setEditName(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>考试日期</div>
            <Input type="date" aria-label="编辑考试日期" value={editDate} onChange={(e) => setEditDate(e.target.value)} />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>修改原因（必填，至少 2 字）</div>
            <Input aria-label="编辑考试原因" value={editReason} onChange={(e) => setEditReason(e.target.value)} />
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>当前有效成绩数：{formatNum(editTarget?.validScoreCount, 0)}</Typography.Text>
        </Space>
      </Modal>

      {/* 归档考试 */}
      <Modal
        title={`归档考试：${archiveTarget?.name || ''}`}
        open={Boolean(archiveTarget)}
        onCancel={() => setArchiveTarget(null)}
        onOk={() => void submitArchive()}
        okText="确认归档"
        okButtonProps={{ danger: true }}
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="归档后该考试不再出现在默认进行中列表，仍可通过 ALL/ARCHIVED 筛选查看，历史成绩不被删除。" />
          <Input.TextArea rows={3} aria-label="考试归档原因" placeholder="请填写归档原因（至少 2 个字）" value={archiveReason} onChange={(e) => setArchiveReason(e.target.value)} />
        </Space>
      </Modal>
    </div>
  );
}
