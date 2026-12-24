import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Card, Checkbox, Input, InputNumber, Modal, Popconfirm, Radio, Select, Space, Switch, Table, Tag, message
} from 'antd';
import { callApi } from '../../api';
import { friendlyError } from '../../utils/format';
import { SELECT_COMMON } from '../data/import-shared';

export function AiProfilesSettings() {
  const [status, setStatus] = useState<any>(null);
  const [profiles, setProfiles] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aiToggleBusy, setAiToggleBusy] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fId, setFId] = useState<string | undefined>(undefined);
  const [fName, setFName] = useState('');
  const [fBaseUrl, setFBaseUrl] = useState('');
  const [fModel, setFModel] = useState('');
  const [fServiceMode, setFServiceMode] = useState<'LOCAL_APPROVED' | 'INTRANET_APPROVED' | 'EXTERNAL'>('LOCAL_APPROVED');
  const [fEnabled, setFEnabled] = useState(true);
  const [fAllowTools, setFAllowTools] = useState(true);
  const [fUseStreaming, setFUseStreaming] = useState(false);
  const [fAllowLocalHttp, setFAllowLocalHttp] = useState(true);
  const [fAutoConsent, setFAutoConsent] = useState(true);
  const [fTimeoutMs, setFTimeoutMs] = useState<number>(120000);
  const [fMaxOutputTokens, setFMaxOutputTokens] = useState<number>(2048);
  const [fBudgetLimitCalls, setFBudgetLimitCalls] = useState<number | null>(null);
  const [fPurpose, setFPurpose] = useState<'CHAT' | 'TAGGING' | 'REPORT'>('CHAT');
  const [apiKey, setApiKey] = useState('');
  const [persistCredential, setPersistCredential] = useState(true);

  const [testBusyId, setTestBusyId] = useState<string | null>(null);
  const [testModal, setTestModal] = useState<{ title: string; loading?: boolean; result?: any; error?: string } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [stRes, pRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.ai.getStatus({})),
        callApi<any>(() => window.studyAPI.ai.listProfiles({}))
      ]);
      setStatus(stRes);
      const list = Array.isArray(pRes) ? pRes : (Array.isArray(pRes?.items) ? pRes.items : (Array.isArray(pRes?.profiles) ? pRes.profiles : []));
      setProfiles(list);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const aiEnabled = status?.enabled !== undefined ? Boolean(status.enabled) : !status?.disabled;

  const handleToggleAi = async (checked: boolean) => {
    setAiToggleBusy(true);
    try {
      const st = await callApi<any>(() => window.studyAPI.ai.setEnabled({ enabled: checked }));
      setStatus(st);
      message.success(checked ? 'AI 助手已启用（本地确定性助手始终离线可用）' : 'AI 助手已禁用（不影响导入、查询、统计、导出与备份）');
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setAiToggleBusy(false);
    }
  };

  const openNewModal = () => {
    setFId(undefined);
    setFName('');
    setFBaseUrl('http://127.0.0.1:11434/v1');
    setFModel('');
    setFServiceMode('LOCAL_APPROVED');
    setFEnabled(true);
    setFAllowTools(true);
    setFUseStreaming(false);
    setFAllowLocalHttp(true);
    setFAutoConsent(true);
    setFTimeoutMs(120000);
    setFMaxOutputTokens(2048);
    setFBudgetLimitCalls(null);
    setFPurpose('CHAT');
    setApiKey('');
    setPersistCredential(true);
    setModalOpen(true);
  };

  const openEditModal = (p: any) => {
    setFId(p.id);
    setFName(String(p.name || ''));
    setFBaseUrl(String(p.baseUrl || ''));
    setFModel(String(p.model || ''));
    setFServiceMode(p.serviceMode || 'EXTERNAL');
    setFEnabled(p.enabled !== false);
    setFAllowTools(p.allowTools !== false);
    setFUseStreaming(Boolean(p.useStreaming));
    setFAllowLocalHttp(Boolean(p.allowLocalHttp));
    setFAutoConsent(p.autoEgressConsent !== false);
    setFTimeoutMs(Number(p.timeoutMs || 120000));
    setFMaxOutputTokens(Number(p.maxOutputTokens || 2048));
    setFBudgetLimitCalls(p.budgetLimitCalls === null || p.budgetLimitCalls === undefined ? null : Number(p.budgetLimitCalls));
    setFPurpose(p.purpose || 'CHAT');
    // Never prefill existing credential or masked secret into input
    setApiKey('');
    setPersistCredential(p.credentialStorage !== 'SESSION_ONLY');
    setModalOpen(true);
  };

  const handleSaveProfile = async () => {
    if (!fName.trim() || !fModel.trim() || !fBaseUrl.trim()) {
      message.warning('请完整填写名称、模型 model 与服务地址 baseUrl');
      return;
    }
    setSaving(true);
    try {
      const profile: Record<string, any> = {
        name: fName.trim(),
        baseUrl: fBaseUrl.trim(),
        model: fModel.trim(),
        serviceMode: fServiceMode,
        enabled: fEnabled,
        allowTools: fAllowTools,
        useStreaming: fUseStreaming,
        allowLocalHttp: fAllowLocalHttp,
        autoEgressConsent: fAutoConsent,
        timeoutMs: Number(fTimeoutMs || 120000),
        maxOutputTokens: Number(fMaxOutputTokens || 2048),
        budgetLimitCalls: fBudgetLimitCalls && Number(fBudgetLimitCalls) > 0 ? Number(fBudgetLimitCalls) : null,
        purpose: fPurpose
      };
      if (fId) profile.id = fId;
      await callApi(() => window.studyAPI.ai.saveProfile({
        profile,
        apiKey: apiKey.trim() ? apiKey.trim() : undefined,
        persistCredential
      }));
      setApiKey('');
      setModalOpen(false);
      message.success('模型配置已保存（凭据不回显；留空的新密钥不会覆盖已存凭据）');
      await loadAll();
    } catch (err) {
      message.error(`保存失败：${friendlyError(err)}`);
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (p?: any, fromModal = false) => {
    setTestModal({ title: p ? `测试连接：${p.name}` : '测试连接（当前表单草稿）', loading: true });
    if (p) setTestBusyId(p.id);
    try {
      const payload: any = fromModal
        ? {
            profile: {
              ...(fId ? { id: fId } : {}), name: fName.trim() || '未命名测试', baseUrl: fBaseUrl.trim(), model: fModel.trim(),
              serviceMode: fServiceMode, allowLocalHttp: fAllowLocalHttp, timeoutMs: Number(fTimeoutMs || 120000),
              maxOutputTokens: Number(fMaxOutputTokens || 2048), allowTools: fAllowTools, useStreaming: fUseStreaming, purpose: fPurpose
            },
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
          }
        : { profileId: p.id };
      const res = await callApi<any>(() => window.studyAPI.ai.test(payload));
      setTestModal({ title: p ? `测试连接：${p.name}` : '测试连接（当前表单草稿）', loading: false, result: res });
      if (!fromModal) await loadAll();
    } catch (err) {
      setTestModal({ title: p ? `测试连接：${p.name}` : '测试连接（当前表单草稿）', loading: false, error: friendlyError(err) });
    } finally {
      setTestBusyId(null);
    }
  };

  const serviceTag = (mode: string) => {
    if (mode === 'LOCAL_APPROVED') return <Tag color="blue">本机 LOCAL_APPROVED</Tag>;
    if (mode === 'INTRANET_APPROVED') return <Tag color="cyan">内网 INTRANET_APPROVED</Tag>;
    return <Tag color="orange">外部 EXTERNAL</Tag>;
  };

  const columns: any[] = [
    { title: '名称', key: 'name', width: 170, render: (_: any, p: any) => <div><div style={{ fontWeight: 600 }}>{p.name}</div><code style={{ fontSize: 10, color: '#94a3b8' }}>{p.id}</code></div> },
    { title: '模型 model', dataIndex: 'model', width: 150 },
    { title: '服务类型', key: 'mode', width: 170, render: (_: any, p: any) => serviceTag(p.serviceMode) },
    { title: '服务地址 baseUrl', dataIndex: 'baseUrl', width: 230, render: (u: string) => <code style={{ fontSize: 11 }}>{u || '—'}</code> },
    { title: '工具调用 allowTools', key: 'tools', width: 100, render: (_: any, p: any) => (p.allowTools ? <Tag color="green">允许</Tag> : <Tag>关闭</Tag>) },
    {
      title: '对话出站授权', key: 'autoConsent', width: 150,
      render: (_: any, p: any) => p.id === 'local-deterministic'
        ? <Tag>不联网</Tag>
        : p.autoEgressConsent !== false
          ? <Tag color="green">直接回答（已预授权）</Tag>
          : <Tag color="orange">每次弹窗确认</Tag>
    },
    {
      title: '凭据状态', key: 'cred', width: 180,
      render: (_: any, p: any) => p.hasCredential
        ? (p.credentialStorage === 'DPAPI' ? <Tag color="green">已保存（DPAPI 系统保护）</Tag> : p.credentialStorage === 'SESSION_ONLY' ? <Tag color="orange">仅本次会话（内存）</Tag> : <Tag color="green">已配置凭据</Tag>)
        : <span style={{ fontSize: 12, color: '#64748b' }}>无凭据（本地免密可留空）</span>
    },
    {
      title: '额度（已用/上限）', key: 'budget', width: 130,
      render: (_: any, p: any) => p.budgetLimitCalls !== null && p.budgetLimitCalls !== undefined ? `${p.callsUsed ?? 0} / ${p.budgetLimitCalls}` : `${p.callsUsed ?? 0}（不限）`
    },
    {
      title: '最近测试', key: 'lastTest', width: 220,
      render: (_: any, p: any) => p.lastTest ? (
        <Space size={4} wrap>
          <Tag color={p.lastTest.ok ? 'green' : 'red'}>{p.lastTest.ok ? '测试正常' : '测试失败'}</Tag>
          <span style={{ fontSize: 11 }} title={p.lastTest.message}>{p.lastTest.latencyMs ? `${p.lastTest.latencyMs}ms ` : ''}{String(p.lastTest.message || '').slice(0, 30)}</span>
        </Space>
      ) : <span style={{ fontSize: 12, color: '#94a3b8' }}>未测试</span>
    },
    {
      title: '操作', key: 'op', width: 240,
      render: (_: any, p: any) => p.id === 'local-deterministic' ? (
        <span style={{ fontSize: 12, color: '#16a34a' }}>内置离线规则查询，无需密钥，不调外部模型</span>
      ) : (
        <Space size={4} wrap>
          <Button size="small" onClick={() => void handleTest(p)} loading={testBusyId === p.id}>测试连接</Button>
          <Button size="small" type="link" onClick={() => openEditModal(p)}>编辑</Button>
          <Popconfirm title="确认删除该模型配置？" description="已保存的凭据也会一并清理。" onConfirm={async () => {
            try {
              await callApi(() => window.studyAPI.ai.deleteProfile({ profileId: p.id }));
              message.success('已删除模型配置');
              await loadAll();
            } catch (err) { message.error(friendlyError(err)); }
          }}>
            <Button size="small" danger type="link">删除</Button>
          </Popconfirm>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="ai-profiles-settings">
      <Card size="small" style={{ marginBottom: 12 }}>
        <Space size={12} wrap>
          <strong>AI 助手总开关</strong>
          <Switch checked={aiEnabled} loading={aiToggleBusy} aria-label="AI助手总开关" onChange={(c) => void handleToggleAi(c)} />
          <Tag color={aiEnabled ? 'green' : 'default'}>{aiEnabled ? '已启用' : '已关闭'}</Tag>
          <span style={{ fontSize: 12, color: '#64748b' }}>关闭 AI 或断网不影响导入、查询、统计、导出、备份；本地确定性助手完全离线运行。</span>
        </Space>
      </Card>

      <Card
        size="small" title="模型服务配置（凭据不回显）"
        extra={<Button type="primary" size="small" data-testid="ai-add-profile-btn" onClick={openNewModal}>新增/编辑模型配置</Button>}
      >
        {error ? <Alert type="error" showIcon message="模型列表读取失败" description={error} style={{ marginBottom: 10 }} /> : null}
        <Table size="small" rowKey="id" columns={columns} dataSource={profiles} loading={loading} scroll={{ x: 'max-content' }} pagination={false} />
      </Card>

      <Modal
        title={fId ? '编辑模型配置' : '新增模型配置'} open={modalOpen}
        onCancel={() => { if (!saving) setModalOpen(false); }}
        onOk={() => void handleSaveProfile()} confirmLoading={saving} okText="保存模型配置" width={680}
        okButtonProps={{ 'data-testid': 'ai-profile-save-btn' } as any}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Space wrap size={10}>
            <span>名称 <Input size="small" aria-label="模型配置名称" style={{ width: 200, marginLeft: 4 }} value={fName} onChange={(e) => setFName(e.target.value)} placeholder="如 本地 Ollama 模型" /></span>
            <span>模型 model <Input size="small" aria-label="模型model" style={{ width: 200, marginLeft: 4 }} value={fModel} onChange={(e) => setFModel(e.target.value)} placeholder="如 qwen2.5:7b" /></span>
          </Space>
          <div>
            <div>服务地址 baseUrl（OpenAI 兼容接口）</div>
            <Input aria-label="模型baseUrl" value={fBaseUrl} onChange={(e) => setFBaseUrl(e.target.value)} placeholder="http://127.0.0.1:11434/v1 或 https://..." />
          </div>
          <div>
            <div>服务类型 serviceMode</div>
            <Radio.Group value={fServiceMode} onChange={(e) => setFServiceMode(e.target.value)} aria-label="服务类型">
              <Radio value="LOCAL_APPROVED">LOCAL_APPROVED 本机获准服务</Radio>
              <Radio value="INTRANET_APPROVED">INTRANET_APPROVED 内网获准服务</Radio>
              <Radio value="EXTERNAL">EXTERNAL 外部服务（需学校许可与授权）</Radio>
            </Radio.Group>
          </div>
          <Space wrap size={18}>
            <span>启用配置 <Switch size="small" checked={fEnabled} onChange={setFEnabled} aria-label="启用模型配置" /></span>
            <span>allowTools 工具调用 <Switch size="small" checked={fAllowTools} onChange={setFAllowTools} aria-label="allowTools" /></span>
            <span>useStreaming 流式 <Switch size="small" checked={fUseStreaming} onChange={setFUseStreaming} aria-label="useStreaming" /></span>
          </Space>
          <Space wrap size={18}>
            <span>
              对话直接回答（不再逐次弹窗审批）
              <Switch size="small" style={{ marginLeft: 6 }} checked={fAutoConsent} onChange={setFAutoConsent} aria-label="autoEgressConsent" data-testid="ai-profile-auto-consent" />
            </span>
          </Space>
          <div style={{ fontSize: 11, color: '#64748b' }}>
            开启后，AI 对话会直接用该模型回答，不再每次弹出出站授权确认；仍然只发送脱敏问题文本、匿名引用的聚合统计/个人明细（仅限当前查询范围），并保留 origin 钉住、预算、本地证据核验与只读工具白名单。关闭则恢复“每次提问前弹窗确认”。
          </div>
          <Checkbox checked={fAllowLocalHttp} onChange={(e) => setFAllowLocalHttp(e.target.checked)} aria-label="allowLocalHttp">
            allowLocalHttp：允许内网/本机 HTTP 明文连接（仅本机或内网 HTTP 必须显式勾选）
          </Checkbox>
          <Space wrap size={14}>
            <span>timeoutMs <InputNumber size="small" min={100} max={300000} style={{ width: 115 }} value={fTimeoutMs} onChange={(v) => setFTimeoutMs(Number(v || 120000))} /></span>
            <span>maxOutputTokens <InputNumber size="small" min={64} max={32768} style={{ width: 105 }} value={fMaxOutputTokens} onChange={(v) => setFMaxOutputTokens(Number(v || 2048))} /></span>
            <span>budgetLimitCalls <InputNumber size="small" min={1} placeholder="留空不限" style={{ width: 100 }} value={fBudgetLimitCalls ?? undefined} onChange={(v) => setFBudgetLimitCalls(v === null || v === undefined ? null : Number(v))} /></span>
            <span>purpose
              <Select size="small" style={{ width: 110 }} aria-label="模型用途purpose" value={fPurpose} onChange={(v) => setFPurpose(v)}
                options={[{ value: 'CHAT', label: 'CHAT 对话' }, { value: 'TAGGING', label: 'TAGGING 标注' }, { value: 'REPORT', label: 'REPORT 报告' }]} />
            </span>
          </Space>
          <div>
            <div>新密钥 apiKey（绝不回填已存密钥；本地免密可留空）</div>
            <Input.Password
              aria-label="新密钥apiKey" placeholder="留空则保留已存凭据；本地免密服务可留空"
              value={apiKey} onChange={(e) => setApiKey(e.target.value)} autoComplete="new-password"
            />
          </div>
          <Checkbox checked={persistCredential} onChange={(e) => setPersistCredential(e.target.checked)} aria-label="持久保存凭据">
            persistCredential：使用 Windows 系统 DPAPI 持久保护凭据（关闭则仅本次会话内存保存）
          </Checkbox>
          <div>
            <Button size="small" onClick={() => void handleTest(undefined, true)} loading={Boolean(testModal?.loading)}>
              测试当前表单连接（固定 ping，不发学生数据）
            </Button>
          </div>
        </Space>
      </Modal>

      <Modal
        title={testModal?.title || '测试结果'} open={Boolean(testModal)} onCancel={() => setTestModal(null)}
        footer={<Button type="primary" onClick={() => setTestModal(null)}>关闭</Button>}
      >
        {testModal?.loading ? <div>正在发送固定 ping 与能力探测请求（不会发送任何学生数据）…</div> : testModal?.error ? (
          <Alert type="error" showIcon message="连接测试未完成" description={testModal.error} />
        ) : testModal?.result ? (
          <Space direction="vertical" size={8} style={{ width: '100%' }}>
            <Alert
              type={testModal.result.ok ? 'success' : 'error'} showIcon
              message={testModal.result.ok ? '模型连接测试通过' : '模型连接测试未通过'}
              description={testModal.result.message || ''}
            />
            <div>ok：{String(testModal.result.ok)}；latencyMs：{testModal.result.latencyMs ?? '—'}；toolsSupported：{String(testModal.result.toolsSupported ?? '—')}</div>
            <div style={{ fontSize: 12, color: '#64748b' }}>说明：测试只发送固定 ping 探测与工具能力探测，不发送任何学生姓名、成绩或题干材料。</div>
          </Space>
        ) : null}
      </Modal>
      {SELECT_COMMON ? null : null}
    </div>
  );
}
