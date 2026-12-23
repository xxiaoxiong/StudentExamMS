import React from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, Card, Space, Table, Tag, Typography } from 'antd';

interface FormatRow {
  key: string;
  category: string;
  format: string;
  adapter: string;
  status: 'VERIFIED_FIXTURE' | 'GENERIC_VERIFIED' | 'SUPPORTED' | 'BLOCKED_DATA';
  statusText: string;
  note: string;
}

const FORMAT_ROWS: FormatRow[] = [
  {
    key: 'summary24',
    category: '① 已验证去标识结构格式',
    format: '普通 24 列总成绩表（顶部标题、单行表头、「说明」尾注、5种总分+10科、缺考/空值）',
    adapter: 'exam.summary.v1',
    status: 'VERIFIED_FIXTURE',
    statusText: '已验证（去标识结构等价夹具）',
    note: '样本事实 38人/24列/部分单科缺考核对一致；真 0、缺考 ABSENT、缺失分别处理。'
  },
  {
    key: 'ranked99',
    category: '① 已验证去标识结构格式',
    format: '99 列含排名总成绩表（多级合并表头，9身份+15指标×6子列，省/市/区/校/班排名）',
    adapter: 'exam.ranked-summary.v1',
    status: 'VERIFIED_FIXTURE',
    statusText: '已验证（去标识结构等价夹具）',
    note: '原标签与 * 原样保留；名次最大值不等于参考人数 N，无人数 N 不反推百分位。'
  },
  {
    key: 'roster',
    category: '① 已验证去标识结构格式',
    format: '班级花名册（序号 / 姓名 / 性别）',
    adapter: 'roster.v1',
    status: 'VERIFIED_FIXTURE',
    statusText: '已验证（去标识夹具）',
    note: '按 42 人去标识结构夹具验证；序号仅作班内顺序号，绝不当作学号。'
  },
  {
    key: 'history',
    category: '① 已验证去标识结构格式',
    format: '历史学科分析（上下两区无空行分隔，16选择48分+8主观52分=100，答错名单，校区109人无名单）',
    adapter: 'exam.history-analysis.v1',
    status: 'VERIFIED_FIXTURE',
    statusText: '已验证（去标识夹具 + 独立 golden）',
    note: '24 个计分叶题；样本 S=36 时 36×24=864 且 36/36 对账一致。学校统计区只入群体统计，不产生个人题分。'
  },
  {
    key: 'generic',
    category: '② 通用映射与标准容器（已测）',
    format: '其他列序 / 表头别名成绩表、未知版式',
    adapter: 'mapped.generic.v1（通用映射）',
    status: 'GENERIC_VERIFIED',
    statusText: '通用映射（合成夹具验证）',
    note: '支持规则预览、保存与版本化复用；需教师在导入向导确认列映射、口径与状态字典，不声称万能解析。'
  },
  {
    key: 'paste',
    category: '② 通用映射与标准容器（已测）',
    format: '批量粘贴 TSV / CSV 矩阵文本',
    adapter: '统一导入候选与审计流水线（imports.paste）',
    status: 'SUPPORTED',
    statusText: '已实现并测试',
    note: '保留前导 0，区分真 0 与缺考，来源标 MANUAL；与文件导入共用候选预览、身份确认与原子提交。'
  },
  {
    key: 'container',
    category: '② 通用映射与标准容器（已测）',
    format: '.xlsx、.xls、.csv 表格文件容器',
    adapter: 'SheetJS CE 0.20.3 只读解析（隔离 parser-worker）',
    status: 'SUPPORTED',
    statusText: '已实现并测试',
    note: '宏、外链、脚本一律不执行；公式无缓存不猜 0；目录扫描自动跳过 ~$ 临时文件、隐藏文件与符号链接。'
  },
  {
    key: 'attachment',
    category: '② 通用映射与标准容器（已测）',
    format: '试卷 / 标准答案附件 .pdf、.docx、.txt、.md',
    adapter: '本地受限文本提取 + 手工题干录入',
    status: 'SUPPORTED',
    statusText: '已实现（考试附件功能）',
    note: '扫描件 PDF 无文本层时明确提示手工录入，默认不做 OCR；不执行脚本或远程链接。'
  },
  {
    key: 'other-subjects',
    category: '③ 尚未取得真实原件（未支持专用格式）',
    format: '语、数、英、政、物、化、生等非历史学科的真实专用逐题 / 小题得分表',
    adapter: '暂无专用适配器（可先用 mapped.generic.v1 尝试映射）',
    status: 'BLOCKED_DATA',
    statusText: 'BLOCKED_DATA（未验证）',
    note: 'T09-01 本机盘点 hasOtherFiveSubjectRealQuestionFiles = false。需要学校提供脱敏真实原件后补充专用 adapter 与 golden 对账测试。'
  },
  {
    key: 'midterm',
    category: '③ 尚未取得真实原件（未支持专用格式）',
    format: '校内期中考试真实阅卷导出表（非当前期末 24 / 99 列版式）',
    adapter: '暂无专用适配器（可先用通用映射）',
    status: 'BLOCKED_DATA',
    statusText: 'BLOCKED_DATA（未验证）',
    note: '尚未取得真实期中阅卷原件；通用映射导入不等于通过期中专用版式兼容验收。'
  },
  {
    key: 'group-stats',
    category: '③ 尚未取得真实原件（未支持专用格式）',
    format: '额外的班级 / 学校综合统计表（非历史学科分析下半区结构）',
    adapter: '暂无专用适配器',
    status: 'BLOCKED_DATA',
    statusText: 'BLOCKED_DATA（未验证）',
    note: '尚未取得真实综合统计原件；未确认版式绝不把群体统计误当作个人成绩。'
  }
];

