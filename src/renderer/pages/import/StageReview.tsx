import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Input, Select, Space, Table, message } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { callApi } from '../../api';
import { LoadingBlock, Pill, SectionCard, formatScore } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import {
  actionLabel, adapterLabel, buildMappingFromManualRows, issueFriendlyTitle, manualRowsFromDraft,
  prepareSuggestedMappingForHistory, type ManualColumnRow
} from './import-helpers';
import type { ImportJobController } from './useImportJob';
import type { ImportTemplateKind } from '../../../shared/import-templates';

export function StageReview(props: {
  controller: ImportJobController;
  kind: 'EXAM' | 'ROSTER';
  promptKind?: ImportTemplateKind;
  examMaxPoints?: number | null;
  refreshTick: number;
  onPreview: () => Promise<void>;
  onCancelAndBack: () => void;
  previewing: boolean;
  blockerNotice: string | null;
}) {
  const { controller } = props;
  const jobId = controller.jobId || '';
  const jobState = controller.jobState;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [effectiveIdsText, setEffectiveIdsText] = useState('');
  const [manualEditFileId, setManualEditFileId] = useState<string | null>(null);
  const [manualRows, setManualRows] = useState<ManualColumnRow[]>([]);
  const [ruleName, setRuleName] = useState('');
  const [fpWarning, setFpWarning] = useState<{ message: string; mapping: any; fileId?: string } | null>(null);

  const pagesQ = useQuery({
    queryKey: ['import', 'review-pages', jobId, jobState?.seq, jobState?.phase, props.refreshTick],
    enabled: Boolean(jobId),
    queryFn: async () => {
      const get = (kind: string, pageSize = 100) => callApi<any>(() => window.studyAPI.imports.getPage({ jobId, kind, page: 1, pageSize })).catch(() => ({ items: [], total: 0 }));
      const [unresolved, issues, participants, scores, ranks, questions] = await Promise.all([
        get('unresolved', 200), get('issues', 200), get('participants', 8), get('scores', 8), get('ranks', 8), get('questions', 8)
      ]);
      return { unresolved, issues, participants, scores, ranks, questions };
    }
  });
  const data = pagesQ.data;
  const unresolvedItems: any[] = data?.unresolved?.items || [];
  const issueItems: any[] = data?.issues?.items || [];

  const files: any[] = useMemo(() => (Array.isArray(jobState?.files) ? jobState.files : []), [jobState]);
  const counts = jobState?.candidateCounts || {};
  const blockerCount = issueItems.filter((i) => i.severity === 'BLOCKER').length;
  const warningCount = issueItems.filter((i) => i.severity === 'WARNING').length;
  const needsMappingFiles = files.filter((f) => f.state === 'NEEDS_MAPPING');
  const mappingDrafts: any[] = Array.isArray(jobState?.mappingDrafts) ? jobState.mappingDrafts : [];
  const allUnresolvedNew = unresolvedItems.length > 0 && unresolvedItems.every((u: any) => !(u.candidates || []).length || u.suggestedAction === 'NEW');
  const basisNeeded = issueItems.some((i) => String(i.code || '').includes('BASIS') || (i.allowedActions || []).includes('confirmBasis'));
  const effectiveNeeded = issueItems.some((i) => String(i.code || '').includes('EFFECTIVE_SET'));

  const runAction = async (key: string, fn: () => Promise<void>) => {
    setBusyAction(key); setError(null);
    try { await fn(); await controller.refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusyAction(null); }
  };

  const resolveOne = async (key: string, resolutions: any[]) => {
    await runAction(key, async () => {
      await controller.resolve(resolutions);
      message.success('已记录教师确认并重新校验');
    });
  };

  const startManualEdit = useCallback((file: any) => {
    const draft = mappingDrafts.find((d: any) => !d.fileId || d.fileId === file.fileId) || mappingDrafts[0];
    let rows = manualRowsFromDraft(draft, props.examMaxPoints);
    if (!rows.length) {
      rows = Array.from({ length: 6 }).map((_, i) => ({
        key: `fallback-${i}`, columnIndex: i, header: `第${i + 1}列`, target: i === 0 ? 'student.name' : i === 1 ? 'score' : 'ignore',
        idKind: 'CANDIDATE_NO', scopeType: 'SCHOOL', scoreBasis: 'RAW', maxScore: props.examMaxPoints ? String(props.examMaxPoints) : '', required: i === 0
      } as ManualColumnRow));
    }
    setManualRows(rows);
    setManualEditFileId(file.fileId);
    setRuleName('');
  }, [mappingDrafts, props.examMaxPoints]);

  const applyManualRows = async (allowChangedFingerprint = false) => {
    if (!manualEditFileId) return;
    const draft = mappingDrafts.find((d: any) => !d.fileId || d.fileId === manualEditFileId) || mappingDrafts[0];
    const mapping = buildMappingFromManualRows(manualRows, draft, { kind: props.kind });
    if (!mapping.bindings.some((b) => b.target === 'student.name')) { message.warning('至少需要把一列映射为“姓名”'); return; }
    if (props.kind === 'EXAM' && !mapping.bindings.some((b) => b.target === 'score')) { message.warning('成绩单至少需要把一列映射为“历史得分”'); return; }
    setBusyAction('apply-mapping'); setError(null); setFpWarning(null);
    try {
      await controller.applyMapping({ fileId: manualEditFileId, mapping, allowChangedFingerprint });
      message.success('已应用手动列映射并重新校验');
      setManualEditFileId(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/指纹|allowChangedFingerprint/.test(msg)) setFpWarning({ message: msg, mapping, fileId: manualEditFileId });
      else setError(msg);
    } finally { setBusyAction(null); }
  };

  const saveManualRule = async () => {
    if (!manualEditFileId || !ruleName.trim()) { message.warning('请填写规则名称'); return; }
    const draft = mappingDrafts.find((d: any) => !d.fileId || d.fileId === manualEditFileId) || mappingDrafts[0];
    const mapping = buildMappingFromManualRows(manualRows, draft, { kind: props.kind });
    setBusyAction('save-rule');
    try {
      await controller.saveRule(mapping, ruleName.trim());
      message.success('已保存格式规则新版本（下次同版式文件会自动识别；表头变化会再次要求确认）');
      setRuleName('');
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusyAction(null); }
  };

  const skipFile = async (file: any) => {
    await runAction(`skip-${file.fileId}`, async () => {
      await controller.resolve([{ candidateId: file.fileId, action: 'skipFile', reason: '教师剔除该文件（不参与本次导入）' }]);
      message.success(`已剔除文件：${file.displayName}`);
    });
  };

  const draftForFile = (file: any) => mappingDrafts.find((d: any) => d.fileId && d.fileId === file.fileId)
    || mappingDrafts.find((d: any) => d.adapterId === file.adapterId)
    || mappingDrafts.find((d: any) => d.adapterId === 'mapped.generic.v1')
    || mappingDrafts[0];

  const applySuggestedMapping = async (file: any) => {
    const draft = draftForFile(file);
    const mapping = prepareSuggestedMappingForHistory(draft, { kind: props.kind });
    if (!mapping) {
      message.warning('系统暂未找到可用的自动列映射，请点击“手动匹配列”指定姓名与历史得分列');
      return;
    }
    await runAction(`auto-map-${file.fileId}`, async () => {
      await controller.applyMapping({ fileId: file.fileId, mapping });
      message.success('已按建议确认列对应关系并重新识别');
    });
  };

  const issueActions = (it: any): string[] => {
    const actions: string[] = Array.isArray(it.allowedActions) ? [...it.allowedActions] : [];
    if (String(it.code || '').includes('BASIS') && !actions.includes('confirmBasis')) actions.push('confirmBasis');
    if (String(it.code || '').includes('CONFLICT') && !actions.includes('useExisting')) actions.push('useExisting', 'useNew');
    if (String(it.code || '').includes('EFFECTIVE_SET') && !actions.includes('confirmEffectiveSet')) actions.push('confirmEffectiveSet', 'skipDerivedQuestions');
    return actions.filter((a) => !['create', 'link', 'skip', 'skipFile', 'applyMapping'].includes(a));
  };

  const triggerIssueAction = (it: any, action: string) => {
    if (action === 'confirmBasis') {
      void resolveOne(`${it.candidateId}-basis`, [{ candidateId: it.candidateId || undefined, action: 'confirmBasis', scoreBasis: 'RAW', reason: '教师确认历史成绩为原始分口径' }]);
    } else if (action === 'useExisting' || action === 'useNew') {
      if (!it.candidateId) { message.warning('该冲突缺少候选 ID，请在高级数据页处理'); return; }
      void resolveOne(`${it.candidateId}-${action}`, [{ candidateId: it.candidateId, action, reason: action === 'useNew' ? '教师核对来源后采用新值' : '教师核对后保留已有值' }]);
    } else if (action === 'confirmEffectiveSet') {
      const ids = effectiveIdsText.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
      void resolveOne(`${it.candidateId}-eff`, [{ candidateId: it.candidateId || undefined, action: 'confirmEffectiveSet', ...(ids.length ? { effectiveStudentIds: ids } : {}), reason: '教师确认按当前有效历史分集合核对实考集合 S' }]);
    } else if (action === 'skipDerivedQuestions') {
      void resolveOne('skip-derived', [{ candidateId: it.candidateId || undefined, action: 'skipDerivedQuestions', reason: '教师明确放弃未核实推断逐题分，仅保留官方历史原始分与统计' }]);
    }
  };

  useEffect(() => { controller.refresh(); }, [controller.refresh]);

  if (!jobId) return <LoadingBlock text="未找到导入作业" />;

  return (
    <div data-testid="import-stage-review">
      {props.blockerNotice ? <Alert type="warning" showIcon message="还不能提交：请先处理下列阻断问题" description={props.blockerNotice} style={{ marginBottom: 12 }} /> : null}
      {error ? <Alert type="error" showIcon message="处理未完成" description={error} style={{ marginBottom: 12 }} /> : null}
      {fpWarning ? (
        <Alert
          type="warning" showIcon style={{ marginBottom: 12 }}
          message="文件表头版式与已保存规则指纹不一致，已拒绝静默套用"
          description={fpWarning.message}
          action={<Button size="small" danger onClick={() => void applyManualRows(true)}>我已核对表头变化，强制应用</Button>}
        />
      ) : null}

      <div
        data-testid="import-review-guide"
        style={{ marginBottom: 12, background: tokens.color.infoBg, border: `1px solid ${tokens.color.border}`, borderRadius: tokens.radius.md, padding: '8px 12px', fontSize: 12, color: tokens.color.textSecondary, lineHeight: 1.75 }}
      >
        <strong style={{ color: tokens.color.primary }}>第 2 步 · 核对识别结果：</strong>
        {props.promptKind === 'QUESTIONS'
          ? '系统已自动识别题目、满分值与答错名单。若下方没有“需要你确认的异常”，直接点击右下角“下一步：预览并确认影响”；如出现实考集合、名单语义或逐题分值核对异常，按提示逐项确认即可，系统不会按部分名单猜测得分。'
          : '系统已自动识别学生、历史成绩与排名。若下方没有“需要你确认的异常”，直接点击右下角“下一步：预览并确认影响”；如有异常，按对应按钮逐项确认即可（同名冲突不会自动合并）。'}
      </div>

      <SectionCard title="识别结果" style={{ marginBottom: 12 }} data-testid="import-recognition-summary">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, marginBottom: 10 }}>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>识别学生</div>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{counts.participants ?? counts.roster ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>历史分数候选</div>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{counts.scores ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>排名候选</div>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{counts.ranks ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>逐题 / 逐题得分</div>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{counts.questions ?? 0} / {counts.questionScores ?? 0}</div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, padding: '10px 12px', borderRadius: 8 }}>
            <div style={{ fontSize: 12, color: tokens.color.textMuted }}>阻断 / 提示</div>
            <div style={{ fontSize: 20, fontWeight: 700, color: blockerCount ? tokens.color.danger : tokens.color.success }}>{blockerCount} / {warningCount}</div>
          </div>
        </div>
        <Table
          rowKey={(r: any) => r.fileId}
          size="small"
          pagination={false}
          dataSource={files}
          columns={[
            { title: '文件', dataIndex: 'displayName', render: (v: string, r: any) => <span><strong>{v}</strong>{r.sha256 ? <span style={{ color: tokens.color.textMuted, fontSize: 11, marginLeft: 6 }}>{String(r.sha256).slice(0, 8)}</span> : null}</span> },
            { title: '识别类型', key: 'adapter', width: 190, render: (_: unknown, r: any) => <span>{adapterLabel(r.adapterId)}{r.adapterConfidence !== null && r.adapterConfidence !== undefined ? <span style={{ color: tokens.color.textMuted, fontSize: 12 }}>（置信度 {Math.round(Number(r.adapterConfidence) * 100)}%）</span> : null}</span> },
            {
              title: '状态', key: 'state', width: 210, render: (_: unknown, r: any) => (
                <div>
                  <Pill tone={r.state === 'PARSED' ? 'ok' : r.state === 'SKIPPED' ? 'neutral' : r.state === 'NEEDS_MAPPING' ? 'warn' : 'danger'}>{r.state === 'PARSED' ? '已解析' : r.state === 'SKIPPED' ? '已剔除' : r.state === 'NEEDS_MAPPING' ? '需确认列对应' : r.state}</Pill>
                  {r.warning ? <div style={{ fontSize: 11, color: tokens.color.textMuted, marginTop: 3, lineHeight: 1.5 }}>{r.warning}</div> : null}
                </div>
              )
            },
            {
              title: '操作', key: 'op', width: 230, render: (_: unknown, r: any) => r.state === 'PARSED' || r.state === 'NEEDS_MAPPING' ? (
                <Space size={8} wrap>
                  {r.state === 'NEEDS_MAPPING' ? <Button size="small" type="link" style={{ padding: 0 }} loading={busyAction === `auto-map-${r.fileId}`} onClick={() => void applySuggestedMapping(r)} data-testid={`import-auto-map-${r.fileId}`}>确认自动映射</Button> : null}
                  {r.state === 'NEEDS_MAPPING' ? <Button size="small" type="link" style={{ padding: 0 }} onClick={() => { startManualEdit(r); setTimeout(() => document.getElementById('import-manual-mapping')?.scrollIntoView({ behavior: 'smooth' }), 50); }}>手动匹配列</Button> : null}
                  <Button size="small" type="link" danger style={{ padding: 0 }} loading={busyAction === `skip-${r.fileId}`} onClick={() => void skipFile(r)}>剔除文件</Button>
                </Space>
              ) : null
            }
          ]}
          scroll={{ x: 'max-content' }}
        />
        {(data?.participants?.items?.length || data?.scores?.items?.length) ? (
          <div style={{ marginTop: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>识别样例（前几行，便于确认是不是正确的人与历史列）</div>
            <Table
              rowKey={(_: any, i?: number) => `sample-${i}`}
              size="small" pagination={false}
              dataSource={(data?.participants?.items || []).slice(0, 6)}
              columns={[
                { title: '学生', dataIndex: 'name', render: (v: string) => v || '—' },
                { title: '考号/编号', key: 'id', render: (_: unknown, r: any) => r.candidateNo || r.studentNo || r.admissionNo || '—' },
                { title: '班级', dataIndex: 'classLabel', render: (v: string) => v || '—' },
                { title: '来源位置', key: 'loc', render: (_: unknown, r: any) => [r.sourceLocator?.sheetName, r.sourceLocator?.cellRange].filter(Boolean).join(' ') || '—' }
              ]}
            />
            {(data?.scores?.items || []).length ? <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 6 }}>历史分数样例：{(data?.scores?.items || []).slice(0, 5).map((s: any) => `${s.studentName || s.name || '学生'}=${s.valueStatus === 'VALID' ? formatScore((s.pointsU ?? 0) / 10000, 1) : s.valueStatus}`).join('；')}</div> : null}
          </div>
        ) : null}
      </SectionCard>

      {(unresolvedItems.length > 0 || blockerCount > 0 || warningCount > 0) ? (
        <SectionCard title={`需要你确认的异常（阻断 ${blockerCount}，提示 ${warningCount}）`} style={{ marginBottom: 12 }} data-testid="import-exceptions">
          {(unresolvedItems.length > 0 || basisNeeded || effectiveNeeded) ? (
            <Space wrap size={8} style={{ marginBottom: 12 }}>
              {unresolvedItems.length > 0 ? <Button size="small" loading={busyAction === 'bulk-link'} onClick={() => void resolveOne('bulk-link', [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '教师批量确认唯一非冲突同名候选关联' }])}>全部关联唯一同名候选</Button> : null}
              {allUnresolvedNew ? <Button size="small" loading={busyAction === 'bulk-new'} onClick={() => void resolveOne('bulk-new', [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '教师批量确认新学生新建独立档案' }])}>全部新建新学生档案</Button> : null}
              {basisNeeded ? <Button size="small" loading={busyAction === 'bulk-basis'} onClick={() => void resolveOne('bulk-basis', [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '教师批量确认历史成绩为原始分口径' }])}>全部确认历史口径为原始分</Button> : null}
              <span style={{ fontSize: 12, color: tokens.color.textMuted }}>批量操作只处理无歧义项；同名冲突/分数冲突仍需逐项确认。</span>
            </Space>
          ) : null}
          {unresolvedItems.length > 0 ? (
            <div style={{ marginBottom: 12 }}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>学生身份确认（{unresolvedItems.length} 人）</div>
              <Table
                rowKey={(r: any) => r.personKey || r.candidateId}
                size="small"
                pagination={false}
                dataSource={unresolvedItems}
                scroll={{ x: 'max-content' }}
                columns={[
                  { title: '姓名', dataIndex: 'name', width: 100 },
                  { title: '班级', dataIndex: 'classLabel', width: 100, render: (v: string) => v || '—' },
                  { title: '匹配情况', key: 'cand', render: (_: unknown, r: any) => <span style={{ fontSize: 12 }}>{(r.candidates || []).length ? (r.candidates || []).map((c: any) => `${c.displayName}（${Math.round(Number(c.confidence || 0) * 100)}%）`).join('；') : '未找到已有档案'}{r.ambiguous ? ' · 存在同名歧义' : ''}{(r.reasons || []).length ? ` · ${r.reasons.slice(0, 2).join('；')}` : ''}</span> },
                  {
                    title: '处理', key: 'action', width: 330,
                    render: (_: unknown, r: any) => {
                      const cands = r.candidates || [];
                      const cid = r.candidateId;
                      const singleSafe = cands.length === 1 && !r.ambiguous && !r.hasBlockingConflict;
                      return (
                        <Space wrap size={6}>
                          {singleSafe ? <Button size="small" loading={busyAction === `${cid}-link`} onClick={() => void resolveOne(`${cid}-link`, [{ candidateId: cid, action: 'link', studentId: cands[0].studentId, reason: '教师核对后确认唯一同名档案' }])}>关联 {cands[0].displayName}</Button> : null}
                          {!singleSafe && cands.length > 0 ? (
                            <>
                              <Select size="small" style={{ width: 140 }} placeholder="选择已有档案" value={picks[cid]} onChange={(v) => setPicks((p) => ({ ...p, [cid]: v }))} options={cands.map((c: any) => ({ value: c.studentId, label: c.displayName }))} />
                              <Button size="small" loading={busyAction === `${cid}-link`} disabled={!picks[cid]} onClick={() => void resolveOne(`${cid}-link`, [{ candidateId: cid, action: 'link', studentId: picks[cid], reason: '教师逐项核对后关联' }])}>关联所选</Button>
                            </>
                          ) : null}
                          <Button size="small" loading={busyAction === `${cid}-create`} onClick={() => void resolveOne(`${cid}-create`, [{ candidateId: cid, action: 'create', reason: '教师确认新建独立学生档案' }])}>新建档案</Button>
                          <Button size="small" type="link" danger loading={busyAction === `${cid}-skip`} onClick={() => void resolveOne(`${cid}-skip`, [{ candidateId: cid, action: 'skip', reason: '教师确认跳过该身份' }])}>跳过</Button>
                        </Space>
                      );
                    }
                  }
                ]}
              />
            </div>
          ) : null}
          {issueItems.filter((i) => i.severity !== 'INFO').length > 0 ? (
            <div>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>问题与处理</div>
              <Table
                rowKey={(_: any, i?: number) => `issue-${i}`}
                size="small" pagination={false}
                dataSource={issueItems.filter((i) => i.severity !== 'INFO')}
                scroll={{ x: 'max-content' }}
                columns={[
                  { title: '级别', dataIndex: 'severity', width: 80, render: (v: string) => <Pill tone={v === 'BLOCKER' ? 'danger' : 'warn'}>{v === 'BLOCKER' ? '阻断' : '提示'}</Pill> },
                  { title: '问题', key: 'title', width: 170, render: (_: unknown, r: any) => <span><strong>{issueFriendlyTitle(String(r.code || ''))}</strong><div style={{ fontSize: 11, color: tokens.color.textMuted }}>{r.code}</div></span> },
                  { title: '说明与位置', key: 'msg', render: (_: unknown, r: any) => <span style={{ fontSize: 12 }}>{r.message}{r.locationText ? <span style={{ color: tokens.color.textMuted }}>（{r.locationText}）</span> : null}</span> },
                  {
                    title: '处理', key: 'actions', width: 330,
                    render: (_: unknown, r: any) => (
                      <Space wrap size={6}>
                        {issueActions(r).map((a) => (
                          <Button key={a} size="small" loading={busyAction === `${r.candidateId}-${a}`} onClick={() => triggerIssueAction(r, a)}>{actionLabel(a)}</Button>
                        ))}
                        {String(r.code || '').includes('EFFECTIVE_SET') ? (
                          <Input size="small" style={{ width: 170 }} placeholder="可选：指定学生ID(逗号分隔)" value={effectiveIdsText} onChange={(e) => setEffectiveIdsText(e.target.value)} />
                        ) : null}
                      </Space>
                    )
                  }
                ]}
              />
            </div>
          ) : null}
        </SectionCard>
      ) : null}

      {(needsMappingFiles.length > 0 || manualEditFileId) ? (
        <SectionCard id="import-manual-mapping" title="确认列对应关系" style={{ marginBottom: 12 }} data-testid="import-manual-mapping-card">
          {needsMappingFiles.length > 0 ? (
            <Alert
              type="info" showIcon style={{ marginBottom: 10 }}
              message={`有 ${needsMappingFiles.length} 个文件需要确认列对应关系`}
              description="系统已根据表头自动填写建议（例如 姓名→学生姓名、历史→历史得分、历史班排名→历史排名），可直接点击文件行上的“确认自动映射”完成识别；如识别不准确，请点“手动匹配列”逐列调整，或使用上方标准模板重新填写。其它科目列会自动忽略，也可剔除不需要的文件。"
            />
          ) : null}
          {manualEditFileId ? (
            <div>
              <Table
                rowKey="key" size="small" pagination={false} dataSource={manualRows}
                columns={[
                  { title: '来源表头/列', dataIndex: 'header', width: 150 },
                  {
                    title: '映射为', dataIndex: 'target', width: 170,
                    render: (v: string, _r: any, i: number) => (
                      <Select size="small" style={{ width: 150 }} value={v} onChange={(nv) => setManualRows((prev) => prev.map((x, idx) => idx === i ? { ...x, target: nv as ManualColumnRow['target'] } : x))}
                        options={[
                          { value: 'ignore', label: '忽略（如其它科目）' },
                          { value: 'student.name', label: '学生姓名' },
                          { value: 'student.identifier', label: '编号/考号' },
                          ...(props.kind === 'EXAM' ? [{ value: 'score', label: '历史得分' }, { value: 'rank', label: '历史排名' }] : []),
                          { value: 'classLabel', label: '班级' }
                        ]} />
                    )
                  },
                  {
                    title: '口径/范围', key: 'sem', width: 250,
                    render: (_: unknown, r: ManualColumnRow, i: number) => {
                      if (r.target === 'student.identifier') return <Select size="small" style={{ width: 140 }} value={r.idKind} onChange={(nv) => setManualRows((prev) => prev.map((x, idx) => idx === i ? { ...x, idKind: nv } : x))} options={[{ value: 'CANDIDATE_NO', label: '考号/准考证' }, { value: 'STUDENT_NO', label: '学号' }]} />;
                      if (r.target === 'score') return (
                        <Space size={6}>
                          <Select size="small" style={{ width: 100 }} value={r.scoreBasis} onChange={(nv) => setManualRows((prev) => prev.map((x, idx) => idx === i ? { ...x, scoreBasis: nv } : x))} options={[{ value: 'RAW', label: '原始分' }, { value: 'OTHER', label: '待确认' }]} />
                          <Input size="small" style={{ width: 80 }} placeholder="满分" value={r.maxScore} onChange={(e) => setManualRows((prev) => prev.map((x, idx) => idx === i ? { ...x, maxScore: e.target.value } : x))} />
                        </Space>
                      );
                      if (r.target === 'rank') return <Select size="small" style={{ width: 120 }} value={r.scopeType} onChange={(nv) => setManualRows((prev) => prev.map((x, idx) => idx === i ? { ...x, scopeType: nv } : x))} options={[{ value: 'CLASS', label: '班排名' }, { value: 'SCHOOL', label: '校排名' }, { value: 'DISTRICT', label: '区县排名' }, { value: 'CITY', label: '市排名' }, { value: 'PROVINCE', label: '省排名' }]} />;
                      return <span style={{ color: tokens.color.textMuted }}>—</span>;
                    }
                  }
                ]}
              />
              <Space wrap style={{ marginTop: 10 }}>
                <Button type="primary" loading={busyAction === 'apply-mapping'} onClick={() => void applyManualRows(false)}>应用映射并重新校验</Button>
                <Input size="small" style={{ width: 180 }} placeholder="保存为格式规则名称" value={ruleName} onChange={(e) => setRuleName(e.target.value)} />
                <Button loading={busyAction === 'save-rule'} onClick={() => void saveManualRule()}>保存为格式规则</Button>
                <Button onClick={() => setManualEditFileId(null)}>收起</Button>
              </Space>
            </div>
          ) : null}
        </SectionCard>
      ) : null}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Button onClick={props.onCancelAndBack} data-testid="import-review-cancel">取消导入，返回重选</Button>
        <Space>
          <Button onClick={() => void controller.refresh()} loading={pagesQ.isFetching}>刷新识别结果</Button>
          <Button type="primary" size="large" loading={props.previewing} onClick={() => void props.onPreview()} data-testid="import-to-preview-btn">
            下一步：预览并确认影响 →
          </Button>
        </Space>
      </div>
    </div>
  );
}
