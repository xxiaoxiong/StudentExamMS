// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  AnswerNotices, AssistantErrorNotice, BlockView, EvidenceCardView, EvidenceDetailModal, eventReducer, isModelFailureLimitation, type ChatEntry
} from '../../src/renderer/features/ai-panel/GlobalAIAssistant';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => { cleanup(); });

describe('AI 问答结果展示：降噪与样式回归', () => {
  it('narrative 类型的模型解释直答按正文排版展示，不再套入“待教师核查”建议卡片', () => {
    render(<BlockView b={{ type: 'narrative', verification: 'INTERPRETATION', factRefs: [], content: '原始分与得分率的核心区别在于是否按满分归一化。' }} />);
    expect(screen.queryByTestId('ai-suggestion-block')).toBeNull();
    expect(screen.queryByText('待教师核查')).toBeNull();
    expect(screen.getByText(/是否按满分归一化/)).toBeTruthy();
    cleanup();
  });
  it('eventReducer 对重复 WARNING 去重，并在 DONE 合并时去除完全重复的块', () => {
    const base: ChatEntry = { id: 'a1', role: 'assistant', text: '问题', blocks: [], cards: [], warnings: [] };
    const warnEv = (seq: number, message = '相同查询已自动复用首次结果，未重复读取数据库') => ({
      type: 'WARNING', runId: 'r1', sessionId: 's1', seq, at: '2026-12-24T00:00:00.000Z',
      code: 'DUPLICATE_TOOL_CALL', message
    }) as any;
    let entry = eventReducer(base, warnEv(1));
    entry = eventReducer(entry, warnEv(2));
    entry = eventReducer(entry, { ...warnEv(3), code: 'TOOL_NOT_ALLOWED', message: '模型请求调用了非白名单工具，已在本地拒绝执行' } as any);
    expect(entry.warnings).toEqual([
      '相同查询已自动复用首次结果，未重复读取数据库',
      '模型请求调用了非白名单工具，已在本地拒绝执行'
    ]);

    const limitation = { type: 'limitation', title: '结果说明', content: '同一说明', factRefs: [], verification: 'VERIFIED' };
    entry = eventReducer(entry, {
      type: 'DONE', runId: 'r1', sessionId: 's1', seq: 4, at: '2026-12-24T00:00:00.000Z',
      result: { runId: 'r1', status: 'PARTIAL', dataRevision: 3, answerBlocks: [limitation, limitation], evidenceCards: [], limitationCodes: [] }
    } as any);
    expect(entry.blocks).toHaveLength(1);
  });

  it('解释与建议使用独立卡片样式（不再嵌套在 Alert 内），limitation 使用中性说明样式而非橙色警告', () => {
    const suggestion = render(
      <BlockView b={{ type: 'suggestion', verification: 'INTERPRETATION', factRefs: [], content: '可以直接这样问：\n· 工作区数据总览' }} />
    );
    expect(screen.getByTestId('ai-suggestion-block')).toBeTruthy();
    expect(screen.getByText('解释与建议')).toBeTruthy();
    expect(screen.getByText('待教师核查')).toBeTruthy();
    expect(screen.getByText(/可以直接这样问/)).toBeTruthy();
    expect(suggestion.container.querySelector('.ant-alert')).toBeNull();
    expect(suggestion.container.querySelector('[data-testid="ai-suggestion-block"]')?.className || '').not.toContain('ant-');
    cleanup();

    const limitation = render(
      <BlockView b={{ type: 'limitation', title: '已按本地事实核验结果呈现', verification: 'VERIFIED', factRefs: [], content: '模型解释未通过本地事实核验的部分已隐藏' }} />
    );
    expect(screen.getByTestId('ai-limitation-block')).toBeTruthy();
    expect(screen.getByText('已按本地事实核验结果呈现')).toBeTruthy();
    expect(limitation.container.querySelector('.ant-alert')).toBeNull();
    expect(limitation.container.innerHTML).not.toContain('#92400e');
  });

  it('重复提示只显示一条中性说明；模型异常为灰色小字脚注，默认收起详情，点击后展开且全程无盒子/红字', () => {
    render(<AnswerNotices warnings={['相同查询已自动复用首次结果', '相同查询已自动复用首次结果']} />);
    const notices = screen.getByTestId('ai-answer-notices');
    expect(notices.textContent?.match(/说明：/g)).toHaveLength(1);
    expect(notices.style.background).toBe('');
    expect(notices.style.border).toBe('');
    cleanup();

    render(<AssistantErrorNotice error={{ code: 'IO_ERROR', message: '无法连接模型服务' }} hasBlocks />);
    const soft = screen.getByTestId('ai-error-soft-note');
    expect(soft.style.background).toBe('');
    expect(soft.style.border).toBe('');
    expect(soft.textContent).toContain('本地检索助手');
    expect(soft.textContent).not.toContain('IO_ERROR');
    expect(screen.queryByTestId('ai-error-soft-detail')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /本地检索助手/ }));
    expect(screen.getByTestId('ai-error-soft-detail').textContent).toContain('IO_ERROR');
    expect(screen.getByTestId('ai-error-soft-detail').textContent).toContain('无法连接模型服务');
    expect(document.querySelector('.ant-alert-error')).toBeNull();
    cleanup();

    render(<AssistantErrorNotice error={{ code: 'MODEL_TIMEOUT', message: '请求超时' }} hasBlocks={false} />);
    const softNoBlock = screen.getByTestId('ai-error-soft-note');
    expect(softNoBlock.getAttribute('data-has-blocks')).toBe('false');
    expect(softNoBlock.textContent).toContain('本次回答未完成');
    expect(softNoBlock.textContent).toContain('本地检索助手');
    expect(document.querySelector('.ant-alert-error')).toBeNull();
    expect(document.querySelector('.ant-tag-red')).toBeNull();
    cleanup();

    const modelFallbackBlock = { type: 'limitation', title: '模型服务未能完成回答，已提供本地检索结果', verification: 'VERIFIED', factRefs: [], content: '无法连接模型服务（错误代码：IO_ERROR）' } as any;
    expect(isModelFailureLimitation(modelFallbackBlock)).toBe(true);
    expect(isModelFailureLimitation({ type: 'limitation', title: '样本不足说明' } as any)).toBe(false);
    render(<BlockView b={modelFallbackBlock} />);
    const note = screen.getByTestId('ai-model-fallback-note');
    expect(screen.queryByTestId('ai-limitation-block')).toBeNull();
    expect(note.textContent).toContain('详情');
    expect(note.textContent).not.toContain('IO_ERROR');
    fireEvent.click(note);
    expect(note.parentElement?.textContent).toContain('IO_ERROR');
  });

  it('证据卡详情弹窗：即使历史卡片 values=[] 且无 runId，也调用本地库拉取并渲染完整中文表格与来源说明', async () => {
    const oldCard = {
      evidenceId: 'ev-old-1', label: '考试目录与覆盖概况', querySummary: '工具：get_exam_catalog；本地记录 2 条',
      dataRevision: 125, metricVersion: '1.0.0', scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' },
      values: [], sourceRefs: []
    } as any;
    const getEvidence = vi.fn(async () => ({
      ...oldCard, toolName: 'get_exam_catalog', rowCount: 2, totalCount: 2, sourceDetails: [], sourceRefCount: 0,
      factTable: {
        type: 'fact-table', title: '考试目录事实表', content: '共 2 场考试', factRefs: [], verification: 'VERIFIED',
        columns: ['考试名称', '考试日期', '状态'],
        rows: [
          { 考试名称: '历史11月期中', 考试日期: '2026-11-27', 状态: 'ACTIVE' },
          { 考试名称: '历史10月月考', 考试日期: '2026-10-30', 状态: 'ACTIVE' }
        ]
      }
    }));
    (window as any).studyAPI = { ai: { getEvidence } };
    try {
      render(<MemoryRouter><EvidenceDetailModal target={{ card: oldCard }} onClose={() => undefined} /></MemoryRouter>);
      const table = await screen.findByTestId('evidence-detail-table');
      expect(table.textContent).toContain('考试名称');
      expect(table.textContent).toContain('历史11月期中');
      expect(table.textContent).toContain('2026-10-30');
      expect(getEvidence).toHaveBeenCalledWith({ evidenceId: 'ev-old-1' });
      expect(screen.getByTestId('evidence-detail-source').textContent).toContain('来源引用 0 处');
      expect(screen.getByTestId('evidence-detail-verified').textContent).toContain('已从本地持久化证据库核验并读取');
      expect(document.body.textContent).not.toContain('核查数值');
    } finally {
      delete (window as any).studyAPI;
    }
    cleanup();

    // Evidence detail for rows with real cell source refs shows file/sheet/range columns.
    const getEvidenceWithSource = vi.fn(async () => ({
      ...oldCard, evidenceId: 'ev-src', toolName: 'local_get_class_ranking', rowCount: 1, totalCount: 5,
      factTable: { type: 'fact-table', columns: ['学生', '分数'], rows: [{ 学生: '示例学生', 分数: 88 }], content: '' },
      sourceRefCount: 1,
      sourceDetails: [{ id: 'sr1', fileDisplayName: '历史成绩单.xlsx', sheetName: '成绩', cellRange: 'D2', rowNumber: 2, columnLabel: '历史', sourceKind: 'DIRECT_CELL', description: null }]
    }));
    (window as any).studyAPI = { ai: { getEvidence: getEvidenceWithSource } };
    try {
      render(<MemoryRouter><EvidenceDetailModal target={{ card: { ...oldCard, evidenceId: 'ev-src', sourceRefs: ['sr1'] }, runId: 'run-9' }} onClose={() => undefined} /></MemoryRouter>);
      await screen.findByTestId('evidence-detail-table');
      expect(screen.getByTestId('evidence-detail-source').parentElement?.textContent).toContain('历史成绩单.xlsx');
      expect(screen.getByTestId('evidence-detail-source').parentElement?.textContent).toContain('D2');
      expect(getEvidenceWithSource).toHaveBeenCalledWith({ runId: 'run-9', evidenceId: 'ev-src' });
    } finally {
      delete (window as any).studyAPI;
    }
    cleanup();

    // Card preview uses labelled table preview rather than unlabelled bare numbers.
    const previewCard = {
      ...oldCard, label: '逐题得分与题目详情', values: [{ metric: 'SCORE_RATE', value: 70.6, unit: 'percent', precision: 1 }],
      previewColumns: ['题号', '满分', '得分率(%)'], previewRows: [{ 题号: '11(2)', 满分: 12, '得分率(%)': 70.6 }],
      totalCount: 16, rowCount: 5
    } as any;
    render(<MemoryRouter><EvidenceCardView card={previewCard} onOpenDetail={() => undefined} /></MemoryRouter>);
    expect(screen.getByTestId('evidence-card-preview').textContent).toContain('11(2)');
    expect(screen.getByTestId('evidence-card-preview').textContent).toContain('题号');
    expect(screen.getByText(/本地业务库直接检索/)).toBeTruthy();
  });
});
