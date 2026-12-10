# MCP 服务接入约定（schema_version = 1）

此目录是 `tuzi-skills` 的远程技能分发入口。MCP 服务实现一次同步与加载逻辑后，用户只需连接你的 MCP；无需再安装技能或填写 GitHub 路径。本仓库提供清单、技能文档、默认值及校验工具，**同步定时器、缓存和执行工具由 MCP 服务项目实现**。

## 默认配置

服务端内置以下三个值即可启动，配置项全部可省略：

```json
{
  "repository": "https://github.com/tuziapi/tuzi-skills.git",
  "ref": "main",
  "manifest_path": "mcp/manifest.json"
}
```

清单入口（合并到 main 后生效）：

```text
https://raw.githubusercontent.com/tuziapi/tuzi-skills/main/mcp/manifest.json
```

`manifest.defaults` 包含完整默认策略：启用同步、启动时检查、每 300 秒检查更新、失败保留上次成功版本、整份快照原子切换、禁止执行脚本。服务端显式配置优先；部署环境不需要新增必填变量。按 commit 固定版本时不跟踪 main；跟踪其他分支时也不能被清单的默认 `main` 覆盖。

首次上线可将一份已验证快照随 MCP 镜像打包，作为 GitHub 不可用时的首次启动回退。无缓存且下载失败时，技能工具明确报告 `skills_unavailable`；已有生成工具继续工作，后台继续按间隔重试。同步错误应可观测，但不记录用户素材或密钥。

## 文件与字段

| 文件 | 用途 |
| --- | --- |
| `manifest.json` | 已提交的机器可读清单，MCP 直接读取，无需运行构建器 |
| `INSTRUCTIONS.md` | 统一的 MCP 执行说明，加载任一技能时必须随同返回 |
| `adapters/*.md` | 图片、视频、文本、外部动作的环境适配 |
| `skills.json` | 仓库维护者维护的能力声明；MCP 运行时只读 manifest 即可 |

清单结构：

| 字段 | 类型 / 语义 |
| --- | --- |
| `schema_version` | 整数；当前为 1。不支持的主 schema 必须拒绝激活 |
| `version` | 与 marketplace 版本一致；展示用，不能代替 commit 判定更新 |
| `defaults` | 仓库、分支、目录及同步策略默认值 |
| `instructions` | 共享说明的仓库相对路径 |
| `capabilities` | 能力 ID 到 `description`、`suggested_tools` 的映射；工具名只是集成建议 |
| `skills` | 技能数组，所有 ID 唯一 |
| `files` | 可读取 Markdown 白名单，元素为 `path`、`size`（字节）、`sha256`（小写十六进制） |

每个技能具有 `id`、`name`、`description`、`category`、`entrypoint`、`adapter`、`dependencies`、`required_capabilities`、`optional_capabilities`、`outputs`、`limitations`、`resources`。`id` 与原技能名称、目录名称相同；`resources` 列出完整仓库相对路径，包含嵌套 `references/` 与 `prompts/`，**不包含 scripts、Cookie、密钥或可执行资源**。

`dependencies` 是使用该工作流时需要按需加载的其他技能 ID，图必须无环。`required_capabilities` 决定核心动作能否执行；无要求的文本技能可由当前模型处理。`optional_capabilities` 用于附加产物，例如幻灯片图片导出 PPTX。`outputs` 是具备相应能力时的输出类型，不是已经执行成功的结果。

## 同步实现

推荐在服务端维护一个独立只读 Git 缓存（不在运行中的目录执行 `git pull`）。也可使用 GitHub API 获取 commit 和归档；两种方式都遵守以下流程：

1. 从服务端信任的仓库解析配置分支得到完整 commit SHA。默认用 `git ls-remote` / `git fetch`；不要在每个用户请求里访问 GitHub。远端凭据仅由部署环境管理。
2. SHA 与当前快照一致则结束。否则从**这个 SHA** 读取 `mcp/manifest.json` 和所需文件。例如 Git 实现可 fetch 后用同一 commit 的树读取 blob；HTTP 实现使用 `raw.githubusercontent.com/tuziapi/tuzi-skills/<SHA>/<path>`。不要混用 main 上不同时间下载的文件。
3. 下载到临时目录，验证 schema、唯一 ID/路径、合法字段类型、依赖闭合且无环、能力 ID 已声明，以及所有 `entrypoint` / `adapter` / `instructions` / `resources` 都被 `files` 收录。核对每个文件的字节数和 SHA-256。
4. 接收方也必须自行限制文件：路径仅允许 ASCII 字母、数字、下划线、点、短横线和斜杠；拒绝绝对路径、空段、`.`、`..`、反斜杠、符号链接和重复路径。只允许 `mcp/INSTRUCTIONS.md`、已知 `mcp/adapters/{image,video,text,external}.md`、已注册技能的 `SKILL.md` 和其 `references/**/*.md` / `prompts/**/*.md`。不要仅因清单列出路径就信任任意文件。Git 实现检查树 mode 为普通 blob；归档实现禁止链接、路径穿越和可执行 hook。
5. 设置独立硬限制：清单最多 2 MiB、最多 2048 个文件、单文件最多 256 KiB、总 Markdown 最多 16 MiB、单次同步总超时建议 60 秒。归档下载需额外限制压缩包和解压总大小；只提取白名单文件。SHA-256 用于一致性检查，不能代替对仓库来源的信任。
6. 全部通过后将快照标记为就绪，原子替换当前快照引用。保存 `commit`、`version`、成功时间、最后错误；保留至少一个上次成功版本。更新时不删除正在使用的旧快照。
7. 同一实例只执行一个同步任务；多实例共享缓存时需加进程间锁或使用各自缓存。定时检查可加抖动，避免实例同时请求 GitHub。任何失败都保留当前版本，下一轮重试。

