import React, { useRef } from 'react';
import { Alert, Button, Collapse, Input, InputNumber, Select, Space, Tag, Typography } from 'antd';
import { FolderOpenOutlined, InboxOutlined, UploadOutlined } from '@ant-design/icons';
import { SectionCard, Pill } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import type { PendingSource } from './import-helpers';

export interface NewClassFields { schoolName: string; academicYear: string; grade: string; classCode: string; name: string }
export interface NewExamFields { name: string; examDate: string; maxPoints: string }

export function StageSelect(props: {
  kind: 'EXAM' | 'ROSTER';
  onKindChange: (k: 'EXAM' | 'ROSTER') => void;
  classes: Array<{ id: string; name: string }>;
  classId: string;
  onClassChange: (id: string) => void;
  newClassOpen: boolean;
  setNewClassOpen: (open: boolean) => void;
  newClass: NewClassFields;
  setNewClass: (v: NewClassFields) => void;
  historyExams: Array<{ id: string; name: string; examDate?: string; maxPoints?: number | null; hasHistorySubject?: boolean }>;
  examId: string;
  onExamChange: (id: string) => void;
  newExamOpen: boolean;
  setNewExamOpen: (open: boolean) => void;
  newExam: NewExamFields;
  setNewExam: (v: NewExamFields) => void;
  sources: PendingSource[];
  onSelectFiles: () => void;
  onSelectDirectory: () => void;
  onDropFiles: (files: File[]) => void;
  onRemoveSource: (token: string) => void;
  pasteText: string;
  setPasteText: (v: string) => void;
  onPasteImport: () => void;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onStart: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allowedTargets = props.kind === 'ROSTER' || props.sources.length === 0;
  return (
    <div data-testid="import-stage-select">
      {props.notice ? <Alert type="info" showIcon message={props.notice} style={{ marginBottom: 12 }} /> : null}
      {props.error ? <Alert type="error" showIcon message="导入未开始" description={props.error} style={{ marginBottom: 12 }} /> : null}

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 0.85fr)', gap: 12 }}>
        <SectionCard title="1. 选择历史成绩文件" data-testid="import-stage-a-files">
          <div
            data-testid="import-dropzone"
            onDragOver={(e) => { e.preventDefault(); }}
            onDrop={(e) => { e.preventDefault(); props.onDropFiles(Array.from(e.dataTransfer?.files || [])); }}
            style={{ border: `1px dashed ${tokens.color.borderStrong}`, borderRadius: tokens.radius.md, padding: '22px 16px', textAlign: 'center', background: tokens.color.bgSubtle }}
          >
            <InboxOutlined style={{ fontSize: 28, color: tokens.color.accent }} />
            <div style={{ fontWeight: 600, marginTop: 8 }}>把 Excel / CSV 文件拖到这里</div>
            <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 4 }}>支持多科成绩表（只抽取历史相关字段与身份）、历史逐题分析表、花名册；文件只在本机解析，不上传网络，不执行宏/公式/外链。</div>
            <Space wrap style={{ marginTop: 12, justifyContent: 'center' }}>
              <Button type="primary" icon={<UploadOutlined />} onClick={props.onSelectFiles} data-testid="import-select-files">选择文件</Button>
              <Button icon={<FolderOpenOutlined />} onClick={props.onSelectDirectory}>选择目录</Button>
              <input ref={fileInputRef} type="file" multiple accept=".xlsx,.xls,.csv" style={{ display: 'none' }} onChange={(e) => { props.onDropFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />
            </Space>
          </div>
          {props.sources.length > 0 ? (
            <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8 }} data-testid="import-sources">
              {props.sources.map((s) => (
                <Tag key={s.token} closable onClose={() => props.onRemoveSource(s.token)} style={{ padding: '3px 8px', marginInlineEnd: 0 }}>
                  {s.displayName}{s.sizeBytes ? `（${Math.max(1, Math.round(s.sizeBytes / 1024))} KB）` : ''}
                </Tag>
              ))}
            </div>
          ) : null}
          <Collapse
            ghost
            style={{ marginTop: 8 }}
            items={[{
              key: 'paste',
              label: '没有文件？粘贴表格文本（自动识别姓名与历史列，不写 JSON）',
              children: (
                <div>
                  <Input.TextArea rows={5} value={props.pasteText} onChange={(e) => props.setPasteText(e.target.value)} placeholder="首行为表头，至少包含：姓名、历史（或历史成绩/历史原始分）；可选考号/学号、班级、历史排名。列之间用 Tab（从 Excel 复制）或逗号分隔。其它科目列会自动忽略。" data-testid="import-paste-text" />
                  <Space wrap style={{ marginTop: 8 }}>
                    <Button onClick={props.onPasteImport} loading={props.busy} data-testid="import-paste-btn">识别粘贴内容</Button>
                    <span style={{ fontSize: 12, color: tokens.color.textMuted }}>示例表头：姓名	考号	历史	历史排名</span>
                  </Space>
                </div>
              )
            }]}
          />
        </SectionCard>

        <SectionCard title="2. 考试与班级（历史单科）" data-testid="import-stage-a-target">
          <Space size={4} style={{ marginBottom: 10 }}>
            <Button type={props.kind === 'EXAM' ? 'primary' : 'default'} size="small" onClick={() => props.onKindChange('EXAM')} data-testid="import-kind-exam">成绩单（含历史）</Button>
            <Button type={props.kind === 'ROSTER' ? 'primary' : 'default'} size="small" onClick={() => props.onKindChange('ROSTER')} data-testid="import-kind-roster">学生名册</Button>
          </Space>

          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>班级</div>
            {props.classes.length > 0 ? (
              <Select
                style={{ width: '100%' }}
                placeholder="选择班级"
                value={props.classId || undefined}
                onChange={(v) => props.onClassChange(v || '')}
                options={props.classes.map((c) => ({ value: c.id, label: c.name }))}
                data-testid="import-class-select"
              />
            ) : <Pill tone="warn">还没有班级，请在下方填写并新建第一个班级</Pill>}
            <Button type="link" size="small" style={{ padding: '4px 0' }} onClick={() => props.setNewClassOpen(!props.newClassOpen)} data-testid="import-toggle-new-class">
              {props.newClassOpen ? '收起新建班级' : '+ 新建班级'}
            </Button>
            {(props.newClassOpen || props.classes.length === 0) ? (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, background: tokens.color.bgSubtle, padding: 10, borderRadius: 8 }} data-testid="import-new-class-form">
                <Input size="small" placeholder="学校名称（必填）" value={props.newClass.schoolName} onChange={(e) => props.setNewClass({ ...props.newClass, schoolName: e.target.value })} data-testid="new-class-school" />
                <Input size="small" placeholder="学年（如 2025-2026）" value={props.newClass.academicYear} onChange={(e) => props.setNewClass({ ...props.newClass, academicYear: e.target.value })} data-testid="new-class-year" />
                <Input size="small" placeholder="年级（如 高二）" value={props.newClass.grade} onChange={(e) => props.setNewClass({ ...props.newClass, grade: e.target.value })} data-testid="new-class-grade" />
                <Input size="small" placeholder="班级编号（如 01）" value={props.newClass.classCode} onChange={(e) => props.setNewClass({ ...props.newClass, classCode: e.target.value })} data-testid="new-class-code" />
                <Input size="small" placeholder="班级显示名（可选，如 高二1班）" value={props.newClass.name} onChange={(e) => props.setNewClass({ ...props.newClass, name: e.target.value })} style={{ gridColumn: '1 / -1' }} />
                <div style={{ gridColumn: '1 / -1', fontSize: 12, color: tokens.color.textMuted }}>新建班级只用于历史学科；学年不写死，按实际填写。</div>
              </div>
            ) : null}
          </div>

          {props.kind === 'EXAM' ? (
            <div>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>历史考试</div>
              <Select
                style={{ width: '100%' }}
                placeholder="选择已有考试（仅历史分析；可选无历史考试的旧考试补充历史）"
                value={props.examId || undefined}
                onChange={(v) => props.onExamChange(v || '')}
                allowClear
                showSearch
                optionFilterProp="label"
                options={props.historyExams.map((e) => ({ value: e.id, label: `${e.name}（${e.examDate || '日期未填'}）${e.hasHistorySubject === false ? ' · 无历史数据' : ''}` }))}
                data-testid="import-exam-select"
              />
              <Button type="link" size="small" style={{ padding: '4px 0' }} onClick={() => { props.setNewExamOpen(!props.newExamOpen); props.onExamChange(''); }} data-testid="import-toggle-new-exam">
                {props.newExamOpen ? '收起新建考试' : '+ 新建历史考试'}
              </Button>
              {props.newExamOpen || !props.examId ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, background: tokens.color.bgSubtle, padding: 10, borderRadius: 8 }} data-testid="import-new-exam-form">
                  <Input size="small" placeholder="考试名称（如 历史12月月考）" value={props.newExam.name} onChange={(e) => props.setNewExam({ ...props.newExam, name: e.target.value })} data-testid="new-exam-name" />
                  <Input size="small" type="date" value={props.newExam.examDate} onChange={(e) => props.setNewExam({ ...props.newExam, examDate: e.target.value })} data-testid="new-exam-date" />
                  <InputNumber size="small" style={{ width: '100%' }} min={1} max={300} precision={0} placeholder="历史满分（可留空，待确认）" value={props.newExam.maxPoints ? Number(props.newExam.maxPoints) : null} onChange={(v) => props.setNewExam({ ...props.newExam, maxPoints: v === null || v === undefined ? '' : String(v) })} data-testid="new-exam-max" />
                  <div style={{ fontSize: 12, color: tokens.color.textMuted, alignSelf: 'center' }}>满分未确认时保留原始分，不计算得分率与进退步。</div>
                </div>
              ) : null}
            </div>
          ) : (
            <Alert type="info" showIcon message="花名册导入" description="只需选择或新建目标班级；后续可再导入历史成绩。同名学生不会自动合并，会由你确认。" />
          )}
        </SectionCard>
      </div>

      <div style={{ marginTop: 14, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {allowedTargets ? '下一步将只在本机解析并识别历史字段；异常项才会要求你确认，提交前一定会显示影响预览。' : ''}
        </Typography.Text>
        <Button type="primary" size="large" loading={props.busy} onClick={props.onStart} data-testid="import-start-btn">
          开始识别 →
        </Button>
      </div>
    </div>
  );
}
