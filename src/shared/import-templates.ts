export type ImportTemplateKind = 'SCORES' | 'ROSTER' | 'QUESTIONS';

export interface ImportTemplateColumn {
  header: string;
  required: boolean;
  description: string;
  example: string;
}

export interface ImportTemplateSpec {
  kind: ImportTemplateKind;
  fileBaseName: string;
  dataSheetName: string;
  columns: ImportTemplateColumn[];
  steps: string[];
  notes: string[];
}

/**
 * Standard import templates offered inside the app (download as .xlsx).
 * Data sheet contains header rows only so a template file can never import fake students by itself.
 */
export const IMPORT_TEMPLATES: Record<ImportTemplateKind, ImportTemplateSpec> = {
  SCORES: {
    kind: 'SCORES',
    fileBaseName: '历史成绩单导入模板',
    dataSheetName: '历史成绩',
    columns: [
      { header: '姓名', required: true, description: '学生姓名（必填）。同名学生在核对步骤会提示你确认身份。', example: '示例：张同学' },
      { header: '考号', required: false, description: '考号/准考证号，用于区分同名学生。建议设为文本格式以保留前导 0。', example: '示例：20260101' },
      { header: '班级', required: false, description: '班级名称（如 高二(1)班）。导入页已选择班级时可留空。', example: '示例：高二(1)班' },
      { header: '历史', required: true, description: '历史原始分（数字）。真 0 分直接填 0；缺考/未选考不要填 0，请留空并写在“状态”列，或直接填写 缺考/未选考/未扫描。', example: '示例：86' },
      { header: '历史班排名', required: false, description: '历史学科在班级内的排名（数字）。没有排名可留空。', example: '示例：12' },
      { header: '状态', required: false, description: '正常参加考试留空；缺考 / 未选考 / 未扫描 / 待补 按实际填写。', example: '示例：缺考' }
    ],
    steps: [
      '第 1 步：打开“历史成绩”工作表，从第 2 行开始逐行填写学生；第 1 行表头不要修改或删除，也不要合并单元格。',
      '第 2 步：保存为 .xlsx 文件。',
      '第 3 步：回到软件“导入历史考试”页面，在右侧选择（或新建）班级与历史考试，把文件拖入上传区或点击“选择文件”。',
      '第 4 步：在“核对识别结果”中确认列对应关系与系统提示的异常（同名、口径等），再预览并确认即可开始分析。'
    ],
    notes: [
      '本模板只用于历史学科；其它科目列不要加入（即使加入也会被忽略，但容易造成混淆）。',
      '历史满分未确认时保留原始分，不计算得分率；在新建考试或考试数据页填写满分后自动计算。',
      '缺考、未选考、未扫描与真实 0 分会分开记录，不会互相替代。'
    ]
  },
  ROSTER: {
    kind: 'ROSTER',
    fileBaseName: '学生名册导入模板',
    dataSheetName: '学生名册',
    columns: [
      { header: '序号', required: false, description: '班内顺序号，仅用于排序，不会被当作学号。', example: '示例：1' },
      { header: '姓名', required: true, description: '学生姓名（必填）。同名同姓会提示确认，不会自动合并。', example: '示例：张同学' },
      { header: '性别', required: false, description: '男 / 女（可留空）。', example: '示例：男' },
      { header: '学号', required: false, description: '学号，建议设为文本格式以保留前导 0。', example: '示例：20250101' },
      { header: '考生号', required: false, description: '考生号/准考证号（可选），用于跨考试匹配同一学生。', example: '示例：260101001' }
    ],
    steps: [
      '第 1 步：打开“学生名册”工作表，从第 2 行开始填写学生；第 1 行表头不要修改，也不要合并单元格。',
      '第 2 步：保存为 .xlsx 文件。',
      '第 3 步：回到软件“导入历史考试”页面，切换到“学生名册”，选择目标班级后把文件拖入上传区或点击“选择文件”。',
      '第 4 步：核对识别出的学生名单，确认后完成导入；之后导入成绩时会自动匹配这些学生。'
    ],
    notes: [
      '名册只用于建立学生档案；历史成绩请切换为“成绩单（含历史）”导入。',
      '班级在导入页面选择，不需要在名册里写班级列。',
      '同名学生会提示你确认，不会自动合并。'
    ]
  },
  QUESTIONS: {
    kind: 'QUESTIONS',
    fileBaseName: '历史逐题分析表导入模板',
    dataSheetName: '历史逐题分析',
    columns: [
      { header: '题目', required: true, description: '题号（必填），如 1、2、17；每行一道题。', example: '示例：1' },
      { header: '名称', required: true, description: '客观题填答案字母（如 B、AC）；主观题填题名（如 17(1) 材料分析）。', example: '示例：B' },
      { header: '满分值', required: true, description: '本题分值（数字，必填）；所有计分题满分合计应等于试卷历史满分。', example: '示例：3' },
      { header: '实考人数', required: false, description: '本题实际作答人数（数字）。', example: '示例：45' },
      { header: '标准差', required: false, description: '本题得分标准差（可留空）。', example: '示例：1.47' },
      { header: '及格率', required: false, description: '0~1 的小数（如 0.6 表示 60%）。', example: '示例：0.6' },
      { header: '优秀率', required: false, description: '0~1 的小数。', example: '示例：0.6' },
      { header: '最低分', required: false, description: '本题最低得分（数字）。', example: '示例：0' },
      { header: '最高分', required: false, description: '本题最高得分（数字，不超过满分值）。', example: '示例：3' },
      { header: '难度', required: false, description: '0~1 的小数，通常为本题平均得分率。', example: '示例：0.6' },
      { header: '低分率', required: false, description: '0~1 的小数。', example: '示例：0.4' },
      { header: 'A', required: false, description: '客观题选 A 的比例（0~1，主观题可留空）。', example: '示例：0.1' },
      { header: 'B', required: false, description: '客观题选 B 的比例（0~1，主观题可留空）。', example: '示例：0.6' },
      { header: 'C', required: false, description: '客观题选 C 的比例（0~1，主观题可留空）。', example: '示例：0.2' },
      { header: 'D', required: false, description: '客观题选 D 的比例（0~1，主观题可留空）。', example: '示例：0.1' },
      { header: '答错名单', required: false, description: '逐人逐题还原用：只列未满分学生，格式 姓名(得分),姓名(得分)；没有未满分学生可留空。', example: '示例：张同学(0),李同学(2)' }
    ],
    steps: [
      '第 1 步：打开“历史逐题分析”工作表，第 1 行表头不要修改；从第 2 行起逐行填写，每行一道题（题号、答案或题名、满分值必填）。',
      '第 2 步：按学校阅卷导出的学科分析表填写其余统计列；比例类（及格率/优秀率/低分率/难度/选项比例）用 0~1 小数，如 0.6 表示 60%。',
      '第 3 步：需要逐人逐题分析时填写“答错名单”，格式为 姓名(得分),姓名(得分)，只写未满分学生（如 张同学(0),李同学(2)）；不要合并单元格。',
      '第 4 步：保存为 .xlsx 文件；建议先导入历史成绩单，再在“考试详情 → 题目分析 → 补充逐题数据”上传本模板（也可在“导入历史考试”页上传，系统会自动识别为逐题分析表）。',
      '第 5 步：在“核对识别结果”确认题号、满分、实考集合与名单语义，处理异常后预览并确认即可生成逐题分析。'
    ],
    notes: [
      '本模板只用于历史学科逐题分析；学校阅卷导出的“历史学科分析表”也可直接上传，字段名称一致即可。',
      '“答错名单”如存在未识别的姓名或格式错误会阻断提交，系统不会按部分名单猜测得分。',
      '逐题得分不会覆盖官方历史原始分；如出现学生逐题合计与官方分不一致，会以提示列出并保留原始分。',
      '只有教师确认的题型/知识标签才进入正式统计；未确认标签仅作建议。'
    ]
  }
};

export function templateHeaders(kind: ImportTemplateKind): string[] {
  return IMPORT_TEMPLATES[kind].columns.map((c) => c.header);
}

/** Example table text used by the paste flow; placeholder names make it obvious what must be replaced. */
export function buildTemplatePasteExample(kind: ImportTemplateKind): string {
  if (kind === 'QUESTIONS') {
    return [
      '题目\t名称\t满分值\t实考人数\t难度\t答错名单',
      '1\tB\t3\t45\t0.6\t张同学(0),李同学(2)'
    ].join('\n');
  }
  if (kind === 'ROSTER') {
    return [
      '序号\t姓名\t性别\t学号\t考生号',
      '1\t请替换为真实姓名1\t男\t001\t260101001',
      '2\t请替换为真实姓名2\t女\t002\t260101002'
    ].join('\n');
  }
  return [
    '姓名\t考号\t班级\t历史\t历史班排名',
    '请替换为真实姓名1\t001\t高二(1)班\t86\t12',
    '请替换为真实姓名2\t002\t高二(1)班\t缺考\t'
  ].join('\n');
}
