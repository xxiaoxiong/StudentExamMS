import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Card, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { DownloadOutlined } from '@ant-design/icons';
import { callApi } from '../../api';
import { DirectionCell, PageHeader, QueryState, RevisionNote, SourceDrawer } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { formatNum, friendlyError, scopeLabel } from '../../utils/format';
import type { ScopeType } from '../../../shared/contracts/domain';

type DirectionFilter = 'ALL' | 'IMPROVE' | 'DECLINE' | 'FLAT';
type PopulationMode = 'COMMON_STUDENTS' | 'EXAM_PARTICIPANTS';
type SortMode = 'delta_desc' | 'delta_asc' | 'name_asc';

export interface CompareColumnMeta {
  key: string;
  label: string;
  mode: 'POINTS' | 'SCORE_RATE' | 'RANK';
  rankScope?: ScopeType | null;
  unitText?: string;
}

function modeFromKey(key: string): 'POINTS' | 'SCORE_RATE' | 'RANK' {
  if (key === 'RANK' || key.endsWith(':RANK')) return 'RANK';
  if (key === 'SCORE_RATE' || key.endsWith(':SCORE_RATE')) return 'SCORE_RATE';
  return 'POINTS';
}

export function resolveCompareColumns(data: any, fallbackKeys: string[], metricNameMap?: Map<string, string>, defaultRankScope?: string): CompareColumnMeta[] {
  const keys: string[] = Array.isArray(data?.metricKeys) && data.metricKeys.length ? data.metricKeys : fallbackKeys;
  const resolved: any[] = Array.isArray(data?.resolvedColumns) ? data.resolvedColumns : [];
  return keys.map((key) => {
    const hit = resolved.find((c) => c?.key === key);
    if (hit) {
      return {
        key,
        label: hit.label || key,
        mode: hit.mode || modeFromKey(key),
        rankScope: hit.rankScope || defaultRankScope || null,
        unitText: hit.mode === 'POINTS' || (!hit.mode && modeFromKey(key) === 'POINTS') ? '单位：分' : (hit.mode === 'SCORE_RATE' || modeFromKey(key) === 'SCORE_RATE') ? '单位：%' : `名次（${scopeLabel(hit.rankScope || defaultRankScope)}）越小越好`
      };
    }
    const mode = modeFromKey(key);
    const codePrefix = key.includes(':') ? key.replace(/:(POINTS|SCORE_RATE|RANK)$/, '') : '';
    const baseName = codePrefix ? (metricNameMap?.get(codePrefix) || codePrefix) : '总分';
    const modeLabel = mode === 'POINTS' ? '分数' : mode === 'SCORE_RATE' ? '得分率' : '名次';
    const unitText = mode === 'POINTS' ? '单位：分' : mode === 'SCORE_RATE' ? '单位：%' : `名次（${scopeLabel(defaultRankScope || 'SCHOOL')}）越小越好`;
    return { key, label: `${baseName}·${modeLabel}`, mode, rankScope: defaultRankScope || null, unitText };
  });
}

export function formatCompareValue(v: number | null | undefined, unit: string, mode: string): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '';
  if (mode === 'RANK' || unit === 'rank') return String(Math.round(Number(v)));
  if (mode === 'SCORE_RATE' || unit === 'percent' || unit === 'pp') return `${Number(v).toFixed(1)}%`;
  return formatNum(Number(v), 2);
}

function missingSideLabel(record: any, side: 'base' | 'current', m: any): string {
  const st = (side === 'base' ? record?.baseStatus : record?.currentStatus) || m?.[`${side}Status`] || m?.state || '';
  const participated = side === 'base' ? record?.participationBase : record?.participationCurrent;
  const reasons = ((m?.reasons || []) as string[]).join('；');
  if (st === 'ABSENT_IN_EXAM' || participated === false || reasons.includes('无参与记录') || reasons.includes('未参加')) return '未参评';
  if (st === 'ABSENT' || /ABSENT|缺考/.test(reasons)) return '缺考';
  if (st === 'NOT_SELECTED' || /NOT_SELECTED|未选考/.test(reasons)) return '未选考';
  if (st === 'NOT_SCANNED' || /NOT_SCANNED|未扫描/.test(reasons)) return '未扫描';
  return '—';
}

