import React from 'react';
import { createHashRouter, Navigate, useLocation, useSearchParams } from 'react-router-dom';
import AppShell from './AppShell';
import { DashboardPage } from '../pages/dashboard/DashboardPage';
import { StudentsPage } from '../pages/students/StudentsPage';
import { StudentDetailPage } from '../pages/students/StudentDetailPage';
import { ExamsPage } from '../pages/exams/ExamsPage';
import { ExamDetailPage } from '../pages/exams/ExamDetailPage';
import { FollowupsPage } from '../pages/followups/FollowupsPage';
import { SettingsPage } from '../pages/settings/SettingsPage';
import { ImportPage } from '../pages/import/ImportPage';
import { AssistantPage } from '../pages/assistant/AssistantPage';

/** 旧 V1 deep-link 兼容转换：保留查询上下文并跳到 V2 对应页面/标签。 */
function LegacyRedirect() {
  const location = useLocation();
  const [sp] = useSearchParams();
  const path = location.pathname;
  const examId = sp.get('examId') || sp.get('currentExamId') || '';
  const classId = sp.get('classId') || '';
  if (path === '/compare' || path === '/class' || path === '/questions') {
    if (examId) {
      const next = new URLSearchParams();
      if (classId) next.set('classId', classId);
      if (path === '/compare') { next.set('tab', 'students'); const b = sp.get('baselineExamId'); if (b) next.set('baselineExamId', b); }
      else if (path === '/questions') next.set('tab', 'questions');
      else next.set('tab', 'overview');
      return <Navigate to={`/exams/${encodeURIComponent(examId)}?${next.toString()}`} replace />;
    }
    return <Navigate to={`/exams${classId ? `?classId=${encodeURIComponent(classId)}` : ''}`} replace />;
  }
  if (path === '/knowledge') return <Navigate to="/settings?tab=resources" replace />;
  if (path === '/data') {
    const tab = sp.get('tab');
    if (examId) {
      const next = new URLSearchParams();
      if (classId) next.set('classId', classId);
      next.set('tab', 'data');
      return <Navigate to={`/exams/${encodeURIComponent(examId)}?${next.toString()}`} replace />;
    }
    const sub = tab === 'batches' ? 'batches' : tab === 'rules' ? 'formats' : tab === 'storage' ? 'security' : tab === 'import' ? 'batches' : 'batches';
    return <Navigate to={`/settings?tab=data&sub=${sub}`} replace />;
  }
  if (path === '/reports') {
    if (examId) return <Navigate to={`/exams/${encodeURIComponent(examId)}${classId ? `?classId=${encodeURIComponent(classId)}` : ''}`} replace />;
    return <Navigate to="/exams" replace />;
  }
  if (path === '/import') return <Navigate to={`/exams/import${sp.toString() ? `?${sp.toString()}` : ''}`} replace />;
  return <Navigate to="/dashboard" replace />;
}

// HashRouter keeps file:// packaged loading reliable and URL query parameters reproducible.
export const router = createHashRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <Navigate to="/dashboard" replace /> },
      { path: 'dashboard', element: <DashboardPage /> },
      { path: 'exams', element: <ExamsPage /> },
      { path: 'exams/import', element: <ImportPage /> },
      { path: 'exams/:id', element: <ExamDetailPage /> },
      { path: 'students', element: <StudentsPage /> },
      { path: 'students/:id', element: <StudentDetailPage /> },
      { path: 'followups', element: <FollowupsPage /> },
      { path: 'assistant', element: <AssistantPage /> },
      { path: 'settings', element: <SettingsPage /> },
      // Legacy V1 deep-links
      { path: 'compare', element: <LegacyRedirect /> },
      { path: 'class', element: <LegacyRedirect /> },
      { path: 'questions', element: <LegacyRedirect /> },
      { path: 'knowledge', element: <LegacyRedirect /> },
      { path: 'data', element: <LegacyRedirect /> },
      { path: 'reports', element: <LegacyRedirect /> },
      { path: 'import', element: <LegacyRedirect /> },
      { path: '*', element: <Navigate to="/dashboard" replace /> }
    ]
  }
]);
