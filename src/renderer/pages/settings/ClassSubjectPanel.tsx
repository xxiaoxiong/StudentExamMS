import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Card, Input, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore } from '../../stores/context';
import { friendlyError } from '../../utils/format';
import { StatusTag } from '../../components/common';
import { SELECT_COMMON } from '../data/import-shared';

type ClassModalState = { mode: 'create' | 'edit' | 'archive'; row?: any } | null;

function syncRevision(rev: unknown) {
  if (typeof rev === 'number' && Number.isFinite(rev) && rev > 0) {
    useContextStore.getState().setDataRevision(rev);
  }
}

export function ClassSubjectPanel() {
  const [classStatus, setClassStatus] = useState<'ACTIVE' | 'ARCHIVED' | 'ALL'>('ACTIVE');
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [classData, setClassData] = useState<any>(null);
  const [classLoading, setClassLoading] = useState(false);
  const [classError, setClassError] = useState<string | null>(null);

  const [classModal, setClassModal] = useState<ClassModalState>(null);
  const [cfSchool, setCfSchool] = useState('');
  const [cfYear, setCfYear] = useState('');
  const [cfGrade, setCfGrade] = useState('');
  const [cfCode, setCfCode] = useState('');
  const [cfName, setCfName] = useState('');
  const [cfGroup, setCfGroup] = useState('');
  const [cfReason, setCfReason] = useState('');
  const [cfSaving, setCfSaving] = useState(false);

  const [subjects, setSubjects] = useState<any[]>([]);
  const [subLoading, setSubLoading] = useState(false);
  const [subError, setSubError] = useState<string | null>(null);
  const [busySubId, setBusySubId] = useState<string | null>(null);

  const [subModalOpen, setSubModalOpen] = useState(false);
  const [sfId, setSfId] = useState<string | undefined>(undefined);
  const [sfCode, setSfCode] = useState('');
  const [sfDisplay, setSfDisplay] = useState('');
  const [sfGroup, setSfGroup] = useState('');
  const [sfActive, setSfActive] = useState(true);
  const [sfSaving, setSfSaving] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(searchInput.trim()); setPage(1); }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadClasses = useCallback(async () => {
    setClassLoading(true);
    setClassError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.classes.list({
        filter: { status: classStatus, ...(search ? { search } : {}) },
        page, pageSize: 20
      }));
      setClassData(res);
    } catch (err) {
      setClassError(friendlyError(err));
    } finally {
      setClassLoading(false);
    }
  }, [classStatus, search, page]);

  useEffect(() => { void loadClasses(); }, [loadClasses]);

  const loadSubjects = useCallback(async () => {
    setSubLoading(true);
    setSubError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: true }));
      setSubjects(Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []));
    } catch (err) {
      setSubError(friendlyError(err));
    } finally {
      setSubLoading(false);
    }
  }, []);

  useEffect(() => { void loadSubjects(); }, [loadSubjects]);

  const openCreateClass = () => {
    setCfSchool('');
    setCfYear('');
    setCfGrade('');
    setCfCode('');
    setCfName('');
    setCfGroup('');
    setCfReason('');
    setClassModal({ mode: 'create' });
  };

  const openEditClass = (row: any) => {
    setCfSchool(String(row.schoolName || ''));
    setCfYear(String(row.academicYear || ''));
    setCfGrade(String(row.grade || ''));
    setCfCode(String(row.classCode || ''));
    setCfName(String(row.name || ''));
    setCfGroup(row.selectionGroup ? String(row.selectionGroup) : '');
    setCfReason('');
    setClassModal({ mode: 'edit', row });
  };

  const openArchiveClass = (row: any) => {
    setCfReason('');
    setClassModal({ mode: 'archive', row });
  };

  const submitClassModal = async () => {
    if (!classModal) return;
    const reason = cfReason.trim();
    if (classModal.mode !== 'create' && reason.length < 2) {
      message.warning('请填写至少 2 个字的操作原因（写入审计）');
      return;
    }
    if (classModal.mode === 'create' || classModal.mode === 'edit') {
      if (!cfSchool.trim() || !cfYear.trim() || !cfGrade.trim() || !cfCode.trim()) {
        message.warning('学校、学年、年级、班号均为必填');
        return;
      }
      if (cfGroup.trim().length > 40) { message.warning('选科组合不能超过 40 个字符'); return; }
    }
    setCfSaving(true);
    try {
      if (classModal.mode === 'create') {
        const data: Record<string, unknown> = {
          schoolName: cfSchool.trim(),
          academicYear: cfYear.trim(),
          grade: cfGrade.trim(),
          classCode: cfCode.trim()
        };
        if (cfName.trim()) data.name = cfName.trim();
        if (cfGroup.trim()) data.selectionGroup = cfGroup.trim();
        const res = await callApi<any>(async () => window.studyAPI.classes.create({
          data,
          guard: await newWriteGuard(`新建班级：${cfCode.trim()}`)
        }));
        syncRevision(res?.dataRevision);
        message.success(`已创建班级「${res?.item?.name || cfName.trim() || cfCode.trim()}」`);
      } else if (classModal.mode === 'edit' && classModal.row) {
        const patch: Record<string, unknown> = {
          schoolName: cfSchool.trim(),
          academicYear: cfYear.trim(),
          grade: cfGrade.trim(),
          classCode: cfCode.trim(),
          selectionGroup: cfGroup.trim() ? cfGroup.trim() : null
        };
        if (cfName.trim()) patch.name = cfName.trim();
        const res = await callApi<any>(async () => window.studyAPI.classes.update({
          id: String(classModal.row.id),
          patch,
          guard: await newWriteGuard(reason)
        }));
        syncRevision(res?.dataRevision);
        message.success('班级信息已更新（历史考试班级快照保持不变）');
      } else if (classModal.mode === 'archive' && classModal.row) {
        const res = await callApi<any>(async () => window.studyAPI.classes.archive({
          id: String(classModal.row.id),
          guard: await newWriteGuard(reason)
        }));
        syncRevision(res?.dataRevision);
        if (Array.isArray(res?.warnings) && res.warnings.length) {
          Modal.warning({ title: '班级已归档（存在提示）', content: res.warnings.join('；') });
        } else {
          message.success('班级已归档；历史成员关系、旧考试与成绩完整保留');
        }
      }
      setClassModal(null);
      await loadClasses();
    } catch (err) {
      message.error(`操作未完成：${friendlyError(err)}`);
    } finally {
      setCfSaving(false);
    }
  };

  const openCreateSubject = () => {
    setSfId(undefined);
    setSfCode('');
    setSfDisplay('');
    setSfGroup('');
    setSfActive(true);
    setSubModalOpen(true);
  };

  const openEditSubject = (row: any) => {
    setSfId(String(row.id));
    setSfCode(String(row.code));
    setSfDisplay(String(row.displayName || ''));
    setSfGroup(String(row.group || ''));
    setSfActive(Boolean(row.isActive));
    setSubModalOpen(true);
  };

  const saveSubjectData = async (data: { id?: string; code: string; displayName: string; group?: string; isActive?: boolean }, reason: string) => {
    const res = await callApi<any>(async () => window.studyAPI.classes.saveSubject({
      data,
      guard: await newWriteGuard(reason)
    }));
    syncRevision(res?.dataRevision);
    await loadSubjects();
  };

  const submitSubjectModal = async () => {
    if (!sfCode.trim() || /\s/.test(sfCode.trim())) { message.warning('学科代码必填且不能包含空白字符（建议英文小写如 physics）'); return; }
    if (!sfDisplay.trim()) { message.warning('请填写学科显示名称'); return; }
    setSfSaving(true);
    try {
      await saveSubjectData({
        ...(sfId ? { id: sfId } : {}),
        code: sfCode.trim(),
        displayName: sfDisplay.trim(),
        ...(sfGroup.trim() ? { group: sfGroup.trim() } : {}),
        isActive: sfActive
      }, sfId ? `编辑学科：${sfDisplay.trim()}` : `新增学科：${sfDisplay.trim()}`);
      setSubModalOpen(false);
      message.success('学科字典已保存');
    } catch (err) {
      message.error(`保存学科失败：${friendlyError(err)}`);
    } finally {
      setSfSaving(false);
    }
  };

  const toggleSubjectActive = async (row: any, checked: boolean) => {
    setBusySubId(String(row.id));
    try {
      await saveSubjectData({
        id: String(row.id), code: String(row.code), displayName: String(row.displayName),
        group: String(row.group || ''), isActive: checked
      }, `${checked ? '启用' : '停用'}学科：${row.displayName}`);
      message.success(checked ? `已启用学科「${row.displayName}」` : `已停用学科「${row.displayName}」（历史数据保留）`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusySubId(null);
    }
  };

  const classColumns: any[] = [
    { title: '班级名称', dataIndex: 'name', width: 170, render: (v: string, r: any) => <div><div style={{ fontWeight: 600 }}>{v}</div><code style={{ fontSize: 10, color: '#94a3b8' }}>{r.id}</code></div> },
    { title: '学校', dataIndex: 'schoolName', width: 160 },
    { title: '学年', dataIndex: 'academicYear', width: 100 },
    { title: '年级', dataIndex: 'grade', width: 90 },
    { title: '班号', dataIndex: 'classCode', width: 80 },
    { title: '选科组合', dataIndex: 'selectionGroup', width: 120, render: (v: string | null) => v || <span style={{ color: '#94a3b8' }}>未标注</span> },
    { title: '当前有效人数', dataIndex: 'memberCount', width: 105, render: (v: number | undefined) => v ?? 0 },
    { title: '状态', dataIndex: 'status', width: 95, render: (s: string) => <StatusTag value={s} /> },
    {
      title: '操作', key: 'op', width: 230,
      render: (_: any, r: any) => (
        <Space size={4} wrap>
          <Link to={`/students?classId=${r.id}`}>学生名单</Link>
          {r.status !== 'ARCHIVED' ? (
            <>
              <Button size="small" type="link" style={{ paddingInline: 4 }} onClick={() => openEditClass(r)}>编辑</Button>
              <Button size="small" type="link" danger style={{ paddingInline: 4 }} onClick={() => openArchiveClass(r)}>归档</Button>
            </>
          ) : <Tag style={{ marginInlineEnd: 0 }}>仅保留历史查询</Tag>}
        </Space>
      )
    }
  ];

  const subjectColumns: any[] = [
    { title: '学科代码 code', dataIndex: 'code', width: 130, render: (v: string) => <code>{v}</code> },
    { title: '显示名称', dataIndex: 'displayName', width: 120 },
    { title: '分组 group', dataIndex: 'group', width: 140, render: (v: string) => v || '—' },
    {
      title: '启用状态 isActive', key: 'active', width: 150,
      render: (_: any, r: any) => r.isActive ? (
        <Popconfirm title={`确认停用「${r.displayName}」？`} description="停用后不再出现在默认学科下拉中，历史成绩与标签保留。" onConfirm={() => void toggleSubjectActive(r, false)}>
          <Switch size="small" checked loading={busySubId === r.id} aria-label={`启停学科-${r.code}`} />
        </Popconfirm>
      ) : (
        <Space size={6}>
          <Switch size="small" checked={false} loading={busySubId === r.id} aria-label={`启停学科-${r.code}`} onChange={(c) => { if (c) void toggleSubjectActive(r, true); }} />
          <Tag style={{ marginInlineEnd: 0 }}>已停用</Tag>
        </Space>
      )
    },
    { title: '操作', key: 'op', width: 100, render: (_: any, r: any) => <Button size="small" type="link" onClick={() => openEditSubject(r)}>编辑</Button> }
  ];

  const modalTitle = classModal?.mode === 'create' ? '新建班级' : classModal?.mode === 'edit' ? '编辑班级信息' : '归档班级（保留历史）';
  const modalOkDisabled = classModal && classModal.mode !== 'create' && cfReason.trim().length < 2;

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card
        size="small" title="班级与选科组合管理"
        extra={
          <Space wrap>
            <Link to="/students">学生档案手动建档</Link>
            <Link to="/data">数据中心导入花名册</Link>
            <Button type="primary" size="small" onClick={openCreateClass} data-testid="settings-create-class-btn">新建班级</Button>
          </Space>
        }
      >
        <Space wrap size={12} style={{ marginBottom: 12 }}>
          <span>状态
            <Select
              {...SELECT_COMMON} style={{ width: 130, marginLeft: 6 }} value={classStatus} aria-label="班级状态筛选"
              onChange={(v: 'ACTIVE' | 'ARCHIVED' | 'ALL') => { setClassStatus(v); setPage(1); }}
              options={[{ value: 'ACTIVE', label: '正常（在读）' }, { value: 'ARCHIVED', label: '已归档' }, { value: 'ALL', label: '全部' }]}
            />
          </span>
          <Input
            allowClear style={{ width: 280 }} placeholder="搜索班级名、班号、年级、学校或选科组合"
            aria-label="搜索班级" value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
          />
          <Button size="small" onClick={() => void loadClasses()}>刷新</Button>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>历史归属与历史考试班级快照独立保存；归档不会删除历史记录。</Typography.Text>
        </Space>

        {classError ? <Alert type="error" showIcon message="班级列表读取失败" description={classError} style={{ marginBottom: 10 }} action={<Button size="small" onClick={() => void loadClasses()}>重试</Button>} /> : null}
        <Table
          size="small" rowKey="id" columns={classColumns} dataSource={classData?.items || []} loading={classLoading}
          scroll={{ x: 'max-content' }} locale={{ emptyText: '当前筛选条件下暂无班级' }}
          pagination={{ current: page, pageSize: 20, total: Number(classData?.total || 0), onChange: (p) => setPage(p), showTotal: (t) => `共 ${t} 个班级` }}
        />
      </Card>

      <Card
        size="small" title="学科字典（可扩展学科与启停）"
        extra={<Button type="primary" size="small" onClick={openCreateSubject}>新增学科</Button>}
      >
        {subError ? <Alert type="error" showIcon message="学科字典读取失败" description={subError} style={{ marginBottom: 10 }} action={<Button size="small" onClick={() => void loadSubjects()}>重试</Button>} /> : null}
        <Table size="small" rowKey="id" columns={subjectColumns} dataSource={subjects} loading={subLoading} scroll={{ x: 'max-content' }} pagination={false} />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
          说明：学科代码被考试、标签或课程体系引用后不可修改 code，只能修改名称、分组或启停状态。停用学科不会影响已导入的历史成绩。
        </Typography.Paragraph>
      </Card>

      <Modal
        title={modalTitle} open={Boolean(classModal)} onCancel={() => { if (!cfSaving) setClassModal(null); }}
        onOk={() => void submitClassModal()} confirmLoading={cfSaving} okText={classModal?.mode === 'archive' ? '确认归档' : '保存班级'}
        okButtonProps={{ danger: classModal?.mode === 'archive', disabled: Boolean(modalOkDisabled) }}
      >
        {classModal?.mode === 'archive' ? (
          <Space direction="vertical" style={{ width: '100%' }} size={10}>
            <Alert
              type="warning" showIcon message={`确认归档班级「${classModal.row?.name || ''}」？`}
              description="归档只将该班级标记为 ARCHIVED，不删除学生档案、历史成员关系或历史考试成绩；归档后不能在列表中直接改回，请谨慎操作。"
            />
            <div>
              <div style={{ marginBottom: 4 }}>归档原因（至少 2 字，写入审计）：</div>
              <Input.TextArea rows={3} value={cfReason} onChange={(e) => setCfReason(e.target.value)} placeholder="例如：学年结束，毕业班级归档" aria-label="归档原因" />
            </div>
          </Space>
        ) : (
          <Space direction="vertical" style={{ width: '100%' }} size={10}>
            {classModal?.mode === 'edit' ? <Alert type="info" showIcon message="编辑仅更新班级主数据；历史考试的学生班级快照与历史归属不随此修改改变。" /> : null}
            <Space wrap size={10}>
              <span>学校 * <Input size="small" maxLength={100} style={{ width: 190, marginLeft: 4 }} value={cfSchool} onChange={(e) => setCfSchool(e.target.value)} placeholder="如 实验中学" aria-label="学校名称" /></span>
              <span>学年 * <Input size="small" maxLength={30} style={{ width: 130, marginLeft: 4 }} value={cfYear} onChange={(e) => setCfYear(e.target.value)} placeholder="如 2026-2027" aria-label="学年" /></span>
            </Space>
            <Space wrap size={10}>
              <span>年级 * <Input size="small" maxLength={30} style={{ width: 120, marginLeft: 4 }} value={cfGrade} onChange={(e) => setCfGrade(e.target.value)} placeholder="如 高二" aria-label="年级" /></span>
              <span>班号 * <Input size="small" maxLength={20} style={{ width: 100, marginLeft: 4 }} value={cfCode} onChange={(e) => setCfCode(e.target.value)} placeholder="保留前导0，如 01" aria-label="班号" /></span>
            </Space>
            <div>
              <div>班级显示名称（留空自动生成“年级（班号）班”）</div>
              <Input maxLength={80} value={cfName} onChange={(e) => setCfName(e.target.value)} placeholder="如 高二14班" aria-label="班级名称" />
            </div>
            <div>
              <div>选科组合 selectionGroup（可选，最多40字）</div>
              <Input maxLength={40} value={cfGroup} onChange={(e) => setCfGroup(e.target.value)} placeholder="如 历政地、物化生" aria-label="选科组合" />
            </div>
            {classModal?.mode === 'edit' ? (
              <div>
                <div style={{ marginBottom: 4 }}>修改原因（至少 2 字，写入审计）：</div>
                <Input.TextArea rows={2} value={cfReason} onChange={(e) => setCfReason(e.target.value)} placeholder="例如：调整班级选科组合标注" aria-label="修改原因" />
              </div>
            ) : null}
          </Space>
        )}
      </Modal>

      <Modal
        title={sfId ? '编辑学科' : '新增学科'} open={subModalOpen}
        onCancel={() => { if (!sfSaving) setSubModalOpen(false); }}
        onOk={() => void submitSubjectModal()} confirmLoading={sfSaving} okText="保存学科"
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <div>
            <div>学科代码 code *（不含空白，如 physics；已存在同 code 时按后端规则校验冲突）</div>
            <Input value={sfCode} disabled={Boolean(sfId)} onChange={(e) => setSfCode(e.target.value)} maxLength={30} placeholder="如 physics" aria-label="学科代码" />
          </div>
          <div>
            <div>显示名称 displayName *</div>
            <Input value={sfDisplay} onChange={(e) => setSfDisplay(e.target.value)} maxLength={30} placeholder="如 物理" aria-label="学科显示名称" />
          </div>
          <div>
            <div>分组 group（可选，默认“校本选修”）</div>
            <Input value={sfGroup} onChange={(e) => setSfGroup(e.target.value)} maxLength={40} placeholder="如 统考科目 / 选考科目 / 校本选修" aria-label="学科分组" />
          </div>
          <Space>
            <span>启用 isActive</span>
            <Switch checked={sfActive} onChange={setSfActive} aria-label="学科启用" />
          </Space>
        </Space>
      </Modal>
    </Space>
  );
}
