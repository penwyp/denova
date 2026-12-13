# 连载工坊 · Serial Studio

## 首次导入整书包

使用本仓库新版 Denova，进入「书籍管理」点击「导入整书包」，选中整书 ZIP 即可。新书无冲突时会自动安装或复用连载工坊 1.3、建书、恢复正文、资料库、工坊工作区和参考文档。无需解压、单独安装插件或预先创建项目。导入后在「整书概览」点击角色、设定、资料、工坊或写作入口。

已有工作请先保存。导入器会核对资料和插件版本，遇到冲突可以选择保留本地并合并，或更名导入副本。详见[整书包制作与升级规则](../../docs/book-package.md)和[可选的 MCP 自动导入](mcp/README.md)。只导入、导出或审核时不需要模型。

## 单独安装插件和导入旧工作区

以下步骤供使用原版 0.9.0 或只持有旧 workspace.json 的用户使用。整书包导入可以跳过本节。

1. 使用已有的插件 ZIP，或在当前仓库根目录执行以下命令。打包器需要 Python 3.9 或更新版，采用当前检出的 SDK 和许可证。

   `python3 plugins/serial-studio/pack.py`
2. 在 Denova 的「资源中心 → 添加资源 → 本地文件」选择 `plugins/serial-studio/dist/serial-studio.zip`。检查清单里的 ID 是 `penwyp.serial-studio`，生成安装计划并安装扩展。
3. 确认授权。工坊私有资料使用 `assets.read` 和 `assets.write`，原生章节使用限于 `chapters/` 的 `project.content.read`、`project.content.write`，角色和设定使用 `library.read`、`library.write`。只有模型功能需要可选的 `agents.run`。从 1.1 更新时请重新检查权限，保留插件数据。
4. 建立空白**书籍**项目。整本小说有分卷时推荐 **卷 → 章**。在「资源中心 → 插件与游戏 → 连载工坊 → 打开插件」选中这本书。一本书用一个项目。

## 导入一次工作区

1. 打开「工作区」，保留「同时导入 Denova 章节树、角色与设定」。当前仓库的宿主会自动识别结构。原版 0.9.0 需手选与目标书籍一致的结构，且无法预先列出无关章节，请务必使用空白项目。
2. 点「导入工作区或意见」，选解压后的 `workspace.json`。核对书名、结构、章节和条目数，再确认。等待出现完成提示，期间不要编辑或关闭。原版 0.9.0 逐条写入资料库，整书可能需要数分钟。
3. 在 Denova「写作 → 作品大纲」打开章节，在「资料库」查看角色、世界、地点、势力、物品等。若原先已打开书籍，重新进入该项目刷新目录。在工坊「续写 → 恢复草稿」取回已保存的工作稿。
4. 已用 1.1 导入过的项目，升级后直接点「补齐原生项目」。原生写入途中停止时也用这个按钮重试。若提示作者记录未完成，先用同一文件重试。仅核对来源和审核意见时，可在导入前取消原生导入。

### 对应关系和写入边界

- **书稿**使用原生 Markdown 文件、排序前缀和现有章节结构。选「章」会展平目录，选「卷 → 章 → 节」会为每章建立一节。多个版本按目录卡指定的正文还原，其他版本、附录、逐行证据保留在工坊。原文分段按 Markdown 排版，适配文件名时保留章内完整标题。
- **资料库**将同名角色档案、关系和经历汇总。大量低频名字和设定按卷或主题归组，可按关键词查找。条目保留卡号及原文行号。导入时采用修订内容，退回的卡跳过。仅当一条资料的所有组成卡都已通过时，才默认启用这条资料。待审条目仍可在资料库中查看、修改和启用。规划、写作任务、草稿和审核意见单独保存在工坊。
- **已有内容**按章节路径和资料 ID 保留本地编辑，只补缺项，不会持续双向同步。不同 ID 同名、章节结构冲突或无法安全区分改名章节时停止。原生章节逐个写入，资料按批次提交，整本书没有跨库事务。「还原上次资料」只回滚一次工坊资料和审核，不会删除已导入的原生内容或回退作者记录。
- **同源重导**保留本地审核。已审卡发生变化、作者记录冲突、来源不一致时会停止。若要还原另一个版本，请选择空白书籍。迁移后先验证再清理原项目。

