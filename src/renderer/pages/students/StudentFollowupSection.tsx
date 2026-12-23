import { useState } from 'react';
import { Alert, Button, Card, Input, Modal, Select, Space, Tag, Typography, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { callApi, newWriteGuard } from '../../api';
import { DirectionCell, QueryState, StatusTag } from '../../components/common';
import { useContextStore } from '../../stores/context';
import { formatNum, formatDateTime, friendlyError, statusLabel } from '../../utils/format';
import type { ScopeType } from '../../../shared/contracts/domain';

function isStaleRevision(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: string }).code === 'STALE_REVISION');
}

const ENTRY_KIND_LABEL: Record<string, string> = { ACTION: '指导行动', OBSERVATION: '观察记录', REVIEW: '复查记录' };

export function StudentFollowupSection(props: {
  studentId: string;
  classId?: string | null;
  defaultExamId?: string | null;
  examOptions: Array<{ value: string; label: string }>;
}) {
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [metricRef, setMetricRef] = useState('subject:math:raw');
  const [targetKind, setTargetKind] = useState<'POINTS' | 'SCORE_RATE' | 'RANK'>('POINTS');
  const [targetDirection, setTargetDirection] = useState('IMPROVE');
  const [targetValue, setTargetValue] = useState('');
  const [rankScope, setRankScope] = useState<ScopeType>('SCHOOL');
  const [baseExamId, setBaseExamId] = useState('');
  const [reviewExamId, setReviewExamId] = useState('');
  const [reason, setReason] = useState('');

  const [entryTarget, setEntryTarget] = useState<any | null>(null);
  const [entryKind, setEntryKind] = useState<'ACTION' | 'OBSERVATION'>('ACTION');
  const [entryText, setEntryText] = useState('');

  const [reviewTarget, setReviewTarget] = useState<any | null>(null);
  const [reviewData, setReviewData] = useState<any | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [decisionReason, setDecisionReason] = useState('');

  const [saving, setSaving] = useState(false);

  const listQ = useQuery({
    queryKey: ['followups', 'student', props.studentId],
    enabled: Boolean(props.studentId),
    queryFn: () => callApi<any>(() => window.studyAPI.followups.list({ studentId: props.studentId, state: 'ALL', page: 1, pageSize: 20 }))
  });

  const items: any[] = listQ.data?.items || [];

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
    setMetricRef('subject:math:raw');
    setTargetKind('POINTS');
    setTargetDirection('IMPROVE');
    setTargetValue('');
    setRankScope('SCHOOL');
    setBaseExamId(props.defaultExamId || props.examOptions[props.examOptions.length - 1]?.value || '');
    setReviewExamId('');
    setReason('');
    setCreateOpen(true);
  };

  const submitCreate = async () => {
    if (!metricRef.trim()) {
      message.warning('请填写关注目标指标 metricRef');
      return;
    }
    if (reason.trim().length < 2) {
      message.warning('请填写至少 2 个字的关注原因');
      return;
    }
    const tv = targetValue.trim() === '' ? null : Number(targetValue);
    if (tv !== null && !Number.isFinite(tv)) {
      message.warning('目标值须为有效数字');
      return;
    }
    const target: Record<string, unknown> = { kind: targetKind, direction: targetDirection };
    if (tv !== null) target.targetValue = tv;
    if (baseExamId) target.baselineExamId = baseExamId;
    if (reviewExamId) target.reviewExamId = reviewExamId;
    if (targetKind === 'RANK') target.rankScope = rankScope;
    const subMatch = metricRef.trim().match(/^subject:([^:]+):/);
    if (subMatch?.[1]) target.subjectCode = subMatch[1];

    setSaving(true);
    try {
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.followups.create({
        data: {
          studentId: props.studentId,
          classId: props.classId || undefined,
          examId: baseExamId || props.defaultExamId || undefined,
          metricRef: metricRef.trim(),
          reason: reason.trim(),
          target,
          source: 'MANUAL'
        },
        guard
      }));
      await afterMutation(res);
      message.success('已创建教师关注与阶段目标');
      setCreateOpen(false);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const submitEntry = async () => {
    if (!entryTarget) return;
    if (!entryText.trim()) {
      message.warning('请填写指导/观察内容');
      return;
    }
    setSaving(true);
    try {
      const guard = await newWriteGuard();
      const res = await callApi<any>(() => window.studyAPI.followups.addEntry({
        followupId: entryTarget.id,
        kind: entryKind,
        text: entryText.trim(),
        guard
      }));
      await afterMutation(res);
      message.success('已添加跟进记录');
      setEntryTarget(null);
      setEntryText('');
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const openReview = async (f: any) => {
    setReviewTarget(f);
    setReviewData(null);
    setDecisionReason('教师根据复查证据确认后续处理');
    setReviewLoading(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.followups.review({ followupId: f.id }));
      setReviewData(res);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setReviewLoading(false);
    }
  };

  const submitDecision = async (state: 'RESOLVED' | 'OPEN') => {
    if (!reviewTarget) return;
    if (decisionReason.trim().length < 2) {
      message.warning('请填写至少 2 个字的教师确认原因');
      return;
    }
    setSaving(true);
    try {
      const guard = await newWriteGuard(decisionReason.trim());
      const res = await callApi<any>(() => window.studyAPI.followups.updateState({
        followupId: reviewTarget.id,
        state,
        note: decisionReason.trim(),
        guard
      }));
      await afterMutation(res);
      message.success(state === 'RESOLVED' ? '已由教师确认改善结束' : '已设为继续跟进');
      setReviewTarget(null);
      setReviewData(null);
    } catch (err) {
      await handleErr(err);
    } finally {
      setSaving(false);
    }
  };

  const cmp = reviewData?.comparison;
  const fmtCmpVal = (v: number | null | undefined, unit: string) => {
    if (v === null || v === undefined) return '—';
    if (unit === 'rank') return String(Math.round(v));
    if (unit === 'percent' || unit === 'pp') return `${formatNum(v, 1)}%`;
    return `${formatNum(v, 2)} 分`;
  };

  return (
    <Card
      size="small"
      title="教学跟进（FR-PER-10：教师确认闭环，绝不自动关闭）"
      style={{ marginBottom: 12 }}
      extra={<Button type="primary" size="small" data-testid="followup-create-btn" onClick={openCreate}>新建关注与目标</Button>}
    >
      {listQ.error ? (
        <Alert
          type="error" showIcon message="跟进列表读取失败" description={friendlyError(listQ.error)}
          action={<Button size="small" onClick={() => void listQ.refetch()}>重试</Button>} style={{ marginBottom: 10 }}
        />
      ) : null}

      <QueryState
        loading={listQ.isLoading}
        error={null}
        empty={!listQ.isLoading && !listQ.error && items.length === 0}
        emptyText="当前尚无该生的教师正式关注事项。自动关注信号不会自动转成正式跟进；可点击右上“新建关注与目标”创建。"
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {items.map((f) => (
            <Card key={f.id} size="small" type="inner" style={{ background: '#fcfdff' }}>
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space wrap size={8}>
                  <Tag color="blue">{f.metricRef}</Tag>
                  <StatusTag value={f.state} />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    创建 {formatDateTime(f.createdAt)} · 负责人 {f.ownerLabel || '班主任'}
                  </Typography.Text>
                </Space>
                <div style={{ fontSize: 13 }}><strong>关注原因：</strong>{f.reason}</div>
                <div style={{ fontSize: 12, color: '#475569' }}>
                  目标摘要：{f.target?.kind || '—'} · 目标值 {f.target?.targetValue ?? '未设'} · 方向 {f.target?.direction || '—'}
                  {f.target?.baselineExamId ? ` · 基线考试 ${f.target.baselineExamId.slice(0, 8)}…` : ''}
                  {f.target?.reviewExamId ? ` · 复查考试 ${f.target.reviewExamId.slice(0, 8)}…` : ''}
                </div>

                {f.reviewPreview?.message ? (
                  <Alert type={f.reviewPreview.state === 'READY_FOR_REVIEW' ? 'info' : 'warning'} showIcon message={f.reviewPreview.message} style={{ fontSize: 12 }} />
                ) : null}

                <div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 4 }}>跟进记录（entries：{f.entries?.length || 0}）</div>
                  {f.entries?.length ? (
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
                      {f.entries.map((e: any) => (
                        <li key={e.id} style={{ marginBottom: 2 }}>
                          <Tag style={{ fontSize: 11 }}>{ENTRY_KIND_LABEL[e.kind] || e.kind}</Tag>
                          <span style={{ color: '#64748b', marginRight: 6 }}>{e.entryDate}</span>
                          {e.text} <span style={{ color: '#94a3b8' }}>— {e.authorLabel}</span>
                        </li>
                      ))}
                    </ul>
                  ) : <Typography.Text type="secondary" style={{ fontSize: 12 }}>暂无指导记录</Typography.Text>}
                </div>

                <Space wrap>
                  <Button size="small" onClick={() => { setEntryTarget(f); setEntryKind('ACTION'); setEntryText(''); }}>添加指导记录</Button>
                  <Button size="small" type="link" onClick={() => void openReview(f)}>复查对比</Button>
                </Space>
              </Space>
            </Card>
          ))}
        </Space>
      </QueryState>

      {/* 新建关注与目标 */}
      <Modal
        title="新建关注与阶段目标"
        open={createOpen}
        onCancel={() => setCreateOpen(false)}
        onOk={() => void submitCreate()}
        okText="创建关注"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>目标指标 metricRef（如 subject:math:raw）</div>
            <Input aria-label="目标指标metricRef" value={metricRef} onChange={(e) => setMetricRef(e.target.value)} placeholder="subject:math:raw" />
          </div>
          <Space wrap size={12} style={{ width: '100%' }}>
            <div>
              <div style={{ marginBottom: 4 }}>目标类型</div>
              <Select
                aria-label="关注目标类型" showSearch optionFilterProp="label" style={{ width: 150 }} value={targetKind}
                onChange={(v) => setTargetKind(v)}
                options={[
                  { value: 'POINTS', label: '分数 POINTS' },
                  { value: 'SCORE_RATE', label: '得分率 SCORE_RATE' },
                  { value: 'RANK', label: '名次 RANK' }
                ]}
              />
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>目标方向</div>
              <Select
                aria-label="关注目标方向" showSearch optionFilterProp="label" style={{ width: 160 }} value={targetDirection}
                onChange={(v) => setTargetDirection(v)}
                options={[
                  { value: 'IMPROVE', label: '进步/提升 IMPROVE' },
                  { value: 'REACH', label: '达到目标 REACH' },
                  { value: 'DECLINE', label: '降低（如失分）DECLINE' }
                ]}
              />
            </div>
            <div>
              <div style={{ marginBottom: 4 }}>目标值/目标名次</div>
              <Input type="number" aria-label="目标值" style={{ width: 140 }} value={targetValue} onChange={(e) => setTargetValue(e.target.value)} placeholder="如 90 或名次 50" />
            </div>
          </Space>
          {targetKind === 'RANK' ? (
            <div>
              <div style={{ marginBottom: 4 }}>名次所属范围 rankScope（名次目标必填，不混范围）</div>
              <Select
                aria-label="目标排名范围" showSearch optionFilterProp="label" style={{ width: '100%' }} value={rankScope}
                onChange={(v) => setRankScope(v)}
                options={[
                  { value: 'CLASS', label: '班级 CLASS' }, { value: 'SCHOOL', label: '学校 SCHOOL' },
                  { value: 'DISTRICT', label: '区县 DISTRICT' }, { value: 'CITY', label: '市 CITY' }, { value: 'PROVINCE', label: '省 PROVINCE' }
                ]}
              />
            </div>
          ) : null}
          <div>
            <div style={{ marginBottom: 4 }}>基线考试</div>
            <Select
              aria-label="关注基线考试" showSearch optionFilterProp="label" allowClear placeholder="选择基线考试" style={{ width: '100%' }}
              value={baseExamId || undefined} onChange={(v) => setBaseExamId(v || '')} options={props.examOptions}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>复查考试（可选，留空则复查时取后续数据考试）</div>
            <Select
              aria-label="关注复查考试" showSearch optionFilterProp="label" allowClear placeholder="选择复查考试" style={{ width: '100%' }}
              value={reviewExamId || undefined} onChange={(v) => setReviewExamId(v || '')} options={props.examOptions}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>关注原因（必填）</div>
            <Input.TextArea rows={3} aria-label="关注原因输入" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="说明为什么关注该生该指标、课堂观察依据与阶段计划" />
          </div>
        </Space>
      </Modal>

      {/* 添加指导记录 */}
      <Modal
        title="添加指导 / 观察记录"
        open={Boolean(entryTarget)}
        onCancel={() => setEntryTarget(null)}
        onOk={() => void submitEntry()}
        okText="保存记录"
        cancelText="取消"
        confirmLoading={saving}
        destroyOnHidden
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <div>
            <div style={{ marginBottom: 4 }}>记录类型</div>
            <Select
              aria-label="跟进记录类型" showSearch optionFilterProp="label" style={{ width: '100%' }} value={entryKind}
              onChange={(v) => setEntryKind(v)}
              options={[{ value: 'ACTION', label: 'ACTION — 教师指导/干预行动' }, { value: 'OBSERVATION', label: 'OBSERVATION — 课堂/作业观察' }]}
            />
          </div>
          <div>
            <div style={{ marginBottom: 4 }}>具体内容</div>
            <Input.TextArea rows={4} aria-label="跟进记录内容" value={entryText} onChange={(e) => setEntryText(e.target.value)} placeholder="记录具体辅导措施、作业表现或课堂观察" />
          </div>
        </Space>
      </Modal>

      {/* 复查对比与教师确认 */}
      <Modal
        title="复查对比与教师状态确认"
        open={Boolean(reviewTarget)}
        onCancel={() => { setReviewTarget(null); setReviewData(null); }}
        footer={
          <Space wrap>
            <Button onClick={() => { setReviewTarget(null); setReviewData(null); }}>关闭（不改状态）</Button>
            <Button loading={saving} disabled={reviewLoading} onClick={() => void submitDecision('OPEN')}>继续跟进</Button>
            <Button type="primary" loading={saving} disabled={reviewLoading} onClick={() => void submitDecision('RESOLVED')}>确认改善结束</Button>
          </Space>
        }
        width={680}
        destroyOnHidden
      >
        <QueryState loading={reviewLoading} error={null} empty={!reviewLoading && !reviewData} emptyText="未获取到复查结果">
          {reviewData ? (
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              <Alert
                type={reviewData.sufficient ? 'info' : 'warning'} showIcon
                message={reviewData.sufficient ? '已具备前后可比数据（仍需教师决定是否结束）' : '数据不足或不可比（保持待教师复查）'}
                description={reviewData.message}
              />
              {cmp ? (
                <Card size="small" type="inner">
                  <Space direction="vertical" size={6} style={{ width: '100%' }}>
                    <div>基线考试：{reviewData.baselineExamId || '—'} → 复查考试：{reviewData.reviewExamId || '—'}</div>
                    <Space wrap size={16}>
                      <span>前次值：<strong>{fmtCmpVal(cmp.base?.value, cmp.base?.unit)}</strong></span>
                      <span>本次值：<strong>{fmtCmpVal(cmp.current?.value, cmp.current?.unit)}</strong></span>
                      <DirectionCell delta={cmp.delta} direction={cmp.direction} comparability={cmp.comparability} unit={cmp.unit} reasons={cmp.reasons} />
                    </Space>
                    <div style={{ fontSize: 12, color: '#475569' }}>
                      可比性：{statusLabel(cmp.comparability)} · reasons：{(reviewData.reasons || cmp.reasons || []).join('；') || '—'}
                    </div>
                  </Space>
                </Card>
              ) : null}
              <div>
                <div style={{ marginBottom: 4, fontWeight: 600 }}>教师确认原因（状态变更写入审计，系统绝不自动关闭）</div>
                <Input.TextArea rows={2} aria-label="跟进状态变更原因" value={decisionReason} onChange={(e) => setDecisionReason(e.target.value)} />
              </div>
            </Space>
          ) : null}
        </QueryState>
      </Modal>
    </Card>
  );
}
