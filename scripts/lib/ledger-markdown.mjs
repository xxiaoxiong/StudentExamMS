/**
 * Pure builders for TASKS.md / synced taskbook copy and requirements-trace.md from ledger.json.
 * Baseline file under docs/baseline/ is never modified. Only ledger-DONE tasks get checked checkboxes
 * (per AGENTS.md); requirement matrix, AT table and S7 list expose separate measured status text.
 */
export function buildRequirementsTrace(reqRows) {
  return [
    '# PRD 逐项需求追踪矩阵（由 ledger.json 同步）',
    '',
    '本文件由 `node scripts/sync-ledger.mjs` 生成。需求只有在全部关联任务 DONE 且行为验证证据齐备时才为 PASS；BLOCKED 表示存在阻塞的关联任务。',
    '',
    '| 需求编号 | 原优先级 | 相关任务 | 需求状态 |',
    '|---|---|---|---|',
    ...reqRows.map((r) => `| ${r.id} | ${r.priority} | ${r.tasks.join(', ')} | ${r.status} |`),
    ''
  ].join('\n');
}

export function buildTasksMarkdown({ taskbookRaw, ledger, reqRows, atResults = null, s7Results = null }) {
  const taskStatus = Object.fromEntries(ledger.tasks.map((t) => [t.id, t.status]));
  let md = taskbookRaw.replace(/^- \[([ xX])\] \*\*(T\d{2}-\d{2})｜/gm, (_, _box, id) => `- [${taskStatus[id] === 'DONE' ? 'x' : ' '}] **${id}｜`);

  // Gate checkboxes are never task DONE checkboxes; keep unchecked per AGENTS.md rule.
  md = md.replace(/^- \[x\] (\*\*G\d{2} 阶段门禁)/gm, '- [ ] $1');

  const doneCount = ledger.tasks.filter((t) => t.status === 'DONE').length;
  const blockedCount = ledger.tasks.filter((t) => t.status.startsWith('BLOCKED')).length;
  const otherCount = ledger.tasks.length - doneCount - blockedCount;
  md = md.replace(
    /\| 执行状态 \|[^\n]*\|/,
    `| 执行状态 | 执行中；DONE ${doneCount}/83，外部阻塞 ${blockedCount}${otherCount ? `，其他未完结 ${otherCount}` : ''}，账本同步时间 ${ledger.updatedAt || ''} |`
  );

  md = md.replace(/^\| (\d{2}) \| ([^|]+) \| (P\d(?:\/P\d)?) \| (\d+) \| (G\d{2}) \| [A-Z_]+ \|$/gm, (_line, stage, goal, prio, count, gate) => {
    const list = ledger.tasks.filter((t) => t.stage === stage);
    const st = list.every((t) => t.status === 'DONE') ? 'ALL_DONE' : list.some((t) => t.status.startsWith('BLOCKED')) ? 'BLOCKED' : list.some((t) => t.status !== 'TODO') ? 'IN_PROGRESS' : 'TODO';
    return `| ${stage} | ${goal.trim()} | ${prio} | ${count} | ${gate} | ${st} |`;
  });

  // §5 PRD requirement matrix: sync 4th status column from computed reqRows (never leave baseline TODO).
  const reqStatusMap = new Map(reqRows.map((r) => [r.id, r.status]));
  md = md.replace(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| (P\d) \| ([^|]+) \| [A-Z_]+ \|$/gm, (line, id, prio, tasks) => {
    const st = reqStatusMap.get(id);
    return st ? `| ${id} | ${prio} | ${tasks.trim()} | ${st} |` : line;
  });

  // Global note on checkbox convention (source taskbookRaw is pristine so insertion is idempotent).
  md = md.replace(
    '\n---\n\n## 1. 输入、范围与完成定义',
    '\n---\n\n> 状态同步说明：本文件由 `scripts/sync-ledger.mjs` 与 `TASKS.md` 同源生成。按 AGENTS.md 规则，仅账本状态为 DONE 的任务勾选 checkbox；第 5 节需求状态列、第 6 节 AT 实测状态列与第 7 节 S7 实测状态同步展示实测结果，不以勾选框替代实测状态。\n\n## 1. 输入、范围与完成定义'
  );

  // §6 AT execution table: add/sync 实测状态 column while keeping checkbox unchecked.
  const atItems = Array.isArray(atResults?.items) ? atResults.items : [];
  const atMap = new Map(atItems.map((a) => [a.id, a.status]));
  const atPass = atItems.filter((a) => a.status === 'PASS').length;
  const atFail = atItems.filter((a) => a.status === 'FAIL').length;
  const atBlocked = atItems.filter((a) => String(a.status).startsWith('BLOCKED')).length;
  md = md.replace(
    '| 勾选 / 编号 | 真实操作及硬性验收 | 主要前置任务 |\n|---|---|---|',
    `**AT 实测汇总（同步自 docs/execution/evidence/at-results.json）：** PASS ${atPass} / FAIL ${atFail} / BLOCKED ${atBlocked}（已登记 ${atItems.length}/23；状态为 BLOCKED 或 FAIL 绝不勾为通过）。\n\n| 勾选 / 编号 | 真实操作及硬性验收 | 主要前置任务 | 实测状态 |\n|---|---|---|---|`
  );
  md = md.replace(/^\| \[([ xX])\] (AT-\d{2}) \|([^\r\n]+)$/gm, (line) => {
    const parts = line.split('|');
    if (parts.length < 5) return line;
    const id = parts[1].trim().replace('[ ]', '').replace('[x]', '').trim();
    const desc = parts[2].trim();
    const deps = parts[3].trim();
    return `| [ ] ${id} | ${desc} | ${deps} | ${atMap.get(id) || '未登记'} |`;
  });

  // §7 S7 bullet list: append measured status per S7-01..S7-15 (checkbox stays [ ] per AGENTS.md).
  const s7Items = Array.isArray(s7Results?.items) ? s7Results.items : [];
  const s7Map = new Map(s7Items.map((it) => [it.key, it.status]));
  const lines = md.split('\n');
  const s7Start = lines.findIndex((l) => l.startsWith('## 7. '));
  const s7End = lines.findIndex((l, idx) => idx > s7Start && l.startsWith('## 8. '));
  if (s7Start >= 0 && s7End > s7Start) {
    let index = 0;
    for (let i = s7Start + 1; i < s7End; i++) {
      if (/^- \[[ xX]\] /.test(lines[i])) {
        const key = `S7-${String(index + 1).padStart(2, '0')}`;
        index++;
        lines[i] = `- [ ] ${lines[i].replace(/^- \[[ xX]\] /, '').replace(/（S7-\d{2} 实测：[^）]+）$/, '')}（${key} 实测：${s7Map.get(key) || '未登记'}）`;
      }
    }
    const s7SummaryText = s7Results?.summary ? JSON.stringify(s7Results.summary) : '{}';
    lines.splice(s7Start + 4, 0, `> 注：括号内为同步自 \`docs/execution/evidence/p1p2-acceptance.json\` 的实测状态（汇总 ${s7SummaryText}）；按 AGENTS.md 规则此处 checkbox 不随 S7 状态打勾。`, '');
  }
  return lines.join('\n');
}
