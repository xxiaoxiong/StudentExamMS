import React, { useEffect, useState } from 'react';
import { Alert, Button, Modal, Space, Table, Typography, message } from 'antd';
import { callApi } from '../api';
import { friendlyError } from '../utils/format';

export interface ReportRequest {
  reportType: 'COMPARE' | 'STUDENT' | 'CLASS' | 'SUBJECT' | 'QUESTION_ISSUES' | 'FOLLOWUP_SUMMARY';
  scope: Record<string, unknown>;
  studentIds?: string[];
  directionFilter?: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'ALL';
  metricKeys?: string[];
  anonymous?: boolean;
}

/**
 * Context-driven report preview/export modal (V2): opened from exam / student / followup context,
 * never requires re-entering scope in a separate report center.
 */
export function ReportPreviewModal(props: {
  open: boolean;
  onClose: () => void;
  request: ReportRequest | null;
  title?: string;
  suggestedName?: string;
}) {
  const [preview, setPreview] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);

  useEffect(() => {
    if (!props.open || !props.request) return;
    let cancelled = false;
    setLoading(true); setError(null); setPreview(null);
    callApi<any>(() => window.studyAPI.reports.preview({
      reportType: props.request!.reportType,
      scope: props.request!.scope as any,
      fieldSelection: { format: 'XLSX', includeName: !props.request!.anonymous, includeIdentifiers: false },
      ...(props.request!.studentIds?.length ? { studentIds: props.request!.studentIds } : {}),
      ...(props.request!.directionFilter ? { directionFilter: props.request!.directionFilter } : {}),
      ...(props.request!.metricKeys?.length ? { metricKeys: props.request!.metricKeys } : {})
    }))
      .then((d) => { if (!cancelled) setPreview(d); })
      .catch((e) => { if (!cancelled) setError(friendlyError(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [props.open, props.request]);

  const exportAs = async (format: 'XLSX' | 'PDF') => {
    if (!preview?.snapshotId) return;
    setExporting(format);
    try {
      const name = props.suggestedName || `${preview.title || '历史学情报告'}.${format === 'PDF' ? 'pdf' : 'xlsx'}`;
      const sp = await callApi<any>(() => window.studyAPI.system.selectSavePath({ kind: 'REPORT', suggestedName: name, format }));
      if (sp?.canceled || !sp?.saveToken) { message.info('已取消导出'); return; }
      const res = await callApi<any>(() => window.studyAPI.reports.export({
        snapshotId: preview.snapshotId, saveToken: sp.saveToken, confirmation: true, format
      }));
      message.success(`报告已导出：${res?.displayName || name}`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally { setExporting(null); }
  };

  const columns = (preview?.columns || []).map((c: any) => {
    const key = c.key || c;
    const label = c.label || key;
    const stringKeys = ['note', 'reason', 'metric', 'exam', 'examDate', 'classAtExam', 'basis', 'status', 'ranks', 'student', 'classLabel', 'dir', 'state'];
    const isString = stringKeys.some((s) => key === s || key.endsWith('__dir'));
    return { title: label, dataIndex: key, key, render: (v: any) => (v === null || v === undefined ? '—' : String(v)), sorter: isString ? (a: any, b: any) => String(a[key] ?? '').localeCompare(String(b[key] ?? '')) : (a: any, b: any) => Number(a[key] ?? 0) - Number(b[key] ?? 0) };
  });

  return (
    <Modal
      title={props.title || preview?.title || '报告预览'}
      open={props.open}
      onCancel={props.onClose}
      width={980}
      footer={
        <Space>
          <Button onClick={props.onClose}>关闭</Button>
          <Button loading={exporting === 'PDF'} disabled={!preview} onClick={() => void exportAs('PDF')}>导出 PDF</Button>
          <Button type="primary" loading={exporting === 'XLSX'} disabled={!preview} onClick={() => void exportAs('XLSX')}>导出 Excel</Button>
        </Space>
      }
      destroyOnHidden
    >
      {loading ? <div style={{ padding: 30, textAlign: 'center' }}>正在生成报告预览…</div> : error ? (
        <Alert type="error" showIcon message="报告预览失败" description={error} />
      ) : preview ? (
        <div>
          {preview.warnings?.length ? <Alert type="warning" showIcon style={{ marginBottom: 10 }} message="数据限制与提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{preview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} /> : null}
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            数据版本 R{preview.dataRevision} · 共 {preview.totalRows} 行（预览前 {Math.min(200, preview.totalRows)} 行）· {preview.filterSummary}
          </Typography.Paragraph>
          <Table
            rowKey={(_: any, i?: number) => String(i)}
            size="small"
            dataSource={(preview.rows || []).slice(0, 60)}
            columns={columns}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            scroll={{ x: 'max-content' }}
          />
          {preview.notes?.length ? (
            <div style={{ marginTop: 10, fontSize: 12, color: '#64748b' }}>
              {preview.notes.map((n: string, i: number) => <div key={i}>· {n}</div>)}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  );
}
