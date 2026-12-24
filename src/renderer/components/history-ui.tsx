import React from 'react';
import { Alert, Button, Card, Drawer, Space, Spin, Tag, Typography } from 'antd';
import { ArrowDownOutlined, ArrowUpOutlined, MinusOutlined, ReloadOutlined } from '@ant-design/icons';
import { tokens } from '../theme/tokens';
import { friendlyError } from '../utils/format';

export const SPACING = tokens.space;

export function V2PageHeader(props: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  breadcrumb?: React.ReactNode;
  testId?: string;
}) {
  return (
    <div style={{ marginBottom: SPACING.lg }} data-testid={props.testId}>
      {props.breadcrumb ? <div style={{ fontSize: 12, color: tokens.color.textMuted, marginBottom: 6 }}>{props.breadcrumb}</div> : null}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: SPACING.md, flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <Typography.Title level={3} style={{ margin: 0, fontSize: 24, lineHeight: 1.3, color: tokens.color.primary }}>{props.title}</Typography.Title>
          {props.description ? <div style={{ color: tokens.color.textSecondary, fontSize: 14, marginTop: 6, maxWidth: 860 }}>{props.description}</div> : null}
        </div>
        {props.actions ? <Space wrap size={SPACING.sm}>{props.actions}</Space> : null}
      </div>
    </div>
  );
}

export function SectionCard(props: {
  id?: string;
  title?: React.ReactNode;
  extra?: React.ReactNode;
  children: React.ReactNode;
  style?: React.CSSProperties;
  bodyStyle?: React.CSSProperties;
  testId?: string;
  'data-testid'?: string;
}) {
  return (
    <Card
      id={props.id}
      size="small"
      data-testid={props.testId || props['data-testid']}
      title={props.title}
      extra={props.extra}
      style={{ borderRadius: tokens.radius.md, boxShadow: tokens.shadow.card, ...props.style }}
      styles={{ body: { padding: 16, ...props.bodyStyle } }}
    >
      {props.children}
    </Card>
  );
}

export function LoadingBlock(props: { text?: string }) {
  return (
    <div style={{ padding: 40, textAlign: 'center' }} data-testid="v2-loading">
      <Spin tip={props.text || '正在读取本地数据…'}><div style={{ width: 160, height: 32 }} /></Spin>
    </div>
  );
}

export function ErrorNotice(props: { error: unknown; title?: string; onRetry?: () => void }) {
  return (
    <Alert
      type="error"
      showIcon
      style={{ marginBottom: SPACING.md }}
      message={props.title || '读取失败'}
      description={<div><div>{friendlyError(props.error)}</div><div style={{ fontSize: 12, marginTop: 4 }}>已有本地数据不会被修改，可重试或检查设置中的数据目录。</div></div>}
      action={props.onRetry ? <Button size="small" icon={<ReloadOutlined />} onClick={props.onRetry}>重试</Button> : undefined}
    />
  );
}

export function EmptyState(props: {
  title: React.ReactNode;
  description?: React.ReactNode;
  primaryText?: string;
  primaryAction?: () => void;
  secondaryText?: string;
  secondaryAction?: () => void;
  extra?: React.ReactNode;
  testId?: string;
}) {
  return (
    <div
      data-testid={props.testId || 'v2-empty-state'}
      style={{
        background: tokens.color.bgSurface,
        border: `1px dashed ${tokens.color.borderStrong}`,
        borderRadius: tokens.radius.lg,
        padding: '40px 24px',
        textAlign: 'center',
        maxWidth: 720,
        margin: '24px auto',
        boxShadow: tokens.shadow.card
      }}
    >
      <div style={{ fontSize: 20, fontWeight: 600, color: tokens.color.primary }}>{props.title}</div>
      {props.description ? <div style={{ color: tokens.color.textSecondary, marginTop: 10, fontSize: 14, lineHeight: 1.7 }}>{props.description}</div> : null}
      {(props.primaryText || props.secondaryText) ? (
        <Space wrap size={SPACING.md} style={{ marginTop: 22, justifyContent: 'center' }}>
          {props.primaryText && props.primaryAction ? <Button type="primary" size="large" onClick={props.primaryAction}>{props.primaryText}</Button> : null}
          {props.secondaryText && props.secondaryAction ? <Button size="large" onClick={props.secondaryAction}>{props.secondaryText}</Button> : null}
        </Space>
      ) : null}
      {props.extra ? <div style={{ marginTop: 16, fontSize: 12, color: tokens.color.textMuted }}>{props.extra}</div> : null}
    </div>
  );
}

