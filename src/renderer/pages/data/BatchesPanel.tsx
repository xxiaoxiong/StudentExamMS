import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Drawer, Input, Modal, Select, Space, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore } from '../../stores/context';
import { friendlyError, formatDateTime } from '../../utils/format';
import { StatusTag } from '../../components/common';
import { SELECT_COMMON, formatDisplayObject, normItems, parseJsonSafe } from './import-shared';

export function BatchesPanel(props: { initialExamId?: string }) {
  const [filterExamId, setFilterExamId] = useState<string>(props.initialExamId || '');
  const [exams, setExams] = useState<any[]>([]);
  const [page, setPage] = useState(1);
  const [listData, setListData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [jsonView, setJsonView] = useState<{ title: string; value: any } | null>(null);

  const [undoPreview, setUndoPreview] = useState<any>(null);
  const [undoTargetId, setUndoTargetId] = useState<string | null>(null);
  const [undoLoading, setUndoLoading] = useState(false);
  const [undoReason, setUndoReason] = useState('');
  const [undoSubmitting, setUndoSubmitting] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const [exportOpen, setExportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadExams = useCallback(async () => {
    try {
      const r = await callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ALL' }, page: 1, pageSize: 200 }));
      setExams(normItems(r));
    } catch { /* non-blocking */ }
  }, []);

  useEffect(() => { void loadExams(); }, [loadExams]);

  const loadBatches = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.listBatches({
        filter: { examId: filterExamId || undefined }, page, pageSize: 20
      }));
      setListData(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [filterExamId, page]);

  useEffect(() => { void loadBatches(); }, [loadBatches]);

  const openDetail = async (id: string) => {
    setDetailId(id);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      const d = await callApi<any>(() => window.studyAPI.imports.getBatch({ batchId: id }));
      setDetail(d);
    } catch (err) {
      setDetailError(err);
    } finally {
      setDetailLoading(false);
    }
  };

  const openUndoPreview = async (id: string) => {
    setUndoTargetId(id);
    setUndoPreview(null);
    setUndoReason('');
    setUndoError(null);
    setUndoLoading(true);
    try {
      const p = await callApi<any>(() => window.studyAPI.imports.previewUndo({ batchId: id }));
      setUndoPreview(p);
    } catch (err) {
      setUndoError(friendlyError(err));
      setUndoPreview({ canUndo: false, dependencies: [], warnings: [friendlyError(err)], summary: '撤回预览失败' });
    } finally {
      setUndoLoading(false);
    }
  };

  const handleCommitUndo = async () => {
    if (!undoPreview?.canUndo || !undoPreview?.undoToken) return;
    if (undoReason.trim().length < 2) { message.warning('请填写至少2个字的撤回原因'); return; }
    setUndoSubmitting(true);
    setUndoError(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.imports.commitUndo({
        undoToken: undoPreview.undoToken,
        guard: await newWriteGuard('撤回导入批次：' + undoReason.trim())
      }));
      const rev = Number(res?.dataRevision ?? res?.revision ?? 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      message.success(`撤回已完成（恢复/归档记录：${(res?.restoredCount ?? 0) + (res?.archivedCount ?? 0)} 项）。全局数据已更新（新版本 R${rev || '—'}）`);
      setUndoPreview(null);
      setUndoTargetId(null);
      setUndoReason('');
      void loadBatches();
      if (detailId && detailId === undoTargetId) void openDetail(detailId);
    } catch (err) {
      setUndoError(friendlyError(err));
      message.error(friendlyError(err));
    } finally {
      setUndoSubmitting(false);
    }
  };

  const handleExportIssues = async () => {
    if (!detailId) return;
    setExporting(true);
    try {
      const sp = await callApi<any>(() => window.studyAPI.system.selectSavePath({
        kind: 'ISSUES', suggestedName: '导入异常报告.xlsx', format: 'XLSX'
      }));
      if (sp?.canceled || !sp?.saveToken) {
        setExportOpen(false);
        message.info('已取消导出');
        return;
      }
      const res = await callApi<any>(() => window.studyAPI.imports.exportIssues({ batchId: detailId, saveToken: sp.saveToken }));
      setExportOpen(false);
      message.success(`异常报告已导出：${res?.displayName || '导入异常报告.xlsx'}`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setExporting(false);
    }
  };

  const batchIdOf = (r: any) => String(r.id || r.batchId || '');
  const stateOf = (r: any) => String(r.state || r.status || '—');
  const countsOf = (r: any) => {
    const raw = r.counts || r.changeSummary || parseJsonSafe(r.counts_json, {});
    return raw && typeof raw === 'object' ? raw : {};
  };
  const createdAtOf = (r: any) => r.createdAt || r.created_at || r.finishedAt || r.finished_at;
  const commitRevOf = (r: any) => r.commitRevision ?? r.commit_revision;

  const columns: any[] = [
    { title: '时间', key: 'time', width: 160, render: (_: any, r: any) => formatDateTime(createdAtOf(r)) },
    { title: '类型', key: 'kind', width: 100, render: (_: any, r: any) => r.kind || r.importKind || r.kind_hint || (r.examId || r.exam_id ? 'EXAM' : 'ROSTER') },
    {
      title: '考试', key: 'exam', width: 180,
      render: (_: any, r: any) => {
        const eid = r.examId || r.exam_id || r.targetExamId;
        if (!eid) return '—';
        const ex = exams.find((e: any) => e.id === eid);
        return ex ? `${ex.name}` : String(eid);
      }
    },
    {
      title: '状态', key: 'state', width: 110,
      render: (_: any, r: any) => {
        const st = stateOf(r);
        return <Space size={4}><StatusTag value={st} />{st === 'REVERTED' ? <Tag>已撤回</Tag> : null}</Space>;
      }
    },
    {
      title: '新增/更新/未变/跳过', key: 'counts', width: 190,
      render: (_: any, r: any) => {
        const c = countsOf(r);
        return <span style={{ fontSize: 12 }}>+{c.insert ?? c.inserted ?? 0} / ~{c.update ?? c.updated ?? 0} / ={c.unchanged ?? 0} / -{c.skip ?? c.skipped ?? 0}</span>;
      }
    },
    { title: 'commitRevision', key: 'rev', width: 120, render: (_: any, r: any) => (commitRevOf(r) !== null && commitRevOf(r) !== undefined ? `R${commitRevOf(r)}` : '—') },
    {
      title: '操作', key: 'op', width: 200,
      render: (_: any, r: any) => {
        const id = batchIdOf(r);
        return (
          <Space size={4}>
            <Button size="small" type="link" onClick={() => void openDetail(id)}>详情</Button>
            {stateOf(r) === 'REVERTED' ? null : (
              <Button size="small" type="link" data-testid={`preview-undo-${id}`} onClick={() => void openUndoPreview(id)}>预览撤回</Button>
            )}
          </Space>
        );
      }
    }
  ];

  const files = Array.isArray(detail?.files) ? detail.files : [];
  const changeItems = Array.isArray(detail?.changeItems) ? detail.changeItems : (Array.isArray(detail?.sampleChanges) ? detail.sampleChanges : []);
  const issues = Array.isArray(detail?.issues) ? detail.issues : [];
  const sources = Array.isArray(detail?.sources) ? detail.sources : [];
  const rulesInfo = detail?.rules || detail?.ruleVersions || parseJsonSafe(detail?.rule_versions_json, null);

  return (
    <div data-testid="batches-panel">
      <Card size="small" style={{ marginBottom: 12 }}>
        <Space wrap>
          <span>按考试筛选
            <Select
              {...SELECT_COMMON} allowClear aria-label="批次考试筛选" style={{ width: 280, marginLeft: 8 }}
              placeholder="全部考试" value={filterExamId || undefined}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v: string | undefined) => { setFilterExamId(v || ''); setPage(1); }}
            />
          </span>
          <Button size="small" onClick={() => void loadBatches()}>刷新批次列表</Button>
        </Space>
      </Card>

      {error ? <Alert type="error" showIcon message="读取导入历史失败" description={friendlyError(error)} action={<Button size="small" onClick={() => void loadBatches()}>重试</Button>} style={{ marginBottom: 12 }} /> : null}

      <Table
        size="small" rowKey={batchIdOf} columns={columns} dataSource={normItems(listData)} loading={loading}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: '暂无已提交的导入批次。可在「导入向导」完成一次导入预览并确认提交。' }}
        pagination={{ current: page, pageSize: 20, total: Number(listData?.total || 0), onChange: (p) => setPage(p), showTotal: (t) => `共 ${t} 批` }}
      />

      {/* Batch detail drawer */}
      <Drawer
        title={`导入批次详情：${detailId || ''}`} width={860} open={Boolean(detailId)}
        onClose={() => setDetailId(null)}
        extra={<Button size="small" disabled={!detail} onClick={() => setExportOpen(true)}>导出问题/异常报告</Button>}
      >
        {detailLoading ? <div style={{ padding: 24 }}>正在读取批次审计详情…</div> : detailError ? (
          <Alert type="error" message="批次详情读取失败" description={friendlyError(detailError)} />
        ) : detail ? (
          <Space direction="vertical" size={14} style={{ width: '100%' }}>
            <Descriptions size="small" column={2} bordered>
              <Descriptions.Item label="状态"><StatusTag value={stateOf(detail)} /></Descriptions.Item>
              <Descriptions.Item label="commitRevision">{commitRevOf(detail) !== undefined && commitRevOf(detail) !== null ? `R${commitRevOf(detail)}` : '—'}</Descriptions.Item>
              <Descriptions.Item label="目标考试">{detail.examId || detail.exam_id || '—'}</Descriptions.Item>
              <Descriptions.Item label="提交时间">{formatDateTime(createdAtOf(detail))}</Descriptions.Item>
            </Descriptions>

            <Card size="small" title={`来源文件（${files.length}）`}>
              <Table
                size="small" rowKey={(r: any, i: any) => r.id || i} pagination={false} dataSource={files} scroll={{ x: 'max-content' }}
                columns={[
                  { title: '文件名', key: 'n', render: (_: any, r: any) => r.display_name || r.displayName || r.originalRelpath || r.original_relpath || '—' },
                  { title: 'SHA256 前12位', key: 's', render: (_: any, r: any) => <code>{String(r.sha256 || r.file_sha256 || '').slice(0, 12) || '—'}</code> },
                  { title: '类型/适配器', key: 'k', render: (_: any, r: any) => r.kind || r.adapter_id || r.adapterId || '—' },
                  { title: '状态', key: 'st', render: (_: any, r: any) => r.state || r.status || '—' }
                ]}
              />
            </Card>

            <Card size="small" title="使用的映射规则版本 rules">
              {rulesInfo ? (
                <div>
                  <pre style={{ background: '#f8fafc', padding: 8, fontSize: 11, maxHeight: 180, overflow: 'auto' }}>{JSON.stringify(rulesInfo, null, 2)}</pre>
                  <Button size="small" type="link" onClick={() => setJsonView({ title: '规则版本完整记录', value: rulesInfo })}>弹窗查看完整 JSON</Button>
                </div>
              ) : <Typography.Text type="secondary">未记录规则（可能为已知专用适配器自动识别）</Typography.Text>}
            </Card>

            <Card size="small" title="changeSummary 变更摘要">
              {detail.changeSummary && typeof detail.changeSummary === 'object' ? (
                <Space size={6} wrap>
                  {Object.entries(detail.changeSummary).filter(([k]) => k !== 'byEntity').map(([k, v]) => <Tag key={k}>{k}：{typeof v === 'object' ? JSON.stringify(v) : String(v)}</Tag>)}
                  {detail.changeSummary.byEntity && typeof detail.changeSummary.byEntity === 'object' ? (
                    Object.entries(detail.changeSummary.byEntity).slice(0, 12).map(([k, v]: [string, any]) => (
                      <Tag key={k} color="blue">{k}：+{v?.insert ?? 0}/~{v?.update ?? 0}/归档{v?.archive ?? 0}</Tag>
                    ))
                  ) : null}
                </Space>
              ) : <Typography.Text type="secondary">—</Typography.Text>}
            </Card>

            <Card size="small" title={`变更前后值预览（前 ${changeItems.length} 条）`}>
              <Table
                size="small" rowKey={(r: any, i: any) => r.id || i} pagination={{ pageSize: 10 }} dataSource={changeItems} scroll={{ x: 'max-content' }}
                columns={[
                  { title: '实体', key: 'e', render: (_: any, r: any) => r.entityType || r.entity_type || r.entity || '—' },
                  { title: '操作', key: 'o', render: (_: any, r: any) => r.operation || r.action || '—' },
                  {
                    title: '修改前 before', key: 'b',
                    render: (_: any, r: any) => {
                      const val = typeof r.before === 'string' ? parseJsonSafe(r.before, r.before) : r.before;
                      return (
                        <Space size={4}>
                          <span style={{ fontSize: 11 }}>{formatDisplayObject(val).slice(0, 50)}</span>
                          {val !== null && val !== undefined ? <Button size="small" type="link" onClick={() => setJsonView({ title: '变更前完整值（本地记录）', value: val })}>完整</Button> : null}
                        </Space>
                      );
                    }
                  },
                  {
                    title: '修改后 after', key: 'a',
                    render: (_: any, r: any) => {
                      const val = typeof r.after === 'string' ? parseJsonSafe(r.after, r.after) : r.after;
                      return (
                        <Space size={4}>
                          <span style={{ fontSize: 11 }}>{formatDisplayObject(val).slice(0, 50)}</span>
                          {val !== null && val !== undefined ? <Button size="small" type="link" onClick={() => setJsonView({ title: '变更后完整值（本地记录）', value: val })}>完整</Button> : null}
                        </Space>
                      );
                    }
                  }
                ]}
              />
            </Card>

            <Card size="small" title={`issues 异常与处理结果（显示 ${issues.length} 条${detail.issueTotal ? ` / 共 ${detail.issueTotal} 条` : ''}）`}>
              <Table
                size="small" rowKey={(r: any, i: any) => r.id || i} pagination={{ pageSize: 10 }} dataSource={issues} scroll={{ x: 'max-content' }}
                columns={[
                  { title: '级别', dataIndex: 'severity', width: 90, render: (s: string) => <Tag color={s === 'BLOCKER' ? 'red' : s === 'WARNING' ? 'orange' : 'blue'}>{s}</Tag> },
                  { title: '代码', dataIndex: 'code', width: 180 },
                  { title: '说明', dataIndex: 'message' },
                  { title: '处理结果 resolution', key: 'res', render: (_: any, r: any) => r.resolution || r.resolution_note || (r.resolved_at ? '已解决' : '未单独记录') }
                ]}
              />
            </Card>

            <Card size="small" title={`sources 来源表（${sources.length}）`}>
              {sources.length ? (
                <Space direction="vertical" size={4} style={{ width: '100%' }}>
                  {sources.slice(0, 20).map((s: any, i: number) => (
                    <div key={i} style={{ fontSize: 12 }}>{formatDisplayObject(s).slice(0, 160)}</div>
                  ))}
                </Space>
              ) : <Typography.Text type="secondary">无额外来源关联记录</Typography.Text>}
            </Card>
          </Space>
        ) : null}
      </Drawer>

      {/* Undo preview modal */}
      <Modal
        title={`撤回预览：批次 ${undoTargetId || ''}`}
        open={Boolean(undoTargetId)} onCancel={() => { if (!undoSubmitting) { setUndoTargetId(null); setUndoPreview(null); } }}
        footer={
          undoLoading ? null : undoPreview?.canUndo ? (
            <Space>
              <Button onClick={() => { setUndoTargetId(null); setUndoPreview(null); }} disabled={undoSubmitting}>取消</Button>
              <Button
                type="primary" danger data-testid="commit-undo-btn" loading={undoSubmitting}
                disabled={undoReason.trim().length < 2 || !undoPreview.undoToken}
                onClick={() => void handleCommitUndo()}
              >
                确认撤回
              </Button>
            </Space>
          ) : (
            <Button onClick={() => { setUndoTargetId(null); setUndoPreview(null); }}>关闭</Button>
          )
        }
      >
        {undoLoading ? <div style={{ padding: 20 }}>正在检查后续修改与依赖（previewUndo）…</div> : undoPreview ? (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Descriptions size="small" column={2} bordered>
              <Descriptions.Item label="是否可撤回"><Tag color={undoPreview.canUndo ? 'green' : 'red'}>{undoPreview.canUndo ? '可安全撤回' : '不可撤回'}</Tag></Descriptions.Item>
              <Descriptions.Item label="影响记录数 affectedCount">{undoPreview.affectedCount ?? 0}</Descriptions.Item>
              <Descriptions.Item label="baseRevision">R{undoPreview.baseRevision ?? '—'}</Descriptions.Item>
              <Descriptions.Item label="摘要">{undoPreview.summary || '—'}</Descriptions.Item>
            </Descriptions>

            {Array.isArray(undoPreview.warnings) && undoPreview.warnings.length ? (
              <Alert
                type={undoPreview.canUndo ? 'warning' : 'error'} showIcon
                message="系统提示 / 警告"
                description={<ul style={{ margin: 0, paddingLeft: 18 }}>{undoPreview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>}
              />
            ) : null}

            {!undoPreview.canUndo ? (
              <div data-testid="undo-blocked-alert">
                <Alert
                  type="error" showIcon style={{ marginBottom: 10 }}
                  message="存在后续修改或关联依赖，系统拒绝盲目回滚；请在数据明细中针对性修正或先处理后续记录"
                />
                <Typography.Text strong>依赖明细 dependencies（{Array.isArray(undoPreview.dependencies) ? undoPreview.dependencies.length : 0}）：</Typography.Text>
                <Table
                  size="small" style={{ marginTop: 8 }} rowKey={(r: any, i: any) => `${r.entityId || i}`} pagination={{ pageSize: 10 }}
                  dataSource={Array.isArray(undoPreview.dependencies) ? undoPreview.dependencies : []}
                  columns={[
                    { title: '实体类型', dataIndex: 'entityType', width: 120 },
                    { title: '实体ID', dataIndex: 'entityId', width: 180, render: (v: string) => <code style={{ fontSize: 11 }}>{v}</code> },
                    { title: '依赖原因 reason', dataIndex: 'reason' },
                    {
                      title: '修订版本对比', key: 'rev', width: 140,
                      render: (_: any, r: any) => (r.expectedRevision !== undefined || r.currentRevision !== undefined ? `${r.expectedRevision ?? '?'} → ${r.currentRevision ?? '?'}` : '—')
                    }
                  ]}
                />
              </div>
            ) : (
              <div>
                <Alert type="success" showIcon style={{ marginBottom: 10 }} message="未发现后续修订依赖，可执行逆向撤回（撤回本身作为新事务写入审计，不删除历史来源记录）。" />
                <div style={{ marginBottom: 4 }}>撤回原因（至少2字，写入审计）：</div>
                <Input.TextArea
                  rows={3} aria-label="撤回原因" data-testid="undo-reason-input"
                  placeholder="例如：误选考试目录，经核对后撤回本批次"
                  value={undoReason} onChange={(e) => setUndoReason(e.target.value)}
                />
              </div>
            )}
            {undoError ? <Alert type="error" message={undoError} /> : null}
          </Space>
        ) : null}
      </Modal>

      {/* Full JSON modal */}
      <Modal title={jsonView?.title || '详情'} open={Boolean(jsonView)} onCancel={() => setJsonView(null)} footer={null} width={680}>
        <pre style={{ background: '#0f172a', color: '#e2e8f0', padding: 12, borderRadius: 6, fontSize: 12, maxHeight: 480, overflow: 'auto' }}>{jsonView ? JSON.stringify(jsonView.value, null, 2) : ''}</pre>
      </Modal>

      {/* Export issues preview confirm */}
      <Modal
        title="导出问题/异常报告确认" open={exportOpen} onCancel={() => setExportOpen(false)}
        onOk={() => void handleExportIssues()} confirmLoading={exporting} okText="选择保存位置并导出"
      >
        <p>即将为本批次生成异常与差异报告（XLSX）：</p>
        <ul>
          <li>批次 ID：{detailId}</li>
          <li>包含字段：文件、位置、级别、代码、问题说明、处理结果（遵循安全文本规则防公式注入）</li>
          <li>导出范围：仅本批次异常记录，不导出全库业务数据</li>
        </ul>
        <p style={{ fontSize: 12, color: '#64748b' }}>下一步将弹出系统保存对话框，取消则不会写入任何文件。</p>
      </Modal>
    </div>
  );
}
