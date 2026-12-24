import React, { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Space, Tabs, Typography, message } from 'antd';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { callApi } from '../../api';
import { useContextStore, useRegisterPageContext } from '../../stores/context';
import { useHistoryScope } from '../../hooks/useHistoryScope';
import { ErrorNotice, LoadingBlock, Pill, V2PageHeader, examDateLabel, formatScore } from '../../components/history-ui';
import { ReportPreviewModal } from '../../components/ReportPreviewModal';
import { DiagnosticTaskDrawer } from '../../components/DiagnosticTaskDrawer';
import { friendlyError } from '../../utils/format';
import type { HistoryExamOverviewDTO } from '../../../shared/history-domain';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT } from '../../../shared/history-domain';
import { ExamOverviewTab } from './workspace/ExamOverviewTab';
import { ExamStudentsTab } from './workspace/ExamStudentsTab';
import { ExamQuestionsTab } from './workspace/ExamQuestionsTab';
import { ExamKnowledgeTab } from './workspace/ExamKnowledgeTab';
import { ExamDataTab } from './workspace/ExamDataTab';

const TABS = ['overview', 'students', 'questions', 'knowledge', 'data'];

export function ExamDetailPage() {
  const { id } = useParams();
  const examId = String(id || '');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const scope = useHistoryScope({ requireExam: false });
  const dataRevision = useContextStore((s) => s.dataRevision);
  const setActiveScope = useContextStore((s) => s.setActiveScope);
  const [reportOpen, setReportOpen] = useState(false);
  const [diagTaskId, setDiagTaskId] = useState<string | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagStarting, setDiagStarting] = useState(false);
  const rawTab = searchParams.get('tab') || 'overview';
  const tab = TABS.includes(rawTab) ? rawTab : 'overview';

  const setTab = (next: string) => {
    setSearchParams((prev) => {
      const sp = new URLSearchParams(prev);
      if (next === 'overview') sp.delete('tab'); else sp.set('tab', next);
      return sp;
    }, { replace: true });
  };
  const withScope = (path: string, extra?: Record<string, string>) => {
    const sp = new URLSearchParams();
    if (scope.classId) sp.set('classId', scope.classId);
    for (const [k, v] of Object.entries(extra || {})) sp.set(k, v);
    return `${path}${sp.toString() ? `?${sp.toString()}` : ''}`;
  };

  useRegisterPageContext({
    pageId: 'exam-detail', examId, baselineExamId: scope.baselineExamId || undefined, classId: scope.classId || undefined,
    subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, filters: { tab, scope: 'EXAM_PARTICIPANTS' }
  });

  const overviewQ = useQuery({
    queryKey: ['history', 'examOverview', examId, scope.classId, scope.baselineExamId || '', dataRevision],
    enabled: Boolean(examId),
    queryFn: () => callApi<HistoryExamOverviewDTO & Record<string, any>>(() => window.studyAPI.analysis.historyExamOverview({
      examId, classId: scope.classId || undefined, baselineExamId: scope.baselineExamId || undefined
    }))
  });
  const overview = overviewQ.data;

  useEffect(() => {
    if (!overview) return;
    setActiveScope({
      classId: scope.classId,
      className: overview.className,
      examId: overview.examId,
      examName: overview.examName,
      examDate: overview.examDate
    });
  }, [overview, scope.classId, setActiveScope]);

  if (overviewQ.isLoading) {
    return <div data-testid="exam-workspace-page"><LoadingBlock /></div>;
  }
  if (overviewQ.error || !overview) {
    return (
      <div data-testid="exam-workspace-page">
        <ErrorNotice error={overviewQ.error} onRetry={() => void overviewQ.refetch()} />
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate(withScope('/exams'))}>返回历史考试</Button>
      </div>
    );
  }

  const importQuery = (extra?: Record<string, string>) => withScope('/exams/import', { examId, ...(extra || {}) });
  const tabs = [
    { key: 'overview', label: '本次概况' },
    { key: 'students', label: '学生表现' },
    { key: 'questions', label: '题目分析' },
    { key: 'knowledge', label: '知识与讲评' },
    { key: 'data', label: '数据详情' }
  ];

  return (
    <div data-testid="exam-workspace-page">
      <V2PageHeader
        testId="exam-workspace-header"
        breadcrumb={<Button type="link" size="small" style={{ padding: 0 }} icon={<ArrowLeftOutlined />} onClick={() => navigate(withScope('/exams'))}>历史考试</Button>}
        title={<span>{overview.examName}</span>}
        description={
          <Space size={8} wrap>
            <span>{examDateLabel(overview.examDate)}</span>
            <span>· {overview.className}</span>
            <span>· 历史原始分</span>
            {overview.hasHistory ? (
              overview.metric.maxConfirmed
                ? <Pill tone="ok">满分 {formatScore(overview.metric.maxPoints, 0)} 分 · 已确认</Pill>
                : <Pill tone="warn">满分待确认</Pill>
            ) : <Pill tone="neutral">缺历史数据</Pill>}
            {overview.hasHistory && overview.practice.questionStatus === 'NONE' ? <Pill tone="neutral">无逐题</Pill> : null}
          </Space>
        }
        actions={
          <>
            <Button type="primary" onClick={() => navigate(importQuery())}>补充数据</Button>
            <Button onClick={() => setReportOpen(true)} disabled={!overview.hasHistory}>导出讲评报告</Button>
            <Button
              disabled={!overview.hasHistory} loading={diagStarting} data-testid="exam-generate-diagnostic-draft"
              onClick={async () => {
                setDiagStarting(true);
                try {
                  const t = await callApi<any>(() => window.studyAPI.ai.startExamAnalysisTask({
                    examId, baselineExamId: overview.comparison?.baselineExamId || null, classId: scope.classId, dataRevision: overview.dataRevision
                  }));
                  setDiagTaskId(t.id); setDiagOpen(true);
                } catch (err) { message.error(friendlyError(err)); }
                finally { setDiagStarting(false); }
              }}
            >生成讲评草稿</Button>
            <Button onClick={() => window.dispatchEvent(new Event('studytrack:open-ai'))} data-testid="exam-ask-ai">问 AI</Button>
          </>
        }
      />
      {scope.resetNotice ? <Alert type="info" showIcon message={scope.resetNotice} style={{ marginBottom: 12 }} /> : null}
      {!overview.hasHistory ? (
        <Alert
          type="info" showIcon
          style={{ marginBottom: 12 }}
          message="本场考试没有历史学科数据"
          description="不会用总分或其它学科代替历史分析。可在此补充历史成绩，或返回历史考试列表选择有历史数据的考试。"
          action={<Button size="small" onClick={() => navigate(importQuery())}>补充历史数据</Button>}
        />
      ) : (
        <Tabs
          activeKey={tab}
          onChange={setTab}
          items={tabs.map((t) => ({ key: t.key, label: t.label, children: null }))}
          style={{ marginBottom: 4 }}
        />
      )}
      {overview.hasHistory && tab === 'overview' ? <ExamOverviewTab overview={overview} onGoTab={setTab} onImport={() => navigate(importQuery())} /> : null}
      {overview.hasHistory && tab === 'students' ? (
        <ExamStudentsTab
          examId={examId}
          examDate={overview.examDate}
          classId={scope.classId}
          baselineExamId={scope.baselineExamId}
          classExams={scope.classExams}
          overview={overview}
          onBaselineChange={scope.setBaseline}
          onOpenStudent={(studentId) => navigate(withScope(`/students/${encodeURIComponent(studentId)}`, { examId }))}
        />
      ) : null}
      {overview.hasHistory && tab === 'questions' ? (
        <ExamQuestionsTab examId={examId} classId={scope.classId} overview={overview} onImportQuestions={() => navigate(importQuery({ kind: 'questions' }))} />
      ) : null}
      {overview.hasHistory && tab === 'knowledge' ? (
        <ExamKnowledgeTab
          examId={examId} classId={scope.classId} overview={overview}
          onGoQuestions={() => setTab('questions')}
          onOpenResources={() => navigate('/settings?tab=resources')}
        />
      ) : null}
      {overview.hasHistory && tab === 'data' ? (
        <ExamDataTab examId={examId} classId={scope.classId} overview={overview} onImport={() => navigate(importQuery())} />
      ) : null}
      {!overview.hasHistory ? (
        <ExamDataTab examId={examId} classId={scope.classId} overview={overview} onImport={() => navigate(importQuery())} />
      ) : null}

      <ReportPreviewModal
        open={reportOpen}
        onClose={() => setReportOpen(false)}
        title={`${overview.examName} · 历史讲评报告预览`}
        suggestedName={`${overview.examName.replace(/[\\/:*?"<>|]/g, '_')}_历史讲评报告.xlsx`}
        request={{
          reportType: 'CLASS',
          scope: {
            examIds: [examId],
            ...(scope.classId ? { classIds: [scope.classId] } : {}),
            subjectCodes: [HISTORY_SUBJECT],
            metricCodes: [overview.metric.metricCode || HISTORY_RAW_METRIC],
            populationMode: 'EXAM_PARTICIPANTS'
          }
        }}
      />
      <DiagnosticTaskDrawer taskId={diagTaskId} open={diagOpen} onClose={() => setDiagOpen(false)} />
      <Typography.Text type="secondary" style={{ display: 'block', marginTop: 12, fontSize: 12 }}>
        数据口径：历史单科；满分未知时保留原始分不计算得分率；缺考/未扫描与真 0 分分开，不补 0。
      </Typography.Text>
    </div>
  );
}
