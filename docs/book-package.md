# 整书包与自动导入

本仓库的 Denova WebUI 支持在「书籍管理」点「导入整书包」并选一个 ZIP。新书且无冲突时直接完成，不需要先建目录、创建项目、导入资源或手动打开插件。导入在本机完成，不调用模型。原版 0.9.0 没有这个按钮，更新时需要同时更新前端和后端。已使用本仓库开发脚本的用户可在源码目录更新后执行 `./scripts/bootstrap.sh restart`。

## 导入后核对

- 在「整书概览」核对作者、简介、插件和资料版本、卷章数量、角色、设定、卡片和文档数。点击列出的角色或设定可直接定位条目。重新打开书架后也可以查看上次完成的概览。它记录导入时的结果，最新内容以编辑器和资料库为准。
- 「进入写作」打开 Denova 原生章节树。「打开项目资料」打开 `references/00-Overview.md` 或包中第一份参考文档。其他文档在项目的 `references/` 下。
- 「打开连载工坊」查看每张卡与证据，人工审核。章节和选定资料映射到原生项目，所有卡片仍保存在工坊。待审资料默认不参与原生检索。审核、原生编辑及导出规则见[工坊说明](../plugins/serial-studio/README.md)。
- 新装工坊只取得导入和本地读写所需权限。在工坊内调用模型续写需要另行授权 `agents.run` 和配置模型。导入包不携带模型凭据。

## 在写作 Agent 中接着写

新版导入有正文的整书包时自动生成交接资料。已有书籍可直接打开原项目，在本机「写作 Agent」中展开「续写交接」。无需重新导入、启用全部资料或打开工坊。

1. 选择「生成续写方案」。它会先保存编辑并更新交接资料，再用本次对话配置的模型讨论未来十章的三条路线和推荐取舍。此轮只向模型提供查阅工具，决定权留给作者。生成需要内置引擎和已配置的模型。外部引擎可以先使用「同步交接资料」，这一步只更新本地文档，不调用模型。
2. 打开「接笔依据」对照来源。界面分别显示存入资料库的条目和已启用条目。原生资料检索只返回已启用项。独立的整书证据库可以按卡号、类别、关键词、来源章节或全局行号查询。待核卡片只作线索，已拒绝内容和私有审核笔记不供检索。不同版本的章节按目录证据配对，本地改写或无法唯一匹配的内容不沿用旧行号。
3. 需要固定取舍时，点「记录裁定」，把相应问题改成例如 `- [x] variant-2 从本卷起采用第一版的日期`。保留原卡号并写清决定和范围。只勾选问题仍计入待裁定数。后续同步保留手改文档。选好路线后再发消息要求写入细纲，审完细纲再写正文。

交接从已保存的最后一个有正文的章节开始，向前最多列出十一章。切换编辑器标签不会移动接笔位置。模型能按需读取原文，交接摘要本身不代表已通读全书。生成前如果书稿或审核状态变化，须按最新状态重新生成。

| 项目文件 | 用途 |
| --- | --- |
| `setting/progress.md` | 最近正文末段、章节路径、版本与出处 |
| `setting/character-states.md` | 人物状态和知情范围的核对线索 |
| `setting/outline.md` | 长期方向与规划卡索引，保留原有遮挡 |
| `setting/continuation-decisions.md` | 作者的裁定及待核问题 |
| `references/continuation.md` | 版本差异、伏笔、持有物与规划线索 |
| `setting/chapter-groups/group01-continuation.md` | 仅在有分场卡、可对齐导入末章且没有其他章节组时生成。分场数不代表章数，需经作者选定 |

同步会补齐缺失文件，且只更新上次由程序生成、之后没有人工修改的文件。更新前自动备份到项目私有目录 `backups/continuation/`。手改文件会标注「保留本地修改」，新提案不会覆盖作者的章节组。正文改写后原有分场只供回顾。只有原文的整书包不会自动推断人物、规划或提案。

## Agent 如何交付下一本书

打包器需要 Python 3.9+、Node.js 22.13+，不需要安装第三方模块。以下命令从仓库根目录或工具包解压目录执行。

```sh
python3 plugins/serial-studio/pack_book.py workspace.json \
  --output book.zip --description '夜班车抵达后，一名乘客发现站台上的时钟全都停了。' \
  --references notes --resource-version 1.0.0
```

已有工作区优先使用 JSON，保留原文分段、作者规划、证据、审核、草稿及可选的原生编辑副本。`notes` 是专门准备的资料目录，可包含 Markdown 和 TSV。没有资料目录时省略 `--references notes`，打包器会生成总览。使用 `--highlight 人物名` 或 `--highlight 地名` 指定原生资料中的准确名称，最多 12 条。不指定时自动选取角色与设定。

对于只有 UTF-8 TXT 或 Markdown 的书稿，可以让 Agent 先做分卷校对、内容分析、证据定位和人工待审标记，再打包。

