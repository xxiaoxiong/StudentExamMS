import React, { useRef } from 'react';
import { Alert, Button, Collapse, Input, InputNumber, Select, Space, Tag, Typography, message } from 'antd';
import { DownloadOutlined, FolderOpenOutlined, InboxOutlined, UploadOutlined } from '@ant-design/icons';
import { SectionCard, Pill } from '../../components/history-ui';
import { tokens } from '../../theme/tokens';
import { IMPORT_TEMPLATES, buildTemplatePasteExample, type ImportTemplateKind } from '../../../shared/import-templates';
import type { PendingSource } from './import-helpers';

export interface NewClassFields { schoolName: string; academicYear: string; grade: string; classCode: string; name: string }
export interface NewExamFields { name: string; examDate: string; maxPoints: string }

export function StageSelect(props: {
  kind: 'EXAM' | 'ROSTER';
  promptKind: ImportTemplateKind;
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
  onDownloadTemplate: (kind: ImportTemplateKind) => void;
  templateBusy?: ImportTemplateKind | null;
  busy: boolean;
  error: string | null;
  notice: string | null;
  onStart: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const allowedTargets = props.kind === 'ROSTER' || props.sources.length === 0;
  const templateKind: ImportTemplateKind = props.kind === 'ROSTER' ? 'ROSTER' : props.promptKind;
  const tpl = IMPORT_TEMPLATES[templateKind];
  const templateButtonLabel = templateKind === 'ROSTER' ? '下载学生名册模板' : templateKind === 'QUESTIONS' ? '下载历史逐题分析表模板' : '下载历史成绩单模板';
  const primaryButtonLabel = templateKind === 'ROSTER' ? '学生名册' : templateKind === 'QUESTIONS' ? '逐题分析表' : '成绩单';
  const guideTitle = props.promptKind === 'QUESTIONS' ? '新手引导：三步补充历史逐题数据' : props.promptKind === 'ROSTER' ? '新手引导：三步导入学生名册' : '新手引导：三步完成历史成绩导入';
  return (
    <div data-testid="import-stage-select">
      {props.notice ? <Alert type="info" showIcon message={props.notice} style={{ marginBottom: 12 }} /> : null}
      {props.error ? <Alert type="error" showIcon message="导入未开始" description={props.error} style={{ marginBottom: 12 }} /> : null}
      {props.promptKind === 'QUESTIONS' ? (
        <Alert
          type="info" showIcon style={{ marginBottom: 12 }} data-testid="import-questions-banner"
          message="当前入口：补充历史逐题数据"
          description="请上传或填写“历史逐题分析表”（含 题目 / 名称 / 满分值 / 答错名单 等列）。没有现成文件可先下载“历史逐题分析表模板”。建议先完成该考试的历史成绩单导入，再补充逐题；右侧请选择对应历史考试。"
        />
      ) : null}

      <SectionCard title={guideTitle} style={{ marginBottom: 12 }} data-testid="import-guide">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
          <div style={{ background: tokens.color.bgSubtle, borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: tokens.color.primary }}>① 准备表格</div>
            <div style={{ fontSize: 12, color: tokens.color.textSecondary, marginTop: 3, lineHeight: 1.65 }}>
              {props.promptKind === 'QUESTIONS'
                ? '下载“历史逐题分析表模板”按表头填写，或直接上传学校阅卷导出的历史学科分析表。'
                : '下载标准 Excel 模板按表头填写，或直接使用你已有的成绩单 / 花名册 Excel、CSV。'}
            </div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: tokens.color.primary }}>② 选择班级与考试</div>
            <div style={{ fontSize: 12, color: tokens.color.textSecondary, marginTop: 3, lineHeight: 1.65 }}>
              {props.promptKind === 'ROSTER'
                ? '在右侧选择（或新建）目标班级即可，学生名册不需要选择考试。'
                : props.promptKind === 'QUESTIONS'
                  ? '在右侧确认目标班级与要补充逐题的历史考试（必须与已导入成绩的考试一致）。'
                  : '在右侧选择（或新建）目标班级与历史考试；学生名册只需选择班级。'}
            </div>
          </div>
          <div style={{ background: tokens.color.bgSubtle, borderRadius: 8, padding: '8px 10px' }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: tokens.color.primary }}>③ 识别并确认</div>
            <div style={{ fontSize: 12, color: tokens.color.textSecondary, marginTop: 3, lineHeight: 1.65 }}>
              点“开始识别”→ 核对异常（没有异常可直接下一步）→ 预览并确认完成{props.promptKind === 'QUESTIONS' ? '逐题分析' : '导入'}。
            </div>
          </div>
        </div>
        <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <span style={{ fontSize: 12, color: tokens.color.textMuted }}>每个导入场景都有可下载的标准 Excel 模板（含表头与“填写说明”工作表）：</span>
          <Button size="small" type={templateKind === 'SCORES' ? 'primary' : 'default'} ghost={templateKind === 'SCORES'} icon={<DownloadOutlined />} loading={props.templateBusy === 'SCORES'} onClick={() => props.onDownloadTemplate('SCORES')} data-testid="import-download-scores-template">下载历史成绩单模板</Button>
          <Button size="small" type={templateKind === 'ROSTER' ? 'primary' : 'default'} ghost={templateKind === 'ROSTER'} icon={<DownloadOutlined />} loading={props.templateBusy === 'ROSTER'} onClick={() => props.onDownloadTemplate('ROSTER')} data-testid="import-download-roster-template">下载学生名册模板</Button>
          <Button size="small" type={templateKind === 'QUESTIONS' ? 'primary' : 'default'} ghost={templateKind === 'QUESTIONS'} icon={<DownloadOutlined />} loading={props.templateBusy === 'QUESTIONS'} onClick={() => props.onDownloadTemplate('QUESTIONS')} data-testid="import-download-questions-template">下载历史逐题分析表模板</Button>
        </div>
        <div style={{ marginTop: 6, fontSize: 11.5, color: tokens.color.textMuted }}>
          历史成绩单用于建立考试与成绩；学生名册用于建立学生档案；历史逐题分析表用于补充题目得分与答错名单（可在考试详情 → 题目分析中查看）。
        </div>
        <Collapse
          ghost size="small" style={{ marginTop: 4 }}
          items={[{
            key: 'tpl-cols',
            label: <span style={{ fontSize: 12, color: tokens.color.textSecondary }}>查看当前模板“{tpl.fileBaseName}”包含哪些列、每列怎么填（共 {tpl.columns.length} 列，{tpl.columns.filter((c) => c.required).length} 列必填）</span>,
            children: (
              <div style={{ display: 'grid', gap: 4 }} data-testid="import-template-columns">
                {tpl.columns.map((c) => (
                  <div key={c.header} style={{ display: 'grid', gridTemplateColumns: '84px 44px minmax(0, 1fr)', gap: 8, fontSize: 12, lineHeight: 1.6, padding: '3px 0', borderBottom: `1px solid ${tokens.color.border}` }}>
                    <strong style={{ color: tokens.color.text }}>{c.header}</strong>
                    <span style={{ color: c.required ? tokens.color.danger : tokens.color.textMuted }}>{c.required ? '必填' : '选填'}</span>
                    <span style={{ color: tokens.color.textSecondary }}>{c.description}<span style={{ color: tokens.color.textMuted }}>（{c.example}）</span></span>
                  </div>
                ))}
              </div>
            )
          }]}
        />
      </SectionCard>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 0.85fr)', gap: 12 }}>
        <SectionCard title={props.promptKind === 'QUESTIONS' ? '1. 选择历史逐题分析表' : props.promptKind === 'ROSTER' ? '1. 选择学生名册文件' : '1. 选择历史成绩文件'} data-testid="import-stage-a-files">
          <div
            data-testid="import-dropzone"
            onDragOver={(e) => { e.preventDefault(); }}
            onDrop={(e) => { e.preventDefault(); props.onDropFiles(Array.from(e.dataTransfer?.files || [])); }}
            style={{ border: `1px dashed ${tokens.color.borderStrong}`, borderRadius: tokens.radius.md, padding: '22px 16px', textAlign: 'center', background: tokens.color.bgSubtle }}
          >
            <InboxOutlined style={{ fontSize: 28, color: tokens.color.accent }} />
            <div style={{ fontWeight: 600, marginTop: 8 }}>
              {props.promptKind === 'QUESTIONS' ? '把历史逐题分析表（Excel / CSV）拖到这里' : '把 Excel / CSV 文件拖到这里'}
            </div>
            <div style={{ fontSize: 12, color: tokens.color.textMuted, marginTop: 4 }}>
              {props.promptKind === 'QUESTIONS'
                ? '支持下载的标准逐题分析表模板、学校阅卷导出的历史学科分析表（含题目、名称、满分值、实考人数、答错名单等列）；文件只在本机解析，不上传网络，不执行宏/公式/外链。'
                : '支持标准模板、多科成绩表（只抽取历史相关字段与身份）、历史学科分析表、花名册；文件只在本机解析，不上传网络，不执行宏/公式/外链。'}
            </div>
            <Space wrap style={{ marginTop: 12, justifyContent: 'center' }}>
              <Button type="primary" icon={<UploadOutlined />} onClick={props.onSelectFiles} data-testid="import-select-files">选择文件</Button>
              <Button icon={<FolderOpenOutlined />} onClick={props.onSelectDirectory}>选择目录</Button>
              <Button icon={<DownloadOutlined />} loading={props.templateBusy === templateKind} onClick={() => props.onDownloadTemplate(templateKind)} data-testid="import-download-primary-template">{primaryButtonLabel ? `下载${primaryButtonLabel}模板` : templateButtonLabel}</Button>
              <input ref={fileInputRef} type="file" multiple accept=".xlsx,.xls,.csv" style={{ display: 'none' }} onChange={(e) => { props.onDropFiles(Array.from(e.target.files || [])); e.target.value = ''; }} />
            </Space>
            <div style={{ fontSize: 11.5, color: tokens.color.textMuted, marginTop: 8 }}>
              {props.promptKind === 'QUESTIONS'
                ? '模板怎么填：打开下载的模板 → 在第 2 行起每题一行（题目、答案/题名、满分值必填，答错名单写“姓名(得分)”）→ 保存 → 回到这里点“选择文件”或拖入。'
                : '模板怎么填：打开下载的模板 → 在第 2 行起逐行填写 → 保存 → 回到这里点“选择文件”或拖入（不要修改第 1 行表头）。'}
            </div>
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
          {props.promptKind !== 'QUESTIONS' ? (
            <Collapse
              ghost
              style={{ marginTop: 8 }}
              items={[{
                key: 'paste',
                label: '没有文件？粘贴表格文本（自动识别姓名与历史列，不写 JSON）',
                children: (
                  <div>
                    <Input.TextArea
                      rows={5}
                      value={props.pasteText}
                      onChange={(e) => props.setPasteText(e.target.value)}
                      placeholder={props.kind === 'ROSTER'
                        ? '首行为表头，至少包含：姓名；可选序号、性别、学号、考生号。列之间用 Tab（从 Excel 复制）或逗号分隔。示例：序号\t姓名\t性别\t学号'
                        : '首行为表头，至少包含：姓名、历史（或历史成绩/历史原始分）；可选考号/学号、班级、历史班排名、状态。从 Excel 直接复制整块区域（含表头）粘贴到这里即可，其它科目列会自动忽略。示例：姓名\t考号\t班级\t历史'}
                      data-testid="import-paste-text"
                    />
                    <Space wrap style={{ marginTop: 8 }}>
                      <Button onClick={props.onPasteImport} loading={props.busy} data-testid="import-paste-btn">识别粘贴内容</Button>
                      <Button
                        onClick={() => {
                          props.setPasteText(buildTemplatePasteExample(templateKind));
                          message.info('已填入示例表头与两行占位数据，请把“请替换为真实姓名”改成真实学生后再点“识别粘贴内容”');
                        }}
                        data-testid="import-fill-paste-example"
                      >填入示例</Button>
                      <span style={{ fontSize: 12, color: tokens.color.textMuted }}>表头：{tpl.columns.map((c) => c.header).join(' / ')}</span>
                    </Space>
                  </div>
                )
              }]}
            />
          ) : null}
        </SectionCard>

        <SectionCard title="2. 考试与班级（历史单科）" data-testid="import-stage-a-target">
          <Space size={4} style={{ marginBottom: 10 }}>
            <Button type={props.kind === 'EXAM' && props.promptKind !== 'QUESTIONS' ? 'primary' : 'default'} size="small" onClick={() => props.onKindChange('EXAM')} data-testid="import-kind-exam">成绩单（含历史）</Button>
            <Button type={props.kind === 'ROSTER' ? 'primary' : 'default'} size="small" onClick={() => props.onKindChange('ROSTER')} data-testid="import-kind-roster">学生名册</Button>
            {props.promptKind === 'QUESTIONS' ? <Pill tone="info">历史逐题分析表</Pill> : null}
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
            <Alert type="info" showIcon message="花名册导入" description="只需选择或新建目标班级；没有现成名册可先下载上方“学生名册模板”填写。后续可再导入历史成绩，同名学生不会自动合并，会由你确认。" />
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
