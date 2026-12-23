import React, { useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, Layout, Menu, Select, Space, Tag, Tooltip, Typography } from 'antd';
import {
  BarChartOutlined, DashboardOutlined, DatabaseOutlined, FileTextOutlined, FundOutlined,
  LockOutlined, ProfileOutlined, ReadOutlined, SettingOutlined, TeamOutlined, UnorderedListOutlined
} from '@ant-design/icons';
import { useContextStore } from '../stores/context';
import { callApi } from '../api';
import GlobalAIAssistant from '../features/ai-panel/GlobalAIAssistant';

const { Sider, Header, Content } = Layout;

const NAV_ITEMS = [
  { key: '/dashboard', icon: <DashboardOutlined />, label: '工作台' },
  { key: '/students', icon: <TeamOutlined />, label: '学生档案' },
  { key: '/exams', icon: <ProfileOutlined />, label: '考试管理' },
  { key: '/compare', icon: <BarChartOutlined />, label: '进退步对比' },
  { key: '/class', icon: <FundOutlined />, label: '班级学情' },
  { key: '/questions', icon: <UnorderedListOutlined />, label: '逐题与题型' },
  { key: '/knowledge', icon: <ReadOutlined />, label: '知识点体系' },
  { key: '/followups', icon: <FileTextOutlined />, label: '教学跟进' },
  { key: '/data', icon: <DatabaseOutlined />, label: '数据中心' },
  { key: '/reports', icon: <ProfileOutlined />, label: '报告中心' },
  { key: '/settings', icon: <SettingOutlined />, label: '设置' }
];

