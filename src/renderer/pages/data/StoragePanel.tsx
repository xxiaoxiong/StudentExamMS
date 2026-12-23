import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Col, Input, Row, Space, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { friendlyError } from '../../utils/format';
import { MetricCard } from '../../components/common';
import { formatBytes } from './import-shared';

export function StoragePanel() {
  const [info, setInfo] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [cleanPreview, setCleanPreview] = useState<any>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [cleanReason, setCleanReason] = useState('');
  const [cleanExecuting, setCleanExecuting] = useState(false);
  const [cleanResult, setCleanResult] = useState<any>(null);

  const loadInfo = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.system.getStorageInfo({}));
      setInfo(res);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void loadInfo(); }, [loadInfo]);

  const counts = info?.summary?.counts || info?.counts || {};

  const handlePreviewCleanup = async () => {
    setPreviewLoading(true);
    setCleanResult(null);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.cleanupStorage({
        previewOnly: true, olderThanHours: 24, confirm: false, guard: await newWriteGuard()
      }));
      setCleanPreview(res);
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleExecuteCleanup = async () => {
    if (cleanReason.trim().length < 2) { message.warning('请输入至少2个字的清理原因'); return; }
    setCleanExecuting(true);
    try {
      const res = await callApi<any>(async () => window.studyAPI.system.cleanupStorage({
        previewOnly: false, olderThanHours: 24, confirm: true,
        guard: await newWriteGuard('确认清理未引用孤儿文件')
      }));
      setCleanResult(res);
      setCleanPreview(null);
      setCleanReason('');
      message.success('安全清理已完成（仅删除未被引用的孤儿对象与超龄已结束暂存目录）');
      void loadInfo();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setCleanExecuting(false);
    }
  };

  return (
    <div data-testid="storage-panel">
      <Card
        size="small" title="数据目录与磁盘状态"
        extra={<Button size="small" loading={loading} onClick={() => void loadInfo()}>刷新</Button>}
        style={{ marginBottom: 12 }}
      >
        {error ? <Alert type="error" message="读取存储信息失败" description={error} showIcon /> : null}
        <Row gutter={16} style={{ marginBottom: 12 }}>
          <Col flex="1 1 220px"><MetricCard title="数据库大小 dbSizeBytes" value={formatBytes(info?.dbSizeBytes)} /></Col>
          <Col flex="1 1 220px"><MetricCard title="磁盘可用空间 diskFreeBytes" value={info?.diskFreeBytes !== null && info?.diskFreeBytes !== undefined ? `${(Number(info.diskFreeBytes) / (1024 ** 3)).toFixed(2)} GB` : '—'} /></Col>
          <Col flex="1 1 220px"><MetricCard title="数据版本" value={`R${info?.summary?.dataRevision ?? '—'}`} hint={info?.workspaceId ? `工作区 ${info.workspaceId}` : undefined} /></Col>
        </Row>
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 12, color: '#64748b', marginBottom: 4 }}>本地工作区数据存放路径 workspaceDir（仅本地教师可见，可点击复制）：</div>
          <Typography.Text copyable={info?.workspaceDir ? { text: info.workspaceDir } : false} code style={{ fontSize: 12 }}>
            {info?.workspaceDir || '—'}
          </Typography.Text>
        </div>
        <Row gutter={12}>
          <Col flex="1 1 140px"><MetricCard title="学生数 student" value={counts.student ?? 0} /></Col>
          <Col flex="1 1 140px"><MetricCard title="考试数 exam" value={counts.exam ?? 0} /></Col>
          <Col flex="1 1 140px"><MetricCard title="成绩数 score_fact" value={counts.score_fact ?? 0} hint="含历史 active=0 审计事实" /></Col>
          <Col flex="1 1 140px"><MetricCard title="逐题分 question_score" value={counts.question_score ?? 0} /></Col>
          <Col flex="1 1 140px"><MetricCard title="跟进数 followup" value={counts.followup ?? 0} /></Col>
        </Row>
      </Card>

      <Card size="small" title="孤儿对象与暂存清理（存储治理）">
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Alert
            type="info" showIcon
            message="安全清理边界：只清理无数据库引用的哈希对象（orphan objects）以及已结束超过 24 小时的暂存目录。"
            description="被 import_file 等引用的原件、有效成绩、来源审计记录、学生档案与进行中的导入任务永远不会被清理或删除。"
          />
          <div>
            <Button type="primary" loading={previewLoading} onClick={() => void handlePreviewCleanup()}>预览可清理项</Button>
          </div>

          {cleanPreview ? (
            <Card size="small" type="inner" title="清理预览结果（尚未执行任何删除）">
              <Space wrap size={16} style={{ marginBottom: 10 }}>
                <Tag color="orange">孤儿对象数 orphanObjectCount：{cleanPreview.orphanObjectCount ?? 0}</Tag>
                <Tag color="orange">孤儿对象字节数：{formatBytes(cleanPreview.orphanObjectBytes)}</Tag>
                <Tag color="blue">旧暂存目录数 oldStagingJobCount：{cleanPreview.oldStagingJobCount ?? 0}</Tag>
                <Tag>暂存占用字节：{formatBytes(cleanPreview.stagingBytes)}</Tag>
              </Space>
              {cleanPreview.impact ? <div style={{ fontSize: 12, color: '#64748b', marginBottom: 10 }}>{cleanPreview.impact}</div> : null}
              <Space direction="vertical" style={{ width: '100%' }} size={8}>
                <Input
                  aria-label="清理原因" placeholder="请输入清理原因（至少2字），确认执行安全清理前必填"
                  value={cleanReason} onChange={(e) => setCleanReason(e.target.value)}
                />
                <div>
                  <Button
                    type="primary" danger loading={cleanExecuting}
                    disabled={cleanReason.trim().length < 2}
                    data-testid="storage-cleanup-execute-btn"
                    onClick={() => void handleExecuteCleanup()}
                  >
                    确认执行安全清理
                  </Button>
                </div>
              </Space>
            </Card>
          ) : null}

          {cleanResult ? (
            <Alert
              type="success" showIcon message="安全清理已执行完成"
              description={
                <div>
                  <div>已清理孤儿对象：{cleanResult.removedObjectCount ?? 0} 个（约 {formatBytes(cleanResult.removedObjectBytes)}）；已清理旧暂存目录：{cleanResult.removedStagingCount ?? 0} 个。</div>
                  <div>被引用原件与有效成绩永不删除，历史审计记录完整保留。</div>
                </div>
              }
            />
          ) : null}
        </Space>
      </Card>
    </div>
  );
}
