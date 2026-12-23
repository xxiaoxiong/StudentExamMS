import { useMemo, useState } from 'react';
import { Alert, Button, Card, Col, Radio, Row, Select, Space, Table, Tag, Tooltip, Typography, message } from 'antd';
import ReactECharts from 'echarts-for-react';
import { useQuery } from '@tanstack/react-query';
import { callApi } from '../../api';
import { DirectionCell, QueryState, RevisionNote, ScoreCell, ScopeTag, SourceDrawer } from '../../components/common';
import { basisLabel, formatNum, friendlyError, scopeLabel, statusLabel } from '../../utils/format';
import { SUBJECT_DISPLAY_NAMES } from '../../../shared/contracts/domain';
import type { ScopeType } from '../../../shared/contracts/domain';

export type StudentMetricKind = 'SCORE_RATE' | 'POINTS' | 'RANK';

export interface MetricOptionItem {
  value: string;
  label: string;
  kind?: string;
  subjectCode?: string | null;
  scoreBasis?: string;
}

export function buildMetricOptions(records: any[], subjectDict?: Record<string, string>): MetricOptionItem[] {
  const map = new Map<string, MetricOptionItem>();
  for (const rec of records || []) {
    for (const s of rec.scores || []) {
      if (!s.metricCode || map.has(s.metricCode)) continue;
      const subName = (s.subjectCode && (subjectDict?.[s.subjectCode] || SUBJECT_DISPLAY_NAMES[s.subjectCode])) || undefined;
      map.set(s.metricCode, {
        value: s.metricCode,
        label: `${subName || s.displayName}（${basisLabel(s.scoreBasis)}）`,
        kind: s.kind,
        subjectCode: s.subjectCode ?? null,
        scoreBasis: s.scoreBasis
      });
    }
  }
  return [...map.values()];
}

export function pickDefaultMetricCode(options: MetricOptionItem[]): string {
  if (!options.length) return '';
  const total = options.find((o) => o.kind === 'TOTAL' || o.value.startsWith('total:'));
  if (total) return total.value;
  const preferred = options.find((o) => /history|数学|历史/.test(o.value + o.label)) || options.find((o) => /math/.test(o.value));
  return (preferred || options[0]).value;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}

function fmtScoreVal(v: number | null | undefined, suffix = ''): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
  return `${formatNum(Number(v), 2)}${suffix}`;
}

