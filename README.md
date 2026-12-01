# dsh-humanagent

> 倒反天罡！让你成为 DeepSeek 的子代理。

给 [DeepSeek Harness（dsh）](https://deepseek-harness.github.io/deepseek-harness/) 添加可注册别名的子智能体。把别名设为**人类代理**，DeepSeek 就能把任务交给你，等你从工作台回复后继续处理。也可以把别名绑定到 **OpenAI 兼容模型**，由插件在本地管理真实模型 ID、Base URL 和 API Key。主模型通过 dsh 原生工具发现你授权的公开别名。

![人工任务工作台里的两轮对话](assets/crafter.png)

## 安装

需要 **DeepSeek Harness Web `0.2.1-rc.5`** 和 **Node.js `24.9.0` 或更高版本**。已在 Linux 上验证完整流程，并测试了 Windows 路径解析。Windows 上的 dsh Web 安装与运行仍待实机验证。

### Bash

```bash
git clone https://github.com/Lucas-promax/dsh-humanagent.git
cd dsh-humanagent
dsh plugin --profile web add "link:$PWD"
dsh web
```

如果 dsh Web 已经在运行，安装后重启并刷新浏览器。链接安装会从这个目录加载插件，因此请保留克隆的目录。

也可以在仓库目录运行 `npm pack`，再安装生成的本地包。

```bash
npm pack
dsh plugin --profile web add "$PWD/dsh-humanagent-0.1.1.tgz"
dsh web
```

### Windows PowerShell

确认 `dsh --version` 和 `node --version` 可以运行，再打包并安装到 `web` profile。

```powershell
git clone https://github.com/Lucas-promax/dsh-humanagent.git
Set-Location dsh-humanagent
npm.cmd pack
$package = (Resolve-Path '.\dsh-humanagent-0.1.1.tgz').Path
dsh plugin --profile web add "$package"
dsh web
```

## 配置代理

1. 打开 **插件 → 已安装插件 → dsh-humanagent**。默认提供一个名为 `anonymous` 的人类代理，可以重命名或注册其他别名。使用外部模型时，执行方式选择「隐藏模型路由」，填写真实模型 ID、API Key 和 Base URL。Base URL 填到接口前缀，例如 `https://example.com/v1`。
2. 打开 **插件 → 子智能体**，开启「允许 Agent 为子智能体选择模型」。在 **Registered aliases** 下勾选允许委派的别名并保存。这份授权会在**新会话**生效。
3. 新建会话，例如发送「请把写一段短故事的任务委派给 `anonymous`」。主模型通过 dsh 的 `list_subagent_models` 查询授权的别名，再用 `subagent` 发起委派。普通模型仍可在 dsh 自带的「模型」设置中管理。

## 处理人工任务

- **接收通知**。dsh 页面顶部会显示请求，点「前往工作台」即可跳到对应任务，并优先复用已经打开的工作台。也可以从插件页进入。
- **查看上下文**。左栏按别名分组，每个子代理会话可独立切换，右侧按时间展示请求和回复。重启后可继续查看历史。
- **归档会话**。在左栏单独或按别名批量归档已处理的会话，从底部的「已归档会话」搜索或还原。原子代理收到新任务时，会话自动回到活跃列表。
- **查看附件**。请主模型调用 `subagent_with_attachments`，转交最近一条用户消息中上传的图片和文件，最多 40 个、合计 24 MiB。图片可预览，文件可下载。普通文本委派里的本地路径，可以在工作台右上角 **工具 → 本地文件查看器** 打开。
- **查看工作区文件**。可输入绝对路径，或以当前会话工作目录为基准的相对路径。支持常见图片、UTF-8 文本和带 BOM 的 UTF-16 文本，HTML 显示源码。文本预览最多 1 MiB，图片最多 24 MiB。
- **打开终端**。在活跃会话右上角选择 **工具 → 终端**，即可在会话的工作目录使用交互式 Shell。终端以运行 dsh 的账号执行，可以把选中的文本或最近的输出插入回复草稿。在插件详情页可以关闭终端工具。
- **语音输入**。在回复框旁点击麦克风或按 `Alt+V`。中文转写会填入草稿，由你确认后发送。需要浏览器支持 Web Speech 语音识别并授予麦克风权限，转写服务由浏览器提供。
- **提交回复**。默认 `Enter` 发送、`Ctrl+Enter` 换行。在插件详情页的「工作台偏好」可交换快捷键，也可选择浅色、深色或跟随系统。工作台默认浅色，工具开关在「工作台工具箱」。

如果主模型找不到别名，请检查插件是否启用、别名是否已勾选，并确认使用的是保存授权后新建的会话。原生委派和续聊机制见 [dsh 子智能体文档](https://deepseek-harness.github.io/deepseek-harness/reference/subsystems/subagent)。

## 本地数据

数据位于 dsh 的数据目录 `${DSH_HOME}/humanagent/`。

| 文件 | 内容 |
| --- | --- |
| `agents.json` | 代理别名和真实路由配置。API Key 以明文保存。Unix 平台使用 `0600`，Windows 文件访问由所在目录的 ACL 管理。 |
| `history.sqlite` | 人工任务历史和会话归档状态。附件本体由 dsh 管理，重启前未回复的任务会显示为已中断。 |
| `settings.json` | 工作台配色、回复快捷键和工具开关。 |

工作台复用 dsh Web 的登录状态。配置文件和任务历史适合留在本机。手动修改 JSON 后需要重启 dsh Web。

## 开发与检查

插件后端使用 Node.js 内置模块。浏览器终端使用随插件打包的 xterm.js 6.0.0，可直接在仓库目录运行测试和检查打包清单。

```bash
npm test
npm pack --dry-run
```
