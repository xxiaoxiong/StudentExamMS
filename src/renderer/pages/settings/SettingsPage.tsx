import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Input, Modal, Popconfirm, Space, Table, Tabs, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useRegisterPageContext } from '../../stores/context';
import { V2PageHeader, Pill, SectionCard } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import { AiProfilesSettings } from './AiProfilesSettings';
import { AiSessionsPanel } from './AiSessionsPanel';
import { BackupSettingsPanel } from './BackupSettingsPanel';
import { SecurityStoragePanel } from './SecurityStoragePanel';
import { SupportedFormatsPanel } from './SupportedFormatsPanel';
import { BatchesPanel } from '../data/BatchesPanel';

const GROUPS = ['resources', 'ai', 'data', 'rules'];
const ALIASES: Record<string, string> = {
  classes: 'resources', class: 'resources', subjects: 'resources', resources: 'resources',
  models: 'ai', 'ai-profiles': 'ai', ai: 'ai',
  backup: 'data', security: 'data', storage: 'data', diagnostics: 'data', formats: 'data', data: 'data',
  rules: 'rules', analysis: 'rules', thresholds: 'rules', attention: 'rules'
};

function normalizeGroup(raw: string | null): string {
  const key = raw || 'resources';
  if (GROUPS.includes(key)) return key;
  return ALIASES[key] || 'resources';
}

const HISTORY_DIMENSION_TEMPLATES = [
  { namespace: 'KNOWLEDGE', code: 'timeline', label: '时间线/时序' },
  { namespace: 'KNOWLEDGE', code: 'historical_source', label: '史料解释' },
  { namespace: 'KNOWLEDGE', code: 'causal_compare', label: '因果与比较' },
  { namespace: 'KNOWLEDGE', code: 'material_analysis', label: '材料分析' },
  { namespace: 'KNOWLEDGE', code: 'argumentation', label: '论证' }
];

function HistoryClassesPanel() {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm();
  const listQ = useQuery({
    queryKey: ['settings', 'classes'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ALL' }, page: 1, pageSize: 100 }))
  });
  const d = listQ.data;
  const items: any[] = Array.isArray(d) ? d : (d?.items || []);

  const submit = async () => {
    try {
      const v = await form.validateFields();
      setSaving(true);
      const guard = await newWriteGuard('新建班级');
      await callApi<any>(() => window.studyAPI.classes.create({
        data: { schoolName: v.schoolName.trim(), academicYear: v.academicYear.trim(), grade: v.grade.trim(), classCode: v.classCode.trim(), name: v.name?.trim() || undefined, selectionGroup: 'history' },
        guard
      }));
      message.success('班级已创建');
      setOpen(false); form.resetFields();
      await listQ.refetch();
    } catch (err) {
      if ((err as { errorFields?: unknown }).errorFields) return;
      message.error(err instanceof Error ? err.message : String(err));
    } finally { setSaving(false); }
  };

  const archive = async (row: any) => {
    try {
      const guard = await newWriteGuard('归档班级');
      await callApi<any>(() => window.studyAPI.classes.archive({ id: row.id, guard: { ...guard, reason: '教师在设置中归档班级' } }));
      message.success('班级已归档（历史数据保留）');
      await listQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
  };

  return (
    <SectionCard
      title="我的班级"
      extra={<Button type="primary" size="small" onClick={() => setOpen(true)}>新建班级</Button>}
      bodyStyle={{ padding: 0 }}
    >
      <Table
        rowKey="id" size="small" loading={listQ.isLoading}
        dataSource={items}
        columns={[
          { title: '班级', dataIndex: 'name', render: (v: string, r: any) => <strong>{v || r.classCode}</strong> },
          { title: '学校', dataIndex: 'schoolName', width: 160 },
          { title: '学年', dataIndex: 'academicYear', width: 120 },
          { title: '年级', dataIndex: 'grade', width: 80 },
          { title: '状态', dataIndex: 'status', width: 90, render: (v: string) => <Pill tone={v === 'ACTIVE' ? 'ok' : 'neutral'}>{v === 'ACTIVE' ? '正常' : '已归档'}</Pill> },
          {
            title: '操作', key: 'op', width: 90,
            render: (_: unknown, r: any) => r.status === 'ACTIVE' ? (
              <Popconfirm title="归档班级？历史成绩与档案会保留。" onConfirm={() => void archive(r)}><Button type="link" size="small" danger style={{ padding: 0 }}>归档</Button></Popconfirm>
            ) : null
          }
        ]}
        pagination={false}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: '还没有班级。可在“导入历史成绩”中顺便建立第一个班级。' }}
      />
      <Modal title="新建班级" open={open} onCancel={() => setOpen(false)} onOk={() => void submit()} confirmLoading={saving} okText="创建" cancelText="取消" destroyOnHidden>
        <Form form={form} layout="vertical">
          <Form.Item name="schoolName" label="学校名称" rules={[{ required: true, message: '请填写学校名称' }]}><Input placeholder="例如：示例中学" /></Form.Item>
          <Space size={12} wrap>
            <Form.Item name="academicYear" label="学年" rules={[{ required: true, message: '请填写学年' }]}><Input placeholder="例如 2025-2026" style={{ width: 160 }} /></Form.Item>
            <Form.Item name="grade" label="年级" rules={[{ required: true, message: '请填写年级' }]}><Input placeholder="例如 高二" style={{ width: 120 }} /></Form.Item>
            <Form.Item name="classCode" label="班级编号" rules={[{ required: true, message: '请填写编号' }]}><Input placeholder="例如 01" style={{ width: 110 }} /></Form.Item>
          </Space>
          <Form.Item name="name" label="班级显示名"><Input placeholder="例如 高二1班" /></Form.Item>
        </Form>
        <div style={{ fontSize: 12, color: tokens.color.textMuted }}>只创建班级；学科只使用历史。其它科目可在后台数据中保留，但不会进入 V2 历史分析。</div>
      </Modal>
    </SectionCard>
  );
}

