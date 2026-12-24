import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Alert, Button, Checkbox, Collapse, Input, Modal, Select, Space, Spin, Switch, Tag, Typography, message } from 'antd';
import { DeleteOutlined, PlusOutlined, RobotOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import type { AIRequest, AIRunEvent, EvidenceCard, PageContext } from '../../../shared/contracts/ai';
import { callApi } from '../../api';
import { useContextStore } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import { V2PageHeader, SectionCard, Pill } from '../../components/history-ui';
import { DiagnosticTaskDrawer, type DiagnosticTask } from '../../components/DiagnosticTaskDrawer';
import { tokens } from '../../theme/tokens';
import {
  AnswerNotices, AssistantErrorNotice, BlockView, CATEGORY_LABELS, EvidenceCardView, EvidenceDetailModal, eventReducer, isModelFailureLimitation, type ChatEntry
} from '../../features/ai-panel/GlobalAIAssistant';

export function AssistantPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const scope = useHistoryScope({ requireExam: false });
  const workspaceId = useContextStore((s) => s.workspaceId);
  const currentRevision = useContextStore((s) => s.dataRevision);
  const urlStudentId = searchParams.get('studentId') || '';
  const urlExamId = searchParams.get('examId') || '';

  const [profiles, setProfiles] = useState<any[]>([]);
  const [profileId, setProfileId] = useState<string>(() => {
    try { return localStorage.getItem('studytrack.ai.profileId') || 'local-deterministic'; } catch { return 'local-deterministic'; }
  });
  const [aiStatus, setAiStatus] = useState<any>(null);
  const [aiRuntime, setAiRuntime] = useState<{ engine: string; defaultEngine: string } | null>(null);
  const [sessions, setSessions] = useState<any[]>([]);
  const [sessionSearch, setSessionSearch] = useState('');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionRef = useRef<string | null>(null);
  sessionRef.current = sessionId;
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [scopeSelection, setScopeSelection] = useState<'PAGE' | 'STUDENT' | 'CLASS' | 'EXAM' | 'WORKSPACE'>('PAGE');
  const [pinned, setPinned] = useState(false);
  const [detailCard, setDetailCard] = useState<{ card: EvidenceCard; runId?: string } | null>(null);
  const [draft, setDraft] = useState<{ open: boolean; draftId?: string; kind?: 'REPORT' | 'FOLLOWUP'; body: string; state?: string; busy?: boolean }>({ open: false, body: '' });
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const [tasks, setTasks] = useState<DiagnosticTask[]>([]);
  const [diagTaskId, setDiagTaskId] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);

  const runToEntry = useRef<Map<string, string>>(new Map());
  const pendingByRun = useRef<Map<string, AIRunEvent[]>>(new Map());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const entriesRef = useRef<ChatEntry[]>(entries);
  entriesRef.current = entries;
  const lastTargetRef = useRef<string>('');
  const targetKey = [urlStudentId || '', scope.classId || '', scope.examId || ''].join('|');

  const snapshot: PageContext = useMemo(() => ({
    pageId: urlStudentId ? 'student-detail' : urlExamId ? 'exam-detail' : 'dashboard',
    workspaceId: workspaceId && workspaceId !== 'initializing' ? workspaceId : 'initializing',
    ...(scope.classId ? { classId: scope.classId } : {}),
    ...(urlExamId || scope.examId ? { examId: urlExamId || scope.examId || undefined } : {}),
    ...(urlStudentId ? { studentId: urlStudentId } : {}),
    subjectCode: 'history',
    metricCode: 'subject:history:raw',
    filters: {},
    dataRevision: currentRevision,
    capturedAt: new Date().toISOString()
  }), [urlStudentId, urlExamId, scope.classId, scope.examId, workspaceId, currentRevision]);

  const overviewQ = useQuery({
    queryKey: ['history', 'assistantOverview', scope.examId, scope.classId, currentRevision],
    enabled: Boolean(scope.examId),
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.historyExamOverview({ examId: scope.examId as string, classId: scope.classId || undefined }))
  });

  const applyEvent = useCallback((ev: AIRunEvent) => {
    const existingId = runToEntry.current.get(ev.runId);
    if (!existingId) {
      const buf = pendingByRun.current.get(ev.runId) || [];
      buf.push(ev);
      pendingByRun.current.set(ev.runId, buf);
      return;
    }
    setEntries((prev) => prev.map((e) => (e.id === existingId ? eventReducer(e, ev) : e)));
  }, []);

  useEffect(() => {
    const unsub = window.studyAPI?.events?.onAIRunEvent((ev) => applyEvent(ev));
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [applyEvent]);

  useEffect(() => { if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight; }, [entries]);

  const refreshAi = useCallback(async () => {
    try {
      const [p, st, tk] = await Promise.all([
        callApi<any[]>(() => window.studyAPI.ai.listProfiles()),
        callApi<any>(() => window.studyAPI.ai.getStatus()),
        callApi<DiagnosticTask[]>(() => window.studyAPI.ai.listDiagnosticTasks({ limit: 10 })).catch(() => [])
      ]);
      setProfiles(Array.isArray(p) ? p : []);
      setTasks(Array.isArray(tk) ? tk : []);
      setAiStatus(st);
      if (typeof st?.runtimeEngine === 'string') setAiRuntime({ engine: st.runtimeEngine, defaultEngine: 'langchain' });
    } catch { /* non-fatal */ }
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const list = await callApi<any[]>(() => window.studyAPI.ai.listSessions({ search: sessionSearch || undefined, limit: 80 }));
      setSessions(Array.isArray(list) ? list : []);
    } catch { setSessions([]); }
  }, [sessionSearch]);

  useEffect(() => { void refreshAi(); }, [refreshAi]);
  useEffect(() => { void loadSessions(); }, [loadSessions]);

  const profileOptions = useMemo(() => {
    const list = profiles.length ? profiles : [{ id: 'local-deterministic', name: '本地检索助手', model: 'local-deterministic', serviceMode: 'LOCAL_APPROVED', hasCredential: false }];
    return list.map((p: any) => ({
      value: p.id,
      label: p.id === 'local-deterministic'
        ? '本地检索助手（离线·全量数据问答）'
        : `${p.name || p.model} [${p.serviceMode === 'EXTERNAL' ? '外部' : p.serviceMode === 'INTRANET_APPROVED' ? '内网' : '本机'}]${!p.hasCredential && p.serviceMode === 'EXTERNAL' ? '（未配密钥）' : ''}`
    }));
  }, [profiles]);
  const selectedProfile = useMemo(() => profiles.find((p: any) => p.id === profileId) || (profileId === 'local-deterministic' ? { id: 'local-deterministic', model: 'local-deterministic' } : null), [profiles, profileId]);
  const isLocalDeterministic = profileId === 'local-deterministic' || selectedProfile?.model === 'local-deterministic';
  const aiDisabled = Boolean(aiStatus?.disabled);

  const ensureSession = async (ctx: PageContext): Promise<string> => {
    if (sessionRef.current) return sessionRef.current;
    const r = await callApi<{ sessionId: string }>(() => window.studyAPI.ai.openSession({ context: ctx, scopeMode: pinned ? 'PINNED' : 'FOLLOW_PAGE' }));
    sessionRef.current = r.sessionId;
    setSessionId(r.sessionId);
    void loadSessions();
    return r.sessionId;
  };

  const sendText = async (text: string) => {
    const clean = text.trim();
    if (!clean || aiDisabled) return;
    if (workspaceId === 'initializing') { message.warning('本地工作区正在初始化，请稍候再发送'); return; }
    if (entries.some((e) => e.pending)) return;
    const ctx: PageContext = { ...snapshot, capturedAt: new Date().toISOString() };
    lastTargetRef.current = targetKey;
    const clientRequestId = crypto.randomUUID();
    const userId = `u-${clientRequestId}`;
    const assistantId = `a-${clientRequestId}`;
    const pinnedIds = pinned && (urlStudentId || ctx.studentId) ? [urlStudentId || ctx.studentId!] : undefined;
    setEntries((prev) => [
      ...prev,
      { id: userId, role: 'user', text: clean, blocks: [], cards: [], warnings: [] },
      { id: assistantId, role: 'assistant', text: clean, originalQuestion: clean, clientRequestId, pending: true, stateLabel: '正在核对范围与对象…', blocks: [], cards: [], warnings: [], dataRevision: ctx.dataRevision }
    ]);
    setInput('');
    try {
      const sid = await ensureSession(ctx);
      const req: AIRequest = {
        sessionId: sid, clientRequestId, userText: clean, contextSnapshot: ctx,
        scopeSelection, scopeMode: pinned ? 'PINNED' : scopeSelection === 'PAGE' ? 'FOLLOW_PAGE' : 'EXPLICIT_QUERY',
        ...(pinnedIds ? { pinnedIds } : {}), dataRevision: ctx.dataRevision, providerProfileId: profileId
      };
      const r = await callApi<{ runId: string }>(() => window.studyAPI.ai.send(req));
      runToEntry.current.set(r.runId, assistantId);
      setEntries((prev) => prev.map((e) => (e.id === assistantId ? { ...e, runId: r.runId } : e)));
      const buffered = pendingByRun.current.get(r.runId) || [];
      pendingByRun.current.delete(r.runId);
      for (const ev of buffered) applyEvent(ev);
    } catch (err) {
      setEntries((prev) => prev.map((e) => (e.id === assistantId ? { ...e, pending: false, error: { code: 'IO_ERROR', message: err instanceof Error ? err.message : String(err) }, stateLabel: '未完成' } : e)));
    }
  };

  const stopRun = async (entry: ChatEntry) => {
    if (!entry.runId) return;
    try { await callApi(() => window.studyAPI.ai.cancel({ runId: entry.runId })); } catch { /* ignore */ }
  };

  const newSession = () => {
    sessionRef.current = null;
    setSessionId(null);
    setEntries([]);
    lastTargetRef.current = '';
    runToEntry.current.clear();
    pendingByRun.current.clear();
  };

  const openSession = async (s: any) => {
    try {
      const r = await callApi<{ items: any[] }>(() => window.studyAPI.ai.listMessages({ sessionId: s.id, page: 1, pageSize: 100 }));
      const loaded: ChatEntry[] = [];
      for (const m of (r.items || [])) {
        const rev = m.dataRevision ?? undefined;
        if (m.role === 'USER') {
          loaded.push({ id: String(m.id), role: 'user', text: String(m.localContent || m.sanitizedContent || m.content || ''), blocks: [], cards: [], warnings: [], dataRevision: rev });
          continue;
        }
        let snap: any = null;
        try {
          const ctx = typeof m.contextSnapshotJson === 'string' ? JSON.parse(m.contextSnapshotJson) : m.contextSnapshotJson;
          snap = ctx && typeof ctx === 'object' ? ctx.uiSnapshot : null;
        } catch { snap = null; }
        let ctx: any = null;
        try { ctx = typeof m.contextSnapshotJson === 'string' ? JSON.parse(m.contextSnapshotJson) : m.contextSnapshotJson; } catch { ctx = null; }
        const hasBlocks = snap && Array.isArray(snap.blocks) && snap.blocks.length > 0;
        const stale = rev !== undefined && currentRevision > rev;
        const runId = String(ctx?.runId || snap?.runId || '') || undefined;
        if (hasBlocks) {
          loaded.push({
            id: String(m.id), role: 'assistant', text: '', dataRevision: rev,
            ...(runId ? { runId } : {}),
            blocks: snap.blocks, cards: Array.isArray(snap.cards) ? snap.cards : [],
            warnings: stale ? ['历史消息按当时数据版本保留；如需当前数据请重新提问或点击“按最新数据重问”。'] : [],
            source: snap.source === 'MODEL' || snap.source === 'LOCAL_DETERMINISTIC' ? snap.source : undefined,
            stateLabel: stale ? '历史会话记录（数据已更新）' : '历史会话记录',
            finalStatus: m.status
          });
        } else {
          loaded.push({
            id: String(m.id), role: 'assistant', text: '', dataRevision: rev,
            blocks: m.localContent || m.content ? [{ type: 'narrative', title: '历史会话记录（截至当时数据版本）', content: String(m.localContent || m.content), factRefs: [], verification: 'INTERPRETATION' }] : [],
            cards: [],
            warnings: stale ? ['历史消息按当时数据版本保留；如需当前数据请重新提问。'] : [],
            stateLabel: '历史会话记录'
          });
        }
      }
      sessionRef.current = s.id;
      setSessionId(s.id);
      setEntries(loaded);
      lastTargetRef.current = targetKey;
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
  };

  const resolveClarification = async (entry: ChatEntry, alias: string) => {
    if (!entry.clarification) return;
    const token = entry.clarification.token;
    setEntries((prev) => prev.map((e) => (e.id === entry.id ? { ...e, clarification: undefined, pending: true, stateLabel: '已确认对象，继续查询…' } : e)));
    try { await callApi(() => window.studyAPI.ai.resolveClarification({ clarificationToken: token, selectedAlias: alias, runId: entry.runId })); }
    catch (err) { setEntries((prev) => prev.map((e) => (e.id === entry.id ? { ...e, pending: false, error: { code: 'IO_ERROR', message: err instanceof Error ? err.message : String(err) } } : e))); }
  };

  const decideConsent = async (entry: ChatEntry, decision: 'APPROVE' | 'REJECT') => {
    if (!entry.consent) return;
    const { token, checked } = entry.consent;
    setEntries((prev) => prev.map((e) => (e.id === entry.id ? { ...e, consent: undefined, pending: decision === 'APPROVE', stateLabel: decision === 'APPROVE' ? '已批准所选范围，开始受控查询…' : '已拒绝出站授权' } : e)));
    try { await callApi(() => window.studyAPI.ai.authorize({ consentToken: token, decision, categories: checked })); }
    catch (err) { setEntries((prev) => prev.map((e) => (e.id === entry.id ? { ...e, pending: false, error: { code: 'IO_ERROR', message: err instanceof Error ? err.message : String(err) } } : e))); }
  };

  const openEvidenceDetail = (card: EvidenceCard, runId?: string) => {
    const rid = runId || entries.find((e) => e.cards.some((c) => c.evidenceId === card.evidenceId))?.runId;
    setDetailCard({ card, ...(rid ? { runId: rid } : {}) });
  };

  const openDraft = async (kind: 'REPORT' | 'FOLLOWUP') => {
    const evidenceIds = [...new Set(entries.flatMap((e) => e.cards.map((c) => c.evidenceId)))].slice(0, 50);
    setDraft({ open: true, body: '', kind, busy: true, state: 'DRAFT' });
    try {
      const res = await callApi<any>(() => window.studyAPI.ai.createDraft({
        kind, ...(sessionId ? { sessionId } : {}), ...(evidenceIds.length ? { evidenceIds } : {}),
        useModel: false, title: kind === 'FOLLOWUP' ? '教学跟进草稿' : '历史讲评报告草稿'
      }));
      setDraft({ open: true, draftId: res.draftId, kind, body: res.body || '', state: res.state || 'DRAFT' });
    } catch (err) {
      setDraft({ open: false, body: '' });
      message.error(err instanceof Error ? err.message : String(err));
    }
  };

  const saveDraft = async () => {
    if (!draft.draftId) return;
    setDraft((d) => ({ ...d, busy: true }));
    try { await callApi(() => window.studyAPI.ai.editDraft({ draftId: draft.draftId!, body: draft.body })); message.success('草稿修改已保存（仅本地草稿，不写入正式业务记录）'); }
    catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setDraft((d) => ({ ...d, busy: false })); }
  };
  const confirmDraft = async () => {
    if (!draft.draftId) return;
    setDraft((d) => ({ ...d, busy: true }));
    try {
      await callApi(() => window.studyAPI.ai.editDraft({ draftId: draft.draftId!, body: draft.body }));
      await callApi(() => window.studyAPI.ai.confirmDraft({ draftId: draft.draftId! }));
      message.success('草稿已由教师确认；仍需在对应正式业务页面保存，系统不会自动写入正式报告或跟进');
      setDraft({ open: false, body: '' });
    } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
    finally { setDraft((d) => ({ ...d, busy: false })); }
  };
  const discardDraft = async () => {
    if (!draft.draftId) { setDraft({ open: false, body: '' }); return; }
    try { await callApi(() => window.studyAPI.ai.discardDraft({ draftId: draft.draftId! })); } catch { /* ignore */ }
    setDraft({ open: false, body: '' });
  };

  const examples = useMemo(() => {
    if (urlStudentId) return ['查看他的历史成绩和趋势', '他哪道题失分最多？', '他的跟进记录有哪些？', '根据当前证据生成一份跟进草稿'];
    if (scope.examId) {
      const ov: any = overviewQ.data;
      const list = ['这次考试整体情况', '这次历史均分是多少，实际参加多少人？', '最难的题是哪几道', '这次历史前5名是谁'];
      if (ov?.comparison?.available) list.push('比较最近两次历史考试，列出退步最大的5人，并说明谁不可比');
      const qCount = Number(ov?.practice?.questionCount ?? 0);
      if (ov && (ov.practice?.questionStatus === 'NONE' || qCount === 0)) list.push('这场考试还没有逐题数据，如何补充历史逐题分析表？');
      else if (qCount > 0) list.push('这次历史哪道题失分最多');
      list.push('有哪些知识点标签', '有哪些教学跟进', '如何导入一份历史成绩单？');
      return list;
    }
    return ['工作区数据总览', '最近一次考试整体情况', '这次历史前5名是谁', '最难的题是哪几道', '有哪些教学跟进', '如何导入一份历史成绩单？'];
  }, [urlStudentId, scope.examId, overviewQ.data]);

  const anyPending = entries.some((e) => e.pending);
  const targetChanged = entries.length > 0 && Boolean(lastTargetRef.current) && lastTargetRef.current !== targetKey;
  const targetDesc = [
    `班级：${scope.className}`,
    scope.examName ? `考试：${scope.examName}` : null,
    urlStudentId ? '当前学生' : null
  ].filter(Boolean).join(' · ');

  return (
    <div data-testid="assistant-page">
      <V2PageHeader
        title="AI 助教"
        description={<>正在分析：{targetDesc} · 历史。只读查询，数字事实由本地证据模板核验；未经教师确认不写入任何正式记录。</>}
        actions={
          <>
            <Pill tone={isLocalDeterministic ? 'info' : 'ok'}>{isLocalDeterministic ? '本地确定性检索 · 不联网' : (aiRuntime?.engine === 'legacy' ? '兼容模式(legacy)' : 'LangChain 受控工具编排')}</Pill>
            <Button onClick={() => navigate('/settings?tab=ai')}>模型设置</Button>
            <Button onClick={() => setSessionsOpen((v) => !v)}>{sessionsOpen ? '隐藏会话列表' : '显示会话列表'}</Button>
          </>
        }
      />
      {aiDisabled ? (
        <Alert
          type="warning" showIcon message="AI 功能已禁用"
          description="可在设置 → AI 模型中重新启用；非 AI 业务（导入、统计、导出、备份）不受影响。"
          style={{ marginBottom: 12 }}
          action={
            <Button
              size="small" type="primary"
              onClick={async () => {
                try {
                  await callApi(() => window.studyAPI.ai.setEnabled({ enabled: true }));
                  message.success('AI 功能已启用（本地检索助手离线可用）');
                  await refreshAi();
                } catch (err) { message.error(err instanceof Error ? err.message : String(err)); }
              }}
            >启用 AI</Button>
          }
        />
      ) : null}

      <div style={{ display: 'grid', gridTemplateColumns: sessionsOpen ? '260px minmax(0, 1fr)' : 'minmax(0, 1fr)', gap: 12, height: 'calc(100vh - 190px)', minHeight: 520 }}>
        {sessionsOpen ? (
          <SectionCard
            title={<span>会话历史</span>}
            extra={<Button size="small" type="primary" icon={<PlusOutlined />} onClick={newSession} data-testid="assistant-new-session">新建</Button>}
            bodyStyle={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 8, height: 'calc(100% - 46px)', overflow: 'hidden' }}
          >
            <Input.Search size="small" allowClear placeholder="按主题搜索会话" value={sessionSearch} onChange={(e) => setSessionSearch(e.target.value)} onSearch={() => void loadSessions()} />
            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
              {sessions.length === 0 ? <div style={{ fontSize: 12, color: tokens.color.textMuted, padding: 8 }}>暂无历史会话。发送问题后会自动保存在本机。</div> : null}
              {sessions.map((s: any) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => void openSession(s)}
                  style={{
                    textAlign: 'left', border: `1px solid ${sessionId === s.id ? tokens.color.primary : tokens.color.border}`,
                    background: sessionId === s.id ? tokens.color.infoBg : '#fff', borderRadius: 8, padding: '8px 10px', cursor: 'pointer'
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 600, color: tokens.color.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.title || '未命名会话'}</div>
                  <div style={{ fontSize: 11, color: tokens.color.textMuted, marginTop: 2 }}>消息 {s.messageCount ?? '—'} · {String(s.updatedAt || '').replace('T', ' ').slice(5, 16)}</div>
                </button>
              ))}
            </div>
            {tasks.length > 0 ? (
              <div style={{ borderTop: `1px solid ${tokens.color.border}`, paddingTop: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: tokens.color.textSecondary, marginBottom: 4 }}>教学诊断任务（可恢复）</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 150, overflowY: 'auto' }}>
                  {tasks.map((t) => (
                    <button key={t.id} type="button" onClick={() => { setDiagTaskId(t.id); setDiagOpen(true); }} data-testid={`diag-task-${t.id}`}
                      style={{ textAlign: 'left', border: `1px solid ${tokens.color.border}`, background: '#fff', borderRadius: 6, padding: '5px 7px', cursor: 'pointer', fontSize: 11 }}>
                      <div style={{ fontWeight: 600, color: tokens.color.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</div>
                      <div style={{ color: t.status === 'AWAITING_REVIEW' ? tokens.color.warning : t.status === 'APPROVED' ? tokens.color.success : tokens.color.textMuted }}>
                        {t.status === 'AWAITING_REVIEW' ? '待审核' : t.status === 'APPROVED' ? '已确认' : t.status === 'REJECTED' ? '已拒绝' : t.status === 'STALE' ? '数据已更新·需重开' : t.status === 'FAILED' ? '失败' : t.status === 'RUNNING' ? '运行中' : '已取消'}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <Button size="small" danger icon={<DeleteOutlined />} onClick={async () => {
              if (!window.confirm('确认清理本地保留的全部 AI 会话与诊断任务 checkpoint？业务成绩与跟进数据不受影响。')) return;
              await callApi(() => window.studyAPI.ai.clearHistory({ scope: 'ALL', confirm: true }));
              await callApi(() => window.studyAPI.ai.clearDiagnosticTasks()).catch(() => undefined);
              newSession(); await loadSessions(); await refreshAi();
            }}>清空本地会话</Button>
          </SectionCard>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, background: tokens.color.bgSurface, border: `1px solid ${tokens.color.border}`, borderRadius: tokens.radius.md, boxShadow: tokens.shadow.card, overflow: 'hidden' }}>
          <div style={{ padding: '10px 14px', borderBottom: `1px solid ${tokens.color.border}`, background: tokens.color.bgSubtle }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <Space size={6} wrap>
                <RobotOutlined style={{ color: tokens.color.accent }} />
                <strong style={{ fontSize: 14 }}>{sessionId ? '会话进行中' : '新会话'}</strong>
                <Tag color="teal" style={{ marginInlineEnd: 0 }}>历史</Tag>
                {scope.classId ? <Tag style={{ marginInlineEnd: 0 }}>{scope.className}</Tag> : null}
                {scope.examName ? <Tag style={{ marginInlineEnd: 0 }}>{scope.examName}</Tag> : null}
                {urlStudentId ? <Tag color="purple" style={{ marginInlineEnd: 0 }}>当前学生</Tag> : null}
                <span style={{ fontSize: 11, color: tokens.color.textMuted }}>数据版本 R{currentRevision} · 发送时冻结范围</span>
              </Space>
              <Collapse
                ghost size="small"
                items={[{
                  key: 'adv', label: <span style={{ fontSize: 12 }}>高级：模型与查询范围</span>,
                  children: (
                    <Space direction="vertical" size={8} style={{ minWidth: 280 }}>
                      <div>
                        <div style={{ fontSize: 11, color: tokens.color.textMuted, marginBottom: 4 }}>回答引擎 / 模型</div>
                        <Select
                          size="small" style={{ width: '100%' }} value={profileId}
                          options={profileOptions}
                          onChange={(v) => { setProfileId(v); try { localStorage.setItem('studytrack.ai.profileId', v); } catch { /* ignore */ } }}
                          data-testid="ai-profile-select"
                        />
                      </div>
                      <div>
                        <div style={{ fontSize: 11, color: tokens.color.textMuted, marginBottom: 4 }}>查询范围</div>
                        <Select
                          size="small" style={{ width: '100%' }} value={scopeSelection}
                          onChange={(v) => setScopeSelection(v as typeof scopeSelection)}
                          options={[
                            { value: 'PAGE', label: '当前页面对象' }, { value: 'STUDENT', label: '当前学生' }, { value: 'CLASS', label: '当前班级' }, { value: 'EXAM', label: '当前考试' }, { value: 'WORKSPACE', label: '授权工作区' }
                          ]}
                        />
                      </div>
                      <Space size={6}>
                        <Switch size="small" checked={pinned} onChange={setPinned} /> <span style={{ fontSize: 12 }}>锁定当前学生对象（切换页面时不静默换人）</span>
                      </Space>
                      <div style={{ fontSize: 11, color: tokens.color.textMuted }}>
                        {isLocalDeterministic
                          ? '本地检索助手：0 网络外发，可检索工作区全部业务数据（考试/学生/班级/试题/知识点/跟进/报告/导入/AI 记录）并回答操作指南；数字均来自本地已核查事实表，结果标注“本地确定性·非大模型”。'
                          : '模型型对话：已在模型配置中授权“对话直接回答”，可直接提问无需逐次审批；只发送脱敏问题与匿名引用数据（受范围、预算、只读工具与本地证据核验约束）。如需每次弹窗确认，可在“模型设置”关闭“对话直接回答”。'}
                      </div>
                    </Space>
                  )
                }]}
              />
            </div>
          </div>

          {targetChanged ? (
            <div
              data-testid="ai-target-changed"
              style={{ padding: '6px 14px', fontSize: 12, color: '#52657a', background: '#f7f9fc', borderBottom: `1px solid ${tokens.color.border}` }}
            >
              当前对象已切换为：{targetDesc}。发送时将按新对象查询并冻结范围；如需保留原对象上下文，请点击“新建会话”。
            </div>
          ) : null}
          <div ref={scrollRef} data-testid="assistant-messages" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 16px', background: '#fbfcfe' }}>
            {entries.length === 0 ? (
              <div style={{ padding: '16px 4px' }}>
                <Typography.Text strong style={{ color: tokens.color.primary, fontSize: 15 }}>可以直接问整个软件里的数据和操作</Typography.Text>
                <div style={{ fontSize: 12, color: tokens.color.textSecondary, margin: '6px 0 12px', lineHeight: 1.7 }}>
                  支持考试 / 学生 / 班级 / 试题与逐题 / 知识点与题型 / 教学跟进 / 报告 / 导入记录 / AI 会话与草稿的全量检索与提问，也可以问如何导入成绩单、建考试、导出报告等操作指南。支持多轮追问、事实与解释分离、证据下钻；不会修改成绩、删除考试或导出全库。{isLocalDeterministic ? '当前为本地确定性检索模式：不联网、不冒充大模型。' : ''}
                </div>
                <Space wrap size={8}>
                  {examples.map((q) => <Button key={q} size="small" onClick={() => void sendText(q)}>{q}</Button>)}
                </Space>
              </div>
            ) : null}

            {entries.map((e) => {
              if (e.role === 'user') {
                return (
                  <div key={e.id} style={{ display: 'flex', justifyContent: 'flex-end', margin: '8px 0' }}>
                    <div style={{ maxWidth: '82%', background: tokens.color.primary, color: '#fff', padding: '8px 12px', borderRadius: 10, fontSize: 13, whiteSpace: 'pre-wrap' }}>{e.text}</div>
                  </div>
                );
              }
              const isStale = e.dataRevision !== undefined && currentRevision > e.dataRevision && !e.pending;
              return (
                <div key={e.id} data-testid="ai-assistant-message" style={{ margin: '8px 0 14px', background: '#fff', border: `1px solid ${tokens.color.border}`, borderRadius: 10, padding: '10px 12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Space size={6} wrap>
                      {e.pending ? <Spin size="small" /> : null}
                      <span style={{ fontSize: 12, fontWeight: 600, color: e.state === 'CANCELLED' ? tokens.color.textSecondary : tokens.color.primary }}>{e.stateLabel || (e.pending ? '处理中…' : '已完成')}</span>
                      {e.source === 'LOCAL_DETERMINISTIC' ? <Pill tone="info">本地确定性 · 非大模型</Pill> : e.source === 'MODEL' ? (e.error ? <Pill tone="neutral">本地检索结果</Pill> : <Pill tone="ok">模型解释 · 本地核验</Pill>) : null}
                      {e.dataRevision !== undefined ? <span style={{ fontSize: 11, color: tokens.color.textMuted }}>数据截至 R{e.dataRevision}</span> : null}
                      {e.usage ? <span style={{ fontSize: 11, color: tokens.color.textMuted }}>Tokens {e.usage.promptTokens}+{e.usage.completionTokens}</span> : null}
                    </Space>
                    <Space size={6}>
                      {!e.pending && !e.error ? (
                        <>
                          <Button size="small" onClick={() => void openDraft('FOLLOWUP')} data-testid="ai-draft-followup">生成跟进草稿</Button>
                          <Button size="small" onClick={() => void openDraft('REPORT')} data-testid="ai-draft-report">生成讲评草稿</Button>
                        </>
                      ) : null}
                      {e.pending ? <Button size="small" danger icon={<StopOutlined />} onClick={() => void stopRun(e)} data-testid="ai-stop-btn">停止</Button> : null}
                    </Space>
                  </div>

                  {isStale ? (
                    <div style={{ marginTop: 6, fontSize: 11.5, color: '#64748b', background: '#f8fafc', border: '1px solid #eef2f6', borderLeft: '3px solid #d6b46a', borderRadius: 6, padding: '5px 9px', lineHeight: 1.65 }}>
                      数据已更新（当前 R{currentRevision}，本回答截至 R{e.dataRevision}），旧结果不冒充当前统计。
                      <Button size="small" type="link" style={{ padding: '0 4px', fontSize: 11.5 }} onClick={() => void sendText(e.originalQuestion || e.text)}>按最新数据重问</Button>
                    </div>
                  ) : null}
                  {e.clarification ? (
                    <div data-testid="ai-clarification" style={{ marginTop: 8, border: '1px solid #93c5fd', background: '#eff6ff', borderRadius: 8, padding: 8 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>请确认要查询的对象（名称只在本地显示）：</div>
                      <Space wrap size={6}>
                        {e.clarification.options.map((opt) => <Button key={opt.alias} size="small" onClick={() => void resolveClarification(e, opt.alias)}>{opt.label}</Button>)}
                      </Space>
                    </div>
                  ) : null}
                  {e.consent ? (
                    <div data-testid="ai-consent-card" style={{ marginTop: 8, border: '1px solid #f5c26b', background: '#fffbeb', borderRadius: 8, padding: 10 }}>
                      <div style={{ fontSize: 12, fontWeight: 600, color: '#92400e' }}>外部模型出站数据授权确认（当前 0 字节外发）</div>
                      <div style={{ fontSize: 12, marginTop: 4 }}>目标主机：<strong>{e.consent.targetHost}</strong></div>
                      <div style={{ fontSize: 12, marginTop: 4, whiteSpace: 'pre-wrap' }}>{e.consent.scopeSummary}</div>
                      <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
                        {e.consent.categories.map((cat) => (
                          <Checkbox key={cat} checked={e.consent!.checked.includes(cat)} onChange={(ev) => {
                            setEntries((prev) => prev.map((x) => x.id === e.id && x.consent ? { ...x, consent: { ...x.consent, checked: ev.target.checked ? [...x.consent.checked, cat] : x.consent.checked.filter((c) => c !== cat) } } : x));
                          }}><span style={{ fontSize: 12 }}>{CATEGORY_LABELS[cat] || cat}</span></Checkbox>
                        ))}
                      </div>
                      <Space style={{ marginTop: 8 }}>
                        <Button size="small" type="primary" disabled={e.consent.checked.length === 0} onClick={() => void decideConsent(e, 'APPROVE')}>批准所选范围并继续</Button>
                        <Button size="small" onClick={() => void decideConsent(e, 'REJECT')}>拒绝（不外发）</Button>
                      </Space>
                    </div>
                  ) : null}
                  {e.warnings.length > 0 ? <AnswerNotices warnings={e.warnings} /> : null}
                  {!e.pending && (e.toolLogs?.length || 0) > 0 ? (
                    <Collapse
                      size="small" ghost style={{ marginTop: 4 }}
                      items={[{
                        key: 'tools',
                        label: <span style={{ fontSize: 11, color: tokens.color.textMuted }}>查看检索步骤（{e.toolLogs!.length}）</span>,
                        children: <div style={{ fontSize: 11, color: tokens.color.textSecondary, display: 'flex', flexDirection: 'column', gap: 2 }}>{e.toolLogs!.slice(-12).map((t, i) => <div key={i}>· {t.tool}：{t.message}</div>)}</div>
                      }]}
                    />
                  ) : null}
                  {e.blocks.filter((b) => !(e.error && isModelFailureLimitation(b))).map((b, i) => <BlockView key={`${e.id}-b-${i}`} b={b} />)}
                  {e.cards.length > 0 ? (
                    <Collapse
                      size="small" ghost style={{ marginTop: 6, background: '#fafbfe', borderRadius: 6 }}
                      items={[{
                        key: 'cards',
                        label: <span style={{ fontSize: 12, fontWeight: 600, color: tokens.color.primary }}>可核查证据（{e.cards.length}）</span>,
                        children: <div>{e.cards.map((c) => <EvidenceCardView key={c.evidenceId} card={c} onOpenDetail={(card) => void openEvidenceDetail(card, e.runId)} />)}</div>
                      }]}
                    />
                  ) : null}
                  {e.error ? <AssistantErrorNotice error={e.error} hasBlocks={e.blocks.length > 0} hint="可改用本地检索助手，或在“高级 → 回答引擎”切换模型后重试。" /> : null}
                </div>
              );
            })}
          </div>

          <div style={{ padding: '10px 14px', borderTop: `1px solid ${tokens.color.border}`, background: '#fff' }}>
            <Input.TextArea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder={aiDisabled ? 'AI 已禁用（请到设置页启用）' : '直接问任何数据或操作问题，例如“最难的题是哪几道”“如何导入历史成绩单”，Enter 发送 / Shift+Enter 换行'}
              autoSize={{ minRows: 1, maxRows: 4 }}
              disabled={aiDisabled}
              data-testid="ai-input"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendText(input); }
              }}
            />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 6 }}>
              <span style={{ fontSize: 11, color: tokens.color.textMuted }}>只读工具 · 不改成绩 · 事实与建议分离 · 不自动写入正式记录</span>
              <Space size={6}>
                {anyPending ? <Button size="small" danger icon={<StopOutlined />} onClick={() => { for (const e of entries) if (e.pending) void stopRun(e); }}>全部停止</Button> : null}
                <Button size="small" type="primary" icon={<SendOutlined />} disabled={!input.trim() || anyPending || aiDisabled} onClick={() => void sendText(input)} data-testid="ai-send-btn">发送</Button>
              </Space>
            </div>
          </div>
        </div>
      </div>

      <Modal
        title="教师审阅草稿（不会自动写入正式业务记录）"
        open={draft.open}
        onCancel={() => void discardDraft()}
        width={760}
        footer={
          <Space>
            <Button onClick={() => void discardDraft()}>放弃草稿</Button>
            <Button loading={draft.busy} onClick={() => void saveDraft()}>保存修改</Button>
            <Button type="primary" loading={draft.busy} onClick={() => void confirmDraft()}>教师确认草稿</Button>
          </Space>
        }
        destroyOnHidden
      >
        {draft.busy && !draft.body ? <div style={{ padding: 24, textAlign: 'center' }}>正在基于已核查证据生成草稿…</div> : (
          <>
            <Alert type="info" showIcon style={{ marginBottom: 8 }} message={`${draft.kind === 'FOLLOWUP' ? '教学跟进草稿' : '讲评报告草稿'} · 仅引用本次会话已核查的本地证据，需教师编辑并正式保存`} />
            <Input.TextArea rows={16} value={draft.body} onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))} data-testid="ai-draft-body" />
          </>
        )}
      </Modal>

      <DiagnosticTaskDrawer
        taskId={diagTaskId} open={diagOpen} allowCreateFollowup
        onClose={() => { setDiagOpen(false); void refreshAi(); }}
        onChanged={(t) => { setTasks((prev) => prev.map((x) => x.id === t.id ? t : x)); void refreshAi(); }}
      />

      <EvidenceDetailModal target={detailCard} onClose={() => setDetailCard(null)} />
    </div>
  );
}
