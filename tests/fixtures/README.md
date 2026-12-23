# 测试夹具说明

## 数据来源性质

1. `DEIDENTIFIED_STRUCTURAL_EQUIVALENT`：在本机已有四份样本上由离线脚本生成的**去标识化结构等价夹具**。保留分数、排名、缺考/未选结构、题号/满分、答错名单与36人实考结构，但姓名、考生号、准考证号、学号值与学校名称全部在内存中替换；映射表不写入磁盘。原始 WeChat 原件**不复制进仓库**。
2. `SYNTHETIC` / `SYNTHETIC_ADVERSARIAL`：纯合成数据，用于第二/第三次考试、同名/零分/缺考/未选考、未知表头规则复用、批量粘贴、公式缓存、前导零与提示注入/公式注入反例。

> 去标识化夹具中的数值仍来自本地样本，只应用于本机授权的确定性测试；不得把原件或这些夹具发送到外部模型。对外演示如需纯合成数据，使用 exam2/exam3/unknown-format 等 `SYNTHETIC` 文件。

## 文件清单

| 文件 | 用途 |
|---|---|
| roster-42.xlsx | 42人花名册（序号/姓名/性别，序号不是学号） |
| summary-24.xlsx | 24列、38条、单行表头与说明尾注、部分缺考 |
| ranked-summary-99.xlsx | 99列、3行表头合并（9身份+15指标×6子列）、五级排名 |
| history-analysis.xlsx | 班级/学校两区无空行分隔，24个计分叶（16×3+52=100），答错名单 |
| exam2-summary.xlsx / exam3-summary.xlsx | 合成第2/第3次考试，含真0、全科缺考、单科缺考与未选考 |
| unknown-format-a.xlsx / unknown-format-b.xlsx | 不同列序/别名的未知格式，验证通用映射与规则复用 |
| edge-and-malicious.xlsx | 前导零文本、公式有/无缓存、重复表头、尾注、公式与提示注入 |
| corrupt.xlsx / sample-import.csv | 损坏文件错误路径、CSV与公式转义 |

## 独立期望

- `tests/golden/sample-golden.json`：由独立脚本直接依据源数组和规则计算，不调用应用导入代码；已核对 PRD 样本事实（42/38/36/34、24叶、48+52=100、109校群体、36/36逐题和一致等）。
- `tests/golden/golden-cases.json`：G-01～G-23 及统一指标/反例基准。
