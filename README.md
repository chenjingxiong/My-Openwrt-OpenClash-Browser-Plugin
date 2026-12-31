# My-Openwrt-OpenClash-Browser-Plugin

> Chrome/Edge browser plugin to manage OpenWrt router's DHCP, DNS and OpenClash rules.

一个 Chrome/Edge 浏览器插件，用于内网路由器关键信息的快速管理：无需每次进入 OpenWrt 管理界面，即可在浏览器内查看和编辑 **DHCP、DNS、OpenClash 规则**，并以可视化总览掌握整个内网的配置与运行状态；同时可管理多台 **1Panel 面板的网站（反向代理 / HTTPS 证书）**，把同一条反向代理一次下发给内网与公网面板。

## 目标

创建一个浏览器插件，用于内网路由器关键信息的快速管理，免去每次进入 OpenWrt 路由器管理界面操作的麻烦。

## 背景与核心场景

### 1. DHCP（核心）

内网服务器众多，需要快速查询和管理「MAC 地址 → 固定 IP」的静态分配配置；静态绑定与当前租约条目支持单条行内就地弹出「复制到…」，也支持勾选多条 / 全选后批量复制到其他路由器（可选跳过已存在或覆盖冲突项，批量操作仅读取 UCI 与重载服务各一次）。

### 2. DNS（核心）

内网众多服务器的 DNS 需要配置指向。支持特定域名的精确解析，也支持泛化的域名解析，指向某个 IP；精确解析与泛解析条目均支持单条行内就地弹出「复制到…」，也支持勾选多条 / 全选后批量复制到其他路由器（可选跳过已存在或覆盖冲突项，批量操作仅读取 UCI 与重载服务各一次）。

### 3. OpenClash 规则（核心）

访问不同网页出现问题时，都要去路由器后台或订阅服务器修改规则，更改该网页的 OpenClash 路由节点，非常麻烦，需要在浏览器内快捷完成。

### 4. 全局可视化管理（插件首页）

- 简洁、汇总地可视化整个内网的关键信息：配置情况、运行情况、路由走向、网络质量等。
- 展示当前网络的活动连接。
- 作为插件进入的首页；按不同领域（DHCP / DNS / OpenClash 等）提供入口，可视化进行编辑和管理。

**管理范围**：主要用于管理 OpenWrt 的 **DNS、DHCP** 和 **OpenClash 规则**，以上前三条是最主要、最高频的功能。如有其他必要的关键配置可自行加入，但不得影响前三条的优先级。

### 5. 1Panel 网站（反向代理 / HTTPS 证书）

内网服务通过 1Panel 的 OpenResty 以反向代理对外提供访问。新增一个站点时，往往要在多台 1Panel（内网面板、公网面板）上重复配置域名、指向的内网服务器 IP 与 HTTPS 证书，需要在浏览器内一次填写、同步下发，并尽量自动填好相关信息。

## 功能需求

### 1. 路由器连接配置

- 用户配置路由器的 IP / 域名，以及 root 用户名和密码。
- 凭据保存在插件本地，加密存储、使用时解密。

### 2. 管理与配置界面

- 提供清晰、简单的管理和配置界面。
- 支持多个路由器配置。

### 3. 版本兼容

- 适配不同的 OpenWrt 版本和 OpenClash 版本。
- 优先支持当前正在使用的路由器版本。

### 4. 快捷规则操作

- 正在访问某个网页时，可通过快捷方式直接指定该网页的 OpenClash 路由规则，例如使用哪个节点访问、走哪个节点组。
- 可选「页面路由浮窗」（在「设置」中开关与自定义）：选定默认路由器后，访问网页时在右上角通过 Shadow DOM 浮窗显示当前页面的主连接及所加载的活动连接（域名 / IP）的出口节点（`DIRECT` 或具体代理节点，优先取 Clash `/connections` 持续采集的真实执行节点，无运行时连接时才显示显式规则或「未捕获」）；页面加载展开数秒（可配置，悬停暂停，滚动或点击页面自动收起）后缩小为常驻小圆形按钮（图案、颜色、透明度均可配置，右键可在此站点或全局隐藏），点击任意条目在悬浮窗旁弹出网页内 `<div>` 快捷规则窗口。
- 点击工具栏插件图标时，自动探测当前网页是否为 1Panel 面板（`/api/v2` 或 `/api/v1`）；若尚未加入管理，会弹出引导卡片自动填入地址与面板名称，并在已登录该面板时尝试通过浏览器会话自动读取 API Key，一键测试并加入管理。

### 5. OpenClash 规则管理（两种模式）

支持两种方式修改路由规则：

**模式一：本地规则直写**

直接在路由器本地安装的 OpenClash 配置文件中加入 rules 规则，让其按规则访问。

