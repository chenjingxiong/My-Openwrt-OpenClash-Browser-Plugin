# 项目进度总结（STATUS）

> 更新日期：2026-12-29　|　当前版本：v0.2.0　|　分支：main

## 一、项目定位

Chrome/Edge（Manifest V3）浏览器插件：在浏览器内直接管理 OpenWrt 路由器的 **DHCP、DNS、OpenClash 规则**，可视化总览内网运行状态；并管理多台 **1Panel 面板网站（反向代理 / HTTPS 证书）**，一次填写、同步下发到内网与公网面板。

## 二、已实现功能

### 1. 路由器连接与凭据安全 ✅
- 多路由器配置，凭据 AES-GCM 加密存储于 `chrome.storage.local`（路由器密码、Clash API 密钥、miaomiaowuX 令牌、1Panel API Key 均密文落盘）。
- OpenWrt 通信：uhttpd `/ubus` JSON-RPC 登录 + 能力探测（`system`/`network`/`dhcp`/`openclash`/`file`/`exec`/`luci`/`service`）；`session.login` 受限时自动回退 LuCI 表单登录（sysauth cookie）。

### 2. DHCP 管理（核心）✅
- UCI 静态绑定（MAC → 固定 IP、主机名）增删改查；展示当前租约与 ARP 表辅助选择。
- 支持一条绑定填多个 MAC、从租约/ARP 一键带入。

### 3. DNS 管理（核心）✅
- dnsmasq 域名解析配置：精确域名与泛域名（通配）解析指向指定 IP。

### 4. OpenClash 规则管理（核心）✅ 双模式
- **本地直写**：读写 `/etc/openclash/custom/openclash_custom_rules.list` 并重启 OpenClash；长任务走 `start-stop-daemon` 后台分离 + 轮询，规避 ubus 30s 超时。
- **订阅覆写（miaomiaowuX）**：经 MCP 端点（`/mcp` + `mmwx_` Bearer 令牌）管理托管覆写规则，再触发路由器更新订阅；删空规则自动清理托管覆写。
- Clash REST API 直连（默认 9090，自动读取 `uci openclash.config.cn_port` 与 dashboard 密码，可手动覆盖）。
- 快捷操作：页面路由浮窗（Shadow DOM，展示当前页主连接与活动连接的出口节点，可展开/常驻小圆钮/站点或全局隐藏）、网页内快捷规则弹窗、独立快速规则页、右键菜单入口、工具栏 popup。

### 5. 全局可视化首页 ✅
- 总览：CPU / 内存 / 负载 / 连接数（受限固件自动回退读 `/proc`）、活动连接列表（Clash `/connections` 实时采集）、路由走向覆盖展示。
- 按领域（DHCP / DNS / OpenClash / 1Panel / 设置）分页入口。

### 6. 1Panel 多面板管理 ✅
- 接口自适应 v1（`/api/v1`）/ v2（`/api/v2`），`1Panel-Token` MD5 签名；面板自动发现引导（工具栏探测当前页是否为 1Panel，自动填地址并尝试读取 API Key）。
- 批量新建反向代理：勾选多面板一次下发（主域名/别名/泛域名/端口/目标/Host 透传/分组/证书）；按已有站点统计域名后缀、从路由器 DHCP 选内网 IP、同名域名冲突跳过。
- HTTPS 证书四种方式：不启用 / 面板已有证书（按域名含泛域名匹配）/ 手动导入 PEM / ACME 自动申请（面板异步签发 + 插件轮询后再绑定）；HTTP 访问方式、TLS 协议、HSTS。
- 已有网站管理：汇总列表（类型/状态/HTTPS 到期倒计时/反代目标）、搜索筛选；反代规则、HTTPS、域名增删编辑。

### 7. 工程化与发布 ✅
- TypeScript + Preact/htm + esbuild（原生 ESM）；Vitest 单元测试 8 个文件 62 用例。
- CI：typecheck + test + 通用默认值构建 + `local.config.json` 防泄校验 + 产物 artifact。
- Release：推送 `v*` 标签（与 `package.json` 版本一致校验）自动打包 zip + sha256 并发布 GitHub Release。
- 私密配置隔离：`local.config.json` 已 gitignore，本地构建注入、通用构建使用默认值。

## 三、进度指标

| 项 | 状态 |
| --- | --- |
| 版本 | v0.2.0（3 次提交，README 需求 8 大项全部有对应实现） |
| 代码规模 | 约 8500 行 TS（含 UI 视图 9 个、lib 模块 22 个、测试 8 个） |
| 质量 | `npm run check` 通过：typecheck ✅ / 62 用例全绿 ✅ / 构建 ✅ |
| CI/CD | GitHub Actions CI 与 Release 工作流均已上线 |

## 四、欠缺与待办

### 高优先级
1. **测试盲区**：单元测试集中在 `src/lib`；UI 组件（Preact 视图）、content 浮窗、background 消息分发无自动化测试，无端到端/真实固件集成测试。
2. **多固件兼容实测**：官方 OpenWrt / ImmortalWrt、Lean 系 QWRT（21.02）的兼容矩阵缺少系统化实测记录；受限固件依赖 `rpcd-mod-file` 与最小 ACL 配置。
3. **权限收敛**：`<all_urls>` + `webRequest` + `cookies` 权限较大，上架 Chrome Web Store / Edge Add-ons 审核存在风险，需评估缩小 host 范围或 optional 权限。

### 中优先级
4. **发布渠道**：目前仅 GitHub Release 手动加载，未上架应用商店、无浏览器自动更新链路。
5. **1Panel v2 反代规则删除/启停**：面板未提供接口，插件只能提示改在面板操作，待面板版本跟进。
6. **DNS/DHCP 高级能力**：如 dnsmasq 更多选项（ipset/nftset、address= 高级语法）、接口级 DHCP 配置、批量导入导出。
7. **文档补充**：CHANGELOG、贡献指南、带截图的使用手册。

### 低优先级
8. i18n 多语言（界面目前中文为主）、Firefox MV3 兼容、深色模式、大连接列表性能优化（虚拟滚动）。

## 五、风险与注意事项

- `local.config.json` 含真实路由器/面板凭据，已被 `.gitignore` 排除且 CI 双重校验，**任何情况下不得提交**；如曾泄漏需立即轮换密钥。
- Release 产物只含通用默认配置（192.168.1.1 / root / password），不含任何私密信息。
