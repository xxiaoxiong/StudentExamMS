import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Card, Modal, Popconfirm, Space, Table, Tag, Typography, message } from 'antd';
import { callApi, newWriteGuard } from '../../api';
import { friendlyError, formatDateTime } from '../../utils/format';
import { ADAPTER_LABELS, extractRuleMapping, normItems } from './import-shared';

export function RulesPanel() {
  const [data, setData] = useState<any>(null);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [detailRule, setDetailRule] = useState<any>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadRules = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callApi<any>(() => window.studyAPI.imports.listRules({ page, pageSize: 20 }));
      setData(res);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [page]);

  useEffect(() => { void loadRules(); }, [loadRules]);

  const handleArchive = async (ruleId: string) => {
    setBusyId(ruleId);
    try {
      await callApi(async () => window.studyAPI.imports.archiveRule({ ruleId, guard: await newWriteGuard('停用映射规则') }));
      message.success('规则已停用；历史批次仍保留原版本规则记录，不受影响');
      void loadRules();
    } catch (err) {
      message.error(friendlyError(err));
    } finally {
      setBusyId(null);
    }
  };

  const cols: any[] = [
    { title: '名称', key: 'name', render: (_: any, r: any) => r.name || r.ruleName || r.ruleJson?.ruleName || r.rule_name || '—' },
    { title: '版本号', key: 'ver', width: 80, render: (_: any, r: any) => r.version ?? r.rule_version ?? '—' },
    {
      title: '适配器', key: 'adapter', width: 210,
      render: (_: any, r: any) => {
        const mapping = extractRuleMapping(r);
        const ad = r.adapterId || r.adapter_id || mapping?.adapterId || '—';
        return <span>{ADAPTER_LABELS[ad] || ad}</span>;
      }
    },
    {
      title: '指纹前16位', key: 'fp', width: 150,
      render: (_: any, r: any) => <code>{String(r.fingerprint || r.format_fingerprint || r.fingerprint_hash || '').slice(0, 16) || '—'}</code>
    },
    {
      title: '状态', key: 'st', width: 100,
      render: (_: any, r: any) => {
        const st = r.status || (r.active === false || r.active === 0 ? 'ARCHIVED' : 'ACTIVE');
        return st === 'ARCHIVED' || st === 'INACTIVE' ? <Tag>已停用</Tag> : <Tag color="green">启用中</Tag>;
      }
    },
    { title: '创建时间', key: 'ct', width: 160, render: (_: any, r: any) => formatDateTime(r.createdAt || r.created_at) },
    {
      title: '操作', key: 'op', width: 150,
      render: (_: any, r: any) => {
        const st = r.status || (r.active === false || r.active === 0 ? 'ARCHIVED' : 'ACTIVE');
        const isArchived = st === 'ARCHIVED' || st === 'INACTIVE';
        const id = r.id || r.ruleId;
        return (
          <Space size={4}>
            <Button size="small" type="link" onClick={() => setDetailRule(r)}>详情</Button>
            {!isArchived ? (
              <Popconfirm title="确认停用该规则？" description="历史批次仍保留原版本规则记录。" onConfirm={() => void handleArchive(id)}>
                <Button size="small" danger type="link" loading={busyId === id}>停用</Button>
              </Popconfirm>
            ) : null}
          </Space>
        );
      }
    }
  ];

  const detailMapping = detailRule ? (extractRuleMapping(detailRule) || detailRule) : null;

  return (
    <div data-testid="rules-panel">
      <Card size="small" title="支持格式说明" style={{ marginBottom: 12 }}>
        <Space wrap size={8}>
          <Tag color="blue">roster.v1：花名册</Tag>
          <Tag color="blue">exam.summary.v1：24列总成绩</Tag>
          <Tag color="blue">exam.ranked-summary.v1：含排名多级表头</Tag>
          <Tag color="blue">exam.history-analysis.v1：历史学科分析</Tag>
          <Tag color="purple">mapped.generic.v1：通用映射（可保存规则版本复用）</Tag>
          <Tag color="cyan">批量粘贴：CSV / TSV 文本统一预览导入</Tag>
        </Space>
        <div style={{ fontSize: 12, color: '#64748b', marginTop: 8 }}>
          说明：规则采用版本化保存（修改映射保存会生成新版本），旧版本记录不会被覆盖，确保历史批次可追溯。指纹用于提示源文件格式是否变化，防止静默错配。
        </div>
      </Card>

      {error ? <Alert type="error" showIcon message="读取规则失败" description={friendlyError(error)} action={<Button size="small" onClick={() => void loadRules()}>重试</Button>} style={{ marginBottom: 12 }} /> : null}

      <Table
        size="small" rowKey={(r: any) => r.id || r.ruleId} columns={cols} dataSource={normItems(data)} loading={loading}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: '暂无已保存的映射规则。可在导入向导第2步「保存当前映射为规则」创建。' }}
        pagination={{ current: page, pageSize: 20, total: Number(data?.total || 0), onChange: (p) => setPage(p), showTotal: (t) => `共 ${t} 条规则` }}
      />

      <Modal
        title="规则详情（ConfirmedMapping JSON）" open={Boolean(detailRule)} onCancel={() => setDetailRule(null)} footer={null} width={760}
      >
        {detailRule ? (
          <div>
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
              记录字段：{Object.keys(detailRule).join('、')}
            </Typography.Paragraph>
            <pre style={{ background: '#0f172a', color: '#e2e8f0', padding: 12, borderRadius: 6, fontSize: 11, maxHeight: 460, overflow: 'auto' }}>
              {JSON.stringify(detailMapping, null, 2)}
            </pre>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
