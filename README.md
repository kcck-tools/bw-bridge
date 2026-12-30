# bw-bridge — 用 Bitwarden 密码库做「Edge 式」自动填充与静默保存

[English](README.en.md)

> 非 Bitwarden 官方项目。本工具只在本机调用官方 `bw` CLI，不修改 Bitwarden 客户端或密码库。

Edge 原生密码管理器按注册域匹配，分不清同域多账号、路径、端口；Bitwarden 扩展分得清，但它没有静默保存，也不会把账号和密码一起填好。本项目补这两点：

- 打开登录页 → 按站点键查 Bitwarden → 账号 + 密码**一起**填入空输入框
- 只有检测到**登录成功**正信号才**静默**写回 Bitwarden（新建或更新），失败不写库，避免错密码覆盖正确密码
- 失败的条目会本机记忆 7 天，下次不自动填它的密码
- 全程只走 `127.0.0.1:8793`：浏览器脚本 ↔ 本地桥 ↔ `bw` CLI ↔ 你的 Bitwarden 库

## 要求

- Windows 10/11
- Node.js >= 22.12
- Microsoft Edge + [Tampermonkey](https://www.tampermonkey.net/)
- 官方 Bitwarden CLI（`npm install -g @bitwarden/cli`）
- 本机已有可用的 `bw` 登录/解锁状态（先执行 `bw login`；桥会用保存的主密码执行 `bw unlock`）

## 安装

```powershell
git clone https://github.com/kcck-tools/bw-bridge.git
cd bw-bridge
node set-secret.mjs
```

`set-secret.mjs` 会把 Bitwarden 主密码用 Windows DPAPI 加密保存到 `%LOCALAPPDATA%\bw-bridge\secret.dpapi`，只有当前 Windows 用户能解密。

### 1. 注册本地桥启动器

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

它会：

- 在 `%LOCALAPPDATA%\bw-bridge\` 生成 `com.local.bw_bridge.json`、`launch-host.cmd`、`start-bridge-edge.cmd`
- 写入当前用户注册表 `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.local.bw_bridge`
- 生成 `token.txt` 并调用 `build-userscript.mjs` 生成本地 `dist/bw-bridge.user.js`
- 绑定固定的扩展 ID `odemkpcofpgaejnljofnfplfkbhjakmg`（`edge-ext/manifest.json` 里带固定公钥）

无需开机自启：Edge 启动或扩展启用时，扩展通过 native messaging 唤起桥；桥发现 Edge 关闭约 30 秒后自行退出。

### 2. 加载 Edge 启动器扩展

打开 `edge://extensions` → 打开「开发人员模式」→「加载解压缩的扩展」→ 选择仓库里的 `edge-ext/` 文件夹。

如果 Edge 里已经开着 Bitwarden 登录页或登录框，扩展会按需启动桥。

### 3. 提供并安装油猴脚本

`install.ps1` 已经生成 token 并构建过 `dist/bw-bridge.user.js`。如果改了 `userscript/`，重新运行：

```powershell
node build-userscript.mjs
```

然后启动本地安装页服务：

```powershell
node serve-userscript.mjs
```

在已安装 Tampermonkey 的 Edge 里打开：

```text
http://127.0.0.1:8796/bw-bridge.user.js
```

点击安装。`build-userscript.mjs` 会把 token 注入 `dist/bw-bridge.user.js`；`dist/` 不进版本库，也不要把构建产物发给别人。

### 4. 状态检查

```powershell
node status.mjs
```

会显示 DPAPI 秘密是否存在、能否解密、桥 `/health` 是否正常、`bw status` 输出。

## 组件

| 文件/目录 | 作用 |
| --- | --- |
| `bridge.mjs` | 本地 HTTP 服务（`127.0.0.1:8793`）。除 `/health` 外所有接口都要 `x-bridge-token`；包含 `/lookup`、`/save`、`/pending`、`/flag`、`/rollback` 等 |
| `bw-cli.mjs` | 定位 Bitwarden CLI：`BW_CLI_JS` → Node 同目录全局 `node_modules` → `%APPDATA%\npm\node_modules`；没有硬编码用户路径 |
| `items-cache.mjs` | 条目缓存状态机：TTL 3 分钟、stale-while-revalidate、30 秒失败冷却、generation 防覆盖 |
| `pending.mjs` | 跨页保存候选暂存：按注册域分槽、普通 TTL 2 分钟/风控页 10 分钟、最多 16 槽 |
| `secret.mjs` / `set-secret.mjs` | Windows DPAPI 主密码存储 |
| `userscript/core.js` | 桥与油猴脚本共用的纯函数（站点键、注册域、条目打分、成功/失败判定等） |
| `userscript/bw-bridge.user.js` | 油猴脚本源（`@version 1.6.5`），含 `__TOKEN__` 占位符 |
| `build-userscript.mjs` | 读取 `token.txt` 并内联 core，生成全 ASCII 的 `dist/bw-bridge.user.js` |
| `serve-userscript.mjs` | 只用 `127.0.0.1:8796` 提供刚构建的油猴脚本 |
| `edge-ext/` | MV3 「Bitwarden Local Bridge Launcher」扩展（1.0.2） |
| `install.ps1` / `uninstall.ps1` | 安装/卸载 native host 启动器；`uninstall.ps1 -Purge` 可同时删 token/secret/缓存/日志 |

运行期文件都在 `%LOCALAPPDATA%\bw-bridge\`：`secret.dpapi`、`token.txt`、`bridge.log`、`bad-items.json`、native host 清单和启动脚本。**不要提交这些文件。**

## 测试

```powershell
npm run gate
```

覆盖 `node --check` 和 55 个单元测试。可选的本地端到端复现台（先用临时数据目录构建一次 `dist/`）：

```powershell
$env:LOCALAPPDATA = Join-Path $env:TEMP 'bw-bridge-e2e'
node bridge.mjs   # 首次启动生成 token；看到监听后按 Ctrl+C
node build-userscript.mjs
node test/e2e-server.mjs
# 打开 http://127.0.0.1:8794/login?mode=spa-ok
```

复现台使用 `127.0.0.1:8794`（页面）和 `8795`（mock 桥），不接触真实 Bitwarden 库。

## 安全模型与已知边界

- 桥只监听 `127.0.0.1`，除 `/health` 外都要求随机 token；token 也会编进本地油猴脚本，所以能读本机文件的同用户进程本来就能读 `token.txt`。威胁模型是：**本机同用户进程可信，跨用户/远程不可信**。
- 主密码用 Windows DPAPI（CurrentUser）加密，只有当前 Windows 用户能解密。DPAPI 秘密、token 和缓存不要发给别人。
- `/lookup` 默认拒绝 `127.0.0.1`/`localhost`；测试时可用 `BW_BRIDGE_ALLOW_LOCAL=1` 临时放开。
- 保存判定偏保守：SPA 登录成功但表单不消失、不跳转、也没有登录态元素时不会写库（15 秒后丢弃候选）——宁漏存不误存。
- 错误文案分层取证：登录表单邻域优先、`[role=alert]`/`[aria-live]` 次之、全页兜底；全页兜底只停填 10 分钟，不把正确条目拉黑 7 天。
- 坏条目记忆（`bad-items.json`）只存条目 id/原因/过期时间（7 天），不存账号密码；成功保存一次自动清除。
- 跨域 iframe 里的登录框脚本进不去；同一页面多个表单按密码框邻域找用户名字段，极端布局可能配错。
- WebVPN 类网关按「网关 + 编码段」生成站点键，避免把 A 站账号填进 B 站登录框。
- 启动器扩展只保证桥活着；替换正在运行的 `bridge.mjs` 后仍需手动重启桥。
- 仅支持 Windows（DPAPI、`tasklist` 和 native host 启动脚本）。

## 许可

MIT License，见 [LICENSE](LICENSE)。本项目是非官方项目，与 Bitwarden, Inc. 没有关联。
