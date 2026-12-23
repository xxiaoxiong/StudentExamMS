import React from 'react';
import { createHashRouter, Navigate } from 'react-router-dom';
import AppShell from './AppShell';
import { DashboardPage } from '../pages/dashboard/DashboardPage';
import { StudentsPage } from '../pages/students/StudentsPage';
import { StudentDetailPage } from '../pages/students/StudentDetailPage';
import { ExamsPage } from '../pages/exams/ExamsPage';
import { ExamDetailPage } from '../pages/exams/ExamDetailPage';
import { ComparePage } from '../pages/compare/ComparePage';
import { ClassAnalysisPage } from '../pages/class/ClassAnalysisPage';
import { QuestionsPage } from '../pages/questions/QuestionsPage';
import { KnowledgePage } from '../pages/knowledge/KnowledgePage';
import { FollowupsPage } from '../pages/followups/FollowupsPage';
import { DataCenterPage } from '../pages/data/DataCenterPage';
import { ReportsPage } from '../pages/reports/ReportsPage';
import { SettingsPage } from '../pages/settings/SettingsPage';

// HashRouter keeps file:// packaged loading reliable and URL query parameters reproducible.
export const router = createHashRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <Navigate to="/dashboard" replace /> },
      { path: 'dashboard', element: <DashboardPage /> },
      { path: 'students', element: <StudentsPage /> },
      { path: 'students/:id', element: <StudentDetailPage /> },
      { path: 'exams', element: <ExamsPage /> },
      { path: 'exams/:id', element: <ExamDetailPage /> },
      { path: 'compare', element: <ComparePage /> },
      { path: 'class', element: <ClassAnalysisPage /> },
      { path: 'questions', element: <QuestionsPage /> },
      { path: 'knowledge', element: <KnowledgePage /> },
      { path: 'followups', element: <FollowupsPage /> },
      { path: 'data', element: <DataCenterPage /> },
      { path: 'reports', element: <ReportsPage /> },
      { path: 'settings', element: <SettingsPage /> }
    ]
  }
]);
