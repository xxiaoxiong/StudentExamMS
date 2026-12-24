import React from 'react';
import { Alert, Button, Checkbox, Space, Table } from 'antd';
import { Pill, SectionCard } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';

export function StageConfirm(props: {
  preview: any;
  examName: string | null;
  className: string;
  kind: 'EXAM' | 'ROSTER';
  checked: boolean;
  setChecked: (v: boolean) => void;
  committing: boolean;
  error: string | null;
  stale: boolean;
  onCommit: () => void;
  onBack: () => void;
  onRepreview: () => void;
  onCancelAndBack: () => void;
}) {
  const p = props.preview;
  const changes = p.proposedChanges || {};
  const counts = p.candidateCounts || {};
  const sampleRows: any[] = Array.isArray(p.sampleRows) ? p.sampleRows.slice(0, 8) : [];
  const actionLabel: Record<string, string> = { INSERT: '新增', UPDATE: '更新', UNCHANGED: '未变化', SKIP: '跳过' };
  return (
    <div data-testid="import-stage-confirm">
      {props.error ? (
        <Alert
          type={props.stale ? 'warning' : 'error'} showIcon style={{ marginBottom: 12 }}
          message={props.stale ? '数据已更新或预览已过期，需要重新预览' : '提交未完成'}
          description={props.error}
          action={props.stale ? <Button size="small" type="primary" onClick={props.onRepreview} data-testid="import-repreview-btn">重新预览</Button> : undefined}
        />
      ) : null}

      <SectionCard title="确认本次写入的影响" style={{ marginBottom: 12 }} data-testid="import-impact-summary">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 10, marginBottom: 12 }}>
          <div style={{ background: tokens.color.successBg, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>预计新增</div>
            <div style={{ fontSize: 22, fontWeight: 700 }}>{changes.insert ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.infoBg, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>预计更新</div>
            <div style={{ fontSize: 22, fontWeight: 700 }}>{changes.update ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>保持不变（幂等）</div>
            <div style={{ fontSize: 22, fontWeight: 700 }}>{changes.unchanged ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.warningBg, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>跳过</div>
            <div style={{ fontSize: 22, fontWeight: 700 }}>{changes.skip ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>涉及学生</div>
            <div style={{ fontSize: 22, fontWeight: 700 }}>{p.affectedStudentCount ?? counts.participants ?? 0}</div>
          </div>
        </div>
        <div style={{ fontSize: 13, lineHeight: 1.85, color: tokens.color.textSecondary }}>
          <div><strong>导入类型：</strong>{props.kind === 'ROSTER' ? '学生名册' : '历史成绩单（仅历史字段参与分析）'}{props.kind === 'EXAM' ? <> ｜ <strong>目标考试：</strong>{props.examName || '—'}</> : null} ｜ <strong>班级：</strong>{props.className}</div>
          <div><strong>识别内容：</strong>学生候选 {counts.participants ?? 0}、历史分数 {counts.scores ?? 0}、排名 {counts.ranks ?? 0}、逐题 {counts.questions ?? 0}、逐题得分 {counts.questionScores ?? 0}；文件 {p.fileCount ?? 0} 个。</div>
          <div><strong>提示与异常：</strong>阻断 {p.issueCounts?.blocker ?? 0}、提示 {p.issueCounts?.warning ?? 0}。阻断必须为 0 才能提交。</div>
          <div style={{ color: tokens.color.textMuted }}>确认后将在本地单一事务中原子提交，并保留原始来源、规则版本与可撤回审计；数据版本 R{p.baseRevision}。提交前若数据被其它操作修改，会要求重新预览。</div>
        </div>
        {sampleRows.length ? (
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>影响样例（前 {sampleRows.length} 行）</div>
            <Table
              rowKey={(_: any, i?: number) => `row-${i}`}
              size="small" pagination={false}
              dataSource={sampleRows}
              columns={[
                { title: '类型', dataIndex: 'kind', width: 100 },
                { title: '对象', dataIndex: 'label', width: 180 },
                { title: '动作', dataIndex: 'action', width: 90, render: (v: string) => <Pill tone={v === 'INSERT' ? 'ok' : v === 'UPDATE' ? 'info' : v === 'SKIP' ? 'warn' : 'neutral'}>{actionLabel[v] || v}</Pill> },
                { title: '摘要', key: 'display', render: (_: unknown, r: any) => <span style={{ fontSize: 12, color: tokens.color.textSecondary }}>{r.status ? `${r.status} · ` : ''}{typeof r.display === 'object' ? Object.entries(r.display || {}).slice(0, 4).map(([k, v]) => `${k}=${String(v)}`).join('；') : String(r.display || '')}</span> }
              ]}
              scroll={{ x: 'max-content' }}
            />
          </div>
        ) : null}
      </SectionCard>

      <div style={{ background: tokens.color.bgSurface, border: `1px solid ${tokens.color.border}`, borderRadius: tokens.radius.md, padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ fontSize: 12, color: tokens.color.textSecondary, lineHeight: 1.7 }}>
          <strong>最后一步：</strong>请核对上方“预计新增 / 更新 / 跳过”和影响样例，确认无误后勾选下方确认框，再点击“确认并开始分析”。提交后会以单一事务写入本地数据并保留可撤回审计；如需修改请返回核对。
        </div>
        <Checkbox checked={props.checked} onChange={(e) => props.setChecked(e.target.checked)} data-testid="import-confirm-checkbox">
          我已核对以上影响：确认把本次识别到的历史数据写入本地工作区（原始文件来源与审计保留，可撤回）
        </Checkbox>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <Space wrap>
            <Button onClick={props.onBack} disabled={props.committing} data-testid="import-back-review">返回核对</Button>
            <Button danger onClick={props.onCancelAndBack} disabled={props.committing} data-testid="import-cancel-confirm">取消并放弃</Button>
          </Space>
          <Button type="primary" size="large" loading={props.committing} disabled={!props.checked || props.stale} onClick={props.onCommit} data-testid="import-confirm-commit">
            确认并开始分析
          </Button>
        </div>
      </div>
    </div>
  );
}
