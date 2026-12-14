# PRBeacon

登记的公开 GitHub 仓库可通过 GitHub Actions OIDC 发布静态 PR 预览。任何拿到预览链接的人都可以访问。管理后台只监听服务器本机，通过 SSH 转发访问，使用 Cloudflare Access MFA 登录。

上传由独立的 [PRBeacon Action](https://github.com/vegetables-school/prbeacon-action) 提供。

## 管理后台

管理界面由 Vue 与 TDesign 构建。部署包已包含静态资源，服务器无需安装前端依赖。打包命令在开发机或 CI 上运行，会按锁文件构建后台。开发时先运行 `npm --prefix bootstrap/admin-ui ci` 和 `npm --prefix bootstrap/admin-ui run build`，再使用现有的管理后台启动命令。

「部署预览」显示资源指标和发布汇总。「项目管理」按仓库显示预览数量、公网可达性和最近一次发布、下线或删除的时间。展开仓库后才加载该仓库的 PR 列表，可搜索 PR 或发布者，也可按发布状态筛选。部署服务器每分钟对当前页已发布预览的首页执行 HTTPS HEAD，校验证书和 HTML 响应。公网暂无独立探测，可点击预览链接从当前网络验证。预览详情包含 GitHub PR、Actions 日志、SHA、部署时间、文件占用和到期状态。下线会保留文件，删除会清除该 PR 的全部已发布版本。再次运行发布工作流可以重新生成预览。旧版本可能缺少仓库地址等历史字段。

「发布配置」用于设置部署域名、GitHub 仓库白名单、DNSPod 和证书，并启动或重启服务。管理后台只监听服务器本机，数据接口需要已登录的管理会话。

资源卡片显示部署数据所在文件系统的总量、已用与可用空间，以及宿主机 CPU 使用率和 1、5、15 分钟平均负载。Linux 启用 PSI 时，还会显示 CPU 等待压力。预览详情统计已保留日志中的成功 HTML 页面请求，包括适用的 304 缓存重验证。它统计请求次数，刷新或自动化请求也可能计入。静态资源和上传请求不计入，日志不保存 IP、请求头、Cookie 或查询参数。日志存放在服务器 `state/visits`，最多统计最近 7 天，达到滚动文件上限时实际覆盖时间会更短。旧访问不会补算。直接调用 Compose 时，先创建权限为 `0700` 且由 Caddy 用户拥有的 `state/visits`。通过后台应用配置时会自动准备此目录。


### 访问与上传限额

在「发布配置 → 访问与上传限额」可调整这三项，保存后立即生效。填 0 停用对应限额。

| 限额 | 默认 |
|---|---:|
| 同一个 IP 对同一 PR 的页面请求，每日 | 100 |
| 同一 PR 的页面请求合计，每小时 | 关闭，可设为 100 |
| 同一 GitHub 所属方经 OIDC 授权的上传，每日 | 100 |

每日和每小时窗口在 UTC 零点、整点重置。页面用预览自身的 `index.html`、`.html` 或 `.htm` 判断，HEAD 探测、JS、CSS 和图片不占额度。一个 PR 的多个地址共用额度。上传按 GitHub 所属方 ID 计数，页面额度用完不影响 CI；重复的上传授权不会再计数，已授权的 ZIP 发布会走原流程。超限返回 HTTP 429，并附 `Retry-After`。计数保存在发布器的持久卷，IP 使用带密钥的摘要。

公开预览 DNS 直连时使用 Caddy 实际看到的来源 IP。如果预览域名经过 Cloudflare 橙云代理，在服务端配置 `PREVIEW_CADDY_TRUSTED_PROXIES`，按 [.env.example](.env.example) 填入官方公布的 Cloudflare IPv4 和 IPv6 网段，再应用配置。Caddy 只在来自这些代理网段时读取 `CF-Connecting-IP`。

## 部署服务器

服务器需要 Node.js 22.13+、支持 `tarfile.data_filter` 的 Python 3（建议 3.12+）、Docker Compose v2 和 Linux 的 `flock`。管理后台通过 SSH 隧道和 Cloudflare Access MFA 访问。服务使用独立目录，避免原有私有预览产物被公开。

```sh
sh scripts/package-server.sh /tmp/prbeacon-server.tar.gz
```

在服务器解压到新的目录，按指引[配置 SSH 转发与 Cloudflare Access 登录回调](bootstrap/README.md#ssh--cloudflare-access-登录)。启用自动 DNS 和证书续期时，再配置公网 IPv4（`PR_PREVIEW_PUBLIC_IPV4`）及证书联系邮箱（`PR_PREVIEW_CERTIFICATE_EMAIL`，例如 `ops@example.net`）。

```sh
node bootstrap/bin/prbeacon.mjs admin --dir "$PWD" --bundle --port 8941
```

通过专用 SSH 隧道访问 `http://127.0.0.1:8941`，点击「使用 Cloudflare 登录」完成 MFA。登录后填写根域名和允许发布的公开 GitHub 仓库。例如 `example-org/site`。服务器记录仓库全名、数字仓库 ID 和所属方 ID。同一个组织下的每个仓库都需单独登记。手工部署可使用 [.env.example](.env.example) 和仓库白名单示例创建对应配置，见 [命令行部署](bootstrap/README.md)。SSH 转发和连接排查见 [通过 SSH 访问后台](bootstrap/README.md#通过-ssh-访问后台)。

例如根域名为 `example.net` 时：

| 用途 | 地址 |
|---|---|
| CI 上传 | `https://upload.example.net` |
| 公开预览 | `https://pr-42--example-org-prbeacon.preview.example.net/` |

同号 PR 按仓库分配不同地址。仓库名称太长或规范化后发生冲突时，域名会缩短仓库名并附上仓库 ID。已有的 `pr-42-r123456` 格式继续使用原地址。一张覆盖 `upload.example.net` 和 `*.preview.example.net` 的证书即可。后台的 **配置解析并绑定证书** 使用腾讯云 DNSPod 和 Let’s Encrypt，复用已匹配的 A 记录，遇到冲突停止。公网 DNS 和证书通过验证后，才能应用配置；健康检查失败时恢复上一次健康配置。用 `scripts/install-renewal.sh` 安装服务器续期任务，具体见 [腾讯云沙盒验收](docs/tencent-sandbox.md)。

## 更新 PRBeacon

默认分支通过 CI 后，预览版发布到 `ghcr.io/OWNER/REPO` 的 `preview` 和 `preview-<完整 SHA>` 标签。公开包支持匿名下载，私有包可在服务器配置只读凭据。推送 `vX.Y.Z` 标签并通过 CI 后，才会创建 GitHub Release。两个渠道都包含服务端包和预构建的 Linux AMD64 发布器镜像。

首次从版本包部署后，如需在后台安装后续版本，改用以下入口启动后台。用 systemd 部署时，将它设为后台的启动命令，工作目录与之前相同。管理员账号、会话、DNS 和证书配置沿用原部署目录。

```sh
node bootstrap/bin/prbeacon.mjs init
```

登录后在「发布配置 → PRBeacon 更新源」填写 `OWNER/REPO`。也可以用环境变量 `PRBEACON_RELEASE_REPOSITORY` 提供缺省值，后台清空设置时恢复该缺省值。更新源决定服务端从哪里下载安装代码。正式版和 GHCR 预览版安装前必须通过服务端固定的 Ed25519 公钥校验。首次迁移需更新后台监督进程。见 [更新签名配置](bootstrap/README.md#更新签名)。

私有正式版仓库可通过服务端的 `PRBEACON_RELEASE_TOKEN` 提供该仓库的只读 Contents 权限，令牌仅用于环境变量指定的仓库。私有预览版使用独立的 GHCR 读取凭据，配置步骤见 [从私有 GHCR 更新](bootstrap/README.md#从私有-ghcr-更新)。普通 `prbeacon admin` 可检查版本，安装由 `admin-service.mjs` 管理。

同名重建源码仓库后，已有 GHCR 包可能保留原来的访问授权。在包设置的 **Manage Actions access** 下为新仓库授予 **Write**，再运行预览版发布工作流。

登录后，管理后台每 10 分钟检查一次正式版。预览版只在「版本更新」点击「检测最新版本」时查询。页面显示运行版本、候选提交 SHA、提交说明和比较结果。通过手工源码包安装且没有版本元数据时，页面显示「当前安装包没有版本标识」，可手动选择带版本标识的构建。

两个渠道共用安装流程。GHCR 的 `preview` 标签用于发现最新版本，安装使用已选清单中的两个固定 blob 摘要。下载后校验产物长度和 SHA-256，再载入预构建镜像。切换期间后台和公网服务可能短暂断开。只有公网栈的 Compose 健康检查和本机新版后台检查都通过后，才记录为已安装。失败时尝试恢复上一版后台、Compose 定义和镜像。证书、域名配置、会话、预览产物和访问记录继续使用原部署目录。请保留初始部署目录的程序文件及最近一次可用镜像，以便回滚。

测试版在「版本更新 → 检查开放 PR」分页查询发布仓库。PR 验证通过后，GitHub Actions 为 PR 当前提交生成安装产物 ZIP，包含服务端、Linux AMD64 发布器镜像和 `SHA256SUMS`。构建产物最多保留 7 天。当前提交没有成功产物时，页面显示暂无安装包。下载通过 GitHub Actions，需登录有权限的 GitHub 账号。私有仓库的查询凭据还需要该仓库的 Pull requests 和 Actions 只读权限。

测试版用于独立环境。解压 ZIP 后可用 `sha256sum -c SHA256SUMS` 校验，再将服务端包解压到独立部署目录，按「部署服务器」启动。安装 ZIP 随 CI 产出，PR 的静态网页预览仍由 OIDC 上传工作流发布。

从旧预览版迁移时，需要一次性升级运行中的后台和 systemd 启动入口指向的 `admin-service.mjs`。旧后台只查询 GitHub Releases，旧启动入口也无法从 GHCR 下载。迁移前请备份部署目录，继续使用原有配置、证书、会话和预览数据。操作步骤见 [现有服务器的手动部署与回滚](bootstrap/README.md#现有服务器的手动部署与回滚)。

## GitHub Actions 接入

「项目管理」按已接入的仓库同步 GitHub 上的开放 PR，并展示已部署版本的提交和固定预览地址。关闭或合并后可在「已归档」查看部署记录，已删除的部署进入「删除记录」。CI 仍负责提交静态产物，GitHub Actions 构建包过期不会删除已发布的预览。


将 [构建示例](examples/github-actions/build-preview.yml) 和 [发布示例](examples/github-actions/publish-preview.yml) 放入目标仓库的 `.github/workflows/`。发布文件固定为 `publish-preview.yml`，保存在默认分支。将发布示例中的 `REPLACE_WITH_V2_COMMIT_SHA` 替换为支持产物溯源的 [PRBeacon Action](https://github.com/vegetables-school/prbeacon-action) 完整提交 SHA。接入仓库的运行时变量只需设置 `PREVIEW_UPLOAD_URL`，例如 `https://upload.example.net`。

构建 job 在 `pull_request` 下生成静态产物。发布 job 接收 `workflow_run`，下载产物并用短期 OIDC 令牌上传。构建产物作为静态文件处理，发布服务不会执行其中的脚本。

新预览默认以 `pr-编号` 开头。首次发布时，可以在上传 Action 的 `with` 里为指定 PR 填写 `alias: dark-mode`，得到 `dark-mode--example-org-prbeacon.preview.example.net`。别名为 1–16 个小写英文字母、数字或连字符，首尾须为字母或数字，`pr-数字` 保留给默认地址。同一仓库的另一个 PR 已使用此别名时，发布会被拒绝。同一 PR 重跑时可以省略别名或继续传原值，改填不同别名会被拒绝。

服务器核对 GitHub 签名、仓库白名单、公开可见性、默认分支、工作流和运行批次。仓库从白名单移除后，应用配置即停止授权新发布和重新开启，历史预览在清理任务中下线。上传与发布各使用一次性授权，绑定仓库、PR、提交 SHA、GitHub 构建运行 ID、产物 ID 和 ZIP 的 SHA-256。服务端只接收对应成功构建中唯一、未过期的 `preview-site` 原始 ZIP。重跑发布同一 PR、同一 SHA 和相同 ZIP 不会生成第二份部署。发布前复核 PR 仍打开且提交仍是当前 head。任何预览都只能读取其仓库 ID 下的静态文件，公开产物保存在独立的 `state/public`。
每个仓库默认最多使用 5 GiB。已暂存的上传、待完成的上传和已发布版本均计入配额。每日清理时，所有满 30 天的产物都会删除。当前产物到期时，服务同时下线公网预览并保留删除记录。每个版本独立计时，有匹配的部署记录时从成功发布时间算起，否则使用产物版本目录的修改时间。访问页面、关闭预览或重新开启都不会重置这个时间。HTTPS 探测失败本身不会触发清理。暂存上传和授权记录满 1 天后清理。

查询到 PR 已关闭时，服务保存 GitHub 返回的关闭时间和下线期限。关闭满 7 天后，服务按本地记录移除其公网入口。期间如果确认 PR 已重新开放，服务会清除关闭期限。已下线的产物仍按原有 30 天期限清理。

每日清理时，若 GitHub 确认仓库已转私有，或仓库的 Owner 已不在发布名单，服务会移除该仓库所有预览的公网入口。仓库查询返回 404 或暂时失败时，从首次无法核实起保留 72 小时。期间核验成功会清除计时。超过宽限期后，服务在下一次清理时下线预览，并记录原因。

恢复发布资格后，若原产物还在，且 GitHub 确认仓库符合规则、PR 开放、当前 SHA 一致，可以手动重新开启原链接。否则需要重新发布。

### 查询与备份预览记录

发布器首次启动时，将旧部署记录、删除历史和仓库核验计时一次性导入 `state/public/.preview-catalog/metadata.sqlite`。导入事务成功后，发布器只写 SQLite 中的这些记录，原文件保留供迁移前备份核对。静态产物和域名路由仍存放在原目录。

已登录的管理客户端可以通过 `GET /api/preview-records?repository=123&view=current&page=1&limit=50` 分页查询。仓库参数可省略，`view` 支持 `current`、`latest`（含该 PR 最新的删除记录）和 `deleted`（删除历史），每页最多 100 条。该接口沿用后台登录权限。

跨工程分析可使用 SQLite 只读备份，线上数据库由发布器写入。运行期间使用 SQLite 的备份命令，例如 `sqlite3 -readonly state/public/.preview-catalog/metadata.sqlite ".backup '/path/to/preview-metadata.sqlite'"`。如需完整回滚，数据库备份和对应的静态产物应来自同一份停写快照。旧版回滚应使用迁移前的快照，因为旧版读取的是 JSON。

后台必须设置 PR 预览根域名。上传根域名留空时，上传入口为 `upload.<PR 预览根域名>`。设置不同的上传根域名时，上传入口为 `upload.<上传根域名>`。使用不同注册域名可隔离业务站的域 Cookie。涉及两个 DNSPod 区域时须分别授权，后台 CAM 策略支持填写两个域名 ID。


## Vite + Vue 部署测试

[示例](examples/vite-vue-demo) 是一个带计数按钮的静态页面。用 Node.js 24 构建：

```sh
cd examples/vite-vue-demo
npm ci
npm run build
npm run preview
```

构建产物在 `examples/vite-vue-demo/dist/`。[预览验收 workflow](.github/workflows/demo-build.yml) 构建示例和后台，在 Runner 上验证 HTTPS 上传、匿名访问、关闭和重新开启，并保留 `preview-site` artifact。配置仓库变量 `PREVIEW_UPLOAD_URL` 后，[Demo 发布 workflow](.github/workflows/publish-preview.yml) 会在 PR 验收通过时部署静态产物，并在 PR 中更新「打开 Demo 预览」链接。

公开使用者仓库按 [GitHub Actions 接入示例](examples/github-actions/publish-preview.yml) 设置 `PREVIEW_UPLOAD_URL`，发布后的链接出现在发布任务的 Summary。

## 本地验证

```sh
python3 -m unittest discover -s tests
node --test bootstrap/test/deployment.test.mjs
```

设置 `CADDY_BIN` 和 `DUFS_BIN` 后，Python 测试还会使用真实 Caddy、Dufs 和 HTTPS，配合本机模拟的 GitHub OIDC 与 PR API，验证两个仓库各自上传、匿名查看、跨仓库拒绝和有效性校验。

版本更新端到端测试在 Linux 上使用本机 Docker Compose。它模拟 GitHub Releases、GHCR 和 Cloudflare Access 签名身份，再用独立 Compose 项目验证成功安装、健康检查失败后的回滚，以及原 HTTPS 预览、静态资源和同一会话仍可用。管理后台与 HTTPS 测试入口只绑定随机本机端口。先构建后台，再运行：

```sh
npm --prefix bootstrap/admin-ui ci
npm --prefix bootstrap/admin-ui run build
node --test bootstrap/test/e2e/version-updates.test.mjs
```

Rootless 的真实 IP、证书续期同步和更新回滚验收见 [运维与验收说明](docs/rootless-acceptance.md)。