export function buildStudentTrendModel(records: any[], metricCode: string, metricKind: StudentMetricKind, rankScope: ScopeType) {
  const sorted = (records || []).slice().sort((a, b) =>
    String(a.examDate || '').localeCompare(String(b.examDate || '')) || String(a.examId).localeCompare(String(b.examId))
  );
  const labels: string[] = [];
  const meta: Array<{ rec: any; score: any | null; rank: any | null; y: number | null }> = [];

  for (const rec of sorted) {
    labels.push(`${rec.examName}（${rec.examDate}）`);
    const score = (rec.scores || []).find((s: any) => s.metricCode === metricCode) || null;
    const rank = score ? (score.ranks || []).find((r: any) => r.scopeType === rankScope) || null : null;
    const validScore = Boolean(score && score.valueStatus === 'VALID' && score.quality !== 'CONFLICT');
    let y: number | null = null;
    if (validScore) {
      if (metricKind === 'POINTS' && score.pointsU !== null && score.pointsU !== undefined) y = Number(score.pointsU) / 10000;
      else if (metricKind === 'SCORE_RATE' && score.scoreRate !== null && score.scoreRate !== undefined) y = Number(score.scoreRate);
      else if (metricKind === 'RANK' && rank && rank.status === 'VALID' && rank.rankValue !== null && rank.rankValue !== undefined) y = Number(rank.rankValue);
    }
    meta.push({ rec, score, rank, y });
  }

  const seriesName = metricKind === 'POINTS' ? '原始分（分）' : metricKind === 'SCORE_RATE' ? '得分率（%）' : `名次（${scopeLabel(rankScope)}）`;
  const option = {
    tooltip: {
      trigger: 'item',
      formatter: (params: any) => {
        const idx = Array.isArray(params) ? params[0]?.dataIndex : params?.dataIndex;
        const m = meta[Number(idx)];
        if (!m) return '';
        const s = m.score;
        const stText = s ? statusLabel(s.valueStatus) : (m.rec.participationState === 'ABSENT' ? '缺考（未参加本科目有效成绩）' : '无该指标记录');
        const rk = m.rank;
        const rankText = rk
          ? `${scopeLabel(rk.scopeType)}（${rk.scopeLabel || rk.populationKey}）：${rk.rankValue !== null && rk.status === 'VALID' ? `第 ${rk.rankValue} 名` : statusLabel(rk.status)}${rk.validCount != null ? ` / 参考 ${rk.validCount} 人` : '（参考人数未知）'}`
          : '无该排名范围名次';
        return [
          `<strong>${escapeHtml(m.rec.examName)}（${escapeHtml(m.rec.examDate)}）</strong>`,
          `分数：${s ? (s.pointsU === null || s.pointsU === undefined ? '—' : fmtScoreVal(s.pointsU / 10000, ' 分')) : '—'}`,
          `满分：${s?.maxU ? fmtScoreVal(s.maxU / 10000, ' 分') : '未知'}`,
          `得分率：${s?.scoreRate !== null && s?.scoreRate !== undefined && validScoreText(s) ? `${formatNum(s.scoreRate, 1)}%` : '—'}`,
          `状态：${stText}（${s?.valueStatus || m.rec.participationState || 'MISSING'}）`,
          `排名范围：${escapeHtml(rankText)}`,
          '提示：点击该点查看来源单元格（无 sourceRefId 时提示手工来源）'
        ].join('<br/>');
      }
    },
    grid: { left: 56, right: 28, top: 36, bottom: 80 },
    xAxis: { type: 'category', data: labels, axisLabel: { rotate: labels.length > 3 ? 24 : 0, fontSize: 11 } },
    yAxis: metricKind === 'RANK'
      ? { type: 'value', inverse: true, name: '名次（越小越好，轴已反转）', minInterval: 1 }
      : { type: 'value', name: seriesName, min: metricKind === 'SCORE_RATE' ? 0 : undefined },
    series: [
      {
        name: seriesName,
        type: 'line',
        connectNulls: false,
        smooth: false,
        symbolSize: 9,
        data: meta.map((m) => m.y),
        itemStyle: { color: '#1565a6' },
        lineStyle: { width: 2 }
      }
    ]
  };
  return { labels, meta, option };
}

function validScoreText(s: any): boolean {
  return Boolean(s && s.valueStatus === 'VALID' && s.quality !== 'CONFLICT');
}

export function buildSubjectRateBarOption(rec: any, subjectDict?: Record<string, string>) {
  const seen = new Set<string>();
  const subs: any[] = [];
  for (const s of rec?.scores || []) {
    if (s.kind !== 'SUBJECT' && !s.subjectCode) continue;
    const key = s.subjectCode || s.metricCode;
    if (seen.has(key)) continue;
    seen.add(key);
    subs.push(s);
  }
  const labels = subs.map((s) => (s.subjectCode && (subjectDict?.[s.subjectCode] || SUBJECT_DISPLAY_NAMES[s.subjectCode])) || s.displayName);
  return {
    labels,
    option: {
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const p = Array.isArray(params) ? params[0] : params;
          const s = subs[p?.dataIndex ?? -1];
          if (!s) return '';
          return [
            `<strong>${escapeHtml(labels[p?.dataIndex ?? -1] || '')}</strong>`,
            `得分率：${s.scoreRate !== null && s.scoreRate !== undefined && validScoreText(s) ? `${formatNum(s.scoreRate, 1)}%` : '—'}`,
            `原始分：${s.pointsU !== null && s.pointsU !== undefined ? `${formatNum(s.pointsU / 10000)} / ${s.maxU ? formatNum(s.maxU / 10000) : '—'} 分` : statusLabel(s.valueStatus)}`,
            `口径：${basisLabel(s.scoreBasis)}；状态：${statusLabel(s.valueStatus)}`
          ].join('<br/>');
        }
      },
      grid: { left: 48, right: 24, top: 36, bottom: 32 },
      xAxis: { type: 'category', data: labels },
      yAxis: { type: 'value', name: '得分率(%)', min: 0, max: 100 },
      series: [{ name: '得分率(%)', type: 'bar', barMaxWidth: 42, data: subs.map((s) => (validScoreText(s) ? s.scoreRate : null)), itemStyle: { color: '#2f8f83' } }]
    }
  };
}

