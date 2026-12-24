import React, { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Drawer, Input, Space, Steps, Tag, message } from 'antd';
import { callApi } from '../api';
import { friendlyError } from '../utils/format';
import { tokens } from '../theme/tokens';
import { Pill, SectionCard } from './history-ui';

export interface DiagnosticTask {
  id: string; kind: 'EXAM_ANALYSIS' | 'FOLLOWUP_REVIEW'; title: string; status: string;
  createdAt: string; updatedAt: string; dataRevision: number; context: Record<string, any>;
  steps: Array<{ key: string; label: string; status: string; detail?: string }>;
  facts: Array<{ key: string; label: string; value: string }>;
  limitations: string[];
  draftBody: string;
  reviewDecision: 'APPROVED' | 'REJECTED' | null;
  reviewNote: string;
  followupId: string | null;
  error: string | null;
}

const STATUS_LABEL: Record<string, { text: string; tone: 'ok' | 'warn' | 'danger' | 'info' | 'neutral' }> = {
  RUNNING: { text: '运行中', tone: 'info' },
  AWAITING_REVIEW: { text: '等待教师审核', tone: 'warn' },
  APPROVED: { text: '教师已确认', tone: 'ok' },
  REJECTED: { text: '教师已拒绝', tone: 'neutral' },
  STALE: { text: '数据已更新·需重开', tone: 'warn' },
  FAILED: { text: '失败', tone: 'danger' },
  CANCELLED: { text: '已取消', tone: 'neutral' }
};

