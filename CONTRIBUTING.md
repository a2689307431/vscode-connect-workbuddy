# 开发与构建

面向想改代码 / 自行构建的人。普通用户看 [`README.md`](./README.md) 就够了。

## 目录结构

```
extension.js                 扩展入口：provider、代理生命周期、命令、状态栏、钱包、签到、更新
proxy/workbuddy-proxy.mjs    本地代理：OAuth、凭据池、请求整形、积分、签到、错误分类、换号
lib/host-heartbeat-*.js      第三方模块（源自 dsh-connect-workbuddy，MIT）
                             负责请求体整形与通道指纹，原样再分发、**不要手改**
lib/package.json             记录上游版本与 sha256
update-net.js                更新用的 HTTP 客户端（代理隧道），不依赖 vscode，可直接用 Node 测
release-parse.js             GitHub Release 静态解析，纯函数，可离线单测
scripts/check-upstream.mjs   对比上游版本、校验内嵌文件 sha256
scripts/sync-upstream.mjs    上游升级：拼 THIRD-PARTY 头 + 更新 lib/package.json
scripts/package.mjs          打包（先建目录再调 vsce）
scripts/verify-vsix.mjs      校验 vsix 内容（解析 ZIP 中央目录，三平台一致）
proxy/tests/                 回归脚本，不进 vsix
```

## 构建

```bash
npm run package      # 产出 dist/*.vsix，并自动校验包内容
```

## 测试

```bash
npm test             # 全部离线单测（200+ 项，不需要账号）
```

分项：

```bash
npm run test:selftest        # 代理内建自检（幽灵账号 id 等）
npm run test:net             # 更新网络层（假代理 + 假目标）
npm run test:parse           # Release 解析
npm run test:kde             # KDE 代理解析
npm run test:thinking        # 思考档位 schema
npm run test:thinking-stream # 思考流上报（逐 delta 不丢字符）
npm run test:convert         # 消息转换（历史思考回填等）
npm run test:tokens          # token 估算
npm run test:failover        # 换号原因上报
npm run test:rates           # 积分倍率解析
```

**需要真实账号**的端到端脚本（CI 跑不了，无凭据）：

```bash
# 换号 / 冷却
$env:WB_TEST_HOOKS='1'; node proxy/workbuddy-proxy.mjs --port 8801
node proxy/tests/wb-test-failover.mjs

# 真实对话冒烟
node proxy/tests/failover-live.cjs <账号id>
node proxy/tests/allfail-live.cjs
node proxy/tests/mixed-kinds-live.cjs
```

## 上游同步

内嵌的 `lib/host-heartbeat-*.js` 来自 `dsh-connect-workbuddy`。升级流程已脚本化：

```bash
npm run check:upstream        # 先看有没有新版
npm pack dsh-connect-workbuddy@<ver> --pack-destination _up
tar -xzf _up/dsh-connect-workbuddy-<ver>.tgz -C _up
node scripts/sync-upstream.mjs <ver> host-heartbeat-<hash>.js
```

脚本会做三件事：拼上旧文件的 THIRD-PARTY 注释块（换版本号/文件名）、删旧文件、
更新 `lib/package.json` 的 `version` / `file` / `sha256`。加 `--dry` 可先看会改什么。

升级后必须验证：

```bash
node scripts/check-upstream.mjs --verify-only   # sha256
node proxy/workbuddy-proxy.mjs --selftest       # 幽灵账号 id 是否仍有效
```

> 上游导出的是**压缩后的短名**（`F` / `rt` / `jt`…），每次发版可能整批换。
> 代理用 `pickExport()` 按**原始导出名**查别名，所以正常升级不用改代码。
> 但 `--selftest` 必须跑：幽灵账号 id 是硬编码的，上游若改了 hash 输入就失效。

## 静态检查

```bash
node --check extension.js
node --check proxy/workbuddy-proxy.mjs
```

> ⚠️ `node --check` **只做语法分析，查不出未声明的变量**。
> 删过变量声明或函数时，额外真加载一次：
> `node -e "import('./proxy/workbuddy-proxy.mjs')"`

## 发版前检查清单

1. `npm test` 全绿
2. `npm run check:upstream`（sha256 一致）
3. 删掉要产出的 vsix 再 `npm run package`（模拟干净环境）
4. CI 三平台全绿
5. 扫 diff：本机绝对路径、账号 uin、token 前缀、临时调试代码
6. **打包是最后一步** —— 打完包再改任何文件，包就过期了
7. 验证包内 README 要**解压**看（deflate 压缩流里搜字符串永远是 false）
8. 发布后回下载一次算 sha256 核对

## 打包与校验的坑

- **`vsce --out` 是「输出路径」不是「输出目录」**：目录不存在时它把整串当文件名，
  生成一个无扩展名的 `dist` 文件。已封装进 `scripts/package.mjs`，CI 与本地共用。
- **windows-latest 没有 `unzip`**：`shell: bash` 跑的是 Git-bash，`unzip` 不存在。
  校验统一走 `scripts/verify-vsix.mjs`（解析 ZIP 中央目录）。
- **pwsh 不展开通配符**：`node verify-vsix.mjs dist/*.vsix` 里的 `*` 会原样传给 node
  → ENOENT。所以参数传**目录**，让脚本自己挑最新的。
- **vsix 内部条目都带 `extension/` 前缀**（OPC 包），规则比较前要先剥掉。
- **`.vscodeignore` 要挡 `*.bak` 和 `*.bak<数字>`**（踩过：`HANDOFF.md.bak2` 被打进包）。

## CI

`.github/workflows/ci.yml`，三平台矩阵（ubuntu / windows / macos），push main 触发。
`lib/**` 在 `.gitattributes` 里必须是 `text eol=lf`，否则 Windows 上 checkout 后
sha256 对不上。

## 实现约束（改代码前必看）

这些是踩出来的硬约束，违反会静默失效：

| 约束 | 原因 |
|---|---|
| **一切走上游模块** | 反风控逻辑不要自己抄，调 `lib/` 里的 `prepareChatBody` / `perturbChannelFingerprints` |
| **上游导出按原名查** | 短名每次发版可能整批换，写死 `mod.Tt` 会静默失效 |
| **无 `group` 的 provider 调用必须返回空数组** | 否则下拉框多出一个「所有账号混在一起」的重复组 |
| **判断 `tool_calls` 必须带 `.length`** | 上游每个 chunk 都带 `tool_calls: []`，`Array.isArray([])` 为 true |
| **思考逐 delta 上报，不攒批** | 攒批会把上千碎片压成几十块，用户看起来像「没思考」 |
| **空白思考要拼进下一次内容** | 单独发会被「纯空白不报」的兜底砍掉，丢失段落换行 |
| **`Response.status` 是只读 getter** | 给 Response 挂信息只能走自定义属性 |
| **凭据刷新必须单进程** | 两个进程同时刷新会让对方 refreshToken 失效 |
| **改 `state.vscdb` 走 SQLite 事务** | 整文件覆盖会丢 WAL 未 checkpoint 的写入 |
| **转换函数要穷举 part 类型** | `toOpenAIMessages` / `estimateContentTokens` 每加一种 part 要同时改两处 |

## 贡献

欢迎提 issue 和 PR。改完请确保：

- `npm test` 全绿
- 新增的纯逻辑有对应的离线单测（放 `proxy/tests/`）
- 涉及账号 / 冷却 / 换号的改动，跑一次真实账号的端到端脚本