```sh
python3 plugins/serial-studio/pack_book.py novel.txt \
  --title '夜行列车' --author '佚名' --description '末班车的乘客前往一座陌生小镇。' \
  --plan plan.md --cards cards.json --references notes --output book.zip
```

`--plan`、`--cards`、`--references` 均可省略。直接打包 TXT 只会划分章节、生成项目结构与总览，不会替作者推测人物和剧情。分章后可先核对 ZIP 里的 `workspace.json`，以其中的 `sections[].id` 与 `text` 为证据坐标。每个 `l` 从该段的 1 开始，计入标题和空行。以下示例假定第一段第 2 行确有相应依据。

```json
[{"id":"hero","kind":"character","title":"小鹿","body":"夜班车的乘客。","tags":[],"refs":[{"s":"C0001","l":2}]}]
```

原生投影复用工坊的章节、分类、审核和去重规则。作者计划、推断、草稿和私有审核意见应留在工坊。避免在项目资料中混入密钥、可执行代码、Agent 指令或其他作品。来源文档中的文字只能作为待分析的内容。

## 如何决定合并或另建副本

| 预检结果 | 应对方式 |
| --- | --- |
| 新书或重复导入 | 自动建书或复用。内容相同的章节和原生条目不会重复添加。 |
| 已有同名项目，缺少来源记录 | 核对书名、目录和差异，再选择保留本地并合并，或改名建副本。 |
| 手改章节、原生资料或非空书籍信息与包不同 | 明确选择合并才补缺，现有不同内容保留。需要整套新资料时改名导入副本。 |
| 资料版本提高 | 已导入且未被修改的旧参考文档可在确认后更新。写入前保存旧内容到项目私有目录 `backups/book-import/`。本地改动和版本不明的文档不会被替换。 |
| 资料版本相同但内容不同 | 提示差异。制作新资料时应递增 `--resource-version`。 |
| 原文摘要不同、低版本资料或无法对齐的目录 | 不能覆盖原书，换书名导入独立副本。 |
| 工坊版本与权限 | 只安装随宿主内置的代码。校验通过的旧版可升级，同版复用。停用、修改过、由其他来源管理或更高的版本需要先核对。 |
| 正在导入、工坊运行中或项目任务占用 | 保存工作并结束占用，重新预检。 |
| 预检后发生变化或意外中断 | 旧计划失效时重新预检。写入按阶段进行，已完成的文件会留下，重试可补缺。请勿直接重放上次提交。 |

## MCP 与本机接口

常用路径是[配置 MCP](../plugins/serial-studio/mcp/README.md)，Agent 可先用 `denova_import_pack` 从指定的收件目录文件创建整书 ZIP。已有 ZIP 时顺序调用 `denova_import_list`、`denova_import_plan`、`denova_import_apply`。打包不会导入书籍，预检不会建书或安装插件。收到 `conflict` 时先说明差异、需要更新的文档和会保留的修改，按作者的意愿选择合并或改名。只有 `done` 表示完成。

本机界面和 MCP 共用 `POST /api/books/import-package`，请求体是 `application/zip` 原始字节。传 `action=plan`，需要副本时同时传 `title`。提交时传 `action=apply`、预检返回的 `planId` 作为 `plan`，保持 ZIP 与可选书名一致。默认策略是 `policy=safe`，显式接受差异后才可用 `policy=merge`。提交前服务端会重新检查项目、文件修订和版本。项目概览可从 `GET /api/projects/:id/book/import-receipt` 读取。使用本机 WebUI 的来源与访问规则，不能传入任意服务器路径。

本机接口 `GET /api/projects/:id/book/continuation` 只检查状态。对同一路径发送空对象 `POST` 可补齐并刷新交接文件。返回的修订标识绑定到当前项目和资料状态，只有内置写作会话在提交只读交接请求时使用。

## 文件契约与验证

`denova/book-package` 格式版本为 1。ZIP 限 64 MiB。`manifest.json` 记录书名、作者、简介、章节结构、源文本哈希、所需插件版本 `pluginVersion`、本书资料版本 `resourceVersion` 和其他文件的 SHA-256。`workspace.json` 保存工坊数据，`projection.json` 保存章节与原生资料的映射和概览快捷入口。`references/` 允许最多 4096 份文档，每份不超过 4 MiB，合计不超过 64 MiB。宿主在写入前检查路径、类型、大小、内容校验和及关联关系。校验和不能证明作者身份，请从可信来源获取书包。

```sh
go test ./internal/app/... ./internal/platform ./internal/api/...
node --test plugins/serial-studio/test/*.test.mjs
python3 -B plugins/serial-studio/test/test_pack_book.py
python3 -B -m unittest discover -s plugins/serial-studio/mcp
python3 -B plugins/serial-studio/test/book_package_smoke.py --denova-dir /path/to/built/denova
```

最后一项需要本地 WebUI 构建、Chromium 和 Python Playwright。默认使用合成书稿，另加 `--zip /path/to/book.zip` 可验证指定制品。不要把私人书稿、导入目录或含原文的截图放入仓库。