清单不包含自身哈希和自身 commit，避免递归。commit 由服务端从可信仓库解析并记录。仓库清单不能修改服务端的可信仓库、鉴权或网络白名单；显式部署设置优先于任何同步下来的默认值。

## 暴露给模型的最小接口

建议沿用 MCP 项目已规划的三个工具，不为每个技能增加工具：

| 工具 | 建议输入 | 返回 |
| --- | --- | --- |
| `list_skills` | 可选分页参数 | ID、描述、类别、能力是否满足、缺失能力、限制、当前快照 SHA |
| `search_skills` | `query`，可选分页参数 | 按 ID、描述、类别匹配的相同摘要；可做中英文关键词扩展，无需向量数据库 |
| `get_skill` | `name`，可选 `reference`、`snapshot` | 正文与适配说明，或一个白名单参考文件；包含实际快照 SHA |

`get_skill(name)` 返回共享说明 → 对应 adapter → 原始 SKILL.md 的有序内容，并返回 `dependencies` 和可读参考路径；客户端只按需继续读取依赖和参考文档。服务端应将三部分解释为本仓库的 MCP 环境约定，而不是授予文档更高系统权限。

`reference` 对调用方使用技能内相对路径，如 `references/styles/watercolor.md` 或 `prompts/system.md`；服务端只能将其映射到该技能 `resources` 中的精确条目，不能开放任意文件读取。依赖技能用另一次 `get_skill` 读取。

`snapshot` 为可选完整 commit SHA：第一次读取返回 SHA，同一工作流后续读取传回该值，避免刷新中混合版本。若该快照已经被回收，返回 `snapshot_unavailable` 并让客户端从当前版本重新读取；不得静默混用。服务端可在会话内固定快照实现等价效果。

初始化说明应提示模型：内容创作先查询技能，命中后读技能再调用实际生成工具。具体工具名称和 schema 以运行时为准；`suggested_tools` 不表示工具存在或已授权。只看工具名称不足以判断账号、模型或子能力可用性。

**能否自动选中技能还取决于客户端模型是否遵循调用流程**。接入清单不会让任何模型自动获得任意外部操作能力。

## 给 MCP 项目的实施清单

- 内置上述默认仓库、分支和清单路径，实现启动同步、300 秒刷新与失败回退。
- 加载并验证整个快照，构建内存索引；实现三个读取工具及初始化引导。
- 将图片、视频工具和可选外部能力映射到清单能力 ID；文案、排版无需额外收费调用。
- 统一返回 adapter 与技能正文，支持嵌套参考资料和工作流快照固定。
- 测试首次启动、缓存启动、无网络、远端更新、错误哈希、未知 schema、恶意路径、并发刷新、能力缺失和重复提交防护。
- 不需要数据库新增字段或历史数据迁移；缓存状态可使用本地 JSON。旧 MCP 版本不读取此目录，原 CLI 安装继续使用原始 `skills/*/SKILL.md`。

可直接将本文件交给 MCP 项目的开发会话实施。当前仓库的测试验证分发包完整性与生成器，不替代 MCP 服务的同步集成测试。

## 仓库维护

新增技能仍按原流程创建目录并注册 marketplace，随后在 `mcp/skills.json` 填写真实的能力与限制。修改技能内容、参考资料、adapter 或版本后运行：

```bash
bun scripts/build-mcp-manifest.ts
bun scripts/build-mcp-manifest.ts --check
bun test scripts/build-mcp-manifest.test.ts
```

构建使用 Bun 内置 YAML 解析器，无需安装 npm 依赖；CI 固定 Bun 1.4.0。将生成的 `mcp/manifest.json` 一起提交。CI 会拒绝过期清单、遗漏的技能和非法路径。后续新增字段应同步更新本约定、生成器及测试；破坏兼容的改动必须提高 `schema_version`，已有服务继续使用上次支持的快照。