### 审阅和迁移

- 按篇、类别、审核状态筛选，或输入编号、人名、行号。点证据可查看上下文。「搜索原书」按原文字面查找，回车向后，Shift+回车向前。引用材料可能包含不可信指令，加入写作请求前请阅读上下文。
- 修订卡片后可通过、退回或存为待审。已通过的卡可手动加入本场硬条件或用于接新章。用「导出审核意见」生成 `review-notes.json`，在另一端用同一导入入口合并。同一书稿和卡片目录才能合并，冲突时保留本地决定。意见包仍含卡名、引证位置、意见和修订。
- **换设备时**，保存后暂停编辑。在本仓库宿主上完成过原生还原后，可点「导出含原生编辑的工作区」。它将当前项目所有可见章节文本、资料库文字、标签、关键词和启用状态与工坊记录打包为一个 `workspace.json`。在相同结构的新书中导入，优先使用这份快照。目标书籍需要相应的资料分类。原生空目录、图片、历史版本、加载策略、应用设置、会话和密钥不迁移。
- 「仅导出工坊」保存原书、资料、审核、已保存的草稿及候选、作者规划、定稿、分支和本地发布记录。用它在新项目恢复时会根据工坊资料重新生成原生内容，原生编辑不随包迁移。原版 0.9.0 仅支持这种导出，另请备份本机项目。
- 单个工作区文件最大 64 MiB，章节最大 512 KiB，单个资料写入请求最大 1 MiB。完整文件含原稿和私人记录，请妥善保存。

### Portable workspace format

Use UTF-8 JSON with `format` set to `serial-studio/workspace` and `version` set to `1`. See the runnable [fixture](test/bundle_smoke.py) and [validator](src/bundle.mjs). Sections preserve line endings. The SHA-256 of the UTF-8 concatenation of all section texts is `sourceHash`. Each section has a consecutive one-based `start`. Each card has a stable `id` and a list of references `{s, l}` naming a section ID and an absolute one-based line. Multiple source editions may be represented by separate sections with distinct IDs. When producing a new bundle, use `reviews: {}` and omit `studio` to seed a project with its plan. Export a workspace from the plugin to include saved author records.

To transfer decisions, export review notes from **Workspace** and load the file in the matching workspace with **Import**. Only new decisions are merged. Export a complete workspace to restore a project on a new machine. Restore in a blank project, open **Write** and resume the saved draft. An import without `nativeCopy` projects the source and review cards into native chapters and library entries. **Export with native edits** on this fork includes current chapter text and library fields in a checksummed `nativeCopy` snapshot. Restore it to an empty book with the same layout and categories. The released 0.9.0 host requires manual layout selection on import and supports studio-only exports. Keep separate backups of images, version history and application settings.


### 接入模型

