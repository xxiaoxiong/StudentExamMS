import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Button, Card, Descriptions, Input, Modal, Popconfirm, Select, Space, Tag, Typography, message } from 'antd';
import { callApi } from '../../api';
import { friendlyError } from '../../utils/format';
import { tokens } from '../../theme/tokens';
import { SELECT_COMMON } from '../data/import-shared';
import { StoragePanel } from '../data/StoragePanel';

const LOCK_SECURITY_NOTICE = '本功能仅提供应用入口访问控制，不是数据库加密；同一 Windows 账户的其他进程仍可访问文件，学校共用电脑请配合独立 Windows 账户与磁盘加密。';

export function SecurityStoragePanel() {
  const [lockStatus, setLockStatus] = useState<{ enabled: boolean; unlocked: boolean; failedAttempts?: number; lockoutRemainingMs?: number } | null>(null);
  const [lockLoading, setLockLoading] = useState(false);
  const [lockError, setLockError] = useState<string | null>(null);

  const [setupPass, setSetupPass] = useState('');
  const [setupConfirm, setSetupConfirm] = useState('');
  const [setupBusy, setSetupBusy] = useState(false);

  const [changeOpen, setChangeOpen] = useState(false);
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [newPassConfirm, setNewPassConfirm] = useState('');
  const [changeBusy, setChangeBusy] = useState(false);
  const [changeError, setChangeError] = useState<string | null>(null);

  const [disableOpen, setDisableOpen] = useState(false);
  const [disablePass, setDisablePass] = useState('');
  const [disableBusy, setDisableBusy] = useState(false);
  const [disableError, setDisableError] = useState<string | null>(null);

  const [maxLines, setMaxLines] = useState<number>(200);
  const [diagLines, setDiagLines] = useState<string[]>([]);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagError, setDiagError] = useState<string | null>(null);

  const aboutQ = useQuery({
    queryKey: ['system', 'aboutInfo'],
    queryFn: () => callApi<any>(() => window.studyAPI.system.getAboutInfo({}))
  });
  const about = aboutQ.data;

  const loadLockStatus = useCallback(async () => {
    setLockLoading(true);
    setLockError(null);
    try {
      const st = await callApi<any>(() => window.studyAPI.system.getAccessLockStatus({}));
      setLockStatus(st);
    } catch (err) {
      setLockError(friendlyError(err));
    } finally {
      setLockLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLockStatus();
    const onChanged = () => { void loadLockStatus(); };
    window.addEventListener('studytrack:access-lock-changed', onChanged);
    return () => window.removeEventListener('studytrack:access-lock-changed', onChanged);
  }, [loadLockStatus]);

  const notifyLockChanged = () => {
    window.dispatchEvent(new Event('studytrack:access-lock-changed'));
  };

  const handleSetupLock = async () => {
    if (setupPass.length < 6) { message.warning('访问口令长度至少为 6 个字符'); return; }
    if (setupPass !== setupConfirm) { message.warning('两次输入的访问口令不一致'); return; }
    setSetupBusy(true);
    try {
      const st = await callApi<any>(() => window.studyAPI.system.setupAccessLock({ password: setupPass, confirmPassword: setupConfirm }));
      setLockStatus(st);
      setSetupPass('');
      setSetupConfirm('');
      notifyLockChanged();
      message.success('访问口令保护已启用；顶部导航栏出现「锁定」按钮，可随时立即锁定应用');
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setSetupBusy(false);
    }
  };

  const handleChangePassword = async () => {
    if (newPass.length < 6) { setChangeError('新访问口令长度至少为 6 个字符'); return; }
    if (newPass !== newPassConfirm) { setChangeError('两次输入的新口令不一致'); return; }
    setChangeBusy(true);
    setChangeError(null);
    try {
      const st = await callApi<any>(() => window.studyAPI.system.changeAccessPassword({ oldPassword: oldPass, newPassword: newPass }));
      setLockStatus(st);
      setChangeOpen(false);
      setOldPass(''); setNewPass(''); setNewPassConfirm('');
      notifyLockChanged();
      message.success('访问口令已修改');
    } catch (err) {
      setChangeError(friendlyError(err));
    } finally {
      setChangeBusy(false);
    }
  };

  const handleDisableLock = async () => {
    if (!disablePass) { setDisableError('请输入当前访问口令以验证身份'); return; }
    setDisableBusy(true);
    setDisableError(null);
    try {
      const st = await callApi<any>(() => window.studyAPI.system.disableAccessLock({ password: disablePass }));
      setLockStatus(st);
      setDisableOpen(false);
      setDisablePass('');
      notifyLockChanged();
      message.success('已关闭访问口令保护');
    } catch (err) {
      setDisableError(friendlyError(err));
    } finally {
      setDisableBusy(false);
    }
  };

  const handleLockNow = async () => {
    try {
      const st = await callApi<any>(() => window.studyAPI.system.lockApp({}));
      setLockStatus(st);
      notifyLockChanged();
    } catch (err) {
      message.error(friendlyError(err));
    }
  };

  const loadDiagnostics = useCallback(async () => {
    setDiagLoading(true);
    setDiagError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.system.getDiagnostics({ maxLines }));
      setDiagLines(Array.isArray(res?.lines) ? res.lines.map((x: unknown) => String(x)) : []);
    } catch (err) {
      setDiagError(friendlyError(err));
    } finally {
      setDiagLoading(false);
    }
  }, [maxLines]);

  useEffect(() => { void loadDiagnostics(); }, [loadDiagnostics]);

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      <div data-testid="about-info">
      <Card
        size="small" title="关于与版本（本机诊断）"
        extra={<span style={{ fontSize: 12, color: tokens.color.textMuted }}>用于核对安装包与反馈问题；不包含学生成绩或密钥</span>}
      >
        {aboutQ.isError ? <Alert type="error" showIcon message="读取版本信息失败" description={friendlyError(aboutQ.error)} /> : null}
        <Descriptions column={1} size="small" bordered
          items={[
            { key: 'version', label: '应用版本', children: about?.appVersion || '读取中…' },
            { key: 'build', label: 'Build ID', children: about?.buildId || '读取中…' },
            {
              key: 'commit', label: '代码提交',
              children: about ? `${about.commit || 'unknown'}${about.commitDirty ? '（工作区含未提交修改）' : ''}` : '读取中…'
            },
            {
              key: 'mode', label: '运行模式',
              children: about ? (about.mode === 'PACKAGED' ? '安装/打包版（本地单机，默认启动）' : '开发模式（源码运行，使用独立开发数据目录）') : '读取中…'
            },
            { key: 'workspace', label: '本地工作区路径', children: <Typography.Text copyable={about?.workspaceDir ? { text: about.workspaceDir } : false} code style={{ fontSize: 12 }}>{about?.workspaceDir || '—'}</Typography.Text> },
            { key: 'userdata', label: '用户配置目录', children: <Typography.Text copyable={about?.userDataDir ? { text: about.userDataDir } : false} code style={{ fontSize: 12 }}>{about?.userDataDir || '—'}</Typography.Text> },
            { key: 'runtime', label: '运行时', children: about ? `Electron ${about.electron || '—'} · Chromium ${about.chrome || '—'} · Node ${about.node || '—'}` : '—' },
            ...(about?.dataRevision !== undefined ? [{ key: 'rev', label: '数据版本（开发者模式显示）', children: `R${about.dataRevision}` }] : [])
          ]}
        />
      </Card>
      </div>

      <Card
        size="small" title="共享电脑访问口令保护（FR-SEC-07 / T11-06）"
        extra={<Button size="small" loading={lockLoading} onClick={() => void loadLockStatus()}>刷新状态</Button>}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert type="warning" showIcon message="应用访问锁 ≠ 数据库或磁盘加密" description={LOCK_SECURITY_NOTICE} />
          {lockError ? <Alert type="error" showIcon message="读取访问锁状态失败" description={lockError} /> : null}
          <div>
            当前状态：
            {lockStatus ? (
              <Space size={8} wrap style={{ marginLeft: 6 }}>
                <Tag color={lockStatus.enabled ? 'blue' : 'default'}>{lockStatus.enabled ? '已启用访问口令' : '未启用访问口令'}</Tag>
                <Tag color={lockStatus.unlocked ? 'green' : 'orange'}>{lockStatus.unlocked ? '会话已解锁' : '会话已锁定'}</Tag>
                {lockStatus.enabled && lockStatus.failedAttempts ? <Tag color="orange">连续失败 {lockStatus.failedAttempts} 次（5 次将临时锁定 30 秒）</Tag> : null}
                {lockStatus.lockoutRemainingMs && lockStatus.lockoutRemainingMs > 0 ? <Tag color="red">临时锁定剩余 {Math.ceil(lockStatus.lockoutRemainingMs / 1000)} 秒</Tag> : null}
              </Space>
            ) : '—'}
          </div>

          {!lockStatus?.enabled ? (
            <Card size="small" type="inner" title="启用访问口令（至少 6 个字符，使用 scrypt 加盐哈希存储，不保存明文）">
              <Space wrap size={12}>
                <Input.Password style={{ width: 240 }} placeholder="输入新访问口令（≥6字符）" aria-label="设置访问口令" value={setupPass} onChange={(e) => setSetupPass(e.target.value)} autoComplete="new-password" maxLength={200} />
                <Input.Password style={{ width: 240 }} placeholder="再次输入确认" aria-label="确认访问口令" value={setupConfirm} onChange={(e) => setSetupConfirm(e.target.value)} autoComplete="new-password" maxLength={200} />
                <Button type="primary" loading={setupBusy} onClick={() => void handleSetupLock()} data-testid="setup-access-lock-btn">启用访问口令保护</Button>
              </Space>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
                口令记录保存在应用用户配置目录（默认 %APPDATA%\study-track\access-lock.json），不写入业务数据库，也不随备份导出。若忘记口令，关闭应用后由管理员删除该 access-lock.json 文件再重启应用即可解除入口锁（业务数据库未因入口锁加密，不受影响）。
              </Typography.Paragraph>
            </Card>
          ) : (
            <Space wrap size={12}>
              <Popconfirm title="立即锁定应用界面？" description="锁定后需输入访问口令才能继续查看或操作业务数据。" onConfirm={() => void handleLockNow()}>
                <Button type="primary" data-testid="lock-now-btn">立即锁定应用</Button>
              </Popconfirm>
              <Button onClick={() => { setChangeError(null); setOldPass(''); setNewPass(''); setNewPassConfirm(''); setChangeOpen(true); }}>修改访问口令</Button>
              <Button danger onClick={() => { setDisableError(null); setDisablePass(''); setDisableOpen(true); }}>关闭访问口令保护</Button>
            </Space>
          )}
        </Space>
      </Card>

      <Card size="small" title="数据归档与生命周期边界（T07-01 / FR-DATA-08）">
        <Alert
          type="info" showIcon
          message="原始来源、有效成绩与审计链不会被系统按时间静默删除。"
          description={
            <div style={{ fontSize: 13 }}>
              <div>1. 归档旧考试：请到 <Link to="/exams">考试管理</Link> 执行「归档考试」，归档后默认列表隐藏但历史成绩、来源单元格与统计快照仍可查。</div>
              <div>2. 撤回错误导入：请到 <Link to="/data?tab=batches">数据中心 → 导入历史与撤回</Link> 先预览依赖（previewUndo），确认无后续冲突后填写原因撤回。</div>
              <div>3. 物理磁盘清理：下方「数据目录与清理」只删除无数据库引用的孤儿哈希对象与已结束超龄暂存目录，永不删除被引用原件或业务数据。覆盖式恢复或卸载重装前，请先在「备份与恢复」导出 .studybackup 并确认校验通过。</div>
            </div>
          }
        />
      </Card>
      <StoragePanel />

      <Card
        size="small" title="脱敏运行诊断日志（本地查看，不含学生姓名、成绩或密钥）"
        extra={
          <Space wrap>
            <Select
              {...SELECT_COMMON} style={{ width: 140 }} value={maxLines} aria-label="日志行数"
              onChange={(v: number) => setMaxLines(Number(v))}
              options={[{ value: 100, label: '最近 100 行' }, { value: 200, label: '最近 200 行' }, { value: 500, label: '最近 500 行' }]}
            />
            <Button size="small" loading={diagLoading} onClick={() => void loadDiagnostics()}>刷新日志</Button>
            {diagLines.length ? (
              <Typography.Text copyable={{ text: diagLines.join('\n') }} style={{ fontSize: 12 }}>复制全部</Typography.Text>
            ) : null}
          </Space>
        }
      >
        {diagError ? <Alert type="error" showIcon message="读取诊断日志失败" description={diagError} /> : null}
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          日志仅包含模块名、事件码、计数与耗时，并经过敏感信息脱敏。排查安装、备份或工作区占用问题时，可让技术支持查看此处输出，无需上传数据库文件。
        </Typography.Paragraph>
        <pre
          style={{ background: '#0f172a', color: '#e2e8f0', padding: 12, borderRadius: 6, fontSize: 11, maxHeight: 360, overflow: 'auto', margin: 0 }}
          data-testid="diagnostics-log-view"
        >
          {diagLines.length ? diagLines.join('\n') : (diagLoading ? '正在读取日志…' : '当前暂无诊断日志输出')}
        </pre>
      </Card>

      <Modal
        title="修改访问口令" open={changeOpen}
        onCancel={() => { if (!changeBusy) setChangeOpen(false); }}
        onOk={() => void handleChangePassword()} confirmLoading={changeBusy} okText="确认修改"
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          {changeError ? <Alert type="error" showIcon message={changeError} /> : null}
          <Input.Password placeholder="当前访问口令" aria-label="原访问口令" value={oldPass} onChange={(e) => setOldPass(e.target.value)} autoComplete="current-password" maxLength={200} />
          <Input.Password placeholder="新访问口令（至少 6 个字符）" aria-label="新访问口令" value={newPass} onChange={(e) => setNewPass(e.target.value)} autoComplete="new-password" maxLength={200} />
          <Input.Password placeholder="再次输入新口令" aria-label="确认新访问口令" value={newPassConfirm} onChange={(e) => setNewPassConfirm(e.target.value)} autoComplete="new-password" maxLength={200} />
        </Space>
      </Modal>

      <Modal
        title="关闭访问口令保护" open={disableOpen}
        onCancel={() => { if (!disableBusy) setDisableOpen(false); }}
        onOk={() => void handleDisableLock()} confirmLoading={disableBusy} okText="确认关闭保护" okButtonProps={{ danger: true }}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={10}>
          <Alert type="warning" showIcon message="关闭后任何能打开本机应用的人都能直接查看学生成绩。共享电脑场景建议保持开启。" />
          {disableError ? <Alert type="error" showIcon message={disableError} /> : null}
          <Input.Password placeholder="输入当前访问口令验证身份" aria-label="关闭访问锁口令" value={disablePass} onChange={(e) => setDisablePass(e.target.value)} autoComplete="current-password" maxLength={200} />
        </Space>
      </Modal>
    </Space>
  );
}
