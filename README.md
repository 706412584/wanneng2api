# wanneng2api — 统一网关平台

把多个自建 2api 网关（WorkBuddy / CodeArts / Loomy / Lingxi / 可选 sub2api）统一到一个桌面壳：首次安装、进程托管、平台启停、远程更新与 magpie 聚合路由。

- 权威设计文档：[docs/DESIGN.md](docs/DESIGN.md)
- 壳子模式参考 [any-auto-register](https://github.com/lxf746/any-auto-register)（Electron spawn 后端）
- 聚合层由外部 magpie 提供，统一入口为 `127.0.0.1:3425`
- 四个网关首次安装使用公开 Release，不会下载或覆盖已有目录中的账号数据

## 目录结构

```
wanneng2api/
├── docs/DESIGN.md       # 权威设计文档
├── plugins/             # magpie 请求改写 middleware
├── shell/               # Electron 壳（Manager API 端口 17800）
│   └── src/tunnel/      # 统一外网访问：Cloudflare、受限网关、远程认证
└── ui/                  # React 管理界面（构建产物供壳加载）
    └── src/pages/ExternalAccess.jsx  # 外网访问页（折叠卡片 + 配置弹窗）
```

## 快速开始

```bash
# 1. 构建 UI
cd ui && npm install && npm run build && cd ..

# 2. 安装壳依赖并启动
cd shell && npm install && npm start
```

首次使用时在「平台管理」点击各网关的「安装」。安装到用户数据目录后，壳会生成本机配置、验证端口并尝试注册到 magpie；空账号池不代表安装失败，进入「管理」添加账号即可。已保存的导入目录、配置和账号文件保持不变。

Loomy 需要 Python 3.9+（未捆绑解释器时使用系统 Python）。首次安装支持 Windows x64，以及具有对应 Release 资产的 Linux x64/ARM64。

## 无头服务器部署（headless）

无显示器的 Linux 服务器上不跑 Electron，直接跑纯 Node 管理台（与桌面壳共用同一套 PlatformManager / ApiServer / ConfigStore，无窗口/托盘/自更新，一切经浏览器操作）：

```bash
# 构建 UI 后（同上）
cd shell && npm install --omit=dev

# systemd 常驻
cat > /etc/systemd/system/wanneng2api.service <<'EOF'
[Unit]
Description=Wanneng2API headless manager (webui on 127.0.0.1:17800)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/wanneng2api/shell
Environment=WANENG_DATA_DIR=/opt/wanneng2api/data
Environment=HOME=/root        # 必需：magpie CLI 依赖 HOME 定位自身文件，
                              # systemd 默认不给服务设 HOME，缺失时注册报
                              # "HOME is not set: magpie needs the home folder"
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl enable --now wanneng2api
```

公网访问需经反向代理（nginx）转发到 `127.0.0.1:17800`，并在反代层做会话认证——管理台自身无鉴权，设计上只监听本机。反代部署时注意两点：

- **Origin 校验**：浏览器经域名访问时，vite 构建的 crossorigin 资产请求会带 `Origin` 头（同源也带），壳的 `isAllowedOrigin` 需放行「与请求 Host 同域」的来源，否则 JS/CSS 被 403 拒绝、页面白屏。
- **「打开面板」**：服务端 `xdg-open` 在无头服务器上是空操作；浏览器部署下由前端把本机面板 URL 改写为主域名下的子路径后直接打开（见 `ui/src/api/client.js` 的 `rewrite`）。
  - `17899`（magpie-web）→ `/magpie/`：反代时需剥离前缀，并用 `proxy_redirect / /magpie/;` 改写它的 303（它认为自己部署在根目录）
  - `6789`（lingxi）→ 原样保留 `/panel/`：其 HTML 与 API 全在此前缀下，零冲突
  - 面板挂在根路径且资源用绝对路径的（workbuddy/codearts/loomy），无法子路径部署，用卡片上的「管理」抽屉。

## 组件与端口

| 组件 | 端口 | 说明 |
|---|---|---|
| Manager API（壳） | 17800 | 仅 127.0.0.1，平台启停/日志/更新 |
| 外网安全入口 | 17901-17906 | 仅 127.0.0.1，依次对应四网关、magpie、管理台 |
| magpie 统一入口 | 3425 | 四协议互译与路由 |
| magpie 控制台 | 17899 | 壳托管的 Web 管理台 |
| workbuddy2api | 7863 | 可一键安装或导入，主程序 wb2api(.exe) |
| codearts2api-panel | 7866 | 可一键安装或导入 |
| loomy2api | 17990 | 可一键安装或导入，python -m loomy2api serve |
| lingxi2api | 6789 | 可一键安装或导入，公开 Release |
| sub2api（可选） | 8080 | 启用时连带托管 PG:5433 + Redis:6380 |

## Hub 聚合与模型别名

- 「外网访问」的 **Magpie 公网模型别名**折叠卡片用于维护 aliases 同步目标 Key 列表，并逐个授权自建、本地及社区 provider。可以同时添加多把目标 Key，它们共享同一套 provider 授权并各自维护 Models/Aliases；新增目标会接管已授权 provider 的模型并写入裸名，移除目标只停止维护、不删除其现有权限（同步器自己禁用过的 Key 会还原）。不会自动使用第一把 Key，也不会改变隧道当前接受哪些 caller keys。
- 唯一裸名映射到 `provider/model`；跨 provider 同名模型只使用成员全部已授权且精确匹配的静态 Hub 路由组。无法安全解析时保留冲突提示，不静默选择第一家，不自动建组或开放 `all`、`auto/*`。
- 壳启动、平台恢复健康及每 10 分钟都会自动刷新四家自建 provider 的模型目录，**不依赖外网 aliases 是否授权**；因此本机 `127.0.0.1:17899` 的 Gateway 页面也能看到上游新增模型，旧模型不会长期混在目录里。magpie 的 `Refetch` 只会追加新模型，不会删除已下架的旧 picks，所以刷新后壳还会用各网关真实模型列表收敛 provider 的模型选择。刷新失败沿用上次目录，不当作全部删除。每 Key aliases 上限 200、Models 上限 500。
- 首次授权可接管该 provider 的现有 direct aliases 和 `provider/*`，收敛为明确启用模型；无关手工映射与 Accounts 限制保留。外部修改会报告冲突而不反复覆盖，外部删除会持久抑制，只有重新明确授权该 provider 才恢复。最后撤销绝不写入可能表示“不限制”的空 Models：没有手工 Models、aliases 和 Accounts 时才改为禁用目标 Key，且只自动重新启用同步器自己禁用的 Key。
- 四家自建 provider 的普通 API Key 自动从各自本机 config/env 同步；已有 provider 只执行 `provider key`，缺失才由安装或手动注册创建。社区/本地插件凭证始终由 magpie 管理，壳不读取或复制。
- Hub「模型优先级」展示全部自定义路由组和多成员自动组，单成员绑定也可管理。自定义组可删除，删除前显示名称与确认框；自动合并组禁止删除。删除只影响路由入口，不修改 provider、账号或模型。

## Gateway Key 额度

Hub 的「网关密钥」页可查看每把 Gateway Key 的额度与已用量，并设置 **每日 / 每周 / 每月 / 每 N 天 / 每 N 小时 / 累计** 周期，支持 Token 上限、美元费用上限、是否计入缓存读取，以及按模型限定统计范围。magpie 原生 Gateway 页面只提供日/周/月，这里补齐了原生 API 已支持的 `hours` / `days` 周期。设置与重置都调用 magpie 原生 `limit-key` / `reset-limit-key`，不直接改写配置文件；密钥 secret 不会返回前端。

## 灵犀连败降权

连败降权采用严格硬冷却：未到期不会进入“全冷却兜底”，降权前旧在途请求成功也不会提前解除；到期后惰性恢复。人工「解冻」清除连败计数和降权截止，并可跨重启保持。「恢复选号」与「暂停选号」分别调用原生 resume/pause。此行为以部署包含该修复的灵犀版本为准。

## 外网访问

「外网访问」页统一管理 WorkBuddy、CodeArts、Loomy、Lingxi、magpie 和远程管理台，支持 Cloudflare Quick Tunnel（临时地址）与 Named Tunnel（固定域名）。cloudflared 使用固定版本 `2026.10.6`，首次启动时下载并校验 SHA-256。

- **不改变 LAN 配置**：隧道指向独立 loopback 安全入口，不修改原网关监听地址，也不会自动启动或重启既有网关。
- **API 目标只开放模型路由**：逐请求校验现有普通 API Key，管理面板、账号、配置和日志路径默认拒绝。CodeArts 的 `admin_key` 不能代替普通 API Key；magpie 需先在 Gateway keys 中创建并启用一个 Key。
- **Named 配置**：按“Token → 验证 → Public Hostname”顺序操作。验证进程在 Cloudflare 注册成功后立即停止并记录 `verifiedAt/tunnelId`，未验证或 Token 已修改时不能编辑域名或启动。每个目标使用独立 Tunnel Token 和 Public Hostname；Cloudflare 控制台中的 Service URL 填页面展示的 `http://127.0.0.1:<入口端口>`，应用不会自动创建 Tunnel、DNS 或 ingress。
- **远程管理台**：先在本机配置弹窗中设置至少 12 位管理员密码。公网请求必须经过登录、会话、CSRF、Origin/Host 与限流校验，现有 Manager API `:17800` 不直接暴露。远程日志自动使用去重轮询，避免部分 Cloudflare 链路不转发 SSE 时页面空等。
- 卡片默认折叠且高度统一；配置和日志分别在弹窗中操作。Token 只写入、不回显，远程密码不进入 localStorage。
- **睡眠/休眠**：壳不阻止系统睡眠。睡眠期间进程和网络会被冻结，外网隧道会中断；唤醒后壳会重置健康计数并延迟重新探测，避免把网络未就绪误判成隧道故障，但不主动重启正在运行的网关。需要持续在线时应关闭系统睡眠。
- **断线恢复**：隧道启动失败或运行中断开时，只要用户没有停用该隧道且不是配置类致命错误，壳会按 2 秒起、最长 60 秒的指数退避持续重连。重连前会先探测到 Cloudflare 的 443（启用 tunnelRuntime 代理时经同一代理探测）：断网期间不反复拉起 cloudflared，只每 10 秒探测一次；网络恢复后立即重连并重置退避，无需手动重启。代理链路下连续两次探测失败后，探测不再否决重连，直接交给 cloudflared 按代理实际尝试。退避只在网络恢复时清零，普通重连继续递增。

「设置」可开启 **防止系统休眠**：阻止机器进入睡眠，但**不阻止屏幕按电源计划息屏**。它无法可靠阻止主动点“睡眠”或合盖，是否需要持续在线仍取决于系统电源策略。

数据目录：`%AppData%\wanneng2api\`（配置、日志、更新备份）。

## 自更新

「更新中心」可检查并下载壳更新，展示下载百分比和字节数。下载完成后先确认，再停止托管平台并重启安装；普通检查、下载和关闭窗口不会自动安装。
