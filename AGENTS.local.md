# OpenCodex Relay 本地规则

本文件是当前工作区的用户级补充规则。与仓库 `AGENTS.md` 或全局规则冲突时，以本文件为准。

## 上游同步自动化规则

- 每小时上游稳定版同步自动化（含官方 Tag 保留、双审门禁、幂等收敛与完整发布流程）的规则真源见 FORK_SYNC_AUTOMATION.md；该自动化相关任务必须先读取并遵循该文档。
- 分支职责以该文档为准：dev 是唯一开发和发布候选分支；已发布状态由不可变 Fork Tag 和正式 GitHub Release 确定。
- rebase 冲突审查必须执行该文档规定的逐冲突证据账本、固定 SHA 独立机械重算、三层 diff、命名风险清单与默认双审；只给汇总计数、总括性解决说明或测试通过结论均不够。explorer 仅作可选取证，不因敏感路径、冲突数量或 hunk 数量自动成为发布门禁；只有 reviewer 或主线程指出未收敛的具体跨边界 path、symbol 或 edge 时，才补一个窄范围质量审查。
- 验证选择、结果复用与有界审查按该文档执行：发布测试以同一候选 SHA 的官方 CI 为准；CI 报错后只跑报错项及直接相关回归，不再自动运行本地整体测试或 prepush。保留必要静态检查和构建，未受影响且已通过的检查不因补文档或审查附件重跑。全量 Fork diff 用于能力核对，深审聚焦本轮冲突、交叠变化、修复及受影响链路。不自动恢复已删除的 push hook。
- 发布使用一次 `git push --atomic` 包含 dev、Fork Tag 和官方 Tag；dev 使用精确 expected-OID lease，两个 Tag 不 force。不再创建或更新 main、sync 或 upstream-release 发布指针。既有引用按同步政策迁移，未知引用保持原状。
- 执行 candidate CI 前，读取 [FORK_SYNC_AUTOMATION.md](FORK_SYNC_AUTOMATION.md) 的候选触发、验收与失败处理规则。
- 压缩任务开始时固定 `SQUASH_TARGET_COUNT=N`（`N>=2`）；CI 或审查未通过时只 amend `C_N` 或把修复折回所属提交并重建后继，禁止追加 `C_(N+1)`。只有同一 `C_N` SHA 的 dev candidate CI 与常规双审全部通过，才允许创建或补齐 GitHub Release。

## 测试文件与官方布局

- 测试、GUI 测试、夹具、布局和 runner 默认跟随当前固定的官方基线。
- 任何 Fork 改动都不新增或修改测试文件，不新增 Fork 专项测试，也不向官方测试追加 Fork 专属断言。验证使用类型检查、静态检查或真实运行检查，具体范围以当次用户指令为准。
- 官方断言与 Fork 行为冲突时，先核对断言和实际消费者，再优先修改 Fork 实现；不得用测试环境分支、降低断言或删除官方用例通过测试。
- 只保留版本和发布元数据所必需的最小测试适配，并在任务差异清单中列明。

## 官方版本修改面最小化

- 每项代码修改都必须以相对官方版本的最小修改面为目标：优先使用既有扩展点或新增窄模块，避免扩散到高频核心文件、无关调用链或既有功能。
- 动手前应核对官方基线与当前 fork 的差异；审查时必须把“相对官方基线的修改面是否仍为最小”作为独立检查项。
- 审查报告必须列出本任务改变的文件及必要性。若存在更小或更低耦合的实现路径，或混入与需求无关的改动，结论应为 Needs Changes。

## 文档维护

### 文档位置与职责

| 路径 | 职责 |
| --- | --- |
| `AGENTS.local.md` | Fork 开发约束与文档维护规则；变动 Fork 文档入口时同步本表。 |
| `FORK_CHANGES.md` | Fork 能力差异、配置速查与验收缺口的唯一真源。 |
| `FORK_SYNC_AUTOMATION.md` | 现行同步、候选验证与发布流程的规则真源。 |

### 维护规则

- 所有上游文档（含 `MAINTAINERS.md`、`docs-site/` 与 `structure/`）一律保持当前官方基线 Tag 原文，不在 `docs-site/` 或 `structure/` 维护 Fork 页面或副本。`scripts/structure-ssot.ts` 仅保留对 `src/fork/` 的 1 行门禁豁免，使 `src/fork/` 由 `FORK_CHANGES.md` 统一说明。
- 能力新增、修复、上游化或撤回时，原地更新 `FORK_CHANGES.md` 对应条目并标注验收缺口；同一事实只维护一处，保留实现入口与适用边界。删除 Fork 差异条目或补丁时，须有官方代码与测试的等价证据。
- Spec/Plan、审查包、冲突账本与测试流水默认放 Git 忽略的 `.tmp/`（仅用户明确要求时入仓）；版本发布记录放 Release Notes，`FORK_CHANGES.md` 不追加版本流水或候选 SHA 记录。
- 同步新官方基线时，以新官方 Tag 保持官方文档原文，再核对 `FORK_CHANGES.md` 中仍有效的差异并清理已失效条目。
- 完成文档变更前须全部通过：核对所有官方文档相对当前官方基线零差异；核对 `FORK_CHANGES.md` 的相对链接与页内锚点全部有效；改动 `structure/`、`src/` 顶层目录或 `scripts/structure-ssot.ts` 时运行 `bun run structure:check`；改动 `scripts/structure-ssot.ts` 等受 `.github/scripts/release-evidence-policy.json` 固定清单约束的文件时，保留旧条目并在末尾追加新策略指纹条目，且运行 `node .github/scripts/release-evidence.cjs policy-check` 与 `node --test .github/scripts/release-evidence.test.cjs` 通过。

## changed 模式基准

- 在本 Fork 中运行 changed 模式测试时，永远显式使用 `bun scripts/test.ts --changed=origin/dev`：以 Fork 自己的集成线 `origin/dev` 为比较基准。
- 禁止依赖 `bun run test:changed` 作为任务级门禁：它固定 `--changed=dev`，而 `dev` 会优先解析为 `upstream/dev`（官方上游），导致重新选择整条 Fork 相对上游的长期差异，而不是当前任务的变更集。
