# Connect WorkBuddy

> 把 **WorkBuddy / CodeBuddy** 的模型接进 **VS Code Copilot Chat** 的模型下拉框。
> 每个账号单独成组（`WorkBuddy · 账号名`），和 Copilot 自带的模型组在同一个下拉框里。

装好扩展、浏览器里登录一次即可 —— 不用起服务、不用填接口地址、不用手抄模型名，
也不需要 WorkBuddy 桌面客户端。

**[📦 下载最新版本](https://github.com/a2689307431/vscode-connect-workbuddy/releases)** ·
[安装](#安装) · [首次使用](#首次使用) · [常见问题](#常见问题)

---

## 它是什么

一个 VS Code 扩展。它通过官方的 `languageModelChatProviders` API，把 WorkBuddy 的模型
注册成 Copilot Chat 里的原生模型 —— 所以 `@workspace`、`#file`、Agent 模式、自定义指令、
MCP 工具全都能照常使用，因为它们用的是 Copilot 自己那一套。

模型在下拉框里**按账号分组**（`WorkBuddy · 账号名`），切换分组即可 ——
如果你有 Copilot 订阅、本来就有 GPT / Claude 等模型，它们会和 WorkBuddy 的分组并列
在同一个下拉框里。

这和「起个 HTTP 服务、让你手动填 baseURL」的同类项目不是一回事：你不需要知道端口，
也不需要改任何配置。

## 它能做什么

| 能力 | 说明 |
|---|---|
| **混入 Copilot 工作流** | `@workspace`、`#file`、Agent 模式、自定义指令、MCP 工具都能用 |
| **补全照旧** | 代码补全（灰色幽灵文本）仍由 Copilot 提供，**装本扩展不影响** |
| **同一个下拉框** | 每个账号单独成组，和 Copilot 自带的模型组并列在一个下拉框里 |
| **国内站 + 国际站** | 两个区域的账号可以同时登，各自成组；国际站有 GPT / Gemini / Grok 等模型 |
| **多账号** | 登录多个账号，模型按账号分组，可选默认账号 |
| **自动换号** | 选中账号积分用尽 / 被限流时，自动改用其它可用账号并告诉你原因 |
| **实时上下文用量** | 底部 token 进度条来自服务端真实用量，不是估算 |
| **思考过程** | 推理链显示成可折叠的一整块，并支持**思考档位**省钱 |
| **积分倍率** | 每个模型名后括着倍率（`×0.11` / `×0`），钱包里有完整一览 |
| **状态栏余额** | 当前账号剩余积分常驻右下角，切模型即刻跟随 |
| **钱包** | 账号池总览 → 单账号明细（积分包、到期时间、冷却状态） |
| **每日签到** | 一条命令给所有账号（两个区域）签到，支持每天自动签 |
| **OAuth 登录** | 浏览器点几下完成，凭据自动续期 |
| **图片输入** | 截图、设计稿可以直接粘贴 |
| **自动更新** | 扩展自己查 GitHub Release 并安装（不依赖商店） |
| **零依赖** | 不需要另装 Node.js，扩展会自己找可用运行时 |

### 和官方 CodeBuddy 插件的关系

腾讯官方有 [CodeBuddy 插件](https://marketplace.visualstudio.com/items?itemName=tencent-cloud.coding-copilot)，
功能更全，但定位不同：

| | 官方 CodeBuddy 插件 | 本项目 |
|---|---|---|
| 界面 | 自己的侧边栏面板 | Copilot Chat |
| 与 Copilot 自带模型混用 | 不行，要切面板 | 同一个下拉框（各自分组） |
| `@workspace` / Agent / MCP | 自己的一套 | 复用 Copilot 的 |
| 代码补全（幽灵文本） | ✅ 自己的 | ✅ **用 Copilot 自带的**，不受影响 |
| 多账号分组 / 积分 / 签到 | — | ✅ |

两者可以用同一个账号，**互不冲突**。

### 代码补全不受影响

Copilot 自带的**代码补全**（编辑器里灰色建议，按 Tab 应用）和本扩展**没有关系** ——
它由 GitHub Copilot 提供，用的是 Copilot 自己的补全额度，装不装本扩展都一样。

本扩展只替换**聊天**用的模型，补全仍然是 Copilot 的。

> 补全和聊天是两套独立的额度：补全是每月固定的免费补全次数，
> 聊天走 premium requests。本扩展只消耗 WorkBuddy 的积分，不碰 Copilot 的任何额度。

## 为什么不在应用市场

本扩展只在 GitHub 发布。它把 WorkBuddy 的服务当作 OpenAI 兼容端点接进编辑器，
这属于 Marketplace 不允许的类别，提交后会被下架、账号也可能被封。

所以源码全部公开、以 MIT 许可发布，任何人都能自行审阅和构建。
使用前请读[免责声明](#免责声明)。

---

## 安装

**前提**：VS Code **1.116.0+**、已装 **GitHub Copilot Chat**、一个 **WorkBuddy / CodeBuddy 账号**。

> **关于 Copilot 订阅**：本扩展只替换「聊天」用的模型，所以聊天不会消耗 Copilot 的
> premium requests。但**代码补全**仍然是 Copilot 的（免费额度也够日常用）。
> 换句话说：WorkBuddy 的积分用在聊天上，Copilot 的额度用在补全上，两条线互不干扰。
>
> 不需要手动装 Node.js。扩展按「设置里的 `nodePath` → 常见安装路径 → `PATH` →
> VS Code 自带 Electron」的顺序找运行时，低于 v18 的会被跳过。
> Insiders / VSCodium / Cursor / Windsurf 也支持。
>
> **macOS / Linux 用户**：从 Dock 或 Spotlight 启动的 VS Code 拿不到你 shell 里的
> `PATH`（只有 `/usr/bin:/bin:/usr/sbin:/sbin`）。所以扩展会主动去常见位置找
> node —— macOS 那边包括 Homebrew（`/opt/homebrew/bin`、`/usr/local/bin`）、
> MacPorts 和 nvm/fnm 的版本目录；Linux 包括 `/usr/local/bin`、`~/.local/bin`。
> 都找不到也不要紧，会自动退回 VS Code 自带的 Node（版本够用，只是启动稍慢）。
> 如果确实想指定，把 `connect-workbuddy.nodePath` 设成 `which node` 的输出即可。

**步骤**

1. 打开 **[Releases](https://github.com/a2689307431/vscode-connect-workbuddy/releases)**，
   下载最新的 `vscode-connect-workbuddy-x.y.z.vsix`
2. `Ctrl+Shift+P` → `Install from VSIX` → 选中文件
3. `Ctrl+Shift+P` → `Developer: Reload Window`

命令行：

```bash
code --install-extension vscode-connect-workbuddy-x.y.z.vsix --force
```

> ⚠️ **装完必须重载窗口。** 扩展换的是磁盘文件，但后台代理进程不会热更新 ——
> 不重载时界面是新的、跑的还是旧代码，「改了却没生效」通常就是这个原因。

**从 ≤ 0.7.8 升级**：扩展 ID 从那时的 `local.` 改成了 `connect-workbuddy.`，
VS Code 视为两个扩展。先卸载 publisher 显示为 `local` 的旧版，再装新版。
登录状态会自动迁移。

---

## 首次使用

### 1. 登录

首次启动右下角会提示未登录，点 **立即登录** → 浏览器里授权 → 回到 VS Code。
也可以随时执行 `WorkBuddy: 登录账号`，选择国内站或国际站。

> 凭据只存在本机 VS Code 数据目录，不上传任何第三方服务器。

### 2. 选模型

打开 Copilot Chat，点模型下拉框，最上面一排是**分组标签**。你现在登了几个 WorkBuddy
账号就有几组；如果还订阅了 Copilot，自带的模型也在同一排。

```
[ 分组标签 ]  WorkBuddy · 个人号    WorkBuddy · 公司号    （有 Copilot 订阅时还有 GPT · Copilot 等）
                              ↓ 选中「WorkBuddy · 个人号」后：
                ✓ ① 快速（hy4-flash-free · ≈×0.15）
                  ② 均衡（hy4 · ≈×0.5）
                  ③ 极致（hy4 · ≈×1）
                  DeepSeek-V4.1-Flash（×0.11）
                  DeepSeek-V4-Pro（×0.51）
                  GLM-5.4（×0.69）
                  Kimi-K3-1（×1.62）
                  ...
```

列表从你的账号动态拉取 —— 账号能用什么这里就有什么。
**每个模型名后面括着积分倍率**，同样长度的对话，贵的模型能花掉便宜的十几倍。

#### 倍率怎么读

| 写法 | 含义 |
|---|---|
| `（×0.11）` | 精确倍率：同一次对话消耗的积分是 ×1.00 模型的 0.11 倍 |
| `（×0）` | **免费**，不消耗积分 |
| `（≈×0.15）` | **档位预设**的名义价，不精确（见下） |

免费写 `×0` 而不是「免费」，是为了和 ×0.11 / ×1.62 直接比大小。

#### 档位预设（①②③）

列表最上面那几个带圈号的是**档位预设** —— 它们不是具体模型，而是「让服务端按档位挑一个」：

| 区域 | 预设 | 说明 |
|---|---|---|
| 国内站 | ① 快速 / ② 均衡 / ③ 极致 | **实测**：快速 → `hy4-flash-free`（免费）、均衡/极致 → `hy4` |
| 国际站 | ① Fast / ② Balanced / ③ Primary / ④ Max | 独立条目，**底层模型无法确定** |

⚠️ 这两类预设的**倍率都只是「名义价」，不是实际计费**：

- 国内「快速」标 ≈×0.15，实际走的是**免费**的 `hy4-flash-free`
- 国内「均衡」(≈×0.5) 和「极致」(≈×1) **落到同一个 `hy4`**

所以选预设时别按倍率算账，想精确控制花费就选下面的具体模型。
（国际站那四个的底层模型查不出来 —— `resp.model` 原样回显，规格比对也对不上倍率，
所以名字里只显示名义倍率，不猜。）

完整列表：**钱包 → 模型积分倍率一览**（按倍率排序，最便宜的在最上面）。
上游会调整倍率，以你看到的最新值为准；有促销时显示折后价，结束后自动恢复。

#### 国际站的免费模型

国际站的 `Deepseek-V4.1-Flash` 目前有 `Free now` 促销，**实测 `credit=0`（真的不扣积分）**。
但它是**每日免费配额**，`usage.quota` 里会给出 `percent` 和 `reset_at`（次日凌晨重置）。
配额用完后可能开始按 ×0.11 计费。

### 3. 调整思考档位

模型详情页里有 **思考模式**，但**档位因模型而异**，不是固定几档：

| 档位组合 | 例子（2026-12 国内站） |
|---|---|
| 停用 / 轻量 / 标准 / 极高 | `DeepSeek-V4.1-Flash`、`GLM-5.4`、`Kimi-K3-1` |
| 轻量 / 中等 / 标准 / 深度 / 极高 | `MiniMax-M4`、`Space-Bunny` |
| 轻量 / 标准 / 极高 | `GLM-5.3`、`GLM-5.3-Flash` |
| 停用 / 标准 / 深度 | `DeepSeek-V4-Pro`、`GLM-5.2` |
| 只有「标准」 | `HY4-Std`、`HY4-Flash`（这类模型不能调） |
| 没有档位 | `MiMo-V2.6-Pro`（不支持思考） |

档位含义：

| 档位 | 说明 |
|---|---|
| 停用 | 完全不思考，最省积分（仅部分模型支持） |
| 轻量 | 少量推理，速度快 |
| 中等 | 平衡 |
| **标准** | 默认值，日常改代码够用 |
| 深度 / 极高 | 更长的思考链，复杂任务更准，消耗明显更多 |

**思考产生的 token 和正文一样计费**，档位越高消耗越多 —— 这是「积分掉得比预想快」
最常见的原因。简单问答可以选「轻量」甚至「停用」。

> 档位数和默认值都来自上游模型目录。hover 到档位上有说明文字，默认选中的那个
> 标着「推荐日常使用」。
>
> 面板需要 VS Code **1.150+**。更早的版本会忽略这个设置，只能用上游默认档。
>
> 这个选择**跟着模型保存**。一旦你在某个模型上选过，后续升级插件也不会覆盖它。

### 4. 看上下文占用

聊天框底部显示当前会话 token 用量（如 `41/1M 个令牌`），随每轮对话增长。
数字来自服务端真实用量；Agent 模式下工具结果与图片同样计入。

---

## 多账号

### 自动换号

在下拉框里选了「193 的 deepseek」，而那个账号恰好积分用尽或被限流时，
扩展会**自动换到另一个可用账号**完成这次请求，并同时做三件事让界面和实际保持一致：

- 状态栏余额切到**真正在用的那个账号**
- 模型下拉框的账号跟过去（模型名不变）
- 弹一条提示说明**为什么换**：「暂时不可用（积分已用尽），已自动改用 xxx」

其它行为：

- 失败过的账号会**冷却**（限流约 1 分钟、积分用尽约 1 小时），期间请求直接走别的账号
- 冷却只记在内存，**重启 VS Code 即清空**，不会把已恢复的账号持续挡住
- 钱包里能看到哪些账号在冷却、还剩几分钟
- 同一组换号提示 10 分钟内只弹一次

**所有账号都不可用**时，报错会逐个列出各账号情况，让你一眼分清是限额还是封号：

```
账号被限制（HTTP 403）
193****5767：积分已用尽；大王：账号被限制；初見：请求过于频繁，请稍后重试
```

### 账号分组从哪来

VS Code 的下拉框只认它自己配置文件里的分组，扩展无法凭空创建。
所以扩展会往 `chatLanguageModels.json` 写「WorkBuddy · 账号名」这样的条目：

- 登录新账号或首次激活时自动同步
- 也可手动执行 `WorkBuddy: 按账号生成模型分组`（**写完要重载窗口**）
- 账号退出后，对应分组下次同步时清掉
- 改动前会留一份 `.workbuddy-bak` 备份；不想要分组就删掉，模型会退回平铺列表

**同时登了国内站和国际站时**，组名会带区域标识，避免同名账号混在一起：

```
WorkBuddy · 个人号            ← 只登了一个区域时保持简洁
WorkBuddy · 国内 · 初見       ← 两个区域都有账号时自动加区域
WorkBuddy · 国际 · 初見
```

> 为什么需要：账号 id 是按登录身份（uin）哈希出来的，**不看区域**。
> 同一个 uin 在国内站和国际站各登一次，两边算出来的 id 完全相同 ——
> 只按昵称命名会让两组重名，只按 id 过滤会让两边的模型串进同一个组。
> 所以组名和模型 id 前缀里都带上了区域。

---

## 积分与钱包

登录后右下角显示**当前所用账号**的剩余积分（如 `2,571 · 193****5767`）。

- 在模型下拉框里切账号/模型的那一刻就跟着换，不用先发一句话
- 悬停看账号名、最近到期时间、有没有积分快过期
- 点击打开钱包；余额接近 0 时状态栏变黄
- 默认每 5 分钟刷新（可调或关闭）

**钱包**（`WorkBuddy: 钱包（账号余额）`）分两级：

1. **账号池总览**：每账号一行，带余额、区域、连签天数、到期提醒、冷却状态，
   标题是合计积分。底部有「刷新全部余额 / 一键签到 / **模型积分倍率一览** /
   同步模型分组 / 登录新账号 / 检查更新 / 显示日志」
2. **单账号明细**：剩余合计、最早到期、30 天内会作废的部分、每个积分包的
   剩余/总量与重置方式。底部操作：
   「刷新这个账号 / 设为代理当前账号 / 只签到这个账号 / 复制明细」

「← 返回账号池」回上一级；Esc / 点列表外关掉整个钱包。

> 明细来自上游用量接口，和登录 codebuddy.cn 网页看到的数字一致。
> 国内站（codebuddy.cn）和国际站（workbuddy.ai）的账号在同一张表里。

## 每日签到

执行 `WorkBuddy: 每日签到`，依次给所有已登录账号签到，结果显示在通知里。
签到是**幂等**的，今天签过会直接提示「今日已签」。

想每天自动签：`"connect-workbuddy.autoCheckin": true`
（每天第一次启动 VS Code 时后台签一次；默认关闭，签到属于计费接口）。

## 自动更新

扩展自己实现更新（商店的自动更新对 vsix 扩展无效）：

- 启动时静默检查，每天最多一次（`connect-workbuddy.autoUpdate` 可关）
- `WorkBuddy: 检查更新` 或钱包里的「检查更新」可随时手动查
- 有新版本时状态栏末尾出现 `↑`，弹窗提供「立即更新 / 前往 Release / 跳过此版本」
- 下载后校验 SHA256（用 GitHub 对 Release 附件自动算的 digest），不通过则中止

> 装完**必须重载窗口**。

---

## 命令

| 命令 | 作用 |
|---|---|
| `WorkBuddy: 登录账号` | 浏览器登录。可选**国内站** / **国际站（WorkBuddy）** / **国际站（CodeBuddy）** |
| `WorkBuddy: 切换账号` | 选择默认账号（列表带剩余积分） |
| `WorkBuddy: 钱包（账号余额）` | 账号池总览 → 单账号明细 |
| `WorkBuddy: 每日签到` | 给所有账号签到（**两个区域一起**），已签的跳过 |
| `WorkBuddy: 按账号生成模型分组` | 写入「每账号一组」，需重载窗口 |
| `WorkBuddy: 刷新模型列表` | 权限或模型清单变化后重新拉取 |
| `WorkBuddy: 检查更新` | 立即查询新版本 |
| `WorkBuddy: 重置更新检查计时` | 清掉「每天只查一次」的计时（排查用） |
| `WorkBuddy: 显示日志` | 打开输出面板 |

## 设置

| 设置项 | 默认 | 说明 |
|---|---|---|
| `connect-workbuddy.proxyUrl` | 空 | 留空 = 自动管理（推荐）。填了则改用外部端点 |
| `connect-workbuddy.nodePath` | 空 | 代理用的 Node 路径，留空自动探测 |
| `connect-workbuddy.debug` | `false` | 输出面板打印详细日志 |
| `connect-workbuddy.hideLoginPrompt` | `false` | 启动时不再提示登录 |
| `connect-workbuddy.showCreditsInStatusBar` | `true` | 状态栏显示剩余积分 |
| `connect-workbuddy.creditsRefreshSeconds` | `300` | 积分刷新间隔（秒），最小 60 |
| `connect-workbuddy.autoCheckin` | `false` | 每天首次启动自动签到 |
| `connect-workbuddy.autoUpdate` | `true` | 每天最多检查一次新版本 |
| `connect-workbuddy.proxy` | 空 | **仅更新检查用**的网络代理，如 `http://127.0.0.1:7897`。留空自动探测 |
| `connect-workbuddy.apiKey` | `workbuddy-local-proxy` | 占位值，自动管理时**不用改** |

## 支持的平台

| 平台 | 状态 |
|---|---|
| Windows | ✅ 主要开发平台，完整验证 |
| macOS | ✅ 代码层面适配（路径 / 权限 / 子进程均有分支） |
| Linux | ⚠️ 可用但真机验证较少 |

WorkBuddy 没有 Linux 客户端，但本扩展不需要它（登录走浏览器 OAuth）。Linux 上注意：

- **凭据权限**：`vault/` 是 `0700`、文件 `0600`（明文 token，别用 root 跑）
- **无图形界面**：没有浏览器时会给出授权链接，可复制到别处打开

---

## 工作原理

```
VS Code Copilot Chat
        ↓  languageModelChatProviders（VS Code 稳定 API）
   本扩展  extension.js
        ↓  http://127.0.0.1:<随机端口>，进程内随机 Bearer token
   代理进程  proxy/workbuddy-proxy.mjs
        ↓  import lib/host-heartbeat-*.js（第三方模块，请求整形）
        ↓  HTTPS
   国内站 copilot.tencent.com / www.codebuddy.cn
   国际站 www.workbuddy.ai / www.codebuddy.ai
```

**为什么隔一层代理**：凭据刷新只能由单一进程完成（两个进程同时刷新会让对方的
refreshToken 失效）；子进程崩溃不影响扩展宿主；请求整形逻辑隔离在代理里便于随上游升级。

**两个区域的凭据完全隔离**（`vault/cn/` 与 `vault/global/`），模型清单各拉一份，
冷却状态按区域分开记。国际站有两个品牌域（`workbuddy.ai` / `codebuddy.ai`），
token 不跨域通用，所以按凭据自己的域名选网关。

代理只监听 `127.0.0.1`、端口随机、每次启动生成随机 Bearer token。
关闭 VS Code 时只结束自己拉起的那个进程。

### 数据放在哪

| 内容 | 位置 |
|---|---|
| 登录凭据 | `<globalStorage>/vault/<区域>/*.json`（明文 token，POSIX 0600） |
| 设备标识 | `<globalStorage>/dsh-home/.workbuddy-device.json`（64 字符随机盐，**不是凭据**） |
| 模型分组 | `<userDataDir>/chatLanguageModels.json`（改动前留备份） |
| 扩展状态 | `state.vscdb`（登录提示开关、自动签到日期、更新计时） |
| 下载的新版本 | 系统临时目录（下次升级前自动清空） |

---

## 常见问题

### 模型下拉框里没有 WorkBuddy

1. `WorkBuddy: 显示日志`，看有没有「已发现 N 个 WorkBuddy 账号」
2. 没有账号 → 执行 `WorkBuddy: 登录账号`
3. 代理起不来 → 看 `[proxy:err]` 那几行，通常是 Node 版本或权限问题

### 登录成功但账号数没增加

浏览器可能复用了旧会话，登回了上一个账号。换个浏览器或无痕窗口重试。

### 报 401 / 11217 / 未登录

凭据过期。执行 `WorkBuddy: 登录账号` 重新登录。
注意 `fetch failed` 是**网络层**错误，重登解决不了，见下一节。

### 日志里出现 `fetch failed`

通常是被网络层拦截。判断方法：浏览器能打开 `codebuddy.cn` 但扩展报 `fetch failed`
→ 优先怀疑代理软件的 TUN 模式或规则，其次怀疑 IPv6 解析问题。
换手机热点试一次即可定位。

### 回复里看不到思考过程

不是所有模型都有独立思考过程。上游是否返回 `reasoning_content` 由模型和服务端决定。
能显示时，思考区是一整块、秒数持续增长。

> 1.0.6 起思考内容**逐块实时上报**。之前为修「碎成一串 Thought for 1s」而加的攒批，
> 会把上千个碎片压成几十块，看起来像「只思考了一点点」。现在显示的思考量与你
> 实际消耗的思考 token 一一对应。

### 积分掉得比以前快

按顺序查两件事：

1. **模型倍率** —— 是不是换了个贵的模型（见[选模型](#2-选模型)）
2. **思考档位** —— 是不是从「轻量」调到了「深度」（见[调整思考档位](#3-调整思考档位)）

### 代码补全走谁的额度

**走 GitHub Copilot，不走 WorkBuddy。** 两者完全独立：

| | 谁提供 | 消耗什么 |
|---|---|---|
| 代码补全（灰色幽灵文本） | GitHub Copilot | Copilot 的每月免费补全额度 |
| 聊天（Copilot Chat） | WorkBuddy（本扩展） | WorkBuddy 积分 |

所以补全用得多**不会**扣 WorkBuddy 积分，反过来也一样。
补全如果消失了，是 Copilot 的额度或用 `github.copilot.enable` 开关的问题，与本扩展无关。

### 上下文窗口一直显示 0/1M

先重载窗口。仍为 0 就设 `connect-workbuddy.debug: true`，发一句话后看日志里有没有
`上下文用量：prompt=... completion=...`：

- 有这行但界面还是 0 → 上报格式与当前 Copilot Chat 版本不匹配，请提 issue 附版本号
- 没有这行 → 上游未返回 usage，请附日志

### 模型名字都很陌生，点了全都报错

先看日志里模型清单的区域标记（`[cn]` / `[global]`）是否和账号所属站点一致 ——
两个市场的模型**不重叠**，拉错区域会看到一批根本不存在的 id。

如果名字是 `① 快速` / `② 均衡` / `Fast` / `Balanced` 这类，那是**档位预设**，属于正常
（见[档位预设](#档位预设)）。它们能正常用，只是倍率是名义价。

### 国际站模型用不了 / 报「当前账号类型暂不支持该模型」

国际站的付费模型（如 `GPT-5.5`、`GPT-6.2-Astra`）**需要付费账号**。
免费账号调用时会返回 `11158: model is not allowed for user type [personal_free_user]`。

这不是插件的问题 —— 账号等级不够。可用的免费/低价模型：

| 模型 | 倍率 |
|---|---|
| `Deepseek-V4.1-Flash`（有 `Free now` 促销） | 免费（每日配额） |
| `Hy3` | 免费 |
| `HY4-Flash-Free` | 免费 |
| `HY4-Flash` | ×0.03 |

### 国际站模型比国内少 / 有些模型没有倍率

如果只看到一个区域的模型，确认：
1. 两个区域都登录过（`WorkBuddy: 登录账号` 可分别选国内站 / 国际站）
2. 日志里有 `[cn] 已同步 N 个模型` 和 `[global] 已同步 N 个模型` 两行

倍率显示 `—` 说明上游目录里没这个字段（代理兜底快照时会出现），不影响使用。

### 思考很多但正文是空的

模型的思考 token 也算在输出预算（`max_tokens`）里。档位选「极高」时如果预算不够，
就会出现「说了很多但没答案」—— 调低档位或换模型即可，不是 bug。

### 提示「请先卸载旧版本扩展」

装了旧 ID（`local.`）的版本，两者会同时注册模型、互相让 refreshToken 失效。
按弹窗里的「立即卸载」，或卸载 publisher 为 `local` 的扩展。

### 检查更新失败 / 连不上 GitHub

检查更新走 `api.github.com` + `github.com`。国内不开 TUN 时：

1. 在设置里填 `connect-workbuddy.proxy`（如 `http://127.0.0.1:7897`）
2. 或直接去 [Releases](https://github.com/a2689307431/vscode-connect-workbuddy/releases)
   手动下载

### 想看排查日志

`WorkBuddy: 显示日志` 打开输出面板。**默认只打印少量信息**，要看详细日志先打开：

```jsonc
"connect-workbuddy.debug": true
```

另外，**检查更新的日志不受 debug 开关影响**，永远会落盘到系统临时目录的
`workbuddy-update.log`（路径形如 `%TEMP%\workbuddy-update.log`）。

> 提 issue 时请附上输出面板内容、`workbuddy-update.log`（如果是更新问题）和 VS Code 版本。

---

## 隐私

- 对话内容只在**你、VS Code 与 WorkBuddy 服务端**之间传输
- **不做任何遥测**，没有统计、没有埋点、不上报数据
- 凭据存在本机 `globalStorage/vault/`，POSIX 上目录 `0700`、文件 `0600`
- 设备标识是 64 字符随机盐（**不是凭据**），**不会往家目录写任何文件**
- 若机器上原本有 `~/.dsh`，扩展会**只读**它来补齐缺失账号，之后不再读写
- 自动更新只连接 `api.github.com`（查版本号）和 `github.com`（下载），不上传本地信息。
  不想联网就关掉 `connect-workbuddy.autoUpdate`
- 为知道你当前选的是哪个账号，扩展会读 `state.vscdb` 里的当前模型记录
  （`chat.currentLanguageModel.*`）。**自动换号时它还会改这两条记录**，
  把模型下拉框的账号切到实际在用的那个 —— 不这么做，界面显示的账号会和真正
  扣积分的账号对不上。除这两条记录外，扩展不碰 `state.vscdb` 的其它内容，也不上报

## 免责声明

本项目**非官方**，与腾讯、WorkBuddy、CodeBuddy 无任何关联。

- 仅供学习与研究
- 使用非官方客户端访问服务**可能违反 WorkBuddy 服务条款**，存在账号受限风险
- 请使用**你自己的**账号与订阅
- 因使用本项目造成的任何后果由使用者自行承担

## 致谢

完整版权与许可声明见 [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md)。

| 项目 | 许可 | 本项目的用法 |
|---|---|---|
| `dsh-connect-workbuddy`（LaoDing） | MIT | **内嵌 `lib/host-heartbeat-*.js`**，调用其中的 `prepareChatBody` / `perturbChannelFingerprints`。这是能与上游稳定通信的关键 |
| `Sliverkiss/workbuddy2api` | MIT | 上游协议细节（基址选择、强制流式、CLI 形态请求头）的参考 |
| `corrinehu/dsh-workbuddy-connect` | MIT | 本地代理入站加固（回环校验、随机端口、随机 secret）与错误映射设计 |

内嵌模块是**原样再分发**（仅在文件头追加归属说明），文件头保留了原始版权声明，请勿删除。
当前版本与 sha256 记录在 `lib/package.json`。

## 开发

见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)。

## 许可

[MIT](./LICENSE)。内嵌第三方模块遵循其原始 MIT 许可。
