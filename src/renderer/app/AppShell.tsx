import React, { useCallback, useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Input, Layout, Menu, Select, Space, Typography } from 'antd';
import {
  DashboardOutlined, FileTextOutlined, LockOutlined, MenuFoldOutlined, MenuUnfoldOutlined, MessageOutlined,
  ProfileOutlined, SettingOutlined, TeamOutlined
} from '@ant-design/icons';
import { useContextStore } from '../stores/context';
import { callApi } from '../api';
import { tokens } from '../theme/tokens';
import GlobalAIAssistant from '../features/ai-panel/GlobalAIAssistant';

const { Sider, Header, Content } = Layout;

const NAV_ITEMS = [
  { key: '/dashboard', icon: <DashboardOutlined />, label: '今日工作台' },
  { key: '/exams', icon: <ProfileOutlined />, label: '历史考试' },
  { key: '/students', icon: <TeamOutlined />, label: '学生' },
  { key: '/followups', icon: <FileTextOutlined />, label: '教学跟进' },
  { key: '/assistant', icon: <MessageOutlined />, label: 'AI 助教' }
];

export default function AppShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();

  const setWorkspace = useContextStore((s) => s.setWorkspace);
  const setDataRevision = useContextStore((s) => s.setDataRevision);
  const setClasses = useContextStore((s) => s.setClasses);
  const classes = useContextStore((s) => s.classes);
  const setRecentScope = useContextStore((s) => s.setRecentScope);
  const activeScope = useContextStore((s) => s.activeScope);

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
      const cls = await callApi<any>(() => window.studyAPI.classes.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 200 }));
      const items = (cls.items || []).map((c: any) => ({ id: String(c.id), name: String(c.name || '未命名班级') }));
      setClasses(items);
      setInitError(null);
    } catch (err) {
      setInitError(err instanceof Error ? err.message : String(err));
      try {
        const lock = await callApi<any>(() => window.studyAPI.system.getAccessLockStatus());
        setAppLock(lock);
      } catch { /* ignore */ }
    }
  }, [setClasses, setDataRevision, setWorkspace]);

  useEffect(() => { void refreshLists(); }, [refreshLists]);

  useEffect(() => {
    const onLockChanged = () => {
      void callApi<{ enabled?: boolean; unlocked?: boolean }>(() => window.studyAPI.system.getAccessLockStatus())
        .then((st) => setAppLock({ enabled: Boolean(st.enabled), unlocked: Boolean(st.unlocked) }))
        .catch(() => { /* non-fatal */ });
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
  }, [queryClient, refreshLists, setDataRevision]);

  const selectedMenuKey = NAV_ITEMS.find((it) => location.pathname === it.key || location.pathname.startsWith(it.key + '/'))?.key
    || (location.pathname.startsWith('/settings') ? '/settings' : '/dashboard');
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
      <Sider width={204} collapsedWidth={64} collapsible={false} collapsed={siderCollapsed} className="app-sider" theme="dark" style={{ background: tokens.color.siderBg }}>
        <div style={{ height: 58, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: siderCollapsed ? 'center' : 'space-between', padding: siderCollapsed ? '0 8px' : '0 10px 0 16px', gap: 8, color: '#fff', borderBottom: '1px solid rgba(255,255,255,0.08)' }}>
          {!siderCollapsed ? <span style={{ fontWeight: 700, fontSize: 17, letterSpacing: 0.4, whiteSpace: 'nowrap' }}>历史学情助手</span> : null}
          <Button
            type="text"
            size="small"
            aria-label={siderCollapsed ? '展开侧边栏' : '收起侧边栏'}
            title={siderCollapsed ? '展开侧边栏' : '收起侧边栏'}
            data-testid="sider-toggle"
            icon={siderCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={() => setSiderCollapsed((v) => !v)}
            style={{ color: 'rgba(255,255,255,0.78)', flexShrink: 0 }}
          />
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={[selectedMenuKey]}
          items={NAV_ITEMS}
          onClick={({ key }) => navigate(key)}
          style={{ background: tokens.color.siderBg, fontSize: 14, marginTop: 8, borderInlineEnd: 0, flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
        />
        <div style={{ flexShrink: 0, padding: '10px 8px 14px', borderTop: '1px solid rgba(255,255,255,0.08)', background: tokens.color.siderBg }}>
          <Button
            type="text"
            icon={<SettingOutlined />}
            aria-label="设置"
            title="设置"
            onClick={() => navigate('/settings')}
            data-testid="nav-settings"
            style={{ width: '100%', justifyContent: siderCollapsed ? 'center' : 'flex-start', color: location.pathname.startsWith('/settings') ? '#fff' : tokens.color.siderText, fontSize: 14, height: 38 }}
          >
            {siderCollapsed ? null : '设置'}
          </Button>
          {!siderCollapsed ? <div style={{ textAlign: 'center', color: 'rgba(255,255,255,0.42)', fontSize: 11, marginTop: 4 }}>本地存储 · 离线可用</div> : null}
        </div>
      </Sider>

      <Layout style={{ minWidth: 0, height: '100vh', overflow: 'hidden' }}>
        <Header style={{ height: 58, lineHeight: 'normal', background: '#fff', padding: '8px 20px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, borderBottom: `1px solid ${tokens.color.border}`, flexShrink: 0 }}>
          <Space size={10} wrap={false} style={{ overflow: 'hidden' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', background: tokens.color.accentSoft, color: tokens.color.accent, borderRadius: 999, padding: '2px 12px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap' }}>历史</span>
            <span style={{ fontSize: 12, color: tokens.color.textMuted, whiteSpace: 'nowrap' }}>当前班级</span>
            <Select
              size="small"
              aria-label="当前班级"
              data-testid="scope-class-select"
              placeholder="选择班级"
              style={{ width: 168 }}
              value={activeScope.classId || undefined}
              onChange={(v) => {
                if (!v) return;
                setRecentScope(v, null);
                navigate(`${location.pathname.startsWith('/students/') || location.pathname.startsWith('/exams/') && !location.pathname.startsWith('/exams/import') ? location.pathname : location.pathname}?${new URLSearchParams({ classId: v }).toString()}`);
              }}
              options={classes.map((c) => ({ value: c.id, label: c.name }))}
            />
            {activeScope.examName ? (
              <span data-testid="scope-exam-label" style={{ fontSize: 13, color: tokens.color.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 320 }}>
                当前考试：<strong>{activeScope.examName}</strong>{activeScope.examDate ? <span style={{ color: tokens.color.textMuted }}> · {activeScope.examDate}</span> : null}
              </span>
            ) : null}
          </Space>
          <Space size={8}>
            <Button size="small" icon={<MessageOutlined />} onClick={() => window.dispatchEvent(new Event('studytrack:open-ai'))} data-testid="header-ask-ai">问 AI</Button>
            {appLock.enabled ? (
              <Button size="small" icon={<LockOutlined />} onClick={async () => { await callApi(() => window.studyAPI.system.lockApp({})); const st = await callApi<any>(() => window.studyAPI.system.getAccessLockStatus({})); setAppLock(st); window.dispatchEvent(new Event('studytrack:access-lock-changed')); }}>锁定</Button>
            ) : null}
          </Space>
        </Header>

        <Content className="app-content-scroll" style={{ overflowY: 'auto', overflowX: 'hidden', padding: '20px 24px 28px', minHeight: 0, position: 'relative', background: tokens.color.bgLayout }}>
          {initError && !isLocked ? <Alert type="warning" showIcon message="初始化或数据读取提示" description={initError} style={{ marginBottom: 12 }} /> : null}
          <div style={{ maxWidth: 1480, margin: '0 auto' }}>
            <Outlet />
          </div>
        </Content>
      </Layout>

      <GlobalAIAssistant disabledByAppLock={isLocked} />

      {isLocked ? (
        <div data-testid="app-lock-overlay" style={{ position: 'fixed', inset: 0, zIndex: 2000, background: 'rgba(15,35,58,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ background: '#fff', width: 380, borderRadius: 10, padding: 26, boxShadow: '0 16px 48px rgba(0,0,0,0.3)' }}>
            <Typography.Title level={4} style={{ marginTop: 0, color: tokens.color.primary }}><LockOutlined /> 应用已锁定</Typography.Title>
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