export function StudentTrendSection(props: {
  studentId: string;
  records: any[];
  subjectDict?: Record<string, string>;
  metricKind: StudentMetricKind;
  onMetricKindChange: (k: StudentMetricKind) => void;
  metricCode: string;
  onMetricCodeChange: (code: string) => void;
  rankScope: ScopeType;
  onRankScopeChange: (s: ScopeType) => void;
  onExamChange?: (examId: string) => void;
  onOpenQuestionExam?: (examId: string, subjectCode?: string) => void;
}) {
  const { records, metricKind, metricCode, rankScope } = props;
  const [barExamId, setBarExamId] = useState('');
  const [baseExamId, setBaseExamId] = useState('');
  const [curExamId, setCurExamId] = useState('');
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);

  const metricOptions = useMemo(() => buildMetricOptions(records, props.subjectDict), [records, props.subjectDict]);
  const defaultMetricCode = useMemo(() => pickDefaultMetricCode(metricOptions), [metricOptions]);
  const activeMetricCode = metricCode || defaultMetricCode;

  const examOptions = useMemo(() => {
    const seen = new Map<string, { value: string; label: string }>();
    const sorted = (records || []).slice().sort((a, b) => String(a.examDate).localeCompare(String(b.examDate)));
    for (const r of sorted) if (!seen.has(r.examId)) seen.set(r.examId, { value: r.examId, label: `${r.examName}（${r.examDate}）` });
    return [...seen.values()];
  }, [records]);

  const sortedRecords = useMemo(
    () => (records || []).slice().sort((a, b) => String(a.examDate || '').localeCompare(String(b.examDate || ''))),
    [records]
  );

  const effectiveBarExamId = barExamId || sortedRecords[sortedRecords.length - 1]?.examId || '';
  const barRec = sortedRecords.find((r) => r.examId === effectiveBarExamId) || null;

  const effectiveBaseExamId = baseExamId || examOptions[examOptions.length - 2]?.value || '';
  const effectiveCurExamId = curExamId || examOptions[examOptions.length - 1]?.value || '';

  const trendModel = useMemo(
    () => buildStudentTrendModel(records, activeMetricCode, metricKind, rankScope),
    [records, activeMetricCode, metricKind, rankScope]
  );

  const barModel = useMemo(() => buildSubjectRateBarOption(barRec, props.subjectDict), [barRec, props.subjectDict]);

  const compareEnabled = Boolean(effectiveBaseExamId && effectiveCurExamId && effectiveBaseExamId !== effectiveCurExamId);
  const pairCompareQ = useQuery({
    queryKey: ['analysis', 'compare', 'student-pair', props.studentId, effectiveBaseExamId, effectiveCurExamId, rankScope],
    enabled: compareEnabled && Boolean(props.studentId),
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.compare({
      baselineExamId: effectiveBaseExamId,
      currentExamId: effectiveCurExamId,
      scope: {
        examIds: [effectiveBaseExamId, effectiveCurExamId],
        studentIds: [props.studentId],
        populationMode: 'EXAM_PARTICIPANTS',
        cohort: rankScope ? { scopeType: rankScope } : null
      },
      metricKeys: ['POINTS', 'SCORE_RATE', 'RANK'],
      rankScope: rankScope || undefined,
      page: 1,
      pageSize: 50
    }))
  });

  const fmtCompareValue = (v: number | null | undefined, unit: string) => {
    if (v === null || v === undefined) return '—';
    if (unit === 'rank') return String(Math.round(Number(v)));
    if (unit === 'pp' || unit === 'percent') return `${Number(v).toFixed(1)}%`;
    return formatNum(Number(v), 2);
  };

  const historyColumns: any[] = [
    {
      title: '考试（日期升序）', key: 'exam', width: 180,
      render: (_: unknown, r: any) => (
        <div>
          <div style={{ fontWeight: 600 }}>{r.examName}</div>
          <div style={{ fontSize: 12, color: '#64748b' }}>{r.examDate}</div>
          <div style={{ fontSize: 11, color: '#64748b' }}>当时班级：{r.classLabel || '—'}</div>
        </div>
      )
    },
    {
      title: '各科分数（含状态 / 口径 / 来源）', key: 'scores',
      render: (_: unknown, r: any) => (
        <Space size={[10, 6]} wrap style={{ maxWidth: 720 }}>
          {(r.scores || []).map((s: any) => {
            const label = (s.subjectCode && (props.subjectDict?.[s.subjectCode] || SUBJECT_DISPLAY_NAMES[s.subjectCode])) || s.displayName;
            return (
              <Tooltip key={`${s.metricId}-${s.metricCode}`} title={`${s.displayName} · ${basisLabel(s.scoreBasis)}${s.maxU ? ` · 满分 ${formatNum(s.maxU / 10000)}` : ''}`}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, borderBottom: '1px dashed #e2e8f0' }}>
                  <span style={{ color: '#475569' }}>{label}:</span>
                  <ScoreCell pointsU={s.pointsU} status={s.valueStatus} basis={s.scoreBasis} maxU={s.maxU} sourceRefId={s.sourceRefId} onSource={(id) => setSourceRefId(id)} />
                </span>
              </Tooltip>
            );
          })}
          {!(r.scores || []).length ? <Tag>该考试无成绩记录（未参加/缺失，不等于 0 分）</Tag> : null}
        </Space>
      )
    },
    {
      title: '排名列表（按各自范围标注，不混范围）', key: 'ranks', width: 340,
      render: (_: unknown, r: any) => {
        const tags: any[] = [];
        for (const s of r.scores || []) {
          for (const rk of s.ranks || []) {
            tags.push({ score: s, rk });
          }
        }
        if (!tags.length) return <span style={{ color: '#94a3b8' }}>—</span>;
        return (
          <Space size={4} wrap>
            {tags.map(({ score, rk }, idx) => (
              <Tooltip key={`${rk.cohortId}-${idx}`} title={`${score.displayName} · 群体 ${rk.populationKey} · 统计人数口径 ${rk.countBasis}`}>
                <Tag color={rk.scopeType === rankScope ? 'blue' : 'default'} style={{ marginInlineEnd: 0 }}>
                  {rk.scopeLabel || scopeLabel(rk.scopeType)}：{rk.status === 'VALID' && rk.rankValue !== null ? `第 ${rk.rankValue} 名` : statusLabel(rk.status)}
                  {rk.validCount != null ? `（参考 ${rk.validCount} 人）` : '（人数未知）'}
                </Tag>
              </Tooltip>
            ))}
          </Space>
        );
      }
    },
    ...(props.onOpenQuestionExam ? [{
      title: '逐题下钻', key: 'qLink', width: 100,
      render: (_: unknown, r: any) => (
        <Button type="link" size="small" style={{ padding: 0 }} data-testid={`trend-row-questions-${r.examId}`} onClick={() => props.onOpenQuestionExam?.(r.examId, (r.scores || []).find((s: any) => s.subjectCode)?.subjectCode)}>
          逐题小题
        </Button>
      )
    }] : [])
  ];

  const pairRow = pairCompareQ.data?.items?.find((i: any) => i.studentId === props.studentId) || pairCompareQ.data?.items?.[0];
  const resolvedCols: any[] = pairCompareQ.data?.resolvedColumns || (pairCompareQ.data?.metricKeys || []).map((k: string) => ({ key: k, label: k, mode: k }));

  const pairColumns: any[] = [
    { title: '指标', dataIndex: 'label', width: 200 },
    { title: '基线值', dataIndex: 'baseText', width: 100 },
    { title: '当前值', dataIndex: 'curText', width: 100 },
    {
      title: '差值与方向', dataIndex: 'm', width: 210,
      render: (m: any) => <DirectionCell delta={m.delta} direction={m.direction} comparability={m.comparability} unit={m.unit} reasons={m.reasons} />
    },
    {
      title: '可比性与原因（reasons）', key: 'reasons',
      render: (_: unknown, r: any) => (
        <Space size={4} wrap>
          <Tag color={r.m.comparability === 'COMPARABLE' ? 'green' : r.m.comparability === 'CAUTION' ? 'orange' : 'default'}>
            {statusLabel(r.m.comparability)}
          </Tag>
          <span style={{ fontSize: 12, color: '#475569' }}>{(r.m.reasons || []).join('；') || '同口径直接可比'}</span>
        </Space>
      )
    }
  ];

  return (
    <>
      <Card
        size="small"
        title="成绩与排名趋势"
        style={{ marginBottom: 12 }}
        extra={<RevisionNote revision={pairCompareQ.data?.dataRevision} />}
      >
        <Space wrap size={12} style={{ marginBottom: 10 }}>
          <Radio.Group
            value={metricKind}
            onChange={(e) => props.onMetricKindChange(e.target.value)}
            optionType="button"
            options={[
              { value: 'SCORE_RATE', label: '得分率（六科同量纲比较）' },
              { value: 'POINTS', label: '原始分' },
              { value: 'RANK', label: '排名' }
            ]}
          />
          <Select
            aria-label="趋势科目指标选择"
            showSearch
            optionFilterProp="label"
            style={{ width: 250 }}
            placeholder="选择指标（默认总分/科目）"
            value={activeMetricCode || undefined}
            options={metricOptions.map((o) => ({ value: o.value, label: o.label }))}
            onChange={(v) => props.onMetricCodeChange(v)}
          />
          <Select
            aria-label="趋势排名范围"
            showSearch
            optionFilterProp="label"
            style={{ width: 170 }}
            value={rankScope}
            options={[
              { value: 'CLASS', label: '班级排名（CLASS）' },
              { value: 'SCHOOL', label: '学校排名（SCHOOL）' },
              { value: 'DISTRICT', label: '区县排名（DISTRICT）' },
              { value: 'CITY', label: '市排名（CITY）' },
              { value: 'PROVINCE', label: '省排名（PROVINCE）' }
            ]}
            onChange={(v) => props.onRankScopeChange(v)}
          />
        </Space>

        {metricKind === 'POINTS' ? (
          <Alert type="info" showIcon style={{ marginBottom: 8 }} message="原始分口径提示：不同科目/不同满分（如语文 150 与历史 100）不比绝对分差；缺考、未选考、未扫描以 null 断线显示。" />
        ) : metricKind === 'RANK' ? (
          <Alert type="info" showIcon style={{ marginBottom: 8 }} message={`名次越小越好（纵轴已反转，当前范围：${scopeLabel(rankScope)}）；不同 rankScope 的名次不混画、不连线插值。`} />
        ) : (
          <Alert type="info" showIcon style={{ marginBottom: 8 }} message="得分率按各科满分折算（0–100%），适合六科同量纲趋势比较；缺考/未选考/无记录以 null 断线，绝不补 0。" />
        )}

        <QueryState
          loading={false}
          error={null}
          empty={trendModel.meta.length === 0 || !activeMetricCode}
          emptyText="暂无该生的历史考试或该指标成绩记录，因此不绘制假成绩折线。请先导入该生成绩单，或在上方切换其他已有科目指标。"
        >
          {trendModel.meta.length > 0 && activeMetricCode ? (
            <>
              <ReactECharts
                option={trendModel.option}
                style={{ height: 260, width: '100%' }}
                notMerge
                onEvents={{
                  click: (params: any) => {
                    const m = trendModel.meta[Number(params?.dataIndex)];
                    if (!m) return;
                    const refId = m.score?.sourceRefId || m.rank?.sourceRefId || m.rec.sourceRefId || null;
                    if (refId) setSourceRefId(refId);
                    else message.info('该数据点无 sourceRefId（可能为手工来源或未关联源单元格），请到下方明细核对口径');
                  }
                }}
              />
              <div style={{ fontSize: 12, color: '#64748b' }}>点击折线上的数据点可打开来源抽屉，查看原始单元格与推断链；断线处代表缺失/缺考而非 0 分。</div>
            </>
          ) : null}
        </QueryState>
      </Card>

      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col span={24}>
          <Card
            size="small"
            title="六科得分率同量纲对比柱状图"
            extra={
              <Select
                aria-label="六科得分率考试选择"
                showSearch
                optionFilterProp="label"
                style={{ width: 240 }}
                placeholder="选择考试"
                value={effectiveBarExamId || undefined}
                options={examOptions}
                onChange={(v) => { setBarExamId(v); props.onExamChange?.(v); }}
              />
            }
          >
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
              六科统一用得分率，不拿语文150与历史100原分比均衡。柱高为该次考试各科得分率（0–100%），非有效成绩留空不画 0 柱。
            </Typography.Paragraph>
            <QueryState loading={false} error={null} empty={!barModel.labels.length} emptyText="所选考试暂无该生单科成绩（请确认已导入单科成绩或切换考试）。">
              {barModel.labels.length > 0 ? <ReactECharts option={barModel.option} style={{ height: 260, width: '100%' }} notMerge /> : null}
            </QueryState>
          </Card>
        </Col>
      </Row>

      <Card size="small" title="考试历史明细（按考试日期升序；旧考试仍归当时班级）" style={{ marginBottom: 12 }}>
        <QueryState loading={false} error={null} empty={sortedRecords.length === 0} emptyText="该生暂无考试参与或成绩记录（不代表 0 分）。可先在数据中心为该生所在班级导入成绩。">
          <Table
            rowKey="examId"
            columns={historyColumns}
            dataSource={sortedRecords}
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
          />
        </QueryState>
      </Card>

      <Card size="small" title="任意两次考试对比（统一分析引擎，同口径比较）" style={{ marginBottom: 12 }}>
        <Space wrap size={12} style={{ marginBottom: 10 }}>
          <span>基线考试</span>
          <Select
            aria-label="个人对比基线考试" showSearch optionFilterProp="label" style={{ width: 240 }}
            value={effectiveBaseExamId || undefined} placeholder="选择基线考试" options={examOptions}
            onChange={(v) => setBaseExamId(v || '')}
          />
          <span>本次考试</span>
          <Select
            aria-label="个人对比当前考试" showSearch optionFilterProp="label" style={{ width: 240 }}
            value={effectiveCurExamId || undefined} placeholder="选择本次考试" options={examOptions}
            onChange={(v) => setCurExamId(v || '')}
          />
          <ScopeTag scopeType={rankScope} />
        </Space>

        {examOptions.length < 2 || !compareEnabled ? (
          <Alert type="info" showIcon message="任意两次考试对比需要至少 2 次考试记录，且基线考试与本次考试不能是同一场考试。" description={examOptions.length < 2 ? '当前该生考试次数不足两次，暂不能计算两次考试差值。' : '当前基线与当前选择了同一场考试，请重新选择两次不同考试。'} />
        ) : pairCompareQ.error ? (
          <Alert type="error" showIcon message="两次考试对比读取失败" description={friendlyError(pairCompareQ.error)} action={<Button size="small" onClick={() => void pairCompareQ.refetch()}>重试</Button>} />
        ) : (
          <QueryState loading={pairCompareQ.isLoading} error={null} empty={!pairCompareQ.isLoading && !pairRow} emptyText="所选两次考试中未找到该生的可比参与记录（未参加不等于 0 分）。">
            {pairRow ? (
              <Table
                rowKey="key"
                columns={pairColumns}
                dataSource={resolvedCols.map((col) => {
                  const m = pairRow.metrics?.[col.key] || { baseValue: null, currentValue: null, delta: null, unit: '', direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE', reasons: ['响应缺少该指标结果'] };
                  return {
                    key: col.key,
                    label: col.label || col.key,
                    baseText: fmtCompareValue(m.baseValue, m.unit === 'rank' ? 'rank' : col.mode === 'SCORE_RATE' ? 'percent' : 'point'),
                    curText: fmtCompareValue(m.currentValue, m.unit === 'rank' ? 'rank' : col.mode === 'SCORE_RATE' ? 'percent' : 'point'),
                    m
                  };
                })}
                size="small"
                scroll={{ x: 'max-content' }}
                pagination={false}
              />
            ) : null}
          </QueryState>
        )}
      </Card>

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </>
  );
}
