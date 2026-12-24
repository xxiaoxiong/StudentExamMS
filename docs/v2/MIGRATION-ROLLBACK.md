# V2 数据迁移、备份恢复与回滚手册

## 1. 原则

- 不重建全库；不删除 `%APPDATA%\study-track` 原目录；不将真实学生数据复制进仓库。
- 数据库 schema 采用向前迁移、幂等、事务、升级前自动备份（沿用既有 `DatabaseManager` 迁移与备份机制）。
- 保留原件哈希、规则版本、撤回依赖、身份档案、旧全科事实与来源；V2 前台只呈现历史，不修改旧数据。
- 新 schema 若引入新列/表（如 `settings` 默认值、导入草稿状态、checkpoint 关联），迁移失败时保留 V1 备份并允许回退到 V1 应用。

## 2. 从 V1 升级

1. 关闭正在运行的 StudyTrack（确认托盘/任务管理器无残留 `study-track.exe`）。
2. 备份整个 `%APPDATA%\study-track\` 目录（或使用 V1 的 `.studybackup` 导出）。
3. 安装/解压 V2 包，首次启动会执行：
   - 工作区数据库向前迁移（事务内完成，失败回滚）；
   - 生成升级前备份 `workspaces/<id>/backups/pre-v2-upgrade-*.sqlite`；
   - 设置默认 `history` 学科与 V2 导航；旧设置保留。
4. 验证：
   - 工作台显示“最近历史考试”而非任意最后考试；无历史数据的旧考试显示“缺历史数据”。
   - 旧全科原件/审计/身份/备份仍可在“设置 → 数据与备份/诊断”找到；不删除其它科记录。
   - 学生详情、考试列表与 V1 同数据的数值一致（仅历史指标口径）。
5. 若需回退：卸载 V2（不删除数据目录），重新安装 V1 包并打开同一 `%APPDATA%\study-track`。V2 迁移只做加列/加表，V1 读取既有表不受影响；若 V1 拒绝打开，则用升级前备份替换 `academic.sqlite`（关闭应用后复制并删除 `-wal/-shm`）。

## 3. 恢复到独立工作区（推荐）

- 使用“设置 → 数据与备份 → 恢复备份 → 恢复到独立新工作区并切换”；原工作区目录完整保留。
- 恢复预检：Zip Slip/路径/符号链接/重复条目/压缩炸弹/schema 版本/所有哈希/integrity_check/foreign_key_check。
- 覆盖当前工作区前强制生成当前数据备份；写 `restore-journal.json`；失败自动回滚。
- 密钥 `secure/` 不进入备份；恢复后需重新配置模型 API Key（DPAPI 加密）。

## 4. AI 会话与 checkpoint

- AI 会话/消息/证据/草稿继续保存在工作区数据库既有表中；LangGraph checkpoint 使用独立本地 SQLite 文件（`workspaces/<id>/ai-checkpoints.sqlite`），不污染 `academic.sqlite`。
- 备份默认排除 AI 会话与 checkpoint 敏感内容；清理会话时一并清理对应 checkpoint 线程。
- 恢复的 checkpoint 若 `dataRevision` 或授权范围变化：不直接续跑，先重新查询/重新授权。

## 5. 回滚开关

| 项 | 默认 | 回滚方式 |
|---|---|---|
| 导航/页面 | 新 5 主导航 | 旧 deep-link 仍可访问并重定向；无数据库变更 |
| 历史 façade | 页面调用 `analysis.history*` | 旧 `analysis.dashboard` 等 API 保留 |
| AI 引擎 | `langchain` | 设置显式切换 `legacy`（仅兼容/回滚，不并行） |
| 导入向导 | 三阶段新 UI | 复用既有 `imports.*` 事务服务；旧批次与撤回不受影响 |

## 6. 禁止事项

- 不得把真实学生原件或去标识映射复制进仓库/模型/日志。
- 不得在未备份的情况下人工修改数据库。
- 不得把 BLOCKED_* 写为 DONE 或宣称 READY。