**模式二：统一订阅管理（miaomiaowuX 覆写）**

在 miaomiaowuX 订阅服务器的「覆写管理」中添加 / 修改对应网站、域名后缀、IP 的路由规则，然后通过路由器本地安装的 OpenClash 更新订阅来获取。

流程：

1. 用户提供 miaomiaowuX 服务器地址和 API Key；
2. 插件据此获取和修改订阅服务器上的覆写规则；
3. 插件调用本地 OpenClash 更新订阅；
4. 本地 OpenClash 的运行规则配置随之更新。

### 6. 自动构建与发布

- 使用 GitHub Actions 自动编译插件并发布到 Release。
- 管理好版本号。

### 7. 构建产物（`dist/`）

- `dist/` 发布浏览器可以加载的插件版本。
- `dist/` 目录不加入到代码仓库（已 gitignore），只用于本地编译结果，以及带默认信息的本地发布配置。
- GitHub 发布版本由第 6 条自动产出，不包含任何私密信息，只采用默认配置（见下文）。

### 8. 1Panel 网站管理（反向代理 / HTTPS 证书）

管理一台或多台 1Panel 面板上的网站：设置反向代理指向内网服务器 IP、配置 HTTPS 证书等关键信息。

**连接与多面板**

- 每台面板只需填写「面板地址 + API Key」，可添加多台；API Key 在面板「面板设置 → API」中获取，以 AES-GCM 密文保存在插件本地。
- 面板前置条件：在「面板设置 → API」中**开启 API 接口**，并把**本机出口 IP 加入 IP 白名单**（面板校验的是请求方 IP；若浏览器经代理访问公网面板，白名单需填写代理出口 IP 或让该域名直连）。
- 接口版本自适应：自动识别 `/api/v2`（1Panel v2）与 `/api/v1`（1Panel v1），请求签名 `1Panel-Token = md5("1panel" + API Key + 秒级时间戳)`。

**新建反向代理（可同时下发到多台面板）**

- 勾选目标面板后一次填写：主域名、别名、其他域名 / 泛域名、监听端口、反向代理目标（协议 + 内网服务器 + 端口）、透传 Host 头、备注、HTTPS 证书。
- 自动填写与快捷选择：
  - **别名**：默认取主域名（与 1Panel 界面一致），可手动修改或一键重新生成；
  - **域名后缀**：根据各面板已有站点与证书统计常用后缀（如 `example.com`），点击即可拼接；
  - **内网服务器**：可在右上角选择路由器后，从其 DHCP 静态绑定 / 租约中直接选择 IP；端口提供常用值快捷选择；
  - **分组**：默认取各面板的默认分组（多面板分别选择）；
  - **证书**：「使用面板已有证书」时按域名自动匹配（含泛域名 `*.` 证书）；「ACME 自动申请」时自动选用面板已有的 ACME 账户与 DNS 账户（多个时可逐面板指定）；
  - 下发前自动检查：某面板已存在同名域名时跳过并提示，避免重复创建。
- HTTPS 证书四种方式：不启用 / 使用面板已有证书 / 手动导入 PEM（粘贴或选择文件）/ 自动申请新证书（ACME + DNS 账户，面板端异步签发，插件轮询至签发完成后再绑定）；并可设置 HTTP 访问方式（HTTP 跳转 HTTPS、HTTP 与 HTTPS 并存、仅 HTTPS）、TLS 协议与 HSTS。
- 逐台面板顺序执行并展示每台的结果（成功 / 跳过 / 失败原因、打开网站链接）；某台失败不影响其他面板。

**已有网站管理**

- 汇总展示所选面板的全部网站：主域名、类型（反向代理 / 静态 / 部署应用 / 运行环境…）、运行状态（启动 / 停止）、HTTPS 状态与证书到期倒计时、反代目标；支持按域名 / 别名 / 备注 / 目标搜索与按类型筛选。
- 「反代」：查看与编辑根规则（`/`）及附加路径的转发目标、匹配方式、透传 Host、SNI、缓存；「HTTPS」：开启 / 关闭 HTTPS、更换证书、手动导入或申请证书、HTTP 访问方式、TLS 协议、HSTS；「域名」：为网站增删域名或泛域名，并支持单条就地弹出「复制到…」以及多选 / 全选批量将域名复制到其他 1Panel 面板的指定网站；
- 「复制到…」（网站列表）：支持单条就地弹出与多选 / 全选批量将反向代理网站复制到其他 1Panel 面板（含附加域名、反代目标与启用的附加反代规则），点击目标面板即可立即执行，若源站点启用 HTTPS 会自动匹配目标面板已有证书（无匹配则先以 HTTP 创建），目标已存在同名主域名或站点本就在该面板时自动跳过。
- 说明：反代规则的删除与启用 / 停用依赖较新版 1Panel 的接口，旧版面板会提示改在面板中操作。

