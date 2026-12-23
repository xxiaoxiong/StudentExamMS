import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Checkbox, Descriptions, Input, InputNumber, Modal, Popconfirm, Radio, Space, Switch, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { friendlyError, formatDateTime } from '../../utils/format';
import { formatBytes } from '../data/import-shared';

function formatEpoch(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  return formatDateTime(new Date(ms).toISOString());
}

function localStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

export function BackupSettingsPanel() {
  const [includeConversations, setIncludeConversations] = useState(false);
  const [includeReports, setIncludeReports] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [confirmPass, setConfirmPass] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [backupPreview, setBackupPreview] = useState<any>(null);
  const [unencryptedOk, setUnencryptedOk] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [liveEvent, setLiveEvent] = useState<{ type: 'info' | 'success' | 'error'; text: string } | null>(null);

  const [sbEnabled, setSbEnabled] = useState(false);
  const [sbInterval, setSbInterval] = useState<number>(24);
  const [sbRetention, setSbRetention] = useState<number>(7);
  const [sbLoading, setSbLoading] = useState(false);
  const [sbSaving, setSbSaving] = useState(false);
  const [sbError, setSbError] = useState<string | null>(null);
  const [runNowBusy, setRunNowBusy] = useState(false);

  const [backups, setBackups] = useState<any[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [scheduleStatus, setScheduleStatus] = useState<any>(null);

  const [restorePass, setRestorePass] = useState('');
  const [restoreFile, setRestoreFile] = useState<{ fileToken: string; displayName: string } | null>(null);
  const [restorePreview, setRestorePreview] = useState<any>(null);
  const [restorePreviewBusy, setRestorePreviewBusy] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreMode, setRestoreMode] = useState<'NEW_WORKSPACE' | 'OVERWRITE_CURRENT'>('NEW_WORKSPACE');
  const [restoreConfirmText, setRestoreConfirmText] = useState('');
  const [restoreExecBusy, setRestoreExecBusy] = useState(false);

  const refreshBackups = useCallback(async () => {
    setBackupsLoading(true);
    try {
      const res = await callApi<any>(() => window.studyAPI.system.listBackups({}));
      setBackups(Array.isArray(res?.items) ? res.items : []);
      setScheduleStatus(res?.schedule || null);
    } catch (err) {
      message.error(`读取备份清单失败：${friendlyError(err)}`);
    } finally {
      setBackupsLoading(false);
    }
  }, []);

  const loadScheduledSettings = useCallback(async () => {
    setSbLoading(true);
    setSbError(null);
    try {
      const s = await callApi<any>(() => window.studyAPI.system.getSettings({}));
      const sb = s?.scheduledBackup || {};
      setSbEnabled(Boolean(sb.enabled));
      setSbInterval(typeof sb.intervalHours === 'number' && sb.intervalHours > 0 ? sb.intervalHours : 24);
      setSbRetention(typeof sb.retentionCount === 'number' && sb.retentionCount > 0 ? sb.retentionCount : 7);
    } catch (err) {
      setSbError(friendlyError(err));
    } finally {
      setSbLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadScheduledSettings();
    void refreshBackups();
  }, [loadScheduledSettings, refreshBackups]);

  useEffect(() => {
    const unsub = window.studyAPI?.events?.onBackupJob?.((payload: Record<string, unknown>) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.kind === 'SCHEDULE') {
        setScheduleStatus(payload);
        if (payload.lastStatus === 'FAILED' && payload.lastError) {
          setLiveEvent({ type: 'error', text: `定期备份失败：${String(payload.lastError)}` });
        }
        void refreshBackups();
        return;
      }
      if (typeof payload.stage === 'string') {
        const ok = payload.ok !== false;
        const terminal = Boolean(payload.terminal);
        setLiveEvent({
          type: payload.stage === 'FAILED' || !ok ? 'error' : terminal ? 'success' : 'info',
          text: `${String(payload.message || payload.stage)}${payload.displayName ? `（${String(payload.displayName)}）` : ''}`
        });
        if (terminal) void refreshBackups();
      }
    });
    return () => { if (typeof unsub === 'function') unsub(); };
  }, [refreshBackups]);

  const handleOpenBackupPreview = async () => {
    if (passphrase) {
      if (passphrase.length < 8) { message.warning('备份口令至少 8 个字符'); return; }
      if (passphrase !== confirmPass) { message.warning('两次输入的备份口令不一致'); return; }
    }
    setPreviewLoading(true);
    setPreviewError(null);
    setUnencryptedOk(false);
    try {
      const res = await callApi<any>(() => window.studyAPI.system.backupPreview({
        options: {
          includeConversations,
          includeReports,
          encrypted: Boolean(passphrase),
          hasPassphrase: Boolean(passphrase)
        }
      }));
      setBackupPreview(res);
    } catch (err) {
      setPreviewError(friendlyError(err));
      message.error(`备份预览失败：${friendlyError(err)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleCreateBackup = async () => {
    if (!passphrase && !unencryptedOk) { message.warning('请先勾选确认创建未加密备份'); return; }
    setCreateBusy(true);
    setPreviewError(null);
    try {
      const sp = await callApi<any>(() => window.studyAPI.system.selectSavePath({
        kind: 'BACKUP', suggestedName: `studytrack-backup-${localStamp()}.studybackup`
      }));
      if (sp?.canceled || !sp?.saveToken) {
        message.info('已取消保存位置选择，未生成备份');
        return;
      }
      const res = await callApi<any>(async () => window.studyAPI.system.backupCreate({
        saveToken: sp.saveToken,
        options: {
          includeConversations,
          includeReports,
          ...(passphrase ? { passphrase } : {})
        },
        confirmUnencrypted: !passphrase,
        guard: await newWriteGuard('创建手动一致性备份')
      }));
      setBackupPreview(null);
      setPassphrase('');
      setConfirmPass('');
      message.success(`备份已创建并通过完整性校验：${res?.displayName || 'studybackup 文件'}（${formatBytes(res?.sizeBytes)}）`);
      await refreshBackups();
    } catch (err) {
      setPreviewError(friendlyError(err));
      message.error(`创建备份未完成：${friendlyError(err)}`);
    } finally {
      setCreateBusy(false);
    }
  };

  const handleSaveScheduled = async () => {
    if (!Number.isInteger(sbInterval) || sbInterval < 1 || sbInterval > 720) { message.warning('备份间隔须为 1～720 的整数小时'); return; }
    if (!Number.isInteger(sbRetention) || sbRetention < 1 || sbRetention > 50) { message.warning('保留份数须为 1～50 的整数'); return; }
    setSbSaving(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.updateSettings({
        settings: { scheduledBackup: { enabled: sbEnabled, intervalHours: sbInterval, retentionCount: sbRetention } },
        guard: await newWriteGuard('更新定期备份策略'),
        reason: '设置页更新定期备份策略'
      }));
      const sb = res?.settings?.scheduledBackup || {};
      setSbEnabled(Boolean(sb.enabled));
      setSbInterval(Number(sb.intervalHours) || sbInterval);
      setSbRetention(Number(sb.retentionCount) || sbRetention);
      message.success(`定期备份策略已保存（${sb.enabled ? '已启用' : '未启用'}，每 ${sb.intervalHours} 小时检查一次，保留最近 ${sb.retentionCount} 份自动备份）`);
      await refreshBackups();
    } catch (err) {
      message.error(`保存定期备份设置失败：${friendlyError(err)}`);
    } finally {
      setSbSaving(false);
    }
  };

  const handleRunScheduledNow = async () => {
    setRunNowBusy(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.runScheduledBackupNow({
        guard: await newWriteGuard('立即执行定期备份策略')
      }));
      message.success(`定期备份策略已立即执行并通过完整性校验（${formatBytes(res?.sizeBytes)}），已按保留份数清理旧自动备份`);
      await refreshBackups();
    } catch (err) {
      message.error(`执行未完成：${friendlyError(err)}`);
      await refreshBackups();
    } finally {
      setRunNowBusy(false);
    }
  };

  const runRestorePreview = async (fileToken: string) => {
    setRestorePreviewBusy(true);
    setRestoreError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.system.restorePreview({
        fileToken,
        ...(restorePass ? { passphrase: restorePass } : {})
      }));
      setRestorePreview(res);
      setRestoreConfirmText('');
      setRestoreMode('NEW_WORKSPACE');
    } catch (err) {
      setRestorePreview(null);
      setRestoreError(friendlyError(err));
    } finally {
      setRestorePreviewBusy(false);
    }
  };

  const handleSelectBackupAndPreview = async () => {
    setRestoreError(null);
    try {
      const sel = await callApi<any>(() => window.studyAPI.system.selectBackupFile({}));
      if (sel?.canceled || !sel?.fileToken) {
        message.info('已取消选择备份文件');
        return;
      }
      setRestoreFile({ fileToken: String(sel.fileToken), displayName: String(sel.displayName || '所选备份') });
      await runRestorePreview(String(sel.fileToken));
    } catch (err) {
      setRestoreError(friendlyError(err));
    }
  };

  const requiredConfirm = restoreMode === 'NEW_WORKSPACE' ? '确认恢复' : '确认覆盖当前工作区';
  const restoreExpired = restorePreview?.expiresAt ? Date.now() > new Date(restorePreview.expiresAt).getTime() : false;

  const handleExecuteRestore = async () => {
    if (!restorePreview?.previewToken) return;
    if (restoreConfirmText !== requiredConfirm) { message.warning(`请输入准确确认文字：${requiredConfirm}`); return; }
    setRestoreExecBusy(true);
    setRestoreError(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.restore({
        previewToken: String(restorePreview.previewToken),
        mode: restoreMode,
        confirmText: restoreConfirmText,
        guard: await newWriteGuard(restoreMode === 'OVERWRITE_CURRENT' ? '覆盖当前工作区恢复备份' : '恢复备份到独立新工作区')
      }));
      setRestorePreview(null);
      setRestoreFile(null);
      setRestoreConfirmText('');
      Modal.success({
        title: '备份恢复已完成',
        content: (
          <div>
            <p>{res?.note || '备份已恢复并通过完整性核验。'}</p>
            <p style={{ fontSize: 12, color: '#64748b' }}>点击「确定」将重新加载界面，以加载恢复后的工作区与数据版本；AI 模型密钥未随备份导出，如需外部模型请到 AI 设置重新配置。</p>
          </div>
        ),
        okText: '确定并重新加载界面',
        onOk: () => { window.location.reload(); }
      });
    } catch (err) {
      setRestoreError(friendlyError(err));
    } finally {
      setRestoreExecBusy(false);
    }
  };

  const manifest = restorePreview?.manifest;
  const counts = backupPreview?.counts || {};

  const backupColumns: any[] = [
    { title: '备份文件名', dataIndex: 'name', render: (v: string) => <code style={{ fontSize: 12 }}>{v}</code> },
    { title: '大小', dataIndex: 'sizeBytes', width: 120, render: (v: number) => formatBytes(v) },
    { title: '修改时间', dataIndex: 'mtime', width: 170, render: (v: number) => formatEpoch(v) }
  ];

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }}>
      {liveEvent ? <Alert type={liveEvent.type} showIcon message={liveEvent.text} closable onClose={() => setLiveEvent(null)} /> : null}

      <Card size="small" title="手动创建一致性备份（.studybackup）">
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert
            type="info" showIcon
            message="采用 SQLite 在线一致性快照生成容器，包含 manifest、SHA-256 哈希、业务原件与规则/跟进数据，完成后自动执行完整性校验。"
            description="API 密钥与凭据永不写入备份。默认不包含 AI 会话与导出的报告副本，可按需勾选；敏感场景建议设置备份口令加密。"
          />
          <Space wrap size={18}>
            <Checkbox checked={includeConversations} onChange={(e) => setIncludeConversations(e.target.checked)}>包含本地 AI 会话历史（不含密钥）</Checkbox>
            <Checkbox checked={includeReports} onChange={(e) => setIncludeReports(e.target.checked)}>包含已生成报告副本</Checkbox>
          </Space>
          <Space wrap size={12}>
            <Input.Password
              style={{ width: 300 }} placeholder="备份口令（留空则不加密；加密至少8字符）" aria-label="备份口令"
              value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="new-password" maxLength={200}
            />
            <Input.Password
              style={{ width: 240 }} placeholder="再次输入备份口令确认" aria-label="确认备份口令"
              value={confirmPass} onChange={(e) => setConfirmPass(e.target.value)} autoComplete="new-password" maxLength={200}
            />
            <Button type="primary" loading={previewLoading} onClick={() => void handleOpenBackupPreview()} data-testid="backup-preview-btn">预览备份范围与风险</Button>
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            加密采用 AES-256-GCM（scrypt 派生密钥）。口令只用于本次加密，遗忘口令将无法恢复该备份。
          </Typography.Text>
        </Space>
      </Card>

      <Card size="small" title="定期自动备份与保留份数（T11-05）">
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {sbError ? <Alert type="error" showIcon message="读取定期备份设置失败" description={sbError} /> : null}
          <Space wrap size={18} align="center">
            <span>启用定期备份 <Switch checked={sbEnabled} onChange={setSbEnabled} aria-label="启用定期备份" /></span>
            <span>检查间隔（小时） <InputNumber min={1} max={720} precision={0} value={sbInterval} onChange={(v) => setSbInterval(Number(v ?? 24))} aria-label="备份间隔小时" /></span>
            <span>保留最近份数 <InputNumber min={1} max={50} precision={0} value={sbRetention} onChange={(v) => setSbRetention(Number(v ?? 7))} aria-label="自动备份保留份数" /></span>
            <Button type="primary" loading={sbSaving} onClick={() => void handleSaveScheduled()}>保存定期备份设置</Button>
            <Popconfirm title="立即执行一次定期备份策略？" description="将立即在工作区 backups 目录生成并校验一份自动备份（不受间隔限制），随后按保留份数清理旧自动备份。" onConfirm={() => void handleRunScheduledNow()}>
              <Button loading={runNowBusy || Boolean(scheduleStatus?.running)}>立即执行一次定期备份</Button>
            </Popconfirm>
          </Space>
          <div style={{ fontSize: 12, color: '#52657a' }}>
            <div>当前运行状态：
              <Tag color={scheduleStatus?.enabled ? 'green' : 'default'} style={{ marginLeft: 4 }}>{scheduleStatus?.enabled ? '已启用' : '未启用'}</Tag>
              {scheduleStatus?.running ? <Tag color="processing">正在备份中</Tag> : null}
              最近状态：<Tag color={scheduleStatus?.lastStatus === 'OK' ? 'green' : scheduleStatus?.lastStatus === 'FAILED' ? 'red' : 'default'}>{scheduleStatus?.lastStatus || 'IDLE'}</Tag>
              最近成功：{formatEpoch(scheduleStatus?.lastSuccessAt)}
            </div>
            {scheduleStatus?.lastError ? <div style={{ color: '#cf1322', marginTop: 4 }}>最近失败原因：{scheduleStatus.lastError}</div> : null}
          </div>
          <Alert
            type="info" showIcon
            message="保留边界：只有新备份生成并通过校验后，才按 retentionCount 清理最旧的自动备份（auto-backup-*.studybackup）；备份失败不会删除任何已有备份。"
            description="定期备份固定存放在当前工作区 backups 目录，并默认不含 AI 会话与报告副本（最安全离线策略）。调度器每分钟检查一次是否到达设定间隔。"
          />
        </Space>

        <div style={{ marginTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
            <Typography.Text strong>自动备份目录清单（{backups.length} 份）</Typography.Text>
            <Button size="small" loading={backupsLoading || sbLoading} onClick={() => { void refreshBackups(); void loadScheduledSettings(); }}>刷新清单与状态</Button>
          </div>
          <Table size="small" rowKey="name" columns={backupColumns} dataSource={backups} loading={backupsLoading} pagination={{ pageSize: 10, hideOnSinglePage: true }} locale={{ emptyText: '工作区 backups 目录中暂无 .studybackup 备份' }} />
        </div>
      </Card>

      <Card size="small" title="恢复备份与换机迁移（预检通过后执行）">
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          <Alert
            type="warning" showIcon
            message="恢复前会进行隔离区解包、Zip Slip 防护、SHA-256 哈希、数据库 integrity/FK 与关联对象校验。"
            description="默认推荐恢复到独立新工作区（原工作区目录完整保留在磁盘上）。覆盖当前工作区前，系统会自动先备份当前数据并写入恢复日志，异常时回滚。"
          />
          <Space wrap size={12}>
            <Input.Password
              style={{ width: 280 }} placeholder="备份口令（仅加密备份需要）" aria-label="恢复备份口令"
              value={restorePass} onChange={(e) => setRestorePass(e.target.value)} autoComplete="off" maxLength={200}
            />
            <Button type="primary" loading={restorePreviewBusy} onClick={() => void handleSelectBackupAndPreview()} data-testid="restore-select-btn">选择 .studybackup 文件并预检</Button>
            {restoreFile ? <Button loading={restorePreviewBusy} onClick={() => void runRestorePreview(restoreFile.fileToken)}>用当前口令重新预检此文件</Button> : null}
          </Space>
          {restoreFile ? <div style={{ fontSize: 12, color: '#64748b' }}>已选文件：{restoreFile.displayName}（预检有效期至 {formatDateTime(restorePreview?.expiresAt)}）</div> : null}

          {restoreError ? <Alert type="error" showIcon message="恢复预检或执行未完成" description={restoreError} /> : null}

          {restorePreview && manifest ? (
            <Card size="small" type="inner" title="备份预检结果（已通过哈希、结构与数据库校验）">
              <Descriptions size="small" column={2} bordered style={{ marginBottom: 10 }}>
                <Descriptions.Item label="应用版本">{manifest.app_version || '—'}</Descriptions.Item>
                <Descriptions.Item label="Schema 版本">{manifest.schema_version ?? '—'}</Descriptions.Item>
                <Descriptions.Item label="备份创建时间">{formatDateTime(manifest.createdAt)}</Descriptions.Item>
                <Descriptions.Item label="数据版本">R{manifest.dataRevision ?? '—'}（快照 R{manifest.snapshotRevision ?? '—'}）</Descriptions.Item>
                <Descriptions.Item label="是否加密">{manifest.encrypted ? <Tag color="green">已加密</Tag> : <Tag color="orange">未加密</Tag>}</Descriptions.Item>
                <Descriptions.Item label="包含范围">
                  AI会话：{manifest.includesAiConversations ? '是' : '否'}；报告副本：{manifest.includesReports ? '是' : '否'}
                </Descriptions.Item>
              </Descriptions>

              <div style={{ marginBottom: 8 }}>
                <Typography.Text strong>隔离区实测记录数（恢复后以此核对）：</Typography.Text>
                <div style={{ marginTop: 6 }}>
                  <Space size={6} wrap>
                    {Object.entries(restorePreview.actualCounts || {}).map(([k, v]) => <Tag key={k} color="blue">{k}：{String(v)}</Tag>)}
                  </Space>
                </div>
              </div>

              {Array.isArray(restorePreview.warnings) && restorePreview.warnings.length ? (
                <Alert type="warning" showIcon message="预检提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{restorePreview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} style={{ marginBottom: 10 }} />
              ) : null}

              <Space direction="vertical" size={10} style={{ width: '100%' }}>
                <Radio.Group value={restoreMode} onChange={(e) => { setRestoreMode(e.target.value); setRestoreConfirmText(''); }} aria-label="恢复模式">
                  <Space direction="vertical">
                    <Radio value="NEW_WORKSPACE">恢复到独立新工作区并切换（推荐；原工作区目录保留不覆盖）</Radio>
                    <Radio value="OVERWRITE_CURRENT">覆盖当前工作区（高风险；自动先备份当前数据，失败可回滚）</Radio>
                  </Space>
                </Radio.Group>
                <div>
                  <div style={{ marginBottom: 4 }}>请输入确认文字「{requiredConfirm}」：</div>
                  <Input
                    style={{ maxWidth: 360 }} value={restoreConfirmText} onChange={(e) => setRestoreConfirmText(e.target.value)}
                    placeholder={requiredConfirm} aria-label="恢复确认文字"
                  />
                </div>
                {restoreExpired ? <Alert type="warning" showIcon message="预检已过期，请重新点击「选择 .studybackup 文件并预检」生成新的 previewToken。" /> : null}
                <div>
                  <Button
                    type="primary" danger={restoreMode === 'OVERWRITE_CURRENT'}
                    loading={restoreExecBusy}
                    disabled={restoreConfirmText !== requiredConfirm || restoreExpired}
                    onClick={() => void handleExecuteRestore()}
                    data-testid="restore-execute-btn"
                  >
                    确认执行恢复
                  </Button>
                </div>
              </Space>
            </Card>
          ) : null}
        </Space>
      </Card>

      <Modal
        title="确认备份范围与风险" open={Boolean(backupPreview)} width={640}
        onCancel={() => { if (!createBusy) setBackupPreview(null); }}
        onOk={() => void handleCreateBackup()} confirmLoading={createBusy}
        okText="选择保存位置并创建备份"
        okButtonProps={{ disabled: !passphrase && !unencryptedOk }}
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {previewError ? <Alert type="error" showIcon message="上次备份未完成" description={previewError} /> : null}
          <Descriptions size="small" column={2} bordered>
            <Descriptions.Item label="加密保护">{passphrase ? <Tag color="green">AES-256-GCM 口令加密</Tag> : <Tag color="orange">不加密</Tag>}</Descriptions.Item>
            <Descriptions.Item label="AI 会话">{includeConversations ? '包含（不含密钥）' : '不包含'}</Descriptions.Item>
            <Descriptions.Item label="报告副本">{includeReports ? '包含' : '不包含'}</Descriptions.Item>
            <Descriptions.Item label="API 凭据">永不包含</Descriptions.Item>
          </Descriptions>
          <div>
            <Typography.Text strong>当前业务库记录规模：</Typography.Text>
            <Space size={6} wrap style={{ marginTop: 6 }}>
              <Tag>学生 {counts.student ?? '—'}</Tag>
              <Tag>考试 {counts.exam ?? '—'}</Tag>
              <Tag>成绩事实 {counts.score_fact ?? '—'}</Tag>
              <Tag>逐题得分 {counts.question_score ?? '—'}</Tag>
              <Tag>跟进记录 {counts.followup ?? '—'}</Tag>
            </Space>
          </div>
          {Array.isArray(backupPreview?.warnings) ? (
            <Alert type={passphrase ? 'info' : 'warning'} showIcon message="系统风险提示" description={<ul style={{ margin: 0, paddingLeft: 18 }}>{backupPreview.warnings.map((w: string, i: number) => <li key={i}>{w}</li>)}</ul>} />
          ) : null}
          {!passphrase ? (
            <Checkbox checked={unencryptedOk} onChange={(e) => setUnencryptedOk(e.target.checked)} aria-label="确认未加密备份">
              我已知晓：未加密备份包含明文业务数据，任何获得该文件的人都可直接读取内容，我会妥善保管或存放于受控介质。
            </Checkbox>
          ) : null}
        </Space>
      </Modal>
    </Space>
  );
}