function statusTag(status: FormatRow['status'], text: string) {
  if (status === 'VERIFIED_FIXTURE') return <Tag color="green">{text}</Tag>;
  if (status === 'GENERIC_VERIFIED') return <Tag color="purple">{text}</Tag>;
  if (status === 'BLOCKED_DATA') return <Tag color="orange">{text}</Tag>;
  return <Tag color="blue">{text}</Tag>;
}

export function SupportedFormatsPanel() {
  const columns: any[] = [
    { title: '验证分组', dataIndex: 'category', width: 215, render: (v: string) => <span style={{ fontSize: 12 }}>{v}</span> },
    { title: '格式 / 文件类型', dataIndex: 'format', width: 340, render: (v: string, r: FormatRow) => <span style={{ fontWeight: r.status === 'BLOCKED_DATA' ? 600 : 400 }}>{v}</span> },
    { title: 'Adapter / 处理入口', dataIndex: 'adapter', width: 240, render: (v: string) => <code style={{ fontSize: 11 }}>{v}</code> },
    { title: '当前验证状态', key: 'status', width: 225, render: (_: unknown, r: FormatRow) => statusTag(r.status, r.statusText) },
    { title: '边界与说明', dataIndex: 'note', width: 400, render: (v: string) => <span style={{ fontSize: 12 }}>{v}</span> }
  ];

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Card size="small" title="支持格式与验证范围清单（与 README、操作手册一致）" data-testid="supported-formats-card">
        <Space wrap size={10} style={{ marginBottom: 10 }}>
          <Tag color="green">4 个已验证去标识结构格式</Tag>
          <Tag color="purple">通用映射（合成夹具验证，可保存规则复用）</Tag>
          <Tag color="blue">批量粘贴 / CSV·XLS·XLSX 只读容器 / 附件文本提取</Tag>
          <Tag color="orange">未验证专用格式：BLOCKED_DATA（真实原件缺失）</Tag>
        </Space>
        <Alert
          type="info" showIcon style={{ marginBottom: 12 }}
          message="本表诚实区分「去标识结构验证」「合成夹具通用映射验证」与「真实原件缺失（BLOCKED_DATA）」。"
          description="去标识结构等价夹具验证不等于已在未授权分发的原件上重复跑通全部场景；通用映射可用不代表对任意未知版式都保证正确，导入向导第 3、4 步的身份确认、口径确认与对账不可跳过。"
        />
        <Table
          size="small" rowKey="key" columns={columns} dataSource={FORMAT_ROWS}
          scroll={{ x: 1380 }} pagination={false}
        />
        <div style={{ marginTop: 14 }}>
          <Space wrap>
            <Link to="/data"><Button type="primary" size="small">前往数据中心导入向导</Button></Link>
            <Link to="/data?tab=rules"><Button size="small">查看已保存的映射规则版本</Button></Link>
          </Space>
        </div>
      </Card>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
        隐私说明：真实学生原件不复制进软件仓库，公开测试与夹具均去标识化或使用合成数据。提供新版式时请由学校在本机完成脱敏后再用于适配验证。
      </Typography.Paragraph>
    </Space>
  );
}