## 默认配置与私密配置

| 配置项 | 默认配置（仓库 / GitHub Release） | 私密配置（仅本地，不提交） |
| --- | --- | --- |
| 路由器 | `192.168.1.1`，用户名 `root`，密码 `password` | 真实路由器的 IP、用户名、密码 |
| miaomiaowuX | 留空，由用户填写 | 真实服务器地址与 API Token |
| 1Panel | 空列表，由用户在「设置」中添加 | 各面板的真实地址与 API Key |
| 用途 | 对外发布的默认值 | 本地测试、本地发布插件时的默认配置 |

- **默认配置**：使用默认配置连接不通时，由用户根据插件提示进行修改。
- **私密配置**：只用于本地测试和本地发布，**不写入代码、不提交仓库**。统一存放在仓库根目录的 `local.config.json` 中，该文件已被 `.gitignore` 排除。
- 升级说明：旧版本已保存的设置中没有 1Panel 列表，首次打开时会自动补入本地构建注入的面板（通用构建则为空，可在「设置 → 1Panel 面板」中添加）。

`local.config.json` 示例（占位值）：

```json
{
  "routers": [
    { "name": "路由器1", "host": "192.168.x.1", "username": "root", "password": "<password>" },
    { "name": "路由器2", "host": "192.168.y.1", "username": "root", "password": "<password>" }
  ],
  "miaomiaowuX": {
    "baseUrl": "https://<miaomiaowu-host>/",
    "apiToken": "<api-token>"
  },
  "onePanel": [
    { "name": "内网 1Panel", "baseUrl": "http://192.168.x.10:10086", "apiKey": "<api-key>" },
    { "name": "公网 1Panel", "baseUrl": "https://1panel.example.com", "apiKey": "<api-key>" }
  ]
}
```

## 开发、构建与安装

环境要求：Node.js >= 22。

**一键编译到 `dist/`**

仓库根目录提供两个编译脚本，会自动检查 Node.js 版本（>= 22）、在缺少依赖时自动安装依赖，并调用 `npm run build` 编译到 `dist/`（若存在 `local.config.json` 会自动注入为本地默认值）：

- **Windows**：双击 `build.bat`（或在终端执行 `build.bat`）；
- **Linux**：双击 `build.sh` 并选择「在终端中运行」（或在终端执行 `./build.sh`；若没有执行权限可先运行 `chmod +x build.sh`）。

> 命令行或自动化场景可追加 `--no-pause` 参数（或设置环境变量 `NO_PAUSE=1`）跳过结束时的等待提示。

**命令行构建与检查**

```bash
npm ci
npm run typecheck   # TypeScript 类型检查
npm test            # Vitest 单元测试
npm run build       # 构建到 dist/（若存在 local.config.json 会自动注入为本地默认值）
npm run check       # 依次执行 typecheck + test + build
```

**加载到浏览器（Chrome / Edge）**

1. 打开 `chrome://extensions/` 或 `edge://extensions/`，开启「开发者模式」；
2. 点击「加载已解压的扩展程序」，选择本仓库的 `dist/` 目录；
3. 首次打开会使用默认配置初始化（本地构建取自 `local.config.json`，GitHub Release 为 `192.168.1.1 / root / password`）；连接失败时在「设置」中修改地址、用户名或密码。

**CI 与自动发布**

- `.github/workflows/ci.yml`：推送到 `main` 或发起 PR 时自动执行 `typecheck`、`test` 与构建（不含任何私密配置），并校验 `local.config.json` 未入库。
- `.github/workflows/release.yml`：推送 `v*` 标签（需与 `package.json` 中的 `version` 一致）时自动构建、打包 `openwrt-openclash-plugin-v<version>.zip` 及 `.sha256` 校验文件，并发布到 GitHub Release。

## 架构说明

- **插件形态**：Manifest V3（Chrome / Edge >= 120），Preact + `htm` UI，esbuild 打包为原生 ESM。
- **路由器通信**：通过 OpenWrt uhttpd `/ubus` JSON-RPC 登录并探测能力（`system` / `network` / `dhcp` / `openclash` / `file` / `exec` / `luci` / `service`）；若 `session.login` 权限不足，自动回退尝试 LuCI 表单登录（读取 `sysauth` cookie）。
- **OpenClash 控制**：直连 mihomo / Clash REST API（默认端口 `9090`，优先读取 `uci openclash.config.cn_port` 与 `dashboard_password`，也支持在设置中手动覆盖）。长任务（重启 OpenClash、更新订阅）通过 `start-stop-daemon` 后台分离执行并轮询状态，避免 ubus 30 秒超时。
- **规则双模式**：
  - 本地模式：读写 `/etc/openclash/custom/openclash_custom_rules.list` 并重启 OpenClash；
  - 订阅模式：由于启用了加密通道保护的 miaomiaowuX 实例禁用了明文 REST API，插件通过 MCP 端点（`/mcp` + `Bearer` Token，支持 `mmwx_` 个人 API 令牌）调用 `custom_rule_*` 管理托管覆写，再触发路由器更新订阅（移除最后一条规则时自动删除托管覆写）。
