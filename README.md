# My-Openwrt-OpenClash-Browser-Plugin

> Chrome/Edge browser plugin to manage OpenWrt router's DHCP, DNS and OpenClash rules.

一个 Chrome/Edge 浏览器插件，用于内网路由器关键信息的快速管理：无需每次进入 OpenWrt 管理界面，即可在浏览器内查看和编辑 **DHCP、DNS、OpenClash 规则**，并以可视化总览掌握整个内网的配置与运行状态。

## 目标

创建一个浏览器插件，用于内网路由器关键信息的快速管理，免去每次进入 OpenWrt 路由器管理界面操作的麻烦。

## 背景与核心场景

### 1. DHCP（核心）

内网服务器众多，需要快速查询和管理「MAC 地址 → 固定 IP」的静态分配配置。

### 2. DNS（核心）

内网众多服务器的 DNS 需要配置指向。支持特定域名的精确解析，也支持泛化的域名解析，指向某个 IP。

### 3. OpenClash 规则（核心）

访问不同网页出现问题时，都要去路由器后台或订阅服务器修改规则，更改该网页的 OpenClash 路由节点，非常麻烦，需要在浏览器内快捷完成。

### 4. 全局可视化管理（插件首页）

- 简洁、汇总地可视化整个内网的关键信息：配置情况、运行情况、路由走向、网络质量等。
- 展示当前网络的活动连接。
- 作为插件进入的首页；按不同领域（DHCP / DNS / OpenClash 等）提供入口，可视化进行编辑和管理。

**管理范围**：主要用于管理 OpenWrt 的 **DNS、DHCP** 和 **OpenClash 规则**，以上前三条是最主要、最高频的功能。如有其他必要的关键配置可自行加入，但不得影响前三条的优先级。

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
- 可选「页面路由浮窗」（在「设置」中开关与自定义）：选定默认路由器后，访问网页时在右上角通过 Shadow DOM 浮窗显示当前页面的主连接及所加载的活动连接（域名 / IP）的出口节点（`DIRECT` 或具体代理节点，优先取 Clash `/connections` 实时路径，回退规则推算）；页面加载展开数秒（可配置，悬停暂停）后缩小为小圆形按钮（图案、颜色、透明度均可配置，默认半透明不影响浏览），点击任意条目可直接打开快捷规则窗口。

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

## 默认配置与私密配置

| 配置项 | 默认配置（仓库 / GitHub Release） | 私密配置（仅本地，不提交） |
| --- | --- | --- |
| 路由器 | `192.168.1.1`，用户名 `root`，密码 `password` | 真实路由器的 IP、用户名、密码 |
| miaomiaowuX | 留空，由用户填写 | 真实服务器地址与 API Token |
| 用途 | 对外发布的默认值 | 本地测试、本地发布插件时的默认配置 |

- **默认配置**：使用默认配置连接不通时，由用户根据插件提示进行修改。
- **私密配置**：只用于本地测试和本地发布，**不写入代码、不提交仓库**。统一存放在仓库根目录的 `local.config.json` 中，该文件已被 `.gitignore` 排除。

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
  }
}
```

## 开发、构建与安装

环境要求：Node.js >= 22。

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
- **本地凭据加密**：路由器密码、Clash API 密钥与 miaomiaowuX 令牌在 `chrome.storage.local` 中以 AES-GCM 密文保存，避免明文落盘。

## 兼容性说明

| 固件 / 环境 | ubus 权限 | 文件读写与重启 | Clash API `:9090` | 说明 |
| --- | --- | --- | --- | --- |
| OpenWrt 官方 / ImmortalWrt（如 25.12） | 完整 | 支持 | 自动读取密钥 | 全部功能可用 |
| QWRT 等 Lean 系 Lua LuCI 固件（如 21.02-SNAPSHOT） | 通过 `acl.d` 最小 ACL 授予 `system` / `network.interface` / `service` / `uci` | 安装兼容的 `rpcd-mod-file` 并授权后完整支持；无 `rpcd-mod-luci` 时 CPU 与连接数自动回退读取 `/proc` | 自动读取端口与密钥（或手动覆盖） | 可实现完整管理（不再误报权限受限） |

若希望在受限固件上开启 ubus 基础只读/UCI 权限（不涉及 `file.*`），可检查 `/usr/share/rpcd/acl.d/` 是否缺少授予 `system`、`network.interface`、`uci`、`service` 的 ACL JSON 文件；如需本地规则直写与重启 OpenClash，固件还需安装 `rpcd-mod-file`。

## 相关项目

- [OpenWrt](https://openwrt.org/) — 路由器系统
- [OpenClash](https://github.com/vernesong/OpenClash) — OpenWrt 上的 Clash 客户端
- [miaomiaowuX](https://github.com/iluobei/miaomiaowuX) — 订阅服务器，提供覆写管理
