import React, { useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Input, Modal, Space, Table, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { callApi, newWriteGuard } from '../../../api';
import { ErrorNotice, LoadingBlock, Pill, SectionCard, formatScore } from '../../../components/history-ui';
import { useContextStore } from '../../../stores/context';
import { useRegisterPageContext } from '../../../stores/context';
import { tokens } from '../../../theme/tokens';

export function ExamDataTab(props: {
  examId: string;
  classId: string | null;
  overview: any;
  onImport: () => void;
}) {
  const queryClient = useQueryClient();
  const [detailBatchId, setDetailBatchId] = useState<string | null>(null);
  const [undoTargetId, setUndoTargetId] = useState<string | null>(null);
  const [undoPreview, setUndoPreview] = useState<any>(null);
  const [undoLoading, setUndoLoading] = useState(false);
  const [undoReason, setUndoReason] = useState('');
  const [undoSubmitting, setUndoSubmitting] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const coverageQ = useQuery({
    queryKey: ['exams', 'coverage', props.examId],
    queryFn: () => callApi<any>(() => window.studyAPI.exams.coverage({ examId: props.examId }))
  });
  const batchesQ = useQuery({
    queryKey: ['imports', 'batches', props.examId],
    queryFn: () => callApi<any>(() => window.studyAPI.imports.listBatches({ filter: { examId: props.examId }, page: 1, pageSize: 50 }))
  });
  const batchDetailQ = useQuery({
    queryKey: ['imports', 'batch', detailBatchId],
    enabled: Boolean(detailBatchId),
    queryFn: () => callApi<any>(() => window.studyAPI.imports.getBatch({ batchId: detailBatchId! }))
  });

  useRegisterPageContext({ pageId: 'data', examId: props.examId, classId: props.classId || undefined, subjectCode: 'history', metricCode: 'subject:history:raw', filters: { tab: 'data' } });

  const coverage = coverageQ.data;
  const historyItems = ((coverage?.items || []) as any[]).filter((it) => it.subjectCode === 'history' || String(it.metricCode || '').startsWith('subject:history:'));
  const batches = (batchesQ.data?.items || []) as any[];

  const openUndo = async (batchId: string) => {
    setUndoTargetId(batchId); setUndoPreview(null); setUndoError(null); setUndoReason(''); setUndoLoading(true);
    try {
      const p = await callApi<any>(() => window.studyAPI.imports.previewUndo({ batchId }));
      setUndoPreview(p);
    } catch (err) {
      setUndoError(err instanceof Error ? err.message : String(err));
      setUndoPreview({ canUndo: false, warnings: [err instanceof Error ? err.message : String(err)], dependencies: [] });
    } finally { setUndoLoading(false); }
  };

  const commitUndo = async () => {
    if (!undoPreview?.canUndo || !undoPreview?.undoToken) return;
    if (undoReason.trim().length < 2) { message.warning('请填写至少 2 个字的撤回原因'); return; }
    setUndoSubmitting(true); setUndoError(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.imports.commitUndo({
        undoToken: undoPreview.undoToken, guard: await newWriteGuard(`撤回导入批次：${undoReason.trim()}`)
      }));
      const rev = Number(res?.dataRevision ?? res?.revision ?? 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      message.success('批次已安全撤回；来源与审计记录保留，数据版本已更新');
      setUndoTargetId(null); setUndoPreview(null);
      await queryClient.invalidateQueries();
    } catch (err) {
      setUndoError(err instanceof Error ? err.message : String(err));
    } finally { setUndoSubmitting(false); }
  };

  const coverageColumns: any[] = [
    { title: '项目', dataIndex: 'label', render: (v: string, r: any) => <span>{v || r.key} {r.subjectCode === 'history' ? <Pill tone="info">历史</Pill> : null}</span> },
    { title: '类型', dataIndex: 'kind', width: 100 },
    { title: '应有人数', dataIndex: 'expectedCount', width: 100, render: (v: any) => v ?? '未知' },
    { title: '可用', dataIndex: 'availableCount', width: 80 },
    { title: '已知缺失', dataIndex: 'knownMissing', width: 90 },
    { title: '未核对', dataIndex: 'unverifiedCount', width: 80 },
    { title: '状态', dataIndex: 'verificationStatus', width: 120, render: (v: string) => <Pill tone={v === 'COMPLETE' ? 'ok' : v === 'PARTIAL' ? 'warn' : v === 'MISSING' ? 'danger' : 'neutral'}>{v === 'COMPLETE' ? '完整' : v === 'PARTIAL' ? '部分' : v === 'MISSING' ? '缺失' : v === 'UNVERIFIED' ? '未核对' : v}</Pill> }
  ];

  const batchColumns: any[] = [
    { title: '批次', key: 'id', width: 110, render: (_: unknown, r: any) => <span style={{ fontFamily: 'monospace', fontSize: 12 }}>{String(r.id || r.batchId || '').slice(0, 8)}</span> },
    { title: '类型', key: 'kind', width: 90, render: (_: unknown, r: any) => r.kind || '—' },
    { title: '状态', key: 'state', width: 110, render: (_: unknown, r: any) => <Pill tone={String(r.state) === 'COMMITTED' ? 'ok' : String(r.state) === 'REVERTED' ? 'neutral' : 'warn'}>{String(r.state || '—') === 'COMMITTED' ? '已提交' : String(r.state) === 'REVERTED' ? '已撤回' : String(r.state || '—')}</Pill> },
    { title: '提交版本', key: 'rev', width: 100, render: (_: unknown, r: any) => (r.commitRevision ?? r.commit_revision ?? '—') },
    { title: '时间', key: 'at', width: 170, render: (_: unknown, r: any) => String(r.createdAt || r.created_at || '').replace('T', ' ').slice(0, 19) },
    {
      title: '操作', key: 'op', width: 190,
      render: (_: unknown, r: any) => {
        const id = String(r.id || r.batchId || '');
        return (
          <Space size={8}>
            <Button size="small" type="link" style={{ padding: 0 }} onClick={() => setDetailBatchId(id)}>查看批次</Button>
            <Button size="small" type="link" style={{ padding: 0 }} onClick={() => void openUndo(id)}>撤回预览</Button>
          </Space>
        );
      }
    }
  ];

  return (
    <div data-testid="exam-tab-data">
      <SectionCard title="本次考试数据口径" style={{ marginBottom: 12 }}>
        {props.overview.hasHistory ? (
          <Descriptions column={3} size="small" bordered items={[
            { key: 'm', label: '历史指标', children: props.overview.metric.metricCode || '—' },
            { key: 'b', label: '分数口径', children: props.overview.metric.scoreBasis || '—' },
            { key: 'max', label: '满分', children: props.overview.metric.maxConfirmed ? `${formatScore(props.overview.metric.maxPoints, 0)} 分（已确认）` : '待确认（保留原始分）' },
            { key: 'valid', label: '有效 / 应考', children: `${props.overview.metric.validCount} / ${props.overview.metric.expectedCount}` },
            { key: 'absent', label: '缺考 / 未选考 / 未知', children: `${props.overview.metric.absentCount} / ${props.overview.metric.notSelectedCount} / ${props.overview.metric.unknownCount}` },
            { key: 'rev', label: '数据版本', children: `R${props.overview.dataRevision}` }
          ]} />
        ) : <Alert type="info" showIcon message="本场考试没有历史学科数据" description="不会把其它学科或总分混入历史分析；可补充历史成绩。" />}
        <div style={{ marginTop: 10 }}>
          <Button type="primary" size="small" onClick={props.onImport}>补充/修正数据</Button>
        </div>
      </SectionCard>

      <SectionCard title="历史数据覆盖（缺失不误报其它科目）" style={{ marginBottom: 12 }} bodyStyle={{ padding: 0 }}>
        {coverageQ.isLoading ? <LoadingBlock /> : coverageQ.error ? <ErrorNotice error={coverageQ.error} onRetry={() => void coverageQ.refetch()} /> : (
          <Table rowKey="key" size="small" pagination={false} dataSource={historyItems} columns={coverageColumns} scroll={{ x: 'max-content' }} locale={{ emptyText: '暂无历史覆盖项' }} />
        )}
        <div style={{ fontSize: 12, color: tokens.color.textMuted, padding: '8px 12px' }}>
          {coverage ? `应考参与记录 ${coverage.participantRecords} 条，已匹配学生 ${coverage.matchedStudents} 人，有效参与 ${coverage.effectiveParticipants} 人，已知缺考 ${coverage.knownAbsent} 人。` : ''}
        </div>
      </SectionCard>

      <SectionCard title="导入批次与安全撤回（高级）" bodyStyle={{ padding: 0 }}>
        {batchesQ.isLoading ? <LoadingBlock /> : batchesQ.error ? <ErrorNotice error={batchesQ.error} onRetry={() => void batchesQ.refetch()} /> : (
          <Table rowKey={(r: any) => String(r.id || r.batchId)} size="small" pagination={false} dataSource={batches} columns={batchColumns} scroll={{ x: 'max-content' }} locale={{ emptyText: '暂无关联导入批次' }} />
        )}
        <div style={{ fontSize: 12, color: tokens.color.textMuted, padding: '8px 12px' }}>撤回不会删除历史来源与审计；存在后续依赖时拒绝盲撤。所有原始文件、映射规则版本与配对来源均保留在本地。</div>
      </SectionCard>

      <Drawer title="导入批次详情（高级审计）" width={620} open={Boolean(detailBatchId)} onClose={() => setDetailBatchId(null)}>
        {batchDetailQ.isLoading ? <LoadingBlock /> : batchDetailQ.error ? <ErrorNotice error={batchDetailQ.error} /> : (
          <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', background: tokens.color.bgSubtle, padding: 12, borderRadius: 8 }}>
            {JSON.stringify(batchDetailQ.data, null, 2)?.slice(0, 12000)}
          </pre>
        )}
      </Drawer>

      <Modal
        title="撤回导入批次预览"
        open={Boolean(undoTargetId)}
        onCancel={() => setUndoTargetId(null)}
        footer={[
          <Button key="cancel" onClick={() => setUndoTargetId(null)}>取消</Button>,
          <Button key="ok" danger type="primary" disabled={!undoPreview?.canUndo} loading={undoSubmitting} onClick={() => void commitUndo()}>确认撤回</Button>
        ]}
        destroyOnHidden
      >
        {undoLoading ? <LoadingBlock text="正在核对撤回依赖…" /> : (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {undoError ? <Alert type="error" showIcon message={undoError} /> : null}
            {undoPreview ? (
              <>
                <Alert type={undoPreview.canUndo ? 'info' : 'warning'} showIcon message={undoPreview.summary || (undoPreview.canUndo ? '可安全撤回' : '不可撤回')} description={(undoPreview.warnings || []).join('；') || undefined} />
                <div style={{ fontSize: 13 }}>影响记录 {undoPreview.affectedCount ?? 0} 条；依赖项 {(undoPreview.dependencies || []).length} 项。撤回将新增 UNDO 审计记录，不删除历史来源。</div>
                {undoPreview.canUndo ? <Input.TextArea rows={2} placeholder="请填写撤回原因（至少 2 个字，写入审计）" value={undoReason} onChange={(e) => setUndoReason(e.target.value)} /> : null}
              </>
            ) : null}
          </Space>
        )}
      </Modal>
    </div>
  );
}