/** 当前值 / 基线值；缺失/未参加显示“缺考/未参评/—”，绝不把缺失渲染为 0。 */
export function formatCompareCellText(record: any, m: any, mode: 'POINTS' | 'SCORE_RATE' | 'RANK'): string {
  if (!m) return '—';
  const b = m.baseValue;
  const c = m.currentValue;
  const bNull = b === null || b === undefined;
  const cNull = c === null || c === undefined;
  if (bNull && cNull) {
    const lb = missingSideLabel(record, 'base', m);
    if (lb !== '—') return lb;
    const lc = missingSideLabel(record, 'current', m);
    return lc !== '—' ? lc : '—';
  }
  const bText = bNull ? missingSideLabel(record, 'base', m) : formatCompareValue(b, m.unit, mode);
  const cText = cNull ? missingSideLabel(record, 'current', m) : formatCompareValue(c, m.unit, mode);
  return `${cText} / ${bText}`;
}

export function ComparePage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const globalClassId = useContextStore((s) => s.globalClassId);
  const setGlobalClassId = useContextStore((s) => s.setGlobalClassId);

  // null means "not explicitly chosen by user, follow default/URL logic"; '' means explicitly cleared.
  const [baseState, setBaseState] = useState<string | null>(null);
  const [curState, setCurState] = useState<string | null>(null);
  const [classId, setClassId] = useState<string>(() => searchParams.get('classId') || globalClassId || '');
  const [populationMode, setPopulationMode] = useState<PopulationMode>(() =>
    searchParams.get('populationMode') === 'EXAM_PARTICIPANTS' ? 'EXAM_PARTICIPANTS' : 'COMMON_STUDENTS'
  );
  const [rankScope, setRankScope] = useState<ScopeType>(() => {
    const r = searchParams.get('rankScope');
    return r === 'CLASS' || r === 'SCHOOL' || r === 'DISTRICT' || r === 'CITY' || r === 'PROVINCE' ? r : 'SCHOOL';
  });
  const [selectedMetricKeys, setSelectedMetricKeys] = useState<string[]>(() => {
    const mk = searchParams.get('metricKeys');
    return mk ? mk.split(',').filter(Boolean) : ['RANK', 'POINTS'];
  });
  const [direction, setDirection] = useState<DirectionFilter>(() => {
    const d = searchParams.get('direction') || searchParams.get('directionFilter');
    return d === 'IMPROVE' || d === 'DECLINE' || d === 'FLAT' ? d : 'ALL';
  });
  const [sort, setSort] = useState<SortMode>(() => {
    const s = searchParams.get('sort');
    return s === 'delta_asc' || s === 'name_asc' ? s : 'delta_desc';
  });
  const [page, setPage] = useState(() => Math.max(1, Number(searchParams.get('page') || '1') || 1));
  const pageSize = 50;

  const [includeName, setIncludeName] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [exportPreviewInfo, setExportPreviewInfo] = useState<any | null>(null);
  const [exportResult, setExportResult] = useState<any | null>(null);
  const [sourceRefId, setSourceRefId] = useState<string | null>(null);

  const examsQ = useQuery({
    queryKey: ['exams', 'compare-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200, sort: 'exam_date_asc' }))
  });
  const classesQ = useQuery({
    queryKey: ['classes', 'compare-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 }))
  });

  const exams: any[] = useMemo(() => {
    const raw = Array.isArray(examsQ.data) ? examsQ.data : examsQ.data?.items || [];
    return raw.slice().sort((a: any, b: any) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
  }, [examsQ.data]);
  const classes: any[] = Array.isArray(classesQ.data) ? classesQ.data : classesQ.data?.items || [];

  const urlBaseline = searchParams.get('baselineExamId') || '';
  const urlCurrent = searchParams.get('currentExamId') || searchParams.get('examId') || '';

  const { defaultBaseId, defaultCurId } = useMemo(() => {
    if (!exams.length) return { defaultBaseId: '', defaultCurId: '' };
    const cId = urlCurrent || exams[exams.length - 1].id;
    const idx = exams.findIndex((e: any) => e.id === cId);
    let bId = urlBaseline || '';
    if (!bId) bId = idx > 0 ? exams[idx - 1].id : (exams.length >= 2 && cId === exams[exams.length - 1].id ? exams[exams.length - 2].id : '');
    return { defaultBaseId: bId, defaultCurId: cId };
  }, [exams, urlBaseline, urlCurrent]);

  const baselineExamId = baseState !== null ? baseState : defaultBaseId;
  const currentExamId = curState !== null ? curState : defaultCurId;
  const sameExamError = Boolean(baselineExamId && currentExamId && baselineExamId === currentExamId);
  const validPair = Boolean(baselineExamId && currentExamId && !sameExamError);

  // Register resolved exam pair context after defaults computed as well.
  useRegisterPageContext({
    pageId: 'compare',
    classId: classId || undefined,
    examId: currentExamId || undefined,
    baselineExamId: baselineExamId || undefined,
    rankScope,
    filters: { populationMode, directionFilter: direction, sort }
  });

  const curExamDetailQ = useQuery({
    queryKey: ['exams', 'get', currentExamId],
    enabled: Boolean(currentExamId),
    queryFn: () => callApi<any>(() => window.studyAPI.exams.get({ examId: currentExamId }))
  });

  const metricOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: 'POINTS', label: '总分分数' },
      { value: 'SCORE_RATE', label: '总分得分率' },
      { value: 'RANK', label: '总分名次' }
    ];
    const seen = new Set(opts.map((o) => o.value));
    for (const m of curExamDetailQ.data?.metrics || []) {
      if (m.kind !== 'SUBJECT' || !m.scoreBasis || !m.metricCode) continue;
      const entries = [
        { value: `${m.metricCode}:POINTS`, label: `${m.displayName}分数` },
        { value: `${m.metricCode}:RANK`, label: `${m.displayName}名次` },
        { value: `${m.metricCode}:SCORE_RATE`, label: `${m.displayName}得分率` }
      ];
      for (const e of entries) if (!seen.has(e.value)) { seen.add(e.value); opts.push(e); }
    }
    return opts;
  }, [curExamDetailQ.data]);

  const metricNameMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const mt of curExamDetailQ.data?.metrics || []) m.set(mt.metricCode, mt.displayName);
    return m;
  }, [curExamDetailQ.data]);

  const compareQ = useQuery({
    queryKey: ['analysis', 'compare', baselineExamId, currentExamId, classId, populationMode, rankScope, selectedMetricKeys, direction, sort, page],
    enabled: validPair,
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.compare({
      baselineExamId,
      currentExamId,
      scope: {
        examIds: [baselineExamId, currentExamId],
        classIds: classId ? [classId] : undefined,
        populationMode,
        cohort: rankScope ? { scopeType: rankScope } : null
      },
      metricKeys: selectedMetricKeys.length ? selectedMetricKeys : ['SCORE_RATE'],
      rankScope: rankScope || undefined,
      directionFilter: direction === 'ALL' ? 'ALL' : direction,
      sort,
      page,
      pageSize
    }))
  });

  const updateUrl = (patch: Record<string, string | undefined>) => {
    const sp = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v); else sp.delete(k);
    }
    setSearchParams(sp, { replace: true });
  };

  const data = compareQ.data;
  const activeMetricKeys: string[] = useMemo(
    () => (selectedMetricKeys.length ? selectedMetricKeys : ['SCORE_RATE']),
    [selectedMetricKeys]
  );
  const columnsMeta = useMemo(
    () => resolveCompareColumns(data, activeMetricKeys, metricNameMap, rankScope),
    [data, activeMetricKeys, metricNameMap, rankScope]
  );

  const columns: any[] = useMemo(() => {
    const nameCol: any = {
      title: '姓名',
      dataIndex: 'studentName',
      fixed: 'left',
      width: 140,
      render: (v: string, record: any) => (
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(`/students/${record.studentId}`)}>
          {v || record.studentId}
        </Button>
      )
    };
    const metricCols: any[] = columnsMeta.map((col) => ({
      title: (
        <div>
          <div>{col.label}</div>
          <div style={{ fontSize: 11, fontWeight: 400, color: '#64748b' }}>{col.unitText}</div>
        </div>
      ),
      key: col.key,
      width: col.mode === 'POINTS' ? 260 : 240,
      render: (_: unknown, record: any) => {
        const m = record.metrics?.[col.key];
        if (!m) return <span style={{ color: '#94a3b8' }}>—</span>;
        const text = formatCompareCellText(record, m, col.mode);
        const reasonsTitle = (m.reasons || []).join('；');
        return (
          <div title={reasonsTitle} data-direction={m.direction} data-comparability={m.comparability} style={{ display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'flex-start' }}>
            <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
              <strong style={{ color: m.currentValue === null || m.currentValue === undefined ? '#64748b' : undefined }}>{text}</strong>
            </span>
            <Space size={4} wrap>
              <DirectionCell delta={m.delta} direction={m.direction} comparability={m.comparability} unit={m.unit} reasons={m.reasons} />
              {m.sourceRefIds?.length ? (
                <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 11 }} onClick={() => setSourceRefId(m.sourceRefIds[0])}>源</Button>
              ) : null}
            </Space>
          </div>
        );
      }
    }));
    return [nameCol, ...metricCols];
  }, [columnsMeta, navigate]);

  const baseExamObj = exams.find((e: any) => e.id === baselineExamId);
  const curExamObj = exams.find((e: any) => e.id === currentExamId);

  const runExport = async () => {
    if (!validPair) { message.warning('请先选择两次不同的考试再导出'); return; }
    setExporting(true);
    setExportResult(null);
    try {
      const exportScope = {
        examIds: [baselineExamId, currentExamId],
        classIds: classId ? [classId] : undefined,
        populationMode,
        cohort: rankScope ? { scopeType: rankScope } : null
      };
      const preview = await callApi<any>(() => window.studyAPI.reports.preview({
        reportType: 'COMPARE',
        scope: exportScope,
        fieldSelection: { includeName },
        directionFilter: direction,
        metricKeys: selectedMetricKeys.length ? selectedMetricKeys : ['SCORE_RATE'],
        sort,
        rankScope
      }));
      setExportPreviewInfo(preview);

      const saveRes = await callApi<any>(() => window.studyAPI.system.selectSavePath({
        kind: 'REPORT',
        suggestedName: '全班进退步对比.xlsx',
        format: 'XLSX'
      }));
      if (!saveRes || saveRes.canceled || !saveRes.saveToken) {
        message.info('已生成导出预览，保存对话框被取消，未写出文件');
        return;
      }
      const res = await callApi<any>(() => window.studyAPI.reports.export({
        snapshotId: preview.snapshotId,
        saveToken: saveRes.saveToken,
        confirmation: true,
        format: 'XLSX'
      }));
      setExportResult({ ...res, snapshotRevision: preview.dataRevision });
      message.success(`导出成功：${res.displayName}（SHA-256 前 12 位：${String(res.sha256 || '').slice(0, 12)}）`);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div data-testid="compare-page">
      <PageHeader
        title="全班进退步对比矩阵"
        subtitle="进步 = 基线名次 − 本次名次（得分/得分率进步 = 当前 − 基线）；共同学生与当次参评口径独立；不可比与缺考绝不按 0 处理。"
        extra={
          <>
            <Space size={6}>
              <Switch size="small" checked={includeName} onChange={setIncludeName} aria-label="导出包含姓名" />
              <span style={{ fontSize: 12 }}>导出含姓名（关闭则匿名）</span>
            </Space>
            <Button
              type="primary"
              icon={<DownloadOutlined />}
              data-testid="export-compare-btn"
              loading={exporting}
              disabled={!validPair}
              onClick={() => void runExport()}
            >
              导出对比 Excel
            </Button>
          </>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>基线考试</div>
            <Select
              data-testid="compare-baseline-select"
              aria-label="基线考试"
              showSearch
              optionFilterProp="label"
              style={{ width: 230 }}
              placeholder="选择基线考试"
              value={baselineExamId || undefined}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v) => { setBaseState(v || ''); setPage(1); updateUrl({ baselineExamId: v || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>当前考试</div>
            <Select
              data-testid="compare-current-select"
              aria-label="当前考试"
              showSearch
              optionFilterProp="label"
              style={{ width: 230 }}
              placeholder="选择当前考试"
              value={currentExamId || undefined}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v) => { setCurState(v || ''); setPage(1); updateUrl({ currentExamId: v || undefined, examId: undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>班级</div>
            <Select
              aria-label="对比班级"
              showSearch
              optionFilterProp="label"
              allowClear
              placeholder="全部班级"
              style={{ width: 180 }}
              value={classId || undefined}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => { setClassId(v || ''); setGlobalClassId(v || null); setPage(1); updateUrl({ classId: v || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>人员口径</div>
            <Select
              aria-label="人员比较口径"
              showSearch
              optionFilterProp="label"
              style={{ width: 220 }}
              value={populationMode}
              options={[
                { value: 'COMMON_STUDENTS', label: '共同学生（COMMON_STUDENTS）' },
                { value: 'EXAM_PARTICIPANTS', label: '当次参评/并集（EXAM_PARTICIPANTS）' }
              ]}
              onChange={(v) => { setPopulationMode(v); setPage(1); updateUrl({ populationMode: v }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>排名范围</div>
            <Select
              aria-label="排名范围"
              showSearch
              optionFilterProp="label"
              style={{ width: 160 }}
              value={rankScope}
              options={[
                { value: 'SCHOOL', label: '校排（SCHOOL）' },
                { value: 'CLASS', label: '班排（CLASS）' },
                { value: 'DISTRICT', label: '区县排（DISTRICT）' },
                { value: 'CITY', label: '市排（CITY）' },
                { value: 'PROVINCE', label: '省排（PROVINCE）' }
              ]}
              onChange={(v) => { setRankScope(v); setPage(1); updateUrl({ rankScope: v }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>矩阵指标列（多选）</div>
            <Select
              mode="multiple"
              aria-label="矩阵指标列"
              showSearch
              optionFilterProp="label"
              style={{ minWidth: 280, maxWidth: 420 }}
              placeholder="选择要展示的指标列"
              value={selectedMetricKeys}
              options={metricOptions}
              onChange={(vals) => { setSelectedMetricKeys(vals); setPage(1); updateUrl({ metricKeys: vals.join(',') || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>进退方向筛选</div>
            <Select
              aria-label="进退方向筛选"
              showSearch
              optionFilterProp="label"
              style={{ width: 150 }}
              value={direction}
              options={[
                { value: 'ALL', label: '全部（ALL）' },
                { value: 'IMPROVE', label: '进步（IMPROVE）' },
                { value: 'DECLINE', label: '退步（DECLINE）' },
                { value: 'FLAT', label: '持平（FLAT）' }
              ]}
              onChange={(v) => { setDirection(v); setPage(1); updateUrl({ direction: v === 'ALL' ? undefined : v, directionFilter: undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>矩阵排序</div>
            <Select
              aria-label="矩阵排序"
              showSearch
              optionFilterProp="label"
              style={{ width: 175 }}
              value={sort}
              options={[
                { value: 'delta_desc', label: '进步最多在前（delta_desc）' },
                { value: 'delta_asc', label: '退步最多在前（delta_asc）' },
                { value: 'name_asc', label: '按姓名排序（name_asc）' }
              ]}
              onChange={(v) => { setSort(v); setPage(1); updateUrl({ sort: v === 'delta_desc' ? undefined : v }); }}
            />
          </div>
        </div>
        <Alert
          type="info"
          showIcon
          style={{ marginTop: 10 }}
          message="共同学生与当次参评结果不同：共同学生仅比较两次均有记录的学生；当次参评/并集包含仅一次参加考试的学生（未参加方显示“未参评”，不显示 0 分）。名次指标按所选排名范围比较，不同 rankScope 不混比。"
        />
      </Card>

      {sameExamError ? (
        <Alert type="error" showIcon data-testid="compare-same-exam-error" message="基线考试与当前考试相同，不能进行比较" description="请在上方选择两场不同的考试，系统不会用同一场考试生成虚假的 0 差值。" style={{ marginBottom: 12 }} />
      ) : !validPair ? (
        <QueryState loading={examsQ.isLoading} error={null} empty={!examsQ.isLoading} emptyText="当前考试不足两次（或尚未选择完整基线/当前考试）。请先在数据中心导入至少两次考试成绩，或手动新建并导入两次考试。" onRetry={() => void examsQ.refetch()}>
          <span />
        </QueryState>
      ) : (
        <>
          {compareQ.error ? (
            <Alert
              type="error" showIcon message="进退步矩阵读取失败" description={friendlyError(compareQ.error)}
              action={<Button size="small" onClick={() => void compareQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }}
            />
          ) : null}

          {data ? (
            <Card size="small" style={{ marginBottom: 12 }} data-testid="compare-scope-summary">
              <Space direction="vertical" size={6} style={{ width: '100%' }}>
                <Space wrap size={16}>
                  <span>基线：<strong>{data.baselineExamName || baseExamObj?.name || baselineExamId}</strong>{baseExamObj?.examDate ? `（${baseExamObj.examDate}）` : ''}</span>
                  <span>→</span>
                  <span>当前：<strong>{data.currentExamName || curExamObj?.name || currentExamId}</strong>{curExamObj?.examDate ? `（${curExamObj.examDate}）` : ''}</span>
                  <RevisionNote revision={data.dataRevision} />
                  <Tag color="geekblue">R{data.dataRevision}</Tag>
                </Space>
                <Space wrap size={8}>
                  <Tag color="blue">共同学生数 commonStudentCount：{data.commonStudentCount ?? 0}</Tag>
                  <Tag>仅基线参加 baseOnlyCount：{data.baseOnlyCount ?? 0}</Tag>
                  <Tag>仅本次参加 currentOnlyCount：{data.currentOnlyCount ?? 0}</Tag>
                  <Tag>人口口径：{data.populationMode === 'COMMON_STUDENTS' ? '共同学生' : data.populationMode === 'EXAM_PARTICIPANTS' ? '当次参评/并集' : data.populationMode}</Tag>
                  {typeof data.notComparableCount === 'number' ? <Tag color="orange">不可比/缺失主列人数：{data.notComparableCount}</Tag> : null}
                  {data.directionCounts ? (
                    <Tag>方向计数：进步 {data.directionCounts.IMPROVE ?? 0} / 退步 {data.directionCounts.DECLINE ?? 0} / 持平 {data.directionCounts.FLAT ?? 0}</Tag>
                  ) : null}
                </Space>
                {Array.isArray(data.warnings) && data.warnings.length ? (
                  <Typography.Text type="warning" style={{ fontSize: 12 }}>不可比与口径说明：{data.warnings.join('；')}</Typography.Text>
                ) : (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>不可比说明：满分不同、计分口径(scoreBasis)不同、排名范围/群体不同或任一方缺考均判为不可比，reasons 见单元格悬停提示。</Typography.Text>
                )}
              </Space>
            </Card>
          ) : null}

          {exportPreviewInfo || exportResult ? (
            <Alert
              style={{ marginBottom: 12 }}
              type={exportResult ? 'success' : 'info'}
              showIcon
              closable
              onClose={() => { setExportPreviewInfo(null); setExportResult(null); }}
              message={exportResult ? `对比报告已导出：${exportResult.displayName}` : `导出预览快照已生成（${exportPreviewInfo?.snapshotId || ''}）`}
              description={
                <div style={{ fontSize: 12 }}>
                  {exportResult ? (
                    <div>
                      文件大小 {exportResult.sizeBytes !== undefined ? `${exportResult.sizeBytes} 字节（${(Number(exportResult.sizeBytes) / 1024).toFixed(1)} KB）` : '—'}；
                      SHA-256 前 12 位：<Tag style={{ fontFamily: 'monospace' }}>{String(exportResult.sha256 || '').slice(0, 12) || '—'}</Tag>
                    </div>
                  ) : (
                    <div>
                      预览记录数 {exportPreviewInfo.totalRows ?? exportPreviewInfo.rows?.length ?? '—'} · 数据版本 R{exportPreviewInfo.dataRevision} · 包含姓名：{includeName ? '是' : '否（匿名）'}。
                      {exportPreviewInfo.filterSummary ? ` 筛选：${exportPreviewInfo.filterSummary}` : ''}
                    </div>
                  )}
                  {exportPreviewInfo?.warnings?.length ? <div style={{ color: '#b45309', marginTop: 4 }}>提示：{exportPreviewInfo.warnings.join('；')}</div> : null}
                </div>
              }
            />
          ) : null}

          <QueryState
            loading={compareQ.isLoading}
            error={null}
            empty={!compareQ.isLoading && !compareQ.error && data && (data.items || []).length === 0}
            emptyText={`当前筛选下无可展示学生（方向筛选=${direction === 'ALL' ? '全部' : direction}）。可切换“人员比较口径”或放宽“进退方向筛选”后重试。`}
            onRetry={() => void compareQ.refetch()}
          >
            <Card size="small" styles={{ body: { padding: 0 } }}>
              <Table
                rowKey="studentId"
                columns={columns}
                dataSource={data?.items || []}
                size="small"
                scroll={{ x: 'max-content' }}
                pagination={{
                  current: page,
                  pageSize: 50,
                  total: data?.total ?? 0,
                  onChange: (p) => { setPage(p); updateUrl({ page: p > 1 ? String(p) : undefined }); },
                  showTotal: (t) => `共 ${t} 人（按当前筛选）`,
                  showSizeChanger: false
                }}
              />
            </Card>
          </QueryState>
        </>
      )}

      <SourceDrawer sourceRefId={sourceRefId} onClose={() => setSourceRefId(null)} />
    </div>
  );
}