function HistoryResourcesPanel() {
  const [busy, setBusy] = useState(false);
  const [newTag, setNewTag] = useState<{ namespace: 'QUESTION_TYPE' | 'KNOWLEDGE' | 'SKILL'; code: string; label: string }>({ namespace: 'KNOWLEDGE', code: '', label: '' });
  const catalogQ = useQuery({
    queryKey: ['knowledge', 'catalog', 'history', 'withInactive'],
    queryFn: () => callApi<any>(() => window.studyAPI.knowledge.catalog({ subjectCode: 'history', includeInactive: true }))
  });
  const catalog = Array.isArray(catalogQ.data) ? catalogQ.data : (catalogQ.data?.items || []);
  const active = catalog.filter((t: any) => t.active !== false && t.active !== 0);
  const existingKeys = new Set(catalog.map((t: any) => `${t.namespace}:${t.code}`));

  const addTag = async (data: { namespace: string; code: string; label: string }) => {
    const guard = await newWriteGuard('维护历史教学资料标签');
    await callApi<any>(() => window.studyAPI.knowledge.upsertTag({
      data: { subjectCode: 'history', namespace: data.namespace, code: data.code.trim(), label: data.label.trim(), taxonomyVersion: 'v1' },
      guard
    }));
  };

  const submitNewTag = async () => {
    if (!newTag.code.trim() || !newTag.label.trim()) { message.warning('请填写标签编码和名称'); return; }
    setBusy(true);
    try {
      await addTag(newTag);
      message.success('已添加历史标签');
      setNewTag({ ...newTag, code: '', label: '' });
      await catalogQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const applyTemplates = async () => {
    const missing = HISTORY_DIMENSION_TEMPLATES.filter((t) => !existingKeys.has(`${t.namespace}:${t.code}`));
    if (!missing.length) { message.info('历史学科维度模板标签已全部存在'); return; }
    setBusy(true);
    try {
      for (const t of missing) await addTag(t);
      message.success(`已按历史学科维度模板补充 ${missing.length} 个知识点/维度（可在题目分析中确认引用）`);
      await catalogQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const archiveTag = async (tag: any) => {
    setBusy(true);
    try {
      const guard = await newWriteGuard('归档历史教学标签');
      await callApi<any>(() => window.studyAPI.knowledge.archiveTag({ tagId: tag.id, guard: { ...guard, reason: '教师归档历史教学标签' } }));
      message.success('标签已归档（历史引用保留）');
      await catalogQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const nsLabel: Record<string, string> = { QUESTION_TYPE: '题型', KNOWLEDGE: '知识点/教学维度', SKILL: '学科能力' };

  return (
    <div>
      <SectionCard
        title="历史教学资料：题型 / 知识点 / 教学维度"
        extra={<Button size="small" loading={busy} onClick={() => void applyTemplates()}>按历史学科维度模板补充</Button>}
        style={{ marginBottom: 12 }}
        bodyStyle={{ padding: 0 }}
      >
        <Table
          rowKey="id" size="small" loading={catalogQ.isLoading}
          dataSource={active}
          columns={[
            { title: '名称', dataIndex: 'label', render: (v: string, r: any) => <span><strong>{v}</strong> <span style={{ color: tokens.color.textMuted, fontSize: 12 }}>{r.code}</span></span> },
            { title: '类别', dataIndex: 'namespace', width: 150, render: (v: string) => nsLabel[v] || v },
            { title: '版本', dataIndex: 'taxonomyVersion', width: 80 },
            { title: '操作', key: 'op', width: 80, render: (_: unknown, r: any) => <Popconfirm title="归档该标签？已有题目引用保留。" onConfirm={() => void archiveTag(r)}><Button type="link" size="small" danger style={{ padding: 0 }}>归档</Button></Popconfirm> }
          ]}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{ emptyText: '还没有历史教学标签。可用模板补充，或手动添加。' }}
        />
      </SectionCard>
      <SectionCard title="添加历史标签" style={{ marginBottom: 12 }}>
        <Space wrap size={10}>
          <select aria-label="标签类别" value={newTag.namespace} onChange={(e) => setNewTag({ ...newTag, namespace: e.target.value as typeof newTag.namespace })}
            style={{ height: 32, borderRadius: 6, border: `1px solid ${tokens.color.border}`, padding: '0 8px' }}>
            <option value="KNOWLEDGE">知识点/教学维度</option>
            <option value="QUESTION_TYPE">题型</option>
            <option value="SKILL">学科能力</option>
          </select>
          <Input style={{ width: 160 }} placeholder="编码（英文/下划线）" value={newTag.code} onChange={(e) => setNewTag({ ...newTag, code: e.target.value })} />
          <Input style={{ width: 200 }} placeholder="显示名称" value={newTag.label} onChange={(e) => setNewTag({ ...newTag, label: e.target.value })} />
          <Button type="primary" loading={busy} onClick={() => void submitNewTag()}>添加标签</Button>
        </Space>
      </SectionCard>
      <Alert
        type="info" showIcon
        message="标签口径说明"
        description="只有教师确认（CONFIRMED）的标签才进入知识点统计；AI 或模板建议只写为待确认（PROPOSED）。标签覆盖不足时只提示“待验证”，不输出掌握概率或人格/因果评价。历史教材树可从授权教材或教师确认目录导入，不强制初始化整套课程，也不虚构教材版本。附件与来源保存在本地，不进入 AI 出站。"
      />
    </div>
  );
}

function HistoryRulesPanel() {
  const rulesQ = useQuery({
    queryKey: ['history', 'attentionRules'],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.getHistoryAttentionRules())
  });
  const settingsQ = useQuery({ queryKey: ['system', 'settings', 'rules'], queryFn: () => callApi<any>(() => window.studyAPI.system.getSettings({})) });
  const [rules, setRules] = useState<any[]>([]);
  const [thresholds, setThresholds] = useState({ pass: 60, excellent: 80, low: 30 });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (rulesQ.data?.items) setRules(rulesQ.data.items.map((r: any) => ({ ...r })));
  }, [rulesQ.data]);
  useEffect(() => {
    const t = settingsQ.data?.thresholds;
    const tr = t && typeof t === 'object' ? (t.scoreRate || t.SCORE_RATE || t) : {};
    if (typeof tr.pass === 'number') setThresholds({ pass: tr.pass, excellent: typeof tr.excellent === 'number' ? tr.excellent : 80, low: typeof tr.low === 'number' ? tr.low : 30 });
  }, [settingsQ.data]);

  const saveRules = async () => {
    setSaving(true);
    try {
      const guard = await newWriteGuard('保存历史关注规则');
      await callApi<any>(() => window.studyAPI.analysis.saveHistoryAttentionRules({ rules, guard, reason: '设置页更新历史关注规则' }));
      message.success('历史关注规则已保存（旧全科规则保持只读隔离，不被改写）');
      await rulesQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };
  const saveThresholds = async () => {
    if (thresholds.pass <= thresholds.low || thresholds.excellent < thresholds.pass) { message.warning('需满足：低分线 < 及格线 ≤ 优秀线'); return; }
    setSaving(true);
    try {
      const guard = await newWriteGuard('保存历史统计阈值');
      await callApi<any>(() => window.studyAPI.system.updateSettings({ settings: { thresholds }, guard, reason: '设置页更新历史统计阈值' }));
      message.success('统计阈值已保存');
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };

  const legacy: any[] = rulesQ.data?.legacyRules || [];
  return (
    <div>
      <SectionCard
        title="历史关注规则（仅历史学科，自动提示需教师复核）"
        extra={<Button type="primary" size="small" loading={saving} onClick={() => void saveRules()}>保存历史规则</Button>}
        style={{ marginBottom: 12 }}
        bodyStyle={{ padding: 0 }}
      >
        <Table
          rowKey="id" size="small" loading={rulesQ.isLoading}
          dataSource={rules}
          pagination={false}
          columns={[
            { title: '启用', dataIndex: 'enabled', width: 70, render: (v: boolean, r: any, i: number) => <input type="checkbox" checked={Boolean(v)} onChange={(e) => setRules((prev) => prev.map((x, idx) => idx === i ? { ...x, enabled: e.target.checked } : x))} /> },
            { title: '规则名称', dataIndex: 'name', render: (v: string, r: any, i: number) => <Input size="small" value={v} onChange={(e) => setRules((prev) => prev.map((x, idx) => idx === i ? { ...x, name: e.target.value } : x))} /> },
            { title: '指标', dataIndex: 'metricFamily', width: 110, render: (v: string) => <Pill tone="info">{v === 'RANK' ? '排名' : v === 'SCORE_RATE' ? '得分率' : v === 'POINTS' ? '原始分' : '题型得分率'}</Pill> },
            {
              title: '阈值', dataIndex: 'threshold', width: 110,
              render: (v: number, _r: any, i: number) => <Input size="small" type="number" value={v} onChange={(e) => setRules((prev) => prev.map((x, idx) => idx === i ? { ...x, threshold: Number(e.target.value) } : x))} />
            },
            { title: '方向', dataIndex: 'direction', width: 120, render: (v: string) => v === 'DECLINE' ? '下降达到阈值' : '持续低于阈值' },
            { title: '最少可比次数', dataIndex: 'minComparables', width: 110 }
          ]}
        />
      </SectionCard>
      <SectionCard title="历史统计阈值（得分率口径）" style={{ marginBottom: 12 }}>
        <Space wrap size={12}>
          <span>低分线 <Input style={{ width: 80 }} type="number" value={thresholds.low} onChange={(e) => setThresholds({ ...thresholds, low: Number(e.target.value) })} /></span>
          <span>及格线 <Input style={{ width: 80 }} type="number" value={thresholds.pass} onChange={(e) => setThresholds({ ...thresholds, pass: Number(e.target.value) })} /></span>
          <span>优秀线 <Input style={{ width: 80 }} type="number" value={thresholds.excellent} onChange={(e) => setThresholds({ ...thresholds, excellent: Number(e.target.value) })} /></span>
          <Button loading={saving} onClick={() => void saveThresholds()}>保存阈值</Button>
        </Space>
      </SectionCard>
      <SectionCard title="旧全科规则（V2 已停用隔离，仅只读保留，不删除历史记录）">
        <Table
          rowKey="id" size="small" pagination={false} dataSource={legacy}
          columns={[
            { title: '规则名称', dataIndex: 'name' },
            { title: '状态', key: 's', width: 180, render: () => <Pill tone="neutral">非历史 · 已停用（只读保留）</Pill> },
            { title: '原指标', dataIndex: 'metricFamily', width: 110 }
          ]}
          locale={{ emptyText: '没有旧规则记录' }}
        />
        <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8 }}>V2 首页与 AI 只消费历史规则；旧规则不按 total/其它学科触发，不会产生跨学科提醒或跨班混算。</div>
      </SectionCard>
    </div>
  );
}

const DATA_TABS = ['backup', 'security', 'batches', 'rules', 'formats'];

function RuntimeEnginePanel() {
  const engineQ = useQuery({
    queryKey: ['ai', 'runtimeEngine'],
    queryFn: () => callApi<{ engine: 'langchain' | 'legacy'; defaultEngine: string }>(() => window.studyAPI.ai.getRuntimeEngine())
  });
  const [saving, setSaving] = useState(false);
  const engine = engineQ.data?.engine || 'langchain';
  const change = async (next: 'langchain' | 'legacy') => {
    setSaving(true);
    try {
      await callApi<any>(() => window.studyAPI.ai.setRuntimeEngine({ engine: next }));
      message.success(next === 'langchain' ? '已切换到 LangChain 主链路（单次运行只使用一套工具循环）' : '已切换到兼容回滚模式（legacy，仅用于诊断/回滚）');
      await engineQ.refetch();
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setSaving(false); }
  };
  return (
    <SectionCard title="AI 运行时引擎（高级 / 回滚）" style={{ marginBottom: 12 }}>
      <Space wrap size={10}>
        <span style={{ fontSize: 13 }}>当前引擎：</span>
        <Pill tone={engine === 'langchain' ? 'ok' : 'warn'}>{engine === 'langchain' ? 'LangChain（默认主链路）' : 'legacy（兼容回滚）'}</Pill>
        {engine === 'langchain'
          ? <Button size="small" loading={saving} onClick={() => void change('legacy')}>显式切换到兼容模式</Button>
          : <Button size="small" type="primary" loading={saving} onClick={() => void change('langchain')}>恢复 LangChain 主链路</Button>}
      </Space>
      <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8, lineHeight: 1.7 }}>
        默认使用 LangChain createAgent + 只读工具 + 调用上限中间件；本地确定性助手始终离线可用。不支持原生 tool_calls 的模型配置会自动使用兼容协议（legacy）并在结果中如实标注；两套工具循环不会并行运行。切换仅影响之后的模型请求，不改变历史会话与证据。
      </div>
    </SectionCard>
  );
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const group = normalizeGroup(searchParams.get('tab'));
  const subRaw = searchParams.get('sub') || (group === 'resources' ? 'classes' : 'backup');
  const sub = DATA_TABS.includes(subRaw) ? subRaw : 'backup';
  const resourceSub = subRaw === 'tags' ? 'tags' : 'classes';

  const go = (g: string, extra?: Record<string, string>) => {
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      sp.set('tab', g);
      for (const [k, v] of Object.entries(extra || {})) { if (v) sp.set(k, v); else sp.delete(k); }
      return sp;
    }, { replace: true });
  };

  useRegisterPageContext({ pageId: 'settings', filters: { tab: group, sub } });

  return (
    <div data-testid="settings-page">
      <V2PageHeader
        title="设置"
        description="低频配置集中在这里：我的班级与历史教学资料、AI 模型、数据与备份/诊断。高频教学工作在主界面完成。"
      />
      <Tabs
        activeKey={group}
        onChange={(g) => go(g, { sub: g === 'data' ? 'backup' : '' })}
        data-testid="settings-tabs"
        items={[
          {
            key: 'resources', label: '我的班级 / 历史资料',
            children: (
              <div data-testid="settings-resources-panel">
                {group === 'resources' ? (
                  <Tabs
                    activeKey={resourceSub}
                    onChange={(k) => go('resources', { sub: k })}
                    items={[
                      { key: 'classes', label: '我的班级', children: <HistoryClassesPanel /> },
                      { key: 'tags', label: '历史教学资料（题型/知识点/维度）', children: <HistoryResourcesPanel /> }
                    ]}
                  />
                ) : null}
              </div>
            )
          },
          {
            key: 'ai', label: 'AI 模型',
            children: (
              <div data-testid="settings-ai-panel">
                {group === 'ai' ? (<><RuntimeEnginePanel /><AiProfilesSettings /><AiSessionsPanel /></>) : null}
              </div>
            )
          },
          {
            key: 'data', label: '数据与备份 / 诊断',
            children: (
              <div data-testid="settings-data-panel">
                {group === 'data' ? (
                  <Tabs
                    activeKey={sub}
                    onChange={(k) => go('data', { sub: k })}
                    items={[
                      { key: 'backup', label: '备份与恢复', children: <BackupSettingsPanel /> },
                      { key: 'security', label: '存储、访问保护与诊断', children: <SecurityStoragePanel /> },
                      { key: 'batches', label: '历史数据与导入批次（高级）', children: <BatchesPanel /> },
                      { key: 'rules', label: '历史规则与阈值', children: <HistoryRulesPanel /> },
                      { key: 'formats', label: '支持格式与映射规则', children: <SupportedFormatsPanel /> }
                    ]}
                  />
                ) : null}
              </div>
            )
          },
          { key: 'rules', label: '历史规则与阈值', children: group === 'rules' ? <HistoryRulesPanel /> : null }
        ]}
      />
      <Alert
        type="info" showIcon
        style={{ marginTop: 12 }}
        message="本地单机与隐私边界"
        description="全部数据保存在本机工作区；无 HTTP 服务、无遥测、无自动更新。AI 默认不对外发送；每次模型出站都需教师显式授权，拒绝则为 0 外发。历史学科为 V2 唯一分析口径，其它科目旧数据保留但不混入历史统计。"
      />
    </div>
  );
}

export default SettingsPage;
