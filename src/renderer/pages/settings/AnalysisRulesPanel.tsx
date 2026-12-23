import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { useContextStore } from '../../stores/context';
import { friendlyError } from '../../utils/format';
import { SELECT_COMMON } from '../data/import-shared';

const DEFAULT_SCORE_THRESHOLDS = { pass: 60, excellent: 80, low: 30 };

const DEFAULT_ATTENTION_RULES = [
  {
    id: 'rank-drop-15', name: '校排名明显下降（同口径）', enabled: true, metricFamily: 'RANK',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL'
  },
  {
    id: 'rate-drop', name: '得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true
  },
  {
    id: 'type-low', name: '已确认基础题型持续低得分', enabled: true, metricFamily: 'ITEM_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 60, direction: 'BELOW', minComparables: 2, requireComparable: true
  }
];

function thresholdUnitLabel(metricFamily: string): string {
  if (metricFamily === 'RANK') return '名次（名）';
  if (metricFamily === 'POINTS') return '分数（分）';
  return '得分率/百分比（% 或百分点）';
}

export function AnalysisRulesPanel() {
  const [thLoading, setThLoading] = useState(false);
  const [thSaving, setThSaving] = useState(false);
  const [thError, setThError] = useState<string | null>(null);
  const [pass, setPass] = useState<number>(60);
  const [excellent, setExcellent] = useState<number>(80);
  const [low, setLow] = useState<number>(30);

  const [rules, setRules] = useState<any[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [rulesSaving, setRulesSaving] = useState(false);
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [rulesDirty, setRulesDirty] = useState(false);
  const [subjects, setSubjects] = useState<Array<{ code: string; displayName?: string }>>([]);
  const [typeTags, setTypeTags] = useState<Array<{ id: string; label: string; code: string; subjectCode?: string; subject_code?: string }>>([]);

  const loadAll = useCallback(async () => {
    setThLoading(true);
    setRulesLoading(true);
    setThError(null);
    setRulesError(null);
    try {
      const [s, r, subRes, tagRes] = await Promise.all([
        callApi<any>(() => window.studyAPI.system.getSettings({})),
        callApi<any>(() => window.studyAPI.analysis.getAttentionRules({})),
        callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false })).catch(() => []),
        callApi<any>(() => window.studyAPI.knowledge.catalog({ namespace: 'QUESTION_TYPE', includeInactive: false })).catch(() => [])
      ]);
      const t = s?.thresholds && typeof s.thresholds === 'object' ? (s.thresholds.scoreRate || s.thresholds.SCORE_RATE || s.thresholds) : {};
      setPass(typeof t.pass === 'number' ? t.pass : DEFAULT_SCORE_THRESHOLDS.pass);
      setExcellent(typeof t.excellent === 'number' ? t.excellent : DEFAULT_SCORE_THRESHOLDS.excellent);
      setLow(typeof t.low === 'number' ? t.low : DEFAULT_SCORE_THRESHOLDS.low);

      setSubjects(Array.isArray(subRes) ? subRes : (Array.isArray(subRes?.items) ? subRes.items : []));
      setTypeTags(Array.isArray(tagRes) ? tagRes : (Array.isArray(tagRes?.items) ? tagRes.items : []));
      const list = Array.isArray(r) ? r : (Array.isArray(r?.items) ? r.items : (Array.isArray(r?.rules) ? r.rules : []));
      setRules(list.map((item: any) => ({ ...item })));
      setRulesDirty(false);
    } catch (err) {
      setThError(friendlyError(err));
      setRulesError(friendlyError(err));
    } finally {
      setThLoading(false);
      setRulesLoading(false);
    }
  }, []);

  useEffect(() => { void loadAll(); }, [loadAll]);

  const saveThresholds = async () => {
    if (pass <= low) { message.warning('及格线必须大于低分线（pass > low）'); return; }
    if (excellent < pass) { message.warning('优秀线必须大于或等于及格线（excellent >= pass）'); return; }
    setThSaving(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.updateSettings({
        settings: { thresholds: { pass: Number(pass), excellent: Number(excellent), low: Number(low) } },
        guard: await newWriteGuard('更新班级统计阈值'),
        reason: '设置页更新班级统计阈值'
      }));
      const rev = Number(res?.dataRevision || 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      message.success(`班级学情默认阈值已保存（数据版本 R${rev || '已递增'}），未在页面显式指定阈值时生效`);
    } catch (err) {
      message.error(`保存阈值失败：${friendlyError(err)}`);
    } finally {
      setThSaving(false);
    }
  };

  const updateRule = (id: string, patch: Record<string, unknown>) => {
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
    setRulesDirty(true);
  };

  const addCustomRule = () => {
    const suffix = Date.now().toString(36);
    setRules((prev) => [
      ...prev,
      {
        id: `custom-${suffix}`, name: '自定义关注规则', enabled: true, metricFamily: 'SCORE_RATE',
        baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true
      }
    ]);
    setRulesDirty(true);
  };

  const confirmRestoreDefaultRules = () => {
    Modal.confirm({
      title: '填入系统默认关注规则？',
      content: '将替换当前编辑区中的规则列表；点击「保存关注规则」后才会写入本地库并递增数据版本。',
      okText: '填入默认规则',
      cancelText: '取消',
      onOk: () => {
        setRules(DEFAULT_ATTENTION_RULES.map((r) => ({ ...r })));
        setRulesDirty(true);
      }
    });
  };

  const saveRules = async () => {
    const ids = new Set<string>();
    for (const r of rules) {
      const id = String(r.id || '').trim();
      if (!id) { message.warning('存在规则 ID 为空的记录'); return; }
      if (ids.has(id)) { message.warning(`规则 ID 重复：${id}`); return; }
      ids.add(id);
      if (!String(r.name || '').trim()) { message.warning(`规则 ${id} 名称不能为空`); return; }
      if (typeof r.threshold !== 'number' || !Number.isFinite(r.threshold) || r.threshold < 0) {
        message.warning(`规则「${r.name}」阈值必须为不小于 0 的数值`); return;
      }
      if (!Number.isInteger(r.minComparables) || r.minComparables < 2) {
        message.warning(`规则「${r.name}」最少可比次数须为不小于 2 的整数`); return;
      }
    }
    setRulesSaving(true);
    try {
      const payload = rules.map((r) => {
        const out: Record<string, unknown> = {
          id: String(r.id).trim(),
          name: String(r.name).trim(),
          enabled: Boolean(r.enabled),
          metricFamily: r.metricFamily || 'SCORE_RATE',
          baselineSelector: r.baselineSelector || 'PREVIOUS_COMPARABLE',
          threshold: Number(r.threshold),
          direction: r.direction === 'BELOW' ? 'BELOW' : 'DECLINE',
          minComparables: Number(r.minComparables),
          requireComparable: r.requireComparable !== false
        };
        if (r.rankScope) out.rankScope = r.rankScope;
        if (r.scoreBasis) out.scoreBasis = r.scoreBasis;
        if (r.subjectCode) out.subjectCode = r.subjectCode;
        if (r.tagId) out.tagId = r.tagId;
        return out;
      });
      const res = await callApi<any>(async () => window.studyAPI.analysis.saveAttentionRules({
        rules: payload,
        guard: await newWriteGuard('更新关注信号规则'),
        reason: '设置页保存关注规则'
      }));
      const rev = Number(res?.dataRevision || 0);
      if (rev > 0) useContextStore.getState().setDataRevision(rev);
      const next = Array.isArray(res?.rules) ? res.rules : payload;
      setRules(next.map((x: any) => ({ ...x })));
      setRulesDirty(false);
      message.success(`关注规则已保存并立即生效（数据版本 R${rev || '已递增'}）；仅在同口径可比数据上触发`);
    } catch (err) {
      if ((err as any)?.code === 'STALE_REVISION') {
        message.warning('数据版本已变化（STALE_REVISION），已重新读取最新规则，请核对后再保存');
        await loadAll();
      } else message.error(`保存关注规则失败：${friendlyError(err)}`);
    } finally {
      setRulesSaving(false);
    }
  };

  const ruleColumns: any[] = [
    {
      title: '启用', key: 'enabled', width: 70, fixed: 'left',
      render: (_: any, r: any) => <Switch size="small" checked={r.enabled !== false} onChange={(c) => updateRule(r.id, { enabled: c })} aria-label={`启用规则-${r.id}`} />
    },
    {
      title: '规则名称', key: 'name', width: 200,
      render: (_: any, r: any) => <Input size="small" value={r.name} maxLength={200} onChange={(e) => updateRule(r.id, { name: e.target.value })} aria-label={`规则名称-${r.id}`} />
    },
    {
      title: '指标口径', key: 'metricFamily', width: 135,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} style={{ width: 125 }} value={r.metricFamily || 'SCORE_RATE'}
          onChange={(v: string) => updateRule(r.id, { metricFamily: v })} aria-label={`指标口径-${r.id}`}
          options={[
            { value: 'RANK', label: 'RANK 名次' }, { value: 'SCORE_RATE', label: '得分率' },
            { value: 'POINTS', label: '分数' }, { value: 'ITEM_RATE', label: '逐题得分率' }
          ]}
        />
      )
    },
    {
      title: '触发方向', key: 'direction', width: 140,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} style={{ width: 130 }} value={r.direction || 'DECLINE'}
          onChange={(v: string) => updateRule(r.id, { direction: v })} aria-label={`触发方向-${r.id}`}
          options={[{ value: 'DECLINE', label: '下降幅度达到' }, { value: 'BELOW', label: '连续低于阈值' }]}
        />
      )
    },
    {
      title: '阈值', key: 'threshold', width: 170,
      render: (_: any, r: any) => (
        <Space direction="vertical" size={0} style={{ width: '100%' }}>
          <InputNumber size="small" min={0} max={1000000} style={{ width: '100%' }} value={r.threshold} onChange={(v) => updateRule(r.id, { threshold: Number(v ?? 0) })} aria-label={`阈值-${r.id}`} />
          <span style={{ fontSize: 10, color: '#64748b' }}>{thresholdUnitLabel(r.metricFamily || 'SCORE_RATE')}</span>
        </Space>
      )
    },
    {
      title: '基线选择', key: 'baselineSelector', width: 145,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} style={{ width: 135 }} value={r.baselineSelector || 'PREVIOUS_COMPARABLE'}
          disabled={r.direction === 'BELOW'}
          onChange={(v: string) => updateRule(r.id, { baselineSelector: v })} aria-label={`基线选择-${r.id}`}
          options={[
            { value: 'PREVIOUS_COMPARABLE', label: '上次可比考试' },
            { value: 'ALL_PREVIOUS', label: '全部历史可比' },
            { value: 'FIRST_BASELINE', label: '首个基线考试' }
          ]}
        />
      )
    },
    {
      title: '最少连续可比次数', key: 'minComparables', width: 110,
      render: (_: any, r: any) => <InputNumber size="small" min={2} max={100} precision={0} style={{ width: 90 }} value={r.minComparables} onChange={(v) => updateRule(r.id, { minComparables: Number(v ?? 2) })} aria-label={`最少可比次数-${r.id}`} />
    },
    {
      title: '排名范围（名次类）', key: 'rankScope', width: 135,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} allowClear style={{ width: 125 }} value={r.rankScope || undefined}
          disabled={r.metricFamily !== 'RANK'}
          placeholder="默认/不限定"
          onChange={(v?: string) => updateRule(r.id, { rankScope: v || undefined })} aria-label={`排名范围-${r.id}`}
          options={[
            { value: 'CLASS', label: '班级' }, { value: 'SCHOOL', label: '学校' }, { value: 'DISTRICT', label: '区县' },
            { value: 'CITY', label: '市' }, { value: 'PROVINCE', label: '省' }, { value: 'OTHER', label: '其他' }
          ]}
        />
      )
    },
    {
      title: '限定学科', key: 'subjectCode', width: 145,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} allowClear style={{ width: 135 }} value={r.subjectCode || undefined}
          placeholder="全部学科（默认总分）"
          onChange={(v?: string) => updateRule(r.id, { subjectCode: v || undefined, ...(v ? {} : { tagId: undefined }) })}
          aria-label={`规则学科-${r.id}`}
          options={subjects.map((s) => ({ value: s.code, label: `${s.displayName || s.code}（${s.code}）` }))}
        />
      )
    },
    {
      title: '计分口径 scoreBasis', key: 'scoreBasis', width: 155,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} allowClear style={{ width: 145 }} value={r.scoreBasis || undefined}
          placeholder="默认原始/可用口径"
          onChange={(v?: string) => updateRule(r.id, { scoreBasis: v || undefined })}
          aria-label={`规则计分口径-${r.id}`}
          options={[
            { value: 'RAW', label: 'RAW 原始分' }, { value: 'ASSIGNED', label: 'ASSIGNED 赋分' },
            { value: 'SOURCE_COMPOSITE', label: '来源总分' }, { value: 'CALCULATED_RAW', label: '计算原始分' },
            { value: 'CALCULATED_ASSIGNED', label: '计算赋分' }, { value: 'OTHER', label: 'OTHER' }
          ]}
        />
      )
    },
    {
      title: '题型标签（ITEM_RATE）', key: 'tagId', width: 190,
      render: (_: any, r: any) => (
        <Select
          {...SELECT_COMMON} allowClear style={{ width: 180 }} value={r.tagId || undefined}
          disabled={r.metricFamily !== 'ITEM_RATE'}
          placeholder={r.metricFamily === 'ITEM_RATE' ? '不选则按全部已确认题型' : '仅 ITEM_RATE 可选'}
          onChange={(v?: string) => updateRule(r.id, { tagId: v || undefined })}
          aria-label={`规则题型标签-${r.id}`}
          options={typeTags
            .filter((tg: any) => !r.subjectCode || (tg.subjectCode || tg.subject_code) === r.subjectCode)
            .map((tg: any) => ({ value: tg.id, label: `${tg.label}（${tg.code}）` }))}
        />
      )
    },
    {
      title: '仅同口径可比', key: 'requireComparable', width: 105,
      render: (_: any, r: any) => <Switch size="small" checked={r.requireComparable !== false} onChange={(c) => updateRule(r.id, { requireComparable: c })} aria-label={`同口径-${r.id}`} />
    },
    {
      title: '操作', key: 'op', width: 80, fixed: 'right',
      render: (_: any, r: any) => (
        <Popconfirm title="从列表移除该规则？" description="点击「保存关注规则」后生效。" onConfirm={() => { setRules((prev) => prev.filter((x) => x.id !== r.id)); setRulesDirty(true); }}>
          <Button size="small" type="link" danger>移除</Button>
        </Popconfirm>
      )
    }
  ];

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <Card size="small" title="班级学情默认阈值（及格 / 优秀 / 低分，得分率百分比 %）" extra={<Button size="small" loading={thLoading} onClick={() => void loadAll()}>重新读取</Button>}>
        {thError ? <Alert type="error" showIcon message="读取阈值设置失败" description={thError} style={{ marginBottom: 10 }} /> : null}
        <Space wrap size={18} align="center">
          <span>及格线 pass（%） <InputNumber min={0} max={100} value={pass} onChange={(v) => setPass(Number(v ?? 60))} aria-label="及格线pass" /></span>
          <span>优秀线 excellent（%） <InputNumber min={0} max={100} value={excellent} onChange={(v) => setExcellent(Number(v ?? 80))} aria-label="优秀线excellent" /></span>
          <span>低分线 low（%） <InputNumber min={0} max={100} value={low} onChange={(v) => setLow(Number(v ?? 30))} aria-label="低分线low" /></span>
          <Button type="primary" loading={thSaving} onClick={() => void saveThresholds()} data-testid="save-thresholds-btn">保存阈值</Button>
          <Button size="small" onClick={() => { setPass(60); setExcellent(80); setLow(30); message.info('已填入默认值 60/80/30，点击「保存阈值」后写入生效'); }}>填入默认值</Button>
        </Space>
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10, marginBottom: 0 }}>
          约束：必须满足 excellent ≥ pass 且 pass &gt; low（0～100）。该阈值用于班级学情统计（analysis.classStats）在未显式传入阈值时的默认及格/优秀/低分比例计算；保存会写入审计并递增数据版本。
        </Typography.Paragraph>
      </Card>

      <Card
        size="small"
        title={<Space size={8}>关注信号规则 {rulesDirty ? <Tag color="orange">有未保存修改</Tag> : <Tag color="green">与已保存版本一致</Tag>}</Space>}
        extra={
          <Space wrap>
            <Button size="small" onClick={addCustomRule}>新增自定义规则</Button>
            <Button size="small" onClick={confirmRestoreDefaultRules}>填入系统默认规则</Button>
            <Button type="primary" size="small" loading={rulesSaving} onClick={() => void saveRules()} data-testid="save-attention-rules-btn">保存关注规则</Button>
          </Space>
        }
      >
        <Alert
          type="info" showIcon style={{ marginBottom: 10 }}
          message="关注信号只是规则提示，不是对学生的人格评价，也不会自动创建或关闭跟进记录。"
          description="仅在相邻可比、同口径有效成绩上触发；缺考、未选考或口径不可比会中断连续段。关闭「仅同口径可比」可能在口径变化时产生提示，建议保持开启。"
        />
        {rulesError ? <Alert type="error" showIcon message="读取关注规则失败" description={rulesError} style={{ marginBottom: 10 }} action={<Button size="small" onClick={() => void loadAll()}>重试</Button>} /> : null}
        <Table size="small" rowKey="id" columns={ruleColumns} dataSource={rules} loading={rulesLoading} scroll={{ x: 2050 }} pagination={false} />
      </Card>
    </Space>
  );
}