export function MetricTile(props: {
  label: React.ReactNode;
  value: React.ReactNode;
  unit?: string;
  hint?: React.ReactNode;
  tone?: 'default' | 'warn' | 'danger' | 'good';
  onClick?: () => void;
  testId?: string;
}) {
  const border = props.tone === 'warn' ? '#f5c26b' : props.tone === 'danger' ? '#fca5a5' : tokens.color.border;
  const valueColor = props.tone === 'danger' ? tokens.color.danger : props.tone === 'warn' ? tokens.color.warning : tokens.color.primary;
  return (
    <Card
      size="small"
      hoverable={Boolean(props.onClick)}
      onClick={props.onClick}
      data-testid={props.testId}
      style={{ height: '100%', borderRadius: tokens.radius.md, borderColor: border, boxShadow: tokens.shadow.card }}
      styles={{ body: { padding: '16px 18px' } }}
    >
      <div style={{ fontSize: 13, color: tokens.color.textSecondary }}>{props.label}</div>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 6 }}>
        <span style={{ fontSize: tokens.font.metric, fontWeight: 700, color: valueColor, fontVariantNumeric: 'tabular-nums', lineHeight: 1.15 }}>{props.value}</span>
        {props.unit ? <span style={{ fontSize: 13, color: tokens.color.textMuted }}>{props.unit}</span> : null}
      </div>
      {props.hint ? <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 8, lineHeight: 1.5 }}>{props.hint}</div> : null}
    </Card>
  );
}

export function Pill(props: { tone?: 'ok' | 'warn' | 'danger' | 'info' | 'neutral'; children: React.ReactNode; testId?: string }) {
  const map: Record<string, { bg: string; fg: string }> = {
    ok: { bg: tokens.color.successBg, fg: tokens.color.success },
    warn: { bg: tokens.color.warningBg, fg: tokens.color.warning },
    danger: { bg: tokens.color.dangerBg, fg: tokens.color.danger },
    info: { bg: tokens.color.infoBg, fg: tokens.color.primary },
    neutral: { bg: '#f1f5f9', fg: tokens.color.textSecondary }
  };
  const c = map[props.tone || 'neutral'];
  return <span data-testid={props.testId} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, background: c.bg, color: c.fg, borderRadius: 999, padding: '1px 10px', fontSize: 12, lineHeight: '20px', whiteSpace: 'nowrap' }}>{props.children}</span>;
}

export function DirectionBadge(props: { delta: number | null | undefined; unit?: 'pp' | 'point' | 'rank' | 'percent'; direction?: string | null; comparability?: string | null; reason?: string | null; testId?: string }) {
  const { delta, unit = 'pp' } = props;
  if (delta === null || delta === undefined || !Number.isFinite(Number(delta)) || (props.comparability && props.comparability !== 'COMPARABLE') || props.direction === 'UNKNOWN') {
    return <span title={props.reason || ''}><Tag style={{ marginInlineEnd: 0 }}>不可比</Tag></span>;
  }
  const n = Number(delta);
  const digits = unit === 'pp' || unit === 'percent' ? 1 : (Math.abs(n) < 10 && !Number.isInteger(n) ? 2 : 1);
  const text = `${n > 0 ? '+' : ''}${n.toFixed(digits).replace(/\.0$/, '')}${unit === 'pp' ? 'pp' : unit === 'percent' ? '%' : unit === 'point' ? '分' : '名'}`;
  const positive = unit === 'rank' ? n < 0 : n > 0;
  const negative = unit === 'rank' ? n > 0 : n < 0;
  if (n === 0) return <span data-testid={props.testId} style={{ color: tokens.color.textSecondary, fontVariantNumeric: 'tabular-nums' }}><MinusOutlined /> 持平 {text}</span>;
  return (
    <span data-testid={props.testId} title={props.reason || ''} style={{ color: positive ? tokens.color.success : negative ? tokens.color.danger : tokens.color.textSecondary, fontWeight: 600, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
      {positive ? <ArrowUpOutlined /> : <ArrowDownOutlined />} {positive ? '进步' : '退步'} {text}
    </span>
  );
}

export function DataNoteDrawer(props: { open: boolean; onClose: () => void; title?: string; children: React.ReactNode }) {
  return (
    <Drawer title={props.title || '数据说明与依据'} width={480} open={props.open} onClose={props.onClose}>
      <div style={{ fontSize: 13, lineHeight: 1.8, color: tokens.color.text }}>{props.children}</div>
    </Drawer>
  );
}

export function FieldList(props: { items: Array<{ label: React.ReactNode; value: React.ReactNode }> }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
      {props.items.map((it, i) => (
        <div key={i} style={{ background: tokens.color.bgSubtle, borderRadius: tokens.radius.sm, padding: '10px 12px' }}>
          <div style={{ fontSize: 12, color: tokens.color.textMuted }}>{it.label}</div>
          <div style={{ fontSize: 14, fontWeight: 600, marginTop: 4, color: tokens.color.text }}>{it.value}</div>
        </div>
      ))}
    </div>
  );
}

export function formatScore(v: number | string | null | undefined, digits = 1): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return n.toFixed(digits).replace(/\.0+$/, '');
}

export function examDateLabel(date?: string | null): string {
  if (!date) return '';
  return date.length >= 10 ? date.slice(0, 10) : date;
}