- **本地凭据加密**：路由器密码、Clash API 密钥、miaomiaowuX 令牌、1Panel API Key 与 WebDAV 密码在 `chrome.storage.local` 中以 AES-GCM 密文保存，避免明文落盘。
- **WebDAV 配置同步**：在「设置 → WebDAV 配置同步」中配置 WebDAV 路径（支持目录或 `.json` 文件 URL，目录自动拼接 `openwrt-assistant-config.json`、上传时按需 `MKCOL` 建目录）及用户名 / 密码后，支持三种同步策略：
  - **两者合并**：按 `id` 或规范化地址匹配去重，保留双方独有路由器与 1Panel，冲突项以较新修改为准并补全空字段，浮窗隐藏站点取并集；合并后同时更新本地并回传云端。
  - **采用云端**：以云端配置覆盖本地配置（保留本机 WebDAV 连接信息）。
  - **上传本地**：以当前本地配置覆盖上传到云端。
  - 同步文件不包含本机加密密钥与 WebDAV 连接信息，导入时使用本机密钥重新加密；因同步内容包含各服务凭据，建议使用 HTTPS WebDAV 地址。
- **1Panel 面板通信**：直连面板 REST 接口（`/api/v2` 优先，其次 `/api/v1`），请求头 `1Panel-Token`（内置 MD5 实现，WebCrypto 不提供 MD5）与 `1Panel-Timestamp`；创建反向代理站点调用 `POST /websites`，证书申请 `POST /websites/ssl` 为面板端异步任务，插件轮询 `GET /websites/ssl/:id` 直至 `ready` 后再通过 `POST /websites/:id/https` 绑定；多面板下发逐台顺序执行、互不影响。

## 兼容性说明

| 固件 / 环境 | ubus 权限 | 文件读写与重启 | Clash API `:9090` | 说明 |
| --- | --- | --- | --- | --- |
| OpenWrt 官方 / ImmortalWrt（如 25.12） | 完整 | 支持 | 自动读取密钥 | 全部功能可用 |
| QWRT 等 Lean 系 Lua LuCI 固件（如 21.02-SNAPSHOT） | 通过 `acl.d` 最小 ACL 授予 `system` / `network.interface` / `service` / `uci` | 安装兼容的 `rpcd-mod-file` 并授权后完整支持；无 `rpcd-mod-luci` 时 CPU 与连接数自动回退读取 `/proc` | 自动读取端口与密钥（或手动覆盖） | 可实现完整管理（不再误报权限受限） |

若希望在受限固件上开启 ubus 基础只读/UCI 权限（不涉及 `file.*`），可检查 `/usr/share/rpcd/acl.d/` 是否缺少授予 `system`、`network.interface`、`uci`、`service` 的 ACL JSON 文件；如需本地规则直写与重启 OpenClash，固件还需安装 `rpcd-mod-file`。

**1Panel 版本兼容**

| 1Panel 版本 | 接口 | 网站 / 域名 / 证书 / 账户 | 反代规则编辑 | 反代规则删除、启用 / 停用 |
| --- | --- | --- | --- | --- |
| v1.x（`/api/v1`，如 1.10） | 自动识别 | 支持（创建时使用 `primaryDomain` / `otherDomains`） | 支持 | 支持 |
| v2.0.x（`/api/v2`） | 自动识别 | 支持（创建时使用 `domains` 数组） | 支持 | 面板未提供接口，插件提示改在面板中操作 |
| v2 后续版本 | 自动识别 | 支持 | 支持 | 支持 |

- 面板需在「面板设置 → API」开启接口并配置 IP 白名单；未开启、Key 无效、IP 不在白名单、时间不同步等情况，插件会给出对应的中文提示。
- 证书的 ACME 申请为面板端异步任务，插件轮询至证书状态为 `ready` 后再绑定到网站；申请超时（默认 5 分钟）或失败会在执行结果中说明原因，网站本身已创建并可通过 HTTP 访问。

## 相关项目

- [OpenWrt](https://openwrt.org/) — 路由器系统
- [OpenClash](https://github.com/vernesong/OpenClash) — OpenWrt 上的 Clash 客户端
- [miaomiaowuX](https://github.com/iluobei/miaomiaowuX) — 订阅服务器，提供覆写管理
- [1Panel](https://github.com/1Panel-dev/1Panel) — Linux 服务器运维管理面板，提供网站（OpenResty 反向代理）与证书管理
