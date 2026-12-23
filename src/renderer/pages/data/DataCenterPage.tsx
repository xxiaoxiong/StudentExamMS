import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Tabs } from 'antd';
import { useRegisterPageContext } from '../../stores/context';
import { PageHeader } from '../../components/common';
import { ImportWizard } from './ImportWizard';
import { BatchesPanel } from './BatchesPanel';
import { RulesPanel } from './RulesPanel';
import { StoragePanel } from './StoragePanel';

const VALID_TABS = new Set(['import', 'batches', 'rules', 'storage']);

export function DataCenterPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const rawTab = searchParams.get('tab') || 'import';
  const activeTab = VALID_TABS.has(rawTab) ? rawTab : 'import';
  const [wizardMeta, setWizardMeta] = useState<{
    wizardStep: number; targetKind: string; targetExamId?: string; targetClassId?: string;
  }>({ wizardStep: 0, targetKind: 'EXAM' });
  const urlExamId = searchParams.get('examId') || '';

  const switchTab = (tab: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tab === 'import') next.delete('tab'); else next.set('tab', tab);
      return next;
    }, { replace: true });
  };

  useRegisterPageContext({
    pageId: 'data',
    examId: wizardMeta.targetExamId || urlExamId || undefined,
    classId: wizardMeta.targetClassId || undefined,
    filters: { tab: activeTab, wizardStep: String(wizardMeta.wizardStep), targetKind: wizardMeta.targetKind }
  });

  return (
    <div data-testid="data-center-page">
      <PageHeader
        title="数据中心"
        subtitle="五步导入向导、历史批次审计与安全撤回、映射规则版本管理、本地存储治理"
      />
      <Tabs
        activeKey={activeTab}
        onChange={switchTab}
        items={[
          {
            key: 'import', label: '导入向导',
            children: <ImportWizard onSwitchTab={switchTab} onMetaChange={setWizardMeta} />
          },
          { key: 'batches', label: '导入历史与撤回', children: <BatchesPanel initialExamId={urlExamId || undefined} /> },
          { key: 'rules', label: '映射规则', children: <RulesPanel /> },
          { key: 'storage', label: '数据目录与清理', children: <StoragePanel /> }
        ]}
      />
    </div>
  );
}
