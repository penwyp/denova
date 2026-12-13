# 用 MCP 导入 Denova 整书包

这个本地工具让 Agent 把指定的原稿与资料打成整书 ZIP，预览导入结果、判断是否有冲突，再把同一份整书包交给 Denova。已有整书 ZIP 可跳过打包。它和首页导入按钮使用相同的版本检查、项目锁和写入逻辑。用图形界面导入时无需配置 MCP。

## 一次性配置

1. 启动支持 `/api/books/import-package` 的 Denova WebUI。记下**后端**端口，默认是 `7789`。原版 0.9.0 没有此接口。
2. 在本机创建一个专用于收件的目录。放入准备好的整书 ZIP，无需解压。需要打包时，放入原稿或导出的 `workspace.json` 及要附带的资料。请将收件目录与受信任的工具目录分开。
3. 准备 Python 3.9 或更高版本，脚本仅依赖标准库。将下面的脚本、收件目录和端口换成实际值。以 Codex CLI 为例，运行一次以下命令，随后打开新会话。

```sh
codex mcp add denova-import -- python3 -B /path/to/denova/plugins/serial-studio/mcp/server.py --directory /path/to/inbox --port 7789
```

其他 MCP 客户端使用 `stdio` 传输，命令填 `python3`，参数依次为 `-B`、`server.py` 的绝对路径、`--directory`、收件目录的绝对路径、`--port` 和后端端口。脚本不监听网络端口。

打包还需要 Node.js 20 或更高版本，并保留仓库中 `plugins/serial-studio/` 的完整目录结构。列出、预览、提交已有 ZIP 只需 Python，无需安装 Node.js。

## 给 Agent 的任务示例

> 请检查收件目录中的 book.zip，告诉我将创建或合并哪本书、需要安装或升级的插件、各类资料的数量。无冲突时直接导入。遇到冲突时列出受影响的内容，等我决定保留本地修改还是另建副本。

| 工具 | 调用参数 | 用途 |
| --- | --- | --- |
| `denova_import_list` | `{}` | 列出收件目录的 ZIP 候选文件。超过 100 个时把 `nextAfter` 作为下一次的 `after`。 |
| `denova_import_pack` | `{"source":"workspace.json","file":"book.zip","description":"夜班车上的旅程","resourceVersion":"1.0.0"}` | 仅在收件目录新建整书 ZIP。成功返回 `packed`，随后预览该 ZIP。 |
| `denova_import_plan` | `{"file":"book.zip"}` | 检查插件版本、整书资料版本、章节和资料，返回状态与 `planId`。可传 `title` 预览另一书名的副本。 |
| `denova_import_apply` | `{"file":"book.zip","planId":"上一步返回的值"}` | 保持原文件和书名参数不变，提交已检查的计划。由宿主再次核对内容和目标项目。 |

- `ready` 表示可以按已授权的计划执行。`done` 才表示导入完成。
- `conflict` 表示有需要确认的差异。先核对 `conflicts` 和更新数量 `counts.update`。确认保留本地修改、补入缺项并备份更新未改动的旧文档时，在提交参数中增加 `"policy":"merge"`。要创建副本，改用不同的 `title` 重新规划并提交。
- `busy` 表示资源正被占用。等待占用结束后重新规划。`blocked` 时核对错误码，插件冲突需先在资源中心处理，另取书名无法解决插件冲突。
- `stale`、`partial` 或连接中断后，先检查项目并重新规划，不自动重复写入。`invalid` 时检查包格式和目标名称。

## 从新书原稿打包

只需要原稿、书名、单行简介和新文件名。下例还提供了已整理的人物卡、大纲和两份资料。Agent 应明确列出要装入的资料文件。

```json
{
  "source": "原稿.txt",
  "file": "旅程-1.1.0.zip",
  "description": "小鹿坐上了最后一班夜车。",
  "title": "旅程",
  "author": "示例作者",
  "resourceVersion": "1.1.0",
  "cards": "cards.json",
  "plan": "plan.md",
  "references": ["设定.md", "时间线.tsv"]
}
```

- `source` 支持 UTF-8 的 `.txt`、`.md` 或工作区 `.json`。工作区自带书名、作者、卡片与大纲，使用它时省去 `title`、`author`、`cards`、`plan`。
- 原稿会自动拆分卷章。打包工具只装配已有内容，人物、设定和大纲由作者或 Agent 预先整理。`cards.json` 使用工作区 `cards` 数组格式。例如，`[{"id":"hero","kind":"character","title":"小鹿","body":"乘客。","tags":[],"refs":[{"s":"C0001","l":2}]}]` 表示依据第一章第 2 行的人物卡。
- `resourceVersion` 为整书资料版本，默认 `1.0.0`。资料修订后使用更高的三段数字版本和新文件名。插件版本由打包工具读取。
- `description` 最长 512 字符。原稿或工作区上限 64 MiB，卡片 32 MiB，大纲 `.md` 或 `.txt` 上限 4 MiB。最多附带 256 份 `.md` 或 `.tsv` 资料，单份不超过 4 MiB，含自动生成的概览合计不超过 64 MiB。

## 直接用命令行核对

```sh
# Optional when a ZIP is already available
python3 -B server.py --directory /path/to/inbox pack 原稿.txt book.zip --title 旅程 --description 夜班车上的旅程 --cards cards.json --plan plan.md --reference 设定.md --resource-version 1.0.0
python3 -B server.py --directory /path/to/inbox list
python3 -B server.py --directory /path/to/inbox plan book.zip
python3 -B server.py --directory /path/to/inbox apply book.zip --plan 'PLAN_ID'
```

在 `plan` 和 `apply` 两步都加上同一个 `--title '新书名'` 可建立副本。需要保留已有编辑时，给 `apply` 加上 `--policy merge`。命令行会输出 JSON，脚本调用方应按 `status` 判断是否需要用户选择。

## 数据边界和测试

工具仅处理收件目录直属的普通文件，拒绝子目录、符号链接和路径跳转。打包在本机临时目录中完成，不覆盖已有文件。ZIP 上限 64 MiB。预览和提交时，书包仅发送到本机 `127.0.0.1` 上配置的 Denova 后端，不经过代理，不跟随重定向。工具结果会交给 Agent 的客户端，可能包含文件名、书名和冲突条目名称。返回值省略本机工作区路径、书籍简介和小说正文。不要把不相干的压缩包放在收件目录中。

运行 `python3 -B test_server.py` 可验证协议、打包和重打包、受限文件访问、提交参数、冲突反馈和失败处理。测试使用隔离的本地 HTTP 服务与合成数据。
