import { describe, expect, it, vi } from 'vitest';
import { RunAliasRegistry } from '@main/ai/context';
import { RunEvidenceStore, validateModelClaims } from '@main/ai/evidence';

describe('SDD local replacement of legal anonymous refs in model prose', () => {
  it('replaces stu_1/exam_1/cls_1 in LIMITATION and INTERPRETATION after numeric check without corrupting tokens', async () => {
    const reg = new RunAliasRegistry();
    reg.register('student', 's-real-1');
    reg.register('student', 's-real-2');
    reg.register('student', 's-real-10');
    reg.register('exam', 'e-real-1');
    reg.register('class', 'c-real-1');

    const labels: Record<string, string> = {
      's-real-1': '合成生S001',
      's-real-2': '高二14班学生乙',
      's-real-10': '合成生S010',
      'e-real-1': '纯合成十一月月考',
      'c-real-1': '高二14班'
    };
    const store = new RunEvidenceStore({
      runId: 'run-1',
      sessionId: 'sess-1',
      dataRevision: 3,
      workspaceId: 'ws-1',
      bridge: { persistEvidence: vi.fn(async () => {}) } as never,
      aliasRegistry: reg,
      getLocalEntityLabel: (id: string) => labels[id]
    });

    const rec = await store.recordToolResult({
      toolName: 'get_student_profile',
      rows: [{ studentId: 's-real-1', studentName: '合成生S001', examId: 'e-real-1', examName: '纯合成十一月月考', metricCode: 'subject:math:raw', pointsU: 970000, valueStatus: 'VALID' }],
      summary: {},
      sourceRefIds: [],
      args: {},
      egressClass: 'INDIVIDUAL_DETAIL'
    });

    const out = validateModelClaims({
      claims: [
        {
          kind: 'LIMITATION',
          evidenceIds: [rec.modelEvId],
          text: '在 exam_1 中 stu_1 与 stu_3 的市级（CITY）排名均为空，xstu_1 与 stu_1_extra 保持原样，stu_10 非本次别名。'
        },
        {
          kind: 'INTERPRETATION',
          evidenceIds: [rec.modelEvId],
          text: '建议结合 cls_1 平时表现关注 stu_2 的学习状态。'
        }
      ]
    }, { runId: 'run-1', dataRevision: 3, store });

    expect(out.rejected).toEqual([]);
    const lim = out.blocks.find((b) => b.type === 'limitation');
    const sug = out.blocks.find((b) => b.type === 'suggestion');
    expect(lim).toBeTruthy();
    expect(sug).toBeTruthy();
    expect(lim!.content).toContain('纯合成十一月月考');
    expect(lim!.content).toContain('合成生S001 与 合成生S010');
    expect(lim!.content).not.toContain('exam_1');
    expect(lim!.content).not.toMatch(/(?<![A-Za-z0-9_])stu_1(?![A-Za-z0-9_])/);
    expect(lim!.content).toContain('xstu_1');
    expect(lim!.content).toContain('stu_1_extra');
    expect(lim!.content).toContain('stu_10');
    expect(sug!.content).toBe('建议结合 高二14班 平时表现关注 高二14班学生乙 的学习状态。');
  });

  it('falls back to kind label when directory label is missing so raw codes never reach UI', () => {
    const reg = new RunAliasRegistry();
    reg.register('tag', 'tag-real-1');
    const store = new RunEvidenceStore({
      runId: 'run-1',
      sessionId: 'sess-1',
      dataRevision: 1,
      workspaceId: 'ws-1',
      bridge: {} as never,
      aliasRegistry: reg
    });
    expect(store.localizeAliasRefs('tag_1 暂无足够样本')).toBe('所选标签 暂无足够样本');
  });
});
