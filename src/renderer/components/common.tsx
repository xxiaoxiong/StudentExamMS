import React, { useState } from 'react';
import { Alert, Button, Card, Col, Drawer, Row, Space, Spin, Statistic, Tag, Typography } from 'antd';
import { InfoCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import { basisLabel, directionLabel, scopeLabel, statusLabel } from '../utils/format';
import { callApi, friendlyError } from '../api';
import { useContextStore } from '../stores/context';

export function PageHeader(props: {
  title: string;
  subtitle?: React.ReactNode;
  extra?: React.ReactNode;
  contextHint?: React.ReactNode;
}) {
  return (
    <div style={{ marginBottom: 14 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0, color: '#133a5e' }}>{props.title}</Typography.Title>
          {props.subtitle ? <div style={{ color: '#52657a', fontSize: 13, marginTop: 4 }}>{props.subtitle}</div> : null}
        </div>
        {props.extra ? <Space wrap size={8}>{props.extra}</Space> : null}
      </div>
      {props.contextHint ? <div style={{ marginTop: 6, fontSize: 12, color: '#6b7d90' }}>{props.contextHint}</div> : null}
    </div>
  );
}

export function StatusTag({ value }: { value: string | null | undefined }) {
  const color =
    value === 'VALID' || value === 'COMPLETE' || value === 'MATCH' || value === 'VERIFIED' || value === 'RESOLVED' || value === 'CONFIRMED'
      ? 'green'
      : value === 'ABSENT' || value === 'NOT_COMPARABLE' || value === 'MISMATCH' || value === 'FAILED' || value === 'CONFLICT'
        ? 'red'
        : value === 'CAUTION' || value === 'OTHER' || value === 'UNVERIFIED' || value === 'PARTIAL' || value === 'INCOMPLETE' || value === 'PROPOSED' || value === 'PENDING'
          ? 'orange'
          : 'default';
  return <Tag color={color} style={{ marginInlineEnd: 0 }}>{statusLabel(value)}</Tag>;
}

export function ScoreCell(props: { pointsU?: number | null; status?: string | null; basis?: string | null; maxU?: number | null; sourceRefId?: string | null; onSource?: (id: string) => void }) {
  const { pointsU, status = 'VALID', basis, maxU, sourceRefId, onSource } = props;
  if (status && status !== 'VALID') return <Tag>{statusLabel(status)}</Tag>;
  if (pointsU === null || pointsU === undefined) return <span style={{ color: '#94a3b8' }}>—</span>;
  const text = (pointsU / 10000).toFixed(4).replace(/\.?0+$/, '');
  return (
    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
      <strong>{text}</strong>
      {maxU ? <span style={{ color: '#94a3b8', fontSize: 12 }}>/{(maxU / 10000).toFixed(0)}</span> : null}
      {basis && basis !== 'RAW' ? <Tag color={basis === 'OTHER' ? 'orange' : 'blue'} style={{ marginLeft: 4, fontSize: 11 }}>{basisLabel(basis)}</Tag> : null}
      {sourceRefId && onSource ? (
        <Button type="link" size="small" style={{ padding: '0 2px', height: 'auto' }} title="查看来源单元格" onClick={(e) => { e.stopPropagation(); onSource(sourceRefId); }}>
          源
        </Button>
      ) : null}
    </span>
  );
}

export function DirectionCell({ delta, direction, comparability, unit, reasons }: { delta?: number | null; direction?: string; comparability?: string; unit?: string; reasons?: string[] }) {
  if (comparability === 'NOT_COMPARABLE' || delta === null || delta === undefined || direction === 'UNKNOWN') {
    return <span title={(reasons || []).join('；')}><Tag color="default">不可比</Tag></span>;
  }
  const val = unit === 'point' || unit === 'pp' ? Number(delta).toFixed(unit === 'pp' ? 1 : 2).replace(/\.0$/, '') : String(Math.round(delta));
  const sign = delta > 0 ? `+${val}` : val;
  const color = direction === 'IMPROVE' ? 'green' : direction === 'DECLINE' ? 'red' : 'default';
  return (
    <span title={(reasons || []).join('；')}>
      <Tag color={color} style={{ fontVariantNumeric: 'tabular-nums' }}>{directionLabel(direction, unit)} {sign}{unit === 'pp' ? 'pp' : ''}</Tag>
      {comparability === 'CAUTION' ? <Tag color="orange" title={(reasons || []).join('；')} style={{ fontSize: 11 }}>谨慎</Tag> : null}
    </span>
  );
}

export function ScopeTag({ scopeType, scopeLabelText }: { scopeType?: string | null; scopeLabelText?: string }) {
  return <Tag color="blue" style={{ fontWeight: 400 }}>{scopeLabelText || scopeLabel(scopeType)}</Tag>;
}

export function MetricCard(props: { title: string; value: React.ReactNode; suffix?: React.ReactNode; hint?: React.ReactNode; onClick?: () => void; status?: string; testId?: string }) {
  return (
    <Card data-testid={props.testId} size="small" hoverable={Boolean(props.onClick)} onClick={props.onClick} style={{ height: '100%', borderColor: props.status === 'WARN' ? '#f5c26b' : undefined }} styles={{ body: { padding: '12px 14px' } }}>
      <div style={{ fontSize: 12, color: '#64748b' }}>{props.title}</div>
      <div style={{ fontSize: 22, fontWeight: 600, color: '#133a5e', marginTop: 4 }}>{props.value}</div>
      {props.hint ? <div style={{ fontSize: 11, color: '#7c8b9c', marginTop: 4, lineHeight: 1.4 }}>{props.hint}</div> : null}
    </Card>
  );
}

export function QueryState({ loading, error, empty, emptyText, onRetry, children }: {
  loading?: boolean; error?: unknown; empty?: boolean; emptyText?: React.ReactNode; onRetry?: () => void; children: React.ReactNode;
}) {
  if (loading) return <div style={{ padding: 40, textAlign: 'center' }}><Spin tip="正在读取本地数据…"><div style={{ width: 200, height: 40 }} /></Spin></div>;
  if (error) {
    return (
      <Alert type="error" showIcon message="操作未完成" description={<div><div>{friendlyError(error)}</div><div style={{ fontSize: 12, marginTop: 4 }}>已有本地数据不会被自动改写；可检查后重试。</div></div>}
        action={onRetry ? <Button size="small" icon={<ReloadOutlined />} onClick={onRetry}>重试</Button> : undefined} style={{ marginBottom: 12 }} />
    );
  }
  if (empty) {
    return (
      <Card size="small" style={{ textAlign: 'center', padding: 24, background: '#fbfcfe', borderStyle: 'dashed' }}>
        <Typography.Text type="secondary">{emptyText || '暂无已导入的真实数据。请先从数据中心导入花名册或成绩表，或手动建档。'}</Typography.Text>
      </Card>
    );
  }
  return <>{children}</>;
}

/** Source drawer shows exact local cell/row/column and rule-derivation chain via analysis.source. */
export function SourceDrawer({ sourceRefId, onClose }: { sourceRefId: string | null; onClose: () => void }) {
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  React.useEffect(() => {
    if (!sourceRefId) { setData(null); setError(null); return; }
    let cancelled = false;
    setLoading(true); setError(null);
    callApi(() => window.studyAPI.analysis.source({ sourceRefId }))
      .then((d) => { if (!cancelled) setData(d); })
      .catch((e) => { if (!cancelled) setError(friendlyError(e)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [sourceRefId]);

  const renderRef = (r: any, depth = 0): React.ReactNode => {
    if (!r || depth > 3) return null;
    return (
      <Card size="small" key={`${r.id}-${depth}`} style={{ marginBottom: 8, marginLeft: depth * 10, background: depth ? '#fafcff' : undefined }}>
        <div><Tag>{r.sourceKind}</Tag><strong>{r.sheetName ? `${r.sheetName} ! ` : ''}{r.cellRange || (r.rowNumber ? `第 ${r.rowNumber} 行` : '手工来源')}</strong></div>
        {r.columnLabel ? <div style={{ fontSize: 12, color: '#52657a' }}>字段/列：{r.columnLabel}</div> : null}
        {r.fileDisplayName ? <div style={{ fontSize: 12, color: '#52657a' }}>文件：{r.fileDisplayName}</div> : null}
        {r.description ? <div style={{ fontSize: 12, marginTop: 4 }}>{r.description}</div> : null}
        {Array.isArray(r.links) && r.links.length > 0 ? (
          <div style={{ marginTop: 6 }}>
            {r.links.map((l: any, idx: number) => (
              <div key={idx} style={{ fontSize: 12 }}>
                <Tag color="purple">{l.relation}</Tag>
                <div style={{ marginTop: 4 }}>{renderRef(l.ref, depth + 1)}</div>
              </div>
            ))}
          </div>
        ) : null}
      </Card>
    );
  };

  return (
    <Drawer title="数据来源与推断链（本地可核查）" width={480} open={Boolean(sourceRefId)} onClose={onClose}>
      {loading ? <Spin /> : error ? <Alert type="warning" message={error} /> : data ? (
        <div>
          {renderRef(data)}
          <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
            说明：DIRECT_CELL 为源表直接单元格；RULE_DERIVED 表示依据已确认规则推导（如未满分名单推满分），必须可回溯到名单、满分和实考集合；MANUAL 为教师确认录入或修订。系统只保留证据与差异，不静默改分。
          </Typography.Paragraph>
        </div>
      ) : null}
    </Drawer>
  );
}

export function RevisionNote({ revision }: { revision?: number }) {
  const current = useContextStore((s) => s.dataRevision);
  if (revision === undefined) return null;
  const stale = current > revision;
  return (
    <span data-testid="revision-note" style={{ fontSize: 12, color: stale ? '#b45309' : '#64748b' }}>
      <InfoCircleOutlined style={{ marginRight: 4 }} />
      {stale ? `当前数据已更新到版本 ${current}，此处结果基于版本 ${revision}` : `数据版本 ${revision}（截至当前）`}
    </span>
  );
}

export function StatRow({ items }: { items: Array<{ title: string; value: React.ReactNode }> }) {
  return (
    <Row gutter={12} style={{ marginBottom: 12 }}>
      {items.map((it, i) => (
        <Col key={i} flex="1 1 150px" style={{ minWidth: 140 }}>
          <Card size="small"><Statistic title={it.title} value={it.value as any} valueStyle={{ fontSize: 20 }} /></Card>
        </Col>
      ))}
    </Row>
  );
}