export function DiagnosticTaskDrawer(props: {
  taskId: string | null;
  open: boolean;
  onClose: () => void;
  onChanged?: (task: DiagnosticTask) => void;
  allowCreateFollowup?: boolean;
}) {
  const [task, setTask] = useState<DiagnosticTask | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [note, setNote] = useState('');
  const [createFollowup, setCreateFollowup] = useState(false);
  const [busy, setBusy] = useState<'approve' | 'reject' | 'cancel' | null>(null);

  useEffect(() => {
    if (!props.open || !props.taskId) { return; }
    let cancelled = false;
    setLoading(true); setError(null); setTask(null);
    callApi<DiagnosticTask>(() => window.studyAPI.ai.getDiagnosticTask({ taskId: props.taskId! }))
      .then((t) => {
        if (cancelled) return;
        setTask(t); setBody(t.draftBody || ''); setNote(t.reviewNote || ''); setCreateFollowup(false);
      })
      .catch((err) => { if (!cancelled) setError(friendlyError(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [props.open, props.taskId]);

  const decide = async (decision: 'APPROVED' | 'REJECTED') => {
    if (!task) return;
    if (decision === 'APPROVED' && body.trim().length < 10) { message.warning('请先审阅/编辑草稿（至少 10 个字）再确认'); return; }
    if (decision === 'REJECTED' && note.trim().length < 2) { message.warning('拒绝时请填写至少 2 个字的说明（写入本地任务记录）'); return; }
    setBusy(decision === 'APPROVED' ? 'approve' : 'reject'); setError(null);
    try {
      const updated = await callApi<DiagnosticTask>(() => window.studyAPI.ai.resumeDiagnosticTask({
        taskId: task.id, decision, note: note.trim(), ...(decision === 'APPROVED' ? { editedBody: body, ...(props.allowCreateFollowup && createFollowup ? { createFollowup: true } : {}) } : {})
      }));
      setTask(updated); setBody(updated.draftBody || body);
      message.success(decision === 'APPROVED' ? '已由教师确认草稿（如需正式业务记录请按提示操作）' : '已拒绝该草稿，未写入任何正式记录');
      props.onChanged?.(updated);
    } catch (err) {
      setError(friendlyError(err));
      try {
        const latest = await callApi<DiagnosticTask>(() => window.studyAPI.ai.getDiagnosticTask({ taskId: task.id }));
        setTask(latest);
      } catch { /* ignore */ }
    } finally { setBusy(null); }
  };

  const cancelTask = async () => {
    if (!task) return;
    setBusy('cancel');
    try {
      const updated = await callApi<DiagnosticTask>(() => window.studyAPI.ai.cancelDiagnosticTask({ taskId: task.id }));
      setTask(updated); props.onChanged?.(updated);
      message.info('已取消任务');
    } catch (err) { setError(friendlyError(err)); }
    finally { setBusy(null); }
  };

  const st = task ? (STATUS_LABEL[task.status] || { text: task.status, tone: 'neutral' as const }) : null;

  return (
    <Drawer
      title={task ? `教学诊断任务 · ${task.title}` : '教学诊断任务'}
      width={Math.min(760, typeof window !== 'undefined' ? window.innerWidth - 40 : 760)}
      open={props.open}
      onClose={props.onClose}
      destroyOnHidden
    >
      {loading ? <div style={{ padding: 30, textAlign: 'center' }}>正在读取本地任务状态与 checkpoint…</div> : error && !task ? <Alert type="error" showIcon message="读取任务失败" description={error} /> : task ? (
        <Space direction="vertical" size={12} style={{ width: '100%' }} data-testid="diagnostic-task-drawer">
          {error ? <Alert type="error" showIcon message={error} /> : null}
          <Space wrap>
            <Pill tone={st?.tone || 'neutral'}>{st?.text || task.status}</Pill>
            <span style={{ fontSize: 12, color: tokens.color.textMuted }}>{task.kind === 'EXAM_ANALYSIS' ? '考试讲评诊断 Graph' : '跟进复查诊断 Graph'} · 数据版本 R{task.dataRevision} · 更新 {String(task.updatedAt).replace('T', ' ').slice(0, 19)}</span>
          </Space>
          {task.status === 'STALE' ? <Alert type="warning" showIcon message="数据版本已变化，任务已暂停且不会用旧数据续跑" description={task.error || '请关闭后重新生成草稿，以基于最新数据重新查询、重新授权。'} /> : null}
          {task.status === 'FAILED' ? <Alert type="error" showIcon message="任务失败" description={task.error || '请稍后重试'} /> : null}
          {task.status === 'CANCELLED' ? <Alert type="info" showIcon message="任务已取消" description="本地 checkpoint 保留用于审计，可稍后清理；不会写入任何正式业务数据。" /> : null}

          <SectionCard title="执行步骤（LangGraph 状态）" bodyStyle={{ padding: 12 }}>
            <Steps
              direction="vertical"
              size="small"
              current={task.steps.length}
              items={task.steps.map((s) => ({
                title: s.label,
                status: s.status === 'DONE' ? 'finish' : s.status === 'SKIPPED' ? 'wait' : 'error',
                description: s.detail || (s.status === 'SKIPPED' ? '已按范围跳过' : undefined)
              }))}
            />
          </SectionCard>

          <SectionCard title={`已核查事实（${task.facts.length}）`} bodyStyle={{ padding: 12 }}>
            {task.facts.length === 0 ? <div style={{ fontSize: 13, color: tokens.color.textMuted }}>暂无事实记录。</div> : (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.8 }}>
                {task.facts.map((f) => <li key={f.key}><strong>{f.label}</strong>：{f.value}</li>)}
              </ul>
            )}
            {task.limitations.length ? (
              <div style={{ marginTop: 8, background: tokens.color.warningBg, borderRadius: 6, padding: '8px 10px', fontSize: 12, color: tokens.color.warning }}>
                {task.limitations.map((l, i) => <div key={i}>限制：{l}</div>)}
              </div>
            ) : null}
          </SectionCard>

          <SectionCard title="草稿（可编辑；教师确认前不生效）" bodyStyle={{ padding: 12 }}>
            <Input.TextArea
              rows={14}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              disabled={task.status !== 'AWAITING_REVIEW'}
              data-testid="diagnostic-draft-body"
            />
            {task.status === 'AWAITING_REVIEW' ? (
              <div style={{ marginTop: 10 }}>
                <Input.TextArea rows={2} placeholder="教师审核说明（拒绝时必填；确认时可填写后续行动）" value={note} onChange={(e) => setNote(e.target.value)} data-testid="diagnostic-review-note" />
                {props.allowCreateFollowup && task.kind === 'FOLLOWUP_REVIEW' ? (
                  <Checkbox style={{ marginTop: 8 }} checked={createFollowup} onChange={(e) => setCreateFollowup(e.target.checked)} data-testid="diagnostic-create-followup">
                    确认后同时生成一条正式教学跟进（来源：教师确认的 AI 复查草稿；不会自动关闭原跟进或修改成绩）
                  </Checkbox>
                ) : null}
                <Space wrap style={{ marginTop: 10 }}>
                  <Button type="primary" loading={busy === 'approve'} onClick={() => void decide('APPROVED')} data-testid="diagnostic-approve-btn">教师确认草稿</Button>
                  <Button danger loading={busy === 'reject'} onClick={() => void decide('REJECTED')} data-testid="diagnostic-reject-btn">拒绝（不写入）</Button>
                  <Button loading={busy === 'cancel'} onClick={() => void cancelTask()} data-testid="diagnostic-cancel-btn">取消任务</Button>
                </Space>
                <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8 }}>确认会再次校验数据版本；重复确认只生效一次；拒绝不写任何正式记录。即使确认，系统也不会自动改成绩或自动关闭跟进。</div>
              </div>
            ) : null}
            {task.status === 'APPROVED' ? (
              <Alert
                style={{ marginTop: 10 }} type="success" showIcon
                message="教师已确认草稿（本地已保存 CONFIRMED 状态的诊断草稿）"
                description={<div>{task.reviewNote ? <div>审核说明：{task.reviewNote}</div> : null}{task.followupId ? <div>已生成正式教学跟进：{task.followupId}（可在“教学跟进”查看）</div> : <div>如需正式业务记录，请到对应考试报告或教学跟进页面由教师保存。</div>}</div>}
              />
            ) : null}
            {task.status === 'REJECTED' ? <Alert style={{ marginTop: 10 }} type="info" showIcon message="教师已拒绝该草稿" description={task.reviewNote || '未写入任何正式业务数据。'} /> : null}
          </SectionCard>
          {task.reviewNote && task.status !== 'APPROVED' && task.status !== 'REJECTED' ? <Tag>历史审核说明：{task.reviewNote}</Tag> : null}
        </Space>
      ) : null}
    </Drawer>
  );
}