在宿主的模型设置里添加端点和配置。以 [DeepSeek 官方说明](https://api-docs.deepseek.com/zh-cn/) 为例，本次验证采用 OpenAI Chat Completions 协议、服务地址 `https://api.deepseek.com`、模型 ID `deepseek-flash`，显示名可填 DeepSeek V4.1 Flash。显示名只用于挑选配置。服务端别名指向的版本可能变化。密钥只交给宿主，避免写入插件、书稿或 Git。

点击「生成候选」发起一次新的宿主助手会话。预览请求展示本次用户输入，宿主会额外提供系统指令，按自身规则留存请求和回复。流式连接中断时查同一次运行，放弃或停止不会自动重发。网络失败时，先确认上一次是否已计费。没有可用模型也可以预览、复制指令，粘贴外部候选或独立写作。

## 从原书到下一场

1. **核对目录。** 「大纲 → 导入书稿」在本地拆分 TXT 或 Markdown。单文件上限 32 MiB，支持 UTF-8、GB18030 和可识别的 UTF-16。导入同时将最后一个条目放入工作稿。自动分卷根据卷名、章号重置推测。若是无编号大篇，直接填入各篇首章在文件中的序号。纯粹的篇名、作者通知、书介等可填入排除栏。两个输入都从 1 开始，用逗号分隔。分章有误时先校正副本中的独立标题行，保留原件。
2. **核对范围再提取。** 点「更新清单」和「复制取样清单」。排除后按顺序选前 10、中间连续 20、末 10，并补每卷首尾。中间窗起点是 `max(1, floor((N-20)/2)+1)`，重合只处理一次，保留各项理由和原序号。短书可能全部入选。排除卷首后取该卷下一个保留章节。
3. **取证。** 确认后仅提交入选章节的标题和正文，单批至多 16 个片段、16,000 个正文字符，长章完整分段。模型给出提纲和原句编号，插件核对编号并从原稿取引文。空章只保留标题。已完成批次按输入摘要缓存，再次执行会复用。更换模型不会清掉已有缓存。摘录能定位来源，提纲涉及的因果、归属和未写部分仍需作者复核。导出 Markdown。作者规划单独保存和导出，不进入提取、续写或读者文本。
4. **写作。** 切到「续写」，选中断点所在章，工作稿只留到断点。衔接片段默认跟随末尾 1,200 字符，可独立修改至 4,000 字符。填视角、目标、硬条件和停笔动作，勾选需要的旧章证据，先看「预览请求」。只想推演或审读时选择对应任务，结果不能直接采纳成正文。
5. **校对。** 续写只追加，末段改写需要匹配文末。最多留 5 份候选作对照。正文或条件变化后要重读旧候选，手改核实或重新生成。采纳只改工作稿，可在正文未变且没有新候选时撤回。存草稿保留一份工作稿和对照，恢复为独立副本。整本导入文件、撤回操作和线索勾选不会随草稿恢复。
6. **定稿。** 核对标题、完整正文、承接版本与故事线。证据原句在章节内须唯一。区分已发生、角色转述、待兑现、作者密底。确认定稿后可导出单章 TXT。「接新章」以当前末段衔接，刚确认且内容未改时自动承接该版本。查找只沿承接链，过滤密底和过期版本，只有手动勾选的证据进入写作请求。没有自动识别视角人物是否知情，发送前请人工核对。
7. **修订与预览。** 从已有版本「取回修订」可保持同一章身份。「从此分叉」在独立故事线写新章。主线修订后相关后继版本会提示复核。只有显式标记已发布的主线版本进入本地读者预览，已发布版本在下一次手动替换前保留。没有外部平台投递，也没有面向真实读者的账号系统。

### 写入和恢复

- 「项目章节」按相对路径读取已保存的 `chapters/…md` 或 `.txt`。先保存并关闭宿主编辑器，避免另一处仍有未保存输入。只有工作稿仍以原正文开头，才可确认追加差额。写前重新读版本，提交时再次校验。遇到冲突，先复制工作稿，再重读对照。此功能不会替换标题、改写原有段落或撤回已落盘的写入。
- 单个私有 JSON 文档和项目章节上限 512 KiB。定稿写入新文档，索引单独按修订号更新，正文及证据有 SHA-256 校验。多窗口冲突时保留已有资料。协议提供完整性检查，无法替代备份、访问控制或平台发布回执。删除项目或插件数据前另存全文、作者规划、提纲和交接笔记。
- 同一导入文件按文件摘要与章节位置识别。外部文件内容改变后重新导入会产生新身份。修订已发布章节用「取回修订」。读者排序依据各章首次定稿顺序。这个视图用于作者校稿，拥有项目权限的人仍可进入作者界面。

## Development and verification

Build from the checkout root with `python3 plugins/serial-studio/pack.py`. The ZIP contains the static panel, the host SDK, both locales and the license. Test fixtures and personal configuration are excluded. The integration test starts a temporary host and an isolated local streaming model. It requires Python Playwright, Chromium and an extracted Linux x64 WebUI distribution.

```sh
cd plugins/serial-studio
node --test test/*.test.mjs
python3 pack.py
python3 test/host_smoke.py --denova-dir /path/to/extracted/denova --zip dist/serial-studio.zip
python3 -B test/bundle_smoke.py --denova-dir /path/to/extracted/denova --zip dist/serial-studio.zip
python3 -B test/native_smoke.py --denova-dir /path/to/built/fork --zip dist/serial-studio.zip --require-native-export
```

Open Resource Center, install the generated ZIP, select a project and optionally select a configured model. Use **Outline** to inspect the chapter sample before sending prose. **Write** keeps candidates separate until acceptance. Confirm an edition before marking it published for the local **Reader**. Author notes, rejected variants and private branches stay out of the reader view. The host may retain model sessions. Use a separate project per book.
