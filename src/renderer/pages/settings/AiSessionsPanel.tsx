import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Drawer, Input, Modal, Pagination, Popconfirm, Space, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { friendlyError, formatDateTime } from '../../utils/format';

export function AiSessionsPanel() {
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [sessions, setSessions] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearAllOpen, setClearAllOpen] = useState(false);
  const [clearAllBusy, setClearAllBusy] = useState(false);
  const [clearAllError, setClearAllError] = useState<string | null>(null);

  const [renameTarget, setRenameTarget] = useState<any | null>(null);
  const [renameTitle, setRenameTitle] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);

  const [viewSession, setViewSession] = useState<any | null>(null);
  const [messages, setMessages] = useState<any[]>([]);
  const [msgTotal, setMsgTotal] = useState(0);
  const [msgPage, setMsgPage] = useState(1);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgError, setMsgError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const loadSessions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.ai.listSessions({
        ...(search ? { search: search.slice(0, 100) } : {}), limit: 200
      }));
      setSessions(Array.isArray(res) ? res : (Array.isArray(res?.items) ? res.items : []));
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, [search]);

  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const loadMessages = useCallback(async (sessionId: string, page: number) => {
    setMsgLoading(true);
    setMsgError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.ai.listMessages({ sessionId, page, pageSize: 50 }));
      setMessages(Array.isArray(res?.items) ? res.items : []);
      setMsgTotal(Number(res?.total || 0));
    } catch (err) {
      setMsgError(friendlyError(err));
    } finally {
      setMsgLoading(false);
    }
  }, []);

  const openMessages = (s: any) => {
    setViewSession(s);
    setMsgPage(1);
    setMessages([]);
    void loadMessages(String(s.id), 1);
  };

  const submitRename = async () => {
    if (!renameTarget) return;
    if (!renameTitle.trim()) { message.warning('会话名称不能为空'); return; }
    setRenameSaving(true);
    try {
      await callApi(() => window.studyAPI.ai.renameSession({ sessionId: String(renameTarget.id), title: renameTitle.trim().slice(0, 80) }));
      message.success('会话已重命名');
      setRenameTarget(null);
      await loadSessions();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setRenameSaving(false);
    }
  };

  const deleteSession = async (s: any) => {
    const sid = String(s.id);
    setBusyId(sid);
    try {
      const res = await callApi<any>(async () => window.studyAPI.ai.clearHistory({
        sessionId: sid, scope: 'SESSION', confirm: true,
        guard: await newWriteGuard('删除单个AI会话历史')
      }));
      message.success(`已删除该会话（消息 ${res?.deletedMessages ?? 0} 条、证据 ${res?.deletedEvidence ?? 0} 条）；成绩与跟进记录未改变`);
      if (viewSession && String(viewSession.id) === sid) setViewSession(null);
      await loadSessions();
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') message.warning('数据版本刚发生变化，请重试删除');
      else message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleClearAll = async () => {
    setClearAllBusy(true);
    setClearAllError(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.ai.clearHistory({
        scope: 'ALL', confirm: true,
        guard: await newWriteGuard('清空当前工作区AI会话历史')
      }));
      setViewSession(null);
      setClearAllOpen(false);
      message.success(`已清理 ${res?.deletedSessions ?? 0} 个会话、${res?.deletedMessages ?? 0} 条消息；业务数据未改变`);
      await loadSessions();
    } catch (err) {
      setClearAllError(friendlyError(err));
    } finally {
      setClearAllBusy(false);
    }
  };

  return (
    <Card
      size="small" title="本地 AI 会话历史与清理（T11-04）"
      extra={
        <Space wrap>
          <Button size="small" loading={loading} onClick={() => void loadSessions()}>刷新会话</Button>
          <Button size="small" danger disabled={!sessions.length} onClick={() => { setClearAllError(null); setClearAllOpen(true); }} data-testid="ai-clear-all-btn">清空本工作区 AI 会话</Button>
        </Space>
      }
      style={{ marginTop: 12 }}
    >
      <Space wrap style={{ marginBottom: 10 }}>
        <Input
          allowClear style={{ width: 280 }} placeholder="按会话标题搜索本地历史"
          aria-label="搜索AI会话" value={searchInput} onChange={(e) => setSearchInput(e.target.value)}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>模型额度与成本以各配置的「调用次数上限 / 已用次数」实际统计为准，系统不虚构金额费用。</Typography.Text>
      </Space>
      {error ? <Alert type="error" showIcon message="读取 AI 会话失败" description={error} style={{ marginBottom: 10 }} action={<Button size="small" onClick={() => void loadSessions()}>重试</Button>} /> : null}
      {sessions.length ? (
        <Space direction="vertical" style={{ width: '100%' }} size={8}>
          {sessions.map((s: any) => (
            <Card size="small" type="inner" key={String(s.id)}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <div style={{ minWidth: 220 }}>
                  <Typography.Text strong>{s.title || '未命名会话'}</Typography.Text>
                  <div style={{ fontSize: 12, color: '#64748b' }}>
                    消息 {s.messageCount ?? 0} 条 · 更新于 {formatDateTime(s.updatedAt || s.updated_at)}
                    {s.context?.pageId ? <Tag style={{ marginLeft: 6 }}>来源页面：{s.context.pageId}</Tag> : null}
                  </div>
                </div>
                <Space size={4} wrap>
                  <Button size="small" onClick={() => openMessages(s)}>查看消息</Button>
                  <Button size="small" onClick={() => { setRenameTarget(s); setRenameTitle(String(s.title || '')); }}>重命名</Button>
                  <Popconfirm title="删除该会话的全部消息与证据？" description="不会影响成绩或正式跟进记录。" onConfirm={() => void deleteSession(s)}>
                    <Button size="small" danger loading={busyId === String(s.id)}>删除</Button>
                  </Popconfirm>
                </Space>
              </div>
            </Card>
          ))}
        </Space>
      ) : (
        <div style={{ padding: '16px 0', color: '#64748b' }}>{loading ? '正在读取会话…' : '暂无本地 AI 会话记录'}</div>
      )}

      <Modal
        title="确认清空当前工作区全部 AI 会话历史？" open={clearAllOpen}
        onCancel={() => { if (!clearAllBusy) setClearAllOpen(false); }}
        onOk={() => void handleClearAll()} confirmLoading={clearAllBusy}
        okText="确认清空" okButtonProps={{ danger: true }} cancelText="取消"
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <p style={{ margin: 0 }}>将取消相关进行中的 AI 运行，并删除当前工作区的本地会话、消息、AI 证据缓存、关联草稿及会话授权记录。</p>
          <p style={{ margin: 0 }}><strong>不会删除学生成绩、考试、映射规则、报告快照或正式教学跟进记录。</strong></p>
          {clearAllError ? <Alert type="error" showIcon message="清理未完成" description={clearAllError} /> : null}
        </Space>
      </Modal>

      <Modal
        title="重命名会话" open={Boolean(renameTarget)}
        onCancel={() => { if (!renameSaving) setRenameTarget(null); }}
        onOk={() => void submitRename()} confirmLoading={renameSaving} okText="保存名称"
      >
        <Input maxLength={80} value={renameTitle} onChange={(e) => setRenameTitle(e.target.value)} placeholder="输入不超过 80 字的会话名称" aria-label="新会话名称" onPressEnter={() => void submitRename()} />
      </Modal>

      <Drawer
        title={`会话消息：${viewSession?.title || viewSession?.id || ''}`} width={720}
        open={Boolean(viewSession)} onClose={() => setViewSession(null)}
      >
        {msgError ? <Alert type="error" showIcon message="消息读取失败" description={msgError} style={{ marginBottom: 10 }} /> : null}
        {msgLoading ? <div style={{ padding: 24 }}>正在读取本地消息…</div> : messages.length ? (
          <Space direction="vertical" style={{ width: '100%' }} size={10}>
            {messages.map((m: any) => {
              const role = String(m.role || '').toLowerCase();
              const text = m.localContent || m.sanitizedContent || m.content || '';
              return (
                <Card size="small" key={String(m.id)} style={{ background: role === 'user' ? '#f0f7ff' : '#fff' }}>
                  <Space size={8} wrap style={{ marginBottom: 6 }}>
                    <Tag color={role === 'user' ? 'blue' : role === 'assistant' ? 'green' : 'default'}>{role === 'user' ? '教师' : role === 'assistant' ? 'AI 助手' : m.role}</Tag>
                    {m.dataRevision !== undefined && m.dataRevision !== null ? <span style={{ fontSize: 11, color: '#64748b' }}>依据 R{m.dataRevision}</span> : null}
                    <span style={{ fontSize: 11, color: '#94a3b8' }}>{formatDateTime(m.createdAt || m.created_at)}</span>
                  </Space>
                  <div style={{ whiteSpace: 'pre-wrap', fontSize: 13, wordBreak: 'break-word' }}>{String(text)}</div>
                </Card>
              );
            })}
            <Pagination size="small" current={msgPage} pageSize={50} total={msgTotal} onChange={(p) => { setMsgPage(p); if (viewSession) void loadMessages(String(viewSession.id), p); }} style={{ alignSelf: 'flex-end' }} />
          </Space>
        ) : <Typography.Text type="secondary">该会话暂无消息</Typography.Text>}
      </Drawer>
    </Card>
  );
}
