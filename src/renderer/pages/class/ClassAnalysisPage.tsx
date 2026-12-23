import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Card, Col, Input, Radio, Row, Select, Space, Table, Tag, Tooltip, Typography } from 'antd';
import ReactECharts from 'echarts-for-react';
import { callApi } from '../../api';
import { PageHeader, QueryState, RevisionNote, ScopeTag, StatusTag } from '../../components/common';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { basisLabel, formatNum, friendlyError } from '../../utils/format';
import { SUBJECT_DISPLAY_NAMES } from '../../../shared/contracts/domain';

function fmtU(u: number | null | undefined): string {
  if (u === null || u === undefined || !Number.isFinite(Number(u))) return '—';
  return formatNum(Number(u) / 10000, 2);
}

function fmtRate(r: number | null | undefined): string {
  if (r === null || r === undefined || !Number.isFinite(Number(r))) return '—';
  return `${Number(r).toFixed(1)}%`;
}

function parseThreshold(raw: string, fallback: number): number {
  if (raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) return fallback;
  return n;
}

export function ClassAnalysisPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const globalClassId = useContextStore((s) => s.globalClassId);
  const globalExamId = useContextStore((s) => s.globalExamId);
  const globalSubjectCode = useContextStore((s) => s.globalSubjectCode);
  const setGlobalClassId = useContextStore((s) => s.setGlobalClassId);
  const setGlobalExamId = useContextStore((s) => s.setGlobalExamId);
  const setGlobalSubjectCode = useContextStore((s) => s.setGlobalSubjectCode);

  const [classId, setClassId] = useState(() => searchParams.get('classId') || globalClassId || '');
  const [examId, setExamId] = useState(() => searchParams.get('examId') || globalExamId || '');
  const [subjectCode, setSubjectCode] = useState(() => searchParams.get('subjectCode') || globalSubjectCode || '');
  const [populationMode, setPopulationMode] = useState<'EXAM_PARTICIPANTS' | 'COMMON_STUDENTS'>(() =>
    searchParams.get('populationMode') === 'COMMON_STUDENTS' ? 'COMMON_STUDENTS' : 'EXAM_PARTICIPANTS'
  );
  const [startDate, setStartDate] = useState(() => searchParams.get('startDate') || '');
  const [endDate, setEndDate] = useState(() => searchParams.get('endDate') || '');
  const [passInput, setPassInput] = useState('60');
  const [excellentInput, setExcellentInput] = useState('80');
  const [lowInput, setLowInput] = useState('30');
  const [histMetricCode, setHistMetricCode] = useState('');

  const pass = parseThreshold(passInput, 60);
  const excellent = parseThreshold(excellentInput, 80);
  const low = parseThreshold(lowInput, 30);

  useRegisterPageContext({
    pageId: 'class-analysis',
    classId: classId || undefined,
    examId: examId || undefined,
    subjectCode: subjectCode || undefined,
    filters: { populationMode, pass: String(pass), excellent: String(excellent), low: String(low) }
  });

  const updateUrl = (patch: Record<string, string | undefined>) => {
    const sp = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v); else sp.delete(k);
    }
    setSearchParams(sp, { replace: true });
  };

  const classesQ = useQuery({
    queryKey: ['classes', 'class-analysis-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 }))
  });
  const examsQ = useQuery({
    queryKey: ['exams', 'class-analysis-options'],
    queryFn: () => callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200, sort: 'exam_date_asc' }))
  });
  const subjectsQ = useQuery({
    queryKey: ['classes', 'subjects-dict'],
    queryFn: () => callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false }))
  });

  const classes: any[] = Array.isArray(classesQ.data) ? classesQ.data : classesQ.data?.items || [];
  const exams: any[] = useMemo(() => {
    const raw = Array.isArray(examsQ.data) ? examsQ.data : examsQ.data?.items || [];
    return raw.slice().sort((a: any, b: any) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
  }, [examsQ.data]);
  const subjects: any[] = Array.isArray(subjectsQ.data) ? subjectsQ.data : subjectsQ.data?.items || [];
  const subjectDict = useMemo(() => {
    const out: Record<string, string> = { ...SUBJECT_DISPLAY_NAMES };
    for (const s of subjects) if (s.code) out[s.code] = s.displayName || s.code;
    return out;
  }, [subjects]);

  const baseScope = useMemo(() => ({
    examIds: examId ? [examId] : [],
    classIds: classId ? [classId] : [],
    subjectCodes: subjectCode ? [subjectCode] : undefined,
    populationMode,
    startDate: startDate || undefined,
    endDate: endDate || undefined
  }), [examId, classId, subjectCode, populationMode, startDate, endDate]);

  const statsQ = useQuery({
    queryKey: ['analysis', 'classStats', classId, examId, subjectCode, populationMode, startDate, endDate, pass, excellent, low],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.classStats({
      scope: { ...baseScope },
      thresholds: { pass, excellent, low }
    }))
  });

  const trendQ = useQuery({
    queryKey: ['analysis', 'classTrend', classId, subjectCode, populationMode, startDate, endDate, histMetricCode],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.classTrend({
      scope: {
        // Cover all exams in the selected time/class range so trend line is meaningful even when one exam is selected for stats.
        examIds: [],
        classIds: classId ? [classId] : [],
        subjectCodes: subjectCode ? [subjectCode] : undefined,
        populationMode,
        startDate: startDate || undefined,
        endDate: endDate || undefined
      },
      metricCode: histMetricCode || undefined
    }))
  });

  const statsItems: any[] = statsQ.data?.items || [];
  const effectiveHistMetricCode = histMetricCode || statsItems[0]?.metricCode || '';
  const histItem = statsItems.find((it) => it.metricCode === effectiveHistMetricCode) || statsItems[0] || null;

  const cohortQ = useQuery({
    queryKey: ['analysis', 'cohortCompare', classId, examId, subjectCode, populationMode, startDate, endDate, histMetricCode],
    queryFn: () => callApi<any>(() => window.studyAPI.analysis.cohortCompare({
      scope: {
        examIds: examId ? [examId] : [],
        classIds: classId ? [classId] : [],
        subjectCodes: subjectCode ? [subjectCode] : undefined,
        populationMode,
        startDate: startDate || undefined,
        endDate: endDate || undefined
      },
      metrics: histMetricCode ? [histMetricCode] : undefined
    }))
  });

  const histOption = useMemo(() => {
    const buckets = histItem?.histogram || [];
    return {
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const p = Array.isArray(params) ? params[0] : params;
          const b = buckets[p?.dataIndex ?? -1];
          if (!b) return '';
          return `<strong>${b.label}</strong><br/>人数（count）：${b.count} 人<br/>仅统计有效成绩 n=${histItem?.validCount ?? 0}（含真0，缺考不计入）`;
        }
      },
      grid: { left: 48, right: 20, top: 34, bottom: 36 },
      xAxis: { type: 'category', name: '分数段', data: buckets.map((b: any) => b.label) },
      yAxis: { type: 'value', name: '人数', minInterval: 1 },
      series: [{ name: '人数', type: 'bar', barMaxWidth: 48, data: buckets.map((b: any) => b.count), itemStyle: { color: '#1565a6' } }]
    };
  }, [histItem]);

  const subjectRateOption = useMemo(() => {
    const subs = statsItems.filter((it) => it.subjectCode);
    const rows = subs.length ? subs : statsItems;
    return {
      labels: rows.map((it) => (it.subjectCode && subjectDict[it.subjectCode]) || it.displayName),
      option: {
        tooltip: { trigger: 'axis' },
        grid: { left: 52, right: 20, top: 34, bottom: 48 },
        xAxis: { type: 'category', data: rows.map((it) => (it.subjectCode && subjectDict[it.subjectCode]) || it.displayName), axisLabel: { rotate: rows.length > 6 ? 20 : 0 } },
        yAxis: { type: 'value', name: '平均得分率(%)', min: 0, max: 100 },
        series: [{ name: '平均得分率(%)', type: 'bar', barMaxWidth: 42, data: rows.map((it) => (it.meanScoreRate === null || it.meanScoreRate === undefined ? null : Number(it.meanScoreRate))), itemStyle: { color: '#2f8f83' } }]
      }
    };
  }, [statsItems, subjectDict]);

  const trendOption = useMemo(() => {
    const series = (trendQ.data?.series || []).slice().sort((a: any, b: any) => String(a.examDate || '').localeCompare(String(b.examDate || '')));
    return {
      tooltip: {
        trigger: 'axis',
        formatter: (params: any) => {
          const arr = Array.isArray(params) ? params : [params];
          const idx = arr[0]?.dataIndex ?? -1;
          const pt = series[idx];
          if (!pt) return '';
          return [
            `<strong>${pt.examName}（${pt.examDate}）</strong>`,
            `平均得分率：${pt.meanScoreRate !== null && pt.meanScoreRate !== undefined ? `${Number(pt.meanScoreRate).toFixed(1)}%` : '—（缺失断线）'}`,
            `均分：${pt.meanU !== null && pt.meanU !== undefined ? `${formatNum(pt.meanU / 10000, 2)} 分` : '—'}`,
            `有效人数：${pt.validCount} 人`
          ].join('<br/>');
        }
      },
      grid: { left: 50, right: 24, top: 36, bottom: 54 },
      xAxis: { type: 'category', data: series.map((s: any) => `${s.examName}（${s.examDate}）`), axisLabel: { rotate: series.length > 4 ? 20 : 0, fontSize: 11 } },
      yAxis: { type: 'value', name: '平均得分率(%)', min: 0, max: 100 },
      series: [{ name: '平均得分率', type: 'line', connectNulls: false, smooth: false, symbolSize: 8, data: series.map((s: any) => (s.meanScoreRate === null || s.meanScoreRate === undefined ? null : Number(s.meanScoreRate))), itemStyle: { color: '#1565a6' } }]
    };
  }, [trendQ.data]);

  const memberChanges = statsQ.data?.memberChanges || { commonCount: 0, currentOnlyCount: 0, previousOnlyCount: 0 };
  const primaryExamId = statsQ.data?.examId || '';
  const primaryExamName = exams.find((e: any) => e.id === primaryExamId)?.name || primaryExamId || '—';
  const cohortItems: any[] = cohortQ.data?.items || [];
  const cohortWarnings: string[] = cohortQ.data?.warnings || [];
  const hasSchoolData = Boolean(cohortQ.data?.hasExternalData) && cohortItems.length > 0;

  const statsColumns: any[] = [
    {
      title: '指标名', dataIndex: 'displayName', width: 180, fixed: 'left',
      render: (v: string, r: any) => <div><strong>{v}</strong><div style={{ fontSize: 11, color: '#64748b' }}>{r.metricCode}</div></div>
    },
    { title: '口径 basisLabel', dataIndex: 'scoreBasis', width: 120, render: (v: string) => <Tag color={v === 'OTHER' ? 'orange' : 'blue'}>{basisLabel(v)}</Tag> },
    { title: '满分', dataIndex: 'maxU', width: 90, render: (v: number | null) => (v !== null && v !== undefined ? formatNum(v / 10000) : '未知') },
    { title: '有效人数（分母，含真0）', dataIndex: 'validCount', width: 150, render: (v: number) => <strong>{v ?? 0}</strong> },
    {
      title: '缺考人数', dataIndex: 'knownAbsentCount', width: 120,
      render: (v: number, r: any) => <div>{v ?? 0}<div style={{ fontSize: 11, color: '#64748b' }}>未选考 {r.notSelectedCount ?? 0}</div></div>
    },
    { title: '均分（分）', dataIndex: 'meanU', width: 105, render: (v: number | null) => <strong>{v === null || v === undefined ? '—' : formatNum(v / 10000, 2)}</strong> },
    { title: '最高 / 最低', key: 'minmax', width: 130, render: (_: unknown, r: any) => `${fmtU(r.maxValueU)} / ${fmtU(r.minU)}` },
    { title: '平均得分率', dataIndex: 'meanScoreRate', width: 110, render: (v: number | null) => fmtRate(v) },
    {
      title: '及格率', dataIndex: 'passRate', width: 110,
      render: (v: number | null, r: any) => (
        <Tooltip title={`阈值：得分率 ≥ ${pass}%（pass=${pass}%，单位得分率%）；分母：有效成绩 ${r.validCount} 人（含真0，不含缺考/未选考）`}>
          <span>{fmtRate(v)}</span>
        </Tooltip>
      )
    },
    {
      title: '优秀率', dataIndex: 'excellentRate', width: 110,
      render: (v: number | null, r: any) => (
        <Tooltip title={`阈值：得分率 ≥ ${excellent}%（excellent=${excellent}%，单位得分率%）；分母：有效成绩 ${r.validCount} 人（含真0）`}>
          <span>{fmtRate(v)}</span>
        </Tooltip>
      )
    },
    {
      title: '低分率', dataIndex: 'lowRate', width: 110,
      render: (v: number | null, r: any) => (
        <Tooltip title={`阈值：得分率 < ${low}%（low=${low}%，单位得分率%）；分母：有效成绩 ${r.validCount} 人（含真0）`}>
          <span>{fmtRate(v)}</span>
        </Tooltip>
      )
    },
    { title: '标准差 stddevU', dataIndex: 'stddevU', width: 125, render: (v: number | null) => (v === null || v === undefined ? '—' : formatNum(v / 10000, 2)) }
  ];

  const cohortColumns: any[] = [
    { title: '指标', dataIndex: 'displayName', width: 170, render: (v: string, r: any) => <div><strong>{v}</strong><div style={{ fontSize: 11, color: '#64748b' }}>{r.metricCode}</div></div> },
    { title: '班级', dataIndex: 'className', width: 120, render: (v: string) => v || '—' },
    {
      title: '来源类型 sourceType', dataIndex: 'sourceType', width: 210,
      render: (v: string, r: any) => (
        <Space size={4} wrap>
          <Tag color={v === 'SOURCE_GROUP_METRIC' ? 'purple' : 'blue'}>{v === 'SOURCE_GROUP_METRIC' ? '来源统计' : '本地计算'}</Tag>
          <span style={{ fontSize: 11, color: '#64748b' }}>{r.schoolSourceType || r.classSourceType || ''}</span>
        </Space>
      )
    },
    {
      title: '口径与单位 unit', key: 'basis', width: 180,
      render: (_: unknown, r: any) => (
        <div style={{ fontSize: 12 }}>
          <div>{basisLabel(r.scoreBasis)}</div>
          <div style={{ color: '#64748b', fontSize: 11 }}>unit: {r.unit || '—'} · gapUnit: {r.gapUnit || 'point_u'}</div>
        </div>
      )
    },
    { title: '班均分（分）', dataIndex: 'classMeanU', width: 105, render: (v: number | null) => fmtU(v) },
    {
      title: '校均分 / 来源值', dataIndex: 'schoolMeanU', width: 145,
      render: (v: number | null, r: any) => v !== null && v !== undefined ? fmtU(v) : (r.difficulty !== null && r.difficulty !== undefined ? `难度 ${r.difficulty}` : '—')
    },
    {
      title: '均分差 gapU', dataIndex: 'gapU', width: 155,
      render: (v: number | null, r: any) => v === null || v === undefined
        ? <span title={(r.reasons || []).join('；')}>—</span>
        : <span><strong>{v > 0 ? '+' : ''}{formatNum(v / 10000, 2)} 分</strong><div style={{ fontSize: 11, color: '#64748b' }}>gapU={Math.round(v)}（{r.gapUnit || r.unit}）</div></span>
    },
    {
      title: '可比性与可比理由', key: 'reasons', width: 300,
      render: (_: unknown, r: any) => (
        <Space size={4} wrap>
          <StatusTag value={r.comparability} />
          <span style={{ fontSize: 12, color: '#475569' }}>{(r.reasons || []).join('；') || '—'}</span>
        </Space>
      )
    }
  ];

  return (
    <div data-testid="class-analysis-page">
      <PageHeader
        title="班级学情分析"
        subtitle="均分、得分率、及格/优秀/低分率均以有效成绩（含真 0）为分母；缺考、未选考与 CONFLICT 不计入均分。"
        extra={
          <Space>
            <Button onClick={() => navigate(`/compare${examId ? `?examId=${encodeURIComponent(examId)}` : ''}`)}>去进退步矩阵</Button>
            <Button type="primary" data-testid="class-create-followup-btn" onClick={() => navigate(`/followups?create=1&classId=${encodeURIComponent(classId)}${examId ? `&examId=${encodeURIComponent(examId)}` : ''}`)}>新建班级/学生关注</Button>
          </Space>
        }
      />

      <Card size="small" style={{ marginBottom: 12 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>班级</div>
            <Select
              aria-label="班级学情班级选择" showSearch optionFilterProp="label" allowClear placeholder="全部班级" style={{ width: 190 }}
              value={classId || undefined}
              options={classes.map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => { setClassId(v || ''); setGlobalClassId(v || null); updateUrl({ classId: v || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>考试（统计表基准场）</div>
            <Select
              aria-label="班级学情考试选择" showSearch optionFilterProp="label" allowClear placeholder="全部考试范围" style={{ width: 240 }}
              value={examId || undefined}
              options={exams.map((e: any) => ({ value: e.id, label: `${e.name}（${e.examDate}）` }))}
              onChange={(v) => { setExamId(v || ''); setGlobalExamId(v || null); updateUrl({ examId: v || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>学科筛选（可选）</div>
            <Select
              aria-label="班级学情学科筛选" showSearch optionFilterProp="label" allowClear placeholder="全部学科（含总分）" style={{ width: 190 }}
              value={subjectCode || undefined}
              options={subjects.map((s: any) => ({ value: s.code, label: s.displayName || s.code }))}
              onChange={(v) => { setSubjectCode(v || ''); setGlobalSubjectCode(v || ''); setHistMetricCode(''); updateUrl({ subjectCode: v || undefined }); }}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>人口模式</div>
            <Radio.Group
              value={populationMode}
              onChange={(e) => { setPopulationMode(e.target.value); updateUrl({ populationMode: e.target.value }); }}
              optionType="button"
              options={[
                { value: 'EXAM_PARTICIPANTS', label: '当次参评 EXAM_PARTICIPANTS' },
                { value: 'COMMON_STUDENTS', label: '共同学生 COMMON_STUDENTS' }
              ]}
            />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>开始日期（可选）</div>
            <Input type="date" aria-label="统计开始日期" style={{ width: 155 }} value={startDate} onChange={(e) => { setStartDate(e.target.value); updateUrl({ startDate: e.target.value || undefined }); }} />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>结束日期（可选）</div>
            <Input type="date" aria-label="统计结束日期" style={{ width: 155 }} value={endDate} onChange={(e) => { setEndDate(e.target.value); updateUrl({ endDate: e.target.value || undefined }); }} />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>及格阈值 pass（得分率%）</div>
            <Input type="number" aria-label="及格阈值" data-testid="threshold-pass" style={{ width: 110 }} min={0} max={100} value={passInput} onChange={(e) => setPassInput(e.target.value)} />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>优秀阈值 excellent（%）</div>
            <Input type="number" aria-label="优秀阈值" data-testid="threshold-excellent" style={{ width: 105 }} min={0} max={100} value={excellentInput} onChange={(e) => setExcellentInput(e.target.value)} />
          </div>
          <div>
            <div style={{ fontSize: 12, color: '#475569', marginBottom: 4 }}>低分阈值 low（%）</div>
            <Input type="number" aria-label="低分阈值" data-testid="threshold-low" style={{ width: 105 }} min={0} max={100} value={lowInput} onChange={(e) => setLowInput(e.target.value)} />
          </div>
        </div>
      </Card>

      {populationMode === 'COMMON_STUDENTS' ? (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }} data-testid="common-students-notice"
          message="仅统计各次均有有效成绩的共同学生（共同人数见 memberChanges），成员变化已剔除"
          description={
            <Space wrap size={8} style={{ marginTop: 4 }}>
              <Tag color="blue">共同人数 memberChanges.commonCount：{memberChanges.commonCount}</Tag>
              <Tag>仅前次有 previousOnlyCount：{memberChanges.previousOnlyCount}</Tag>
              <Tag>仅后次有 currentOnlyCount：{memberChanges.currentOnlyCount}</Tag>
            </Space>
          }
        />
      ) : (
        <Alert
          type="info" showIcon style={{ marginBottom: 12 }} data-testid="exam-participants-notice"
          message="当次参评人数随缺考/转入转出变化"
          description={
            <Space wrap size={8} style={{ marginTop: 4 }}>
              <span style={{ fontSize: 12 }}>每次考试分母按该次实际有效成绩人数计算；memberChanges 参考：</span>
              <Tag>共同人数 {memberChanges.commonCount}</Tag>
              <Tag>仅前次 {memberChanges.previousOnlyCount}</Tag>
              <Tag>仅后次 {memberChanges.currentOnlyCount}</Tag>
            </Space>
          }
        />
      )}

      {statsQ.error ? (
        <Alert type="error" showIcon message="班级统计读取失败" description={friendlyError(statsQ.error)} action={<Button size="small" onClick={() => void statsQ.refetch()}>重试</Button>} style={{ marginBottom: 12 }} />
      ) : null}

      <Card
        size="small"
        title={`统计表（当前表统计考试：${primaryExamName}；阈值 pass≥${pass}% / excellent≥${excellent}% / low<${low}%）`}
        style={{ marginBottom: 12 }}
        extra={<RevisionNote revision={statsQ.data?.dataRevision} />}
      >
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
          口径提示：原始分、赋分、来源总分口径分列展示 basisLabel；均分无有效成绩时显示“—”而不是 0；真 0 分属于有效成绩并计入分母。未指定单场考试时后端默认统计范围内按日期第一场考试，可在上方考试选择器指定具体场次。
        </Typography.Paragraph>
        {Array.isArray(statsQ.data?.warnings) && statsQ.data.warnings.length ? (
          <Alert type="warning" showIcon style={{ marginBottom: 8 }} message={statsQ.data.warnings.join('；')} />
        ) : null}
        <QueryState
          loading={statsQ.isLoading}
          error={null}
          empty={!statsQ.isLoading && !statsQ.error && statsItems.length === 0}
          emptyText="当前筛选范围内暂无统计指标或有效成绩。请确认已选择有参考记录的班级与考试，或前往数据中心导入成绩。"
          onRetry={() => void statsQ.refetch()}
        >
          <Table
            rowKey="metricCode"
            columns={statsColumns}
            dataSource={statsItems}
            size="small"
            scroll={{ x: 'max-content' }}
            pagination={false}
          />
        </QueryState>
      </Card>

      <Row gutter={[12, 12]} style={{ marginBottom: 12 }}>
        <Col xs={24} xl={8}>
          <Card
            size="small"
            title="分数段分布直方图（得分率分段）"
            extra={
              <Select
                aria-label="直方图指标选择" showSearch optionFilterProp="label" style={{ width: 200 }} size="small"
                value={effectiveHistMetricCode || undefined}
                options={statsItems.map((it) => ({ value: it.metricCode, label: `${it.displayName}（${basisLabel(it.scoreBasis)}）` }))}
                onChange={(v) => setHistMetricCode(v || '')}
              />
            }
          >
            {histItem ? (
              <>
                <ReactECharts option={histOption} style={{ height: 260, width: '100%' }} notMerge />
                <div style={{ fontSize: 12, color: '#64748b' }}>当前指标 {histItem.displayName}，有效样本 n={histItem.validCount}；横轴为得分率分段标签，柱高为真实人数 count。</div>
              </>
            ) : <Typography.Text type="secondary">暂无直方图指标数据</Typography.Text>}
          </Card>
        </Col>
        <Col xs={24} xl={8}>
          <Card size="small" title="各科平均得分率对比（统一 0–100% 量纲）">
            {statsItems.length ? (
              <ReactECharts option={subjectRateOption.option} style={{ height: 260, width: '100%' }} notMerge />
            ) : <Typography.Text type="secondary">暂无各科得分率数据</Typography.Text>}
          </Card>
        </Col>
        <Col xs={24} xl={8}>
          <Card size="small" title={`跨考试时间趋势（全部范围内考试，缺失断线${trendQ.data?.metricCode ? ` · ${trendQ.data.metricCode}` : ''}）`}>
            {trendQ.error ? (
              <Alert type="warning" message={friendlyError(trendQ.error)} action={<Button size="small" onClick={() => void trendQ.refetch()}>重试</Button>} />
            ) : (trendQ.data?.series || []).length ? (
              <>
                <ReactECharts option={trendOption} style={{ height: 260, width: '100%' }} notMerge />
                <div style={{ fontSize: 12, color: '#64748b' }}>
                  趋势覆盖范围内全部考试（{trendQ.data.series.length} 次），缺失 meanScoreRate 以 null 断线 connectNulls:false；趋势成员口径变化见 memberChanges（共同 {trendQ.data.memberChanges?.commonCount ?? '—'} 人）。
                </div>
              </>
            ) : <Typography.Text type="secondary">{trendQ.isLoading ? '正在加载趋势…' : '暂无趋势序列数据'}</Typography.Text>}
          </Card>
        </Col>
      </Row>

      <Card
        size="small"
        title="班校横向比较（同口径学校来源统计 vs 本地计算）"
        style={{ marginBottom: 12 }}
        extra={<Space><ScopeTag scopeType="SCHOOL" /><RevisionNote revision={cohortQ.data?.dataRevision} /></Space>}
      >
        <Alert
          type="info" showIcon style={{ marginBottom: 10 }}
          message="单位与精度保护：绝不把 4 位小数难度（DIFFICULTY / ratio）乘满分冒充精确校均分。gapU 仅在精确均分单位（point_u / point）下计算，单位与不可比理由原样展示。"
        />
        {cohortQ.error ? (
          <Alert type="error" showIcon message="班校比较读取失败" description={friendlyError(cohortQ.error)} action={<Button size="small" onClick={() => void cohortQ.refetch()}>重试</Button>} style={{ marginBottom: 10 }} />
        ) : null}
        {!cohortQ.isLoading && (!hasSchoolData || cohortWarnings.length > 0) ? (
          <Alert
            type="info" showIcon style={{ marginBottom: 10 }} data-testid="no-school-compare-alert"
            message="当前没有可比的同口径学校来源统计，系统不虚构横向对比；可在导入中心补充学校统计文件"
            description={
              <Space direction="vertical" size={4} style={{ fontSize: 12 }}>
                {cohortWarnings.length ? <span>{cohortWarnings.join('；')}</span> : null}
                <span>本地计算的班级均分（localItems，共 {cohortQ.data?.localItems?.length ?? 0} 条）来自个人有效成绩汇总，不代表学校官方统计；可在导入中心补充学校统计文件后再做班校差比较。</span>
                <div><Button size="small" type="link" style={{ padding: 0 }} onClick={() => navigate(`/data${examId ? `?examId=${encodeURIComponent(examId)}` : ''}`)}>去导入中心补充学校统计</Button></div>
              </Space>
            }
          />
        ) : null}
        <Table
          rowKey={(r: any) => `${r.metricCode}-${r.classId || 'none'}-${r.cohortId || r.groupMetricId || r.sourceType}`}
          columns={cohortColumns}
          dataSource={cohortItems}
          size="small"
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          locale={{ emptyText: '暂无可展示的同口径学校来源统计行（系统不以难度或比例冒充精确均分）' }}
        />
      </Card>
    </div>
  );
}
