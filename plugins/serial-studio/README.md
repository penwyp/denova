# 连载工坊 · Serial Studio

适用 Denova WebUI 0.9.0 的独立插件。给长篇作者一处工作稿、一张按卷核对的取样清单、一册带证据的版本记录和一份只看主线已发布章节的本地读者预览。插件使用 Denova 原生模型配置和项目私有文档。无需修改宿主或自建转发服务。

## 安装

1. 使用已有的插件 ZIP，或在当前仓库根目录执行以下命令。打包器需要 Python 3.9 或更新版，采用当前检出的 SDK 和许可证。

   `python3 plugins/serial-studio/pack.py`
2. 在 Denova 的「资源中心 → 添加资源 → 本地文件」选择 `plugins/serial-studio/dist/serial-studio.zip`。检查清单里的 ID 是 `penwyp.serial-studio`，生成安装计划并安装扩展。
3. 必需的 `assets.read`、`assets.write` 用于当前项目的插件私有记录。使用模型时选 `agents.run`。若只需本地 TXT、Markdown 导入和导出，无需项目正文权限。读取项目章节需 `project.content.read`，向原文件追加再选 `project.content.write`。范围限于 `chapters/`。
4. 在「资源中心 → 插件与游戏 → 连载工坊 → 打开插件」选中书籍项目，按需选择已配置的文本模型，再打开连载工坊。每本书使用独立项目，避免混入其他书的定稿或作者规划。

## 还原与审阅工作区

1. 安装插件后打开一个空白书籍项目。在「工作区 → 导入工作区或意见」选解压后的工作区 JSON，检查书名、资料量和来源摘要，再确认。导入和审核无需模型。原稿在项目的插件私有文档中，不会自动写入宿主的章节目录。
2. 按篇、类别、审核状态筛选，或输入编号、人名、行号等。空格分开的词须同时命中。点证据查看该行及上下文。「搜索原书」按原文字面查找，回车向后，Shift+回车向前。导入内容可能含有不可信的指令，引用到写作请求前请阅读上下文。
3. 在卡片上修订或写意见，再通过、退回或存为待审。修订后能查看原记录。已通过的卡可手动加入本场硬条件或用于接新章。点「续写 → 恢复草稿」可取回包中已保存的工作稿。
4. 交回审核结果用「导出审核意见」。另一端在同版本工作区用同一入口选 `review-notes.json`。原稿和卡片目录摘要须都匹配。有冲突时保留本地决定，提示跳过条数。意见包省略原稿和工作稿，仍含卡名、引证位置、意见和修订，请留意敏感内容。
5. 换设备前先保存草稿、作者规划和审核，再点「导出工作区」。导出包括资料、审核、已保存的草稿及候选、作者规划、定稿、分支和本地发布记录。临时输入、抽样缓存、宿主章节目录、模型会话、密钥和应用配置不随包迁移。完整包包含原稿和私人记录，请妥善保存。

工作区文件上限 64 MiB，压缩后分块保存。初次载入需要足够的宿主存储。不同来源请新建项目。同源整包重导会在确认后替换资料和审核。「还原上次资料」只回滚一次资料和审核，不回退草稿、作者规划与定稿。导入作者记录时只补缺项，相同项跳过，已有不同内容会触发冲突。传输中断可用原包重试。导出后请在空白项目验证能否恢复，再清理旧项目。

### Portable workspace format

Use UTF-8 JSON with `format` set to `serial-studio/workspace` and `version` set to `1`. See the runnable [fixture](test/bundle_smoke.py) and [validator](src/bundle.mjs). Sections preserve line endings. The SHA-256 of the UTF-8 concatenation of all section texts is `sourceHash`. Each section has a consecutive one-based `start`. Each card has a stable `id` and a list of references `{s, l}` naming a section ID and an absolute one-based line. Multiple source editions may be represented by separate sections with distinct IDs. When producing a new bundle, use `reviews: {}` and omit `studio` to seed a project with its plan. Export a workspace from the plugin to include saved author records.

To transfer decisions, export review notes from **Workspace** and load the file in the matching workspace with **Import**. Only new decisions are merged. Export a complete workspace to restore a project on a new machine. Restore in a blank project, open **Write** and resume the saved draft. Workspace data stays in plugin storage. Keep separate backups of native chapters, model profiles and other host settings.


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
```

Open Resource Center, install the generated ZIP, select a project and optionally select a configured model. Use **Outline** to inspect the chapter sample before sending prose. **Write** keeps candidates separate until acceptance. Confirm an edition before marking it published for the local **Reader**. Author notes, rejected variants and private branches stay out of the reader view. The host may retain model sessions. Use a separate project per book.
