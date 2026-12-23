# T00-04 干净环境 npm ci 阶段验证记录（2026-12-22）

## 实测步骤与结果
- 在系统临时目录新建干净文件夹（不含 `node_modules`），只复制 `package.json`、`package-lock.json`、`vendor/`（官方 SheetJS tarball）、`scripts/verify-native.cjs` 与 `scripts/ensure-electron-native.mjs`。
- 临时设置代理环境变量 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:7897` 后执行：
  - `npm ci --no-audit --no-fund --registry=https://registry.npmjs.org` → **退出码 0，`added 956 packages in 13s`**（`vendor/xlsx-0.20.3.tgz` 从本地按 lockfile 安装，未访问 CDN，完整性 SHA-512 由 lockfile 校验）。
  - `electron-rebuild -f -w better-sqlite3 -v 37.10.3` → **退出码 0，`Rebuild Complete`**。
  - `node scripts/ensure-electron-native.mjs` → **退出码 0，`Electron native SQLite verified: ABI=136, Electron=37.10.3, worker=true, restart=electron-persist-ok`**。
- 命令结尾 PowerShell 的 `ConvertFrom-Json` 在解析含 900+ 包深层属性的 lockfile 时报 `参数“name”的值无效`（Windows PowerShell 5.1 解析器限制），仅用于额外打印条目数的辅助语句失败，不影响上述 npm ci 与原生验证结论；临时目录已由 `finally` 清理干净。

## 供应链记录（如实记录）
- `npm ci` 输出提示 `@electron/rebuild` 依赖树中存在 git 依赖 `ssh://git@github.com/electron/node-gyp.git`，npm 跳过 git 依赖的 integrity 字段，但 lockfile 固定了其具体 commit hash；本工程运行和打包优先使用预构建 `.node` 或 `@electron/rebuild`，不向生产包引入 node-gyp。
- npm 报若干历史依赖弃用告警（来自 Forge/Squirrel/pdf-parse 等传递依赖），均已固定版本并通过运行时测试；未发现影响本地安全边界的运行时外链或遥测代码。
- 当前状态：`IMPLEMENTED`（干净 `npm ci` 与原生链已验证；全仓 `typecheck`/`lint`/`test`/`package`/`test:e2e` 将在并行代理全部完成后统一跑通再转 `DONE`）。
