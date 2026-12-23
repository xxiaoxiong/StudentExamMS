import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTasksMarkdown, buildRequirementsTrace } from '../../scripts/lib/ledger-markdown.mjs';

const baselineRaw = fs.readFileSync(
  path.join(process.cwd(), 'docs/baseline/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md'),
  'utf8'
);
const realLedger = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'docs/execution/ledger.json'), 'utf8'));

function buildSample() {
  const matrixIds = [...baselineRaw.matchAll(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| P\d \|/gm)].map((m) => m[1]);
  const rows = matrixIds.map((id, i) => ({ id, status: i < 112 ? 'PASS' : 'BLOCKED' }));
  return buildTasksMarkdown({
    taskbookRaw: baselineRaw,
    ledger: { updatedAt: '2026-12-23T04:00:00.000Z', tasks: realLedger.tasks },
    reqRows: rows,
    atResults: { items: [{ id: 'AT-01', status: 'PASS' }, { id: 'AT-15', status: 'BLOCKED_AUTH' }] },
    s7Results: { summary: { PASS: 11, PARTIAL: 3, BLOCKED_DATA: 1 }, items: [{ key: 'S7-01', status: 'PARTIAL' }] }
  });
}

describe('ledger-markdown pure builders', () => {
  it('checks only DONE task checkboxes and never checks gate/AT/S7/release checkboxes', () => {
    const md = buildSample();
    const checkedTaskIds = [...md.matchAll(/^- \[x\] \*\*(T\d{2}-\d{2})｜/gm)].map((m) => m[1]);
    const expectedDone = realLedger.tasks.filter((t: { status: string }) => t.status === 'DONE').map((t: { id: string }) => t.id);
    expect(checkedTaskIds.sort()).toEqual([...expectedDone].sort());
    expect(md.match(/^- \[x\]/gm)?.length || 0).toBe(expectedDone.length);
    expect(md).not.toMatch(/^- \[x\] \*\*G\d{2}/m);
    expect(md).not.toContain('| [x] AT-');
  });

  it('replaces §5 matrix TODO column with computed PASS/BLOCKED statuses (no stale TODO left in matrix)', () => {
    const md = buildSample();
    const matrixLines = md.split('\n').filter((l) => /^\| (?:FR|NFR)-[A-Z0-9-]+ \| P\d \|/.test(l));
    expect(matrixLines).toHaveLength(147);
    expect(matrixLines.filter((l) => l.endsWith('| PASS |'))).toHaveLength(112);
    expect(matrixLines.filter((l) => l.endsWith('| BLOCKED |'))).toHaveLength(35);
    expect(matrixLines.some((l) => l.endsWith('| TODO |'))).toBe(false);
  });

  it('syncs execution header, stage overview, §6 AT status column and §7 S7 measured status deterministically', () => {
    const md = buildSample();
    expect(md).toBe(buildSample());
    const doneCount = realLedger.tasks.filter((t: { status: string }) => t.status === 'DONE').length;
    const blockedCount = realLedger.tasks.filter((t: { status: string }) => t.status.startsWith('BLOCKED')).length;
    expect(md).toContain(`DONE ${doneCount}/83，外部阻塞 ${blockedCount}`);
    expect(md).toMatch(/\| 06 \| [^|]+ \| P0 \| 10 \| G06 \| [A-Z_]+ \|/);
    expect(md).toMatch(/\| \[ \] AT-01 \|[^\n]+\| PASS \|/);
    expect(md).toMatch(/\| \[ \] AT-15 \|[^\n]+\| BLOCKED_AUTH \|/);
    expect(md).toContain('（S7-01 实测：PARTIAL）');
    expect(md).toContain('状态同步说明：本文件由 `scripts/sync-ledger.mjs`');
  });

  it('buildRequirementsTrace emits complete table lines', () => {
    const trace = buildRequirementsTrace([
      { id: 'NFR-11', priority: 'P0', tasks: ['T00-01'], status: 'PASS' },
      { id: 'FR-AI-26', priority: 'P0', tasks: ['T06-02'], status: 'BLOCKED' }
    ]);
    expect(trace).toContain('| NFR-11 | P0 | T00-01 | PASS |');
    expect(trace).toContain('| FR-AI-26 | P0 | T06-02 | BLOCKED |');
  });
});