export default function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const dataRevision = useContextStore((s) => s.dataRevision);
  const globalClassId = useContextStore((s) => s.globalClassId);
  const globalExamId = useContextStore((s) => s.globalExamId);
  const globalSubjectCode = useContextStore((s) => s.globalSubjectCode);
  const setWorkspace = useContextStore((s) => s.setWorkspace);
  const setDataRevision = useContextStore((s) => s.setDataRevision);
  const setGlobalClassId = useContextStore((s) => s.setGlobalClassId);
  const setGlobalExamId = useContextStore((s) => s.setGlobalExamId);
  const setGlobalSubjectCode = useContextStore((s) => s.setGlobalSubjectCode);

  const [classes, setClasses] = useState<Array<{ id: string; name: string }>>([]);
  const [exams, setExams] = useState<Array<{ id: string; name: string; examDate: string }>>([]);
  const [subjects, setSubjects] = useState<Array<{ code: string; displayName: string }>>([]);
  const [initError, setInitError] = useState<string | null>(null);
  const [appLock, setAppLock] = useState<{ enabled: boolean; unlocked: boolean }>({ enabled: false, unlocked: true });
  const [password, setPassword] = useState('');
  const [lockError, setLockError] = useState<string | null>(null);
  const [siderCollapsed, setSiderCollapsed] = useState(false);

  const refreshLists = useCallback(async () => {
    try {
      const init = await callApi<any>(() => window.studyAPI.system.initialize());
      setWorkspace(String(init.workspaceId), Number(init.dataRevision || 0));
      if (init.lock) setAppLock({ enabled: Boolean(init.lock.enabled), unlocked: Boolean(init.lock.unlocked) });
      const [cls, ex, subRaw] = await Promise.all([
        callApi<any>(() => window.studyAPI.classes.list({ page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 })),
        callApi<any>(() => window.studyAPI.classes.listSubjects({ includeInactive: false }))
      ]);
      const sub: any = subRaw;
      const clItems = cls.items || [];
      setClasses(clItems);
      setExams(ex.items || []);
      setSubjects(Array.isArray(sub) ? sub : (sub?.items || []));
      if (!globalClassId && clItems.length) setGlobalClassId(clItems[0].id);
      if (!globalExamId && (ex.items || []).length) setGlobalExamId(ex.items[0].id);
      setInitError(null);
    } catch (err) {
      setInitError(err instanceof Error ? err.message : String(err));
      try {
        const lock = await callApi<any>(() => window.studyAPI.system.getAccessLockStatus());
        setAppLock(lock);
      } catch { /* ignore */ }
    }
  }, [globalClassId, globalExamId, setDataRevision, setGlobalClassId, setGlobalExamId, setWorkspace]);

  useEffect(() => { void refreshLists(); }, []);

  useEffect(() => {
    const onLockChanged = () => {
      void callApi<{ enabled?: boolean; unlocked?: boolean }>(() => window.studyAPI.system.getAccessLockStatus())
        .then((st) => setAppLock({ enabled: Boolean(st.enabled), unlocked: Boolean(st.unlocked) }))
        .catch(() => { /* lock status refresh failure is non-fatal */ });
    };
    window.addEventListener('studytrack:access-lock-changed', onLockChanged);
    return () => window.removeEventListener('studytrack:access-lock-changed', onLockChanged);
  }, []);

  useEffect(() => {
    const u1 = window.studyAPI?.events?.onRevisionChanged((p) => {
      if (p?.dataRevision >= 0) setDataRevision(Number(p.dataRevision));
      void queryClient.invalidateQueries();
      void refreshLists();
    });
    return () => { if (typeof u1 === 'function') u1(); };
  }, [queryClient, setDataRevision, refreshLists]);

  const selectedMenuKey = NAV_ITEMS.find((it) => location.pathname === it.key || location.pathname.startsWith(it.key + '/'))?.key || '/dashboard';
  const isLocked = appLock.enabled && !appLock.unlocked;

  const unlock = async () => {
    setLockError(null);
    try {
      const st = await callApi<any>(() => window.studyAPI.system.unlockApp({ password }));
      setAppLock(st);
      setPassword('');
      window.dispatchEvent(new Event('studytrack:access-lock-changed'));
      await refreshLists();
    } catch (err) {
      setLockError(err instanceof Error ? err.message : '解锁失败');
    }
  };

  return (
    <Layout style={{ height: '100vh', overflow: 'hidden' }}>
      <Sider width={196} collapsedWidth={64} collapsible collapsed={siderCollapsed} onCollapse={setSiderCollapsed} theme="dark" style={{ background: '#12324f' }}>
        <div style={{ height: 54, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: siderCollapsed ? 14 : 16, letterSpacing: 0.5, borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
          {siderCollapsed ? '学迹' : '学业成长追踪'}
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[selectedMenuKey]}
          items={NAV_ITEMS}
          onClick={({ key }) => navigate(key)}
          style={{ background: '#12324f', fontSize: 13, marginTop: 6 }}
        />
        <div style={{ position: 'absolute', bottom: 14, left: 0, right: 0, textAlign: 'center', color: 'rgba(255,255,255,0.55)', fontSize: 11 }}>
          {siderCollapsed ? '' : '本地存储 · 离线可用'}
        </div>
      </Sider>

      <Layout style={{ minWidth: 0, height: '100vh', overflow: 'hidden' }}>
        <Header style={{ height: 54, lineHeight: 'normal', background: '#fff', padding: '8px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderBottom: '1px solid #e2e8f0', flexShrink: 0 }}>
          <Space size={8} wrap={false} style={{ overflow: 'hidden' }}>
            <span style={{ fontSize: 12, color: '#64748b', whiteSpace: 'nowrap' }}>当前班级</span>
            <Select
              size="small"
              aria-label="全局班级选择"
              placeholder="选择班级"
              allowClear
              style={{ width: 150 }}
              value={globalClassId || undefined}
              onChange={(v) => setGlobalClassId(v || null)}
              options={classes.map((c) => ({ value: c.id, label: c.name }))}
            />
            <span style={{ fontSize: 12, color: '#64748b', whiteSpace: 'nowrap' }}>当前考试</span>
            <Select
              size="small"
              aria-label="全局考试选择"
              placeholder="选择考试"
              allowClear
              style={{ width: 200 }}
              value={globalExamId || undefined}
              onChange={(v) => setGlobalExamId(v || null)}
              options={exams.map((e) => ({ value: e.id, label: `${e.name}（${e.examDate.slice(5)}）` }))}
            />
            <span style={{ fontSize: 12, color: '#64748b', whiteSpace: 'nowrap' }}>学科</span>
            <Select
              size="small"
              aria-label="全局学科选择"
              placeholder="总分/全科"
              allowClear
              style={{ width: 110 }}
              value={globalSubjectCode || undefined}
              onChange={(v) => setGlobalSubjectCode(v || '')}
              options={subjects.map((s) => ({ value: s.code, label: s.displayName }))}
            />
          </Space>
          <Space size={8}>
            <Tooltip title="每次确认写入递增；分析与 AI 均标注所依据的数据版本">
              <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>数据版本 R{dataRevision}</Tag>
            </Tooltip>
            <Tag color={initError ? 'orange' : 'green'} style={{ marginInlineEnd: 0 }}>{initError ? '初始化/数据读取异常' : '本地库正常'}</Tag>
            {appLock.enabled ? (
              <Button size="small" icon={<LockOutlined />} onClick={async () => { await callApi(() => window.studyAPI.system.lockApp({})); const st = await callApi<any>(() => window.studyAPI.system.getAccessLockStatus({})); setAppLock(st); window.dispatchEvent(new Event('studytrack:access-lock-changed')); }}>锁定</Button>
            ) : null}
          </Space>
        </Header>

        <Content className="app-content-scroll" style={{ overflowY: 'auto', overflowX: 'hidden', padding: 16, minHeight: 0, position: 'relative' }}>
          {initError && !isLocked ? <Alert type="warning" showIcon message="初始化或数据读取提示" description={initError} style={{ marginBottom: 12 }} /> : null}
          <div style={{ maxWidth: 1760, margin: '0 auto' }}>
            <Outlet />
          </div>
        </Content>
      </Layout>

      <GlobalAIAssistant disabledByAppLock={isLocked} />

      {/* App access lock overlay (P1; explicitly not disk encryption) */}
      {isLocked ? (
        <div data-testid="app-lock-overlay" style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(15,35,58,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#fff', width: 380, borderRadius: 10, padding: 26, boxShadow: '0 16px 48px rgba(0,0,0,0.3)' }}>
            <Typography.Title level={4} style={{ marginTop: 0, color: '#133a5e' }}><LockOutlined /> 应用已锁定</Typography.Title>
            <Typography.Paragraph type="secondary" style={{ fontSize: 13 }}>请输入本地访问口令继续使用。本锁只控制应用入口，不等同于磁盘加密。</Typography.Paragraph>
            <Input.Password value={password} onChange={(e) => setPassword(e.target.value)} placeholder="输入访问口令" onPressEnter={() => void unlock()} data-testid="unlock-input" />
            {lockError ? <Alert style={{ marginTop: 10 }} type="error" message={lockError} /> : null}
            <Button type="primary" block style={{ marginTop: 14 }} onClick={() => void unlock()} data-testid="unlock-btn">解锁</Button>
          </div>
        </div>
      ) : null}
    </Layout>
  );
}
