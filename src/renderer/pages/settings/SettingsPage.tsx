import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button, Tabs, Tag } from 'antd';
import { useRegisterPageContext } from '../../stores/context';
import { PageHeader } from '../../components/common';
import { AiProfilesSettings } from './AiProfilesSettings';
import { ClassSubjectPanel } from './ClassSubjectPanel';
import { AnalysisRulesPanel } from './AnalysisRulesPanel';
import { AiSessionsPanel } from './AiSessionsPanel';
import { BackupSettingsPanel } from './BackupSettingsPanel';
import { SecurityStoragePanel } from './SecurityStoragePanel';
import { SupportedFormatsPanel } from './SupportedFormatsPanel';

const VALID_TABS = new Set(['classes', 'analysis', 'ai', 'backup', 'security', 'formats']);
const TAB_ALIASES: Record<string, string> = {
  class: 'classes', subjects: 'classes', subject: 'classes',
  thresholds: 'analysis', rules: 'analysis', attention: 'analysis',
  models: 'ai', 'ai-profiles': 'ai',
  restore: 'backup', 'scheduled-backup': 'backup',
  storage: 'security', lock: 'security', diagnostics: 'security',
  format: 'formats', formats: 'formats'
};

function normalizeTab(raw: string | null): string {
  const key = raw || 'classes';
  if (VALID_TABS.has(key)) return key;
  if (TAB_ALIASES[key] && VALID_TABS.has(TAB_ALIASES[key])) return TAB_ALIASES[key];
  return 'classes';
}

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = normalizeTab(searchParams.get('tab'));

  const switchTab = (tab: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', tab);
      return next;
    }, { replace: true });
  };

  useRegisterPageContext({
    pageId: 'settings',
    filters: { tab: activeTab }
  });

  return (
    <div data-testid="settings-page">
      <PageHeader
        title="设置"
        subtitle="班级与选科/学科字典、统计阈值与关注规则、AI 模型与历史会话、备份恢复与定期保留、共享电脑访问保护及支持格式说明"
        extra={
          <>
            <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>全部数据本地保存</Tag>
            <Link to="/data"><Button size="small">前往数据中心</Button></Link>
          </>
        }
      />
      <Tabs
        activeKey={activeTab}
        onChange={switchTab}
        data-testid="settings-tabs"
        items={[
          { key: 'classes', label: '班级与学科', children: <ClassSubjectPanel /> },
          { key: 'analysis', label: '阈值与关注规则', children: <AnalysisRulesPanel /> },
          {
            key: 'ai',
            label: 'AI 模型与外发安全',
            children: (
              <div data-testid="settings-ai-panel">
                <AiProfilesSettings />
                <AiSessionsPanel />
              </div>
            )
          },
          { key: 'backup', label: '备份与恢复', children: <BackupSettingsPanel /> },
          { key: 'security', label: '访问保护、存储与诊断', children: <SecurityStoragePanel /> },
          { key: 'formats', label: '支持格式', children: <SupportedFormatsPanel /> }
        ]}
      />
    </div>
  );
}

export default SettingsPage;
