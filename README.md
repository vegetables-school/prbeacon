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

在「版本更新」顶部点击「立即检测」，并行查询 GitHub Releases 正式版、GHCR 预览版和开放 PR 列表首页及对应的安装包，不使用正式版提示的 10 分钟缓存。手动检测只展示比较结果，不触发安装，也不重置自动检测计时。需要手动安装时请核对提交 SHA 和说明，再点击「下载并安装」。

自动更新默认关闭。首次使用需升级 systemd 启动的监督进程和后台，配置更新仓库、当前版本标识和签名公钥 `PRBEACON_UPDATE_PUBLIC_KEY_FILE`。在目标实例的「版本更新 → 自动更新」开启自动安装，选择正式版或预览版及间隔（默认 10 分钟，也可选 15、30 或 60 分钟），保存后一个间隔执行首次检测。无需浏览器常开。策略保存在部署目录的 `.local/auto-update.json`，仅对选定仓库生效。测试版不参与自动安装。

自动更新仅接受提交历史明确领先的同渠道候选。检测到上传或待发布任务时延后切换。自动安装失败的同一版本不会循环重试，可手动再次检测并安装。两个渠道均验证发布签名、固定产物摘要和下载长度。对比已验签的服务端包与当前容器对应的版本文件，运行文件一致时只切换后台、检查进程及提交 SHA，失败则恢复原后台。此路径不下载发布器镜像，保留原容器和 Compose 目录。若需更新基础镜像，请显式修改 Dockerfile 中的基础镜像版本。

运行文件有变化或无法确认相同时，执行完整升级，上传和预览可能短暂中断。Compose 和后台健康检查通过后才记录新版本，失败时尝试恢复原版本。请保留初始部署目录、当前和上一版本及其 `stack` 指向的版本目录和镜像。配置、证书、会话、预览产物和访问记录使用原部署目录。

测试版在「版本更新 → 立即检测」分页查询发布仓库。PR 验证通过后，GitHub Actions 为 PR 当前提交生成安装产物 ZIP，包含服务端、Linux AMD64 发布器镜像和 `SHA256SUMS`。构建产物最多保留 7 天。当前提交没有成功产物时，页面显示暂无安装包。下载通过 GitHub Actions，需登录有权限的 GitHub 账号。私有仓库的查询凭据还需要该仓库的 Pull requests 和 Actions 只读权限。

测试版用于独立环境。解压 ZIP 后可用 `sha256sum -c SHA256SUMS` 校验，再将服务端包解压到独立部署目录，按「部署服务器」启动。安装 ZIP 随 CI 产出，PR 的静态网页预览仍由 OIDC 上传工作流发布。

从旧预览版迁移时，需要一次性升级运行中的后台和 systemd 启动入口指向的 `admin-service.mjs`。旧后台只查询 GitHub Releases，旧启动入口也无法从 GHCR 下载。迁移前请备份部署目录，继续使用原有配置、证书、会话和预览数据。操作步骤见 [现有服务器的手动部署与回滚](bootstrap/README.md#现有服务器的手动部署与回滚)。

## 共用 Workers 预览域名（可选）

启用后，PR 和手动站点共用一个 Worker，按完整主机名分别绑定。例如 `pr-4.org-repo.example.com` 和 `web.demos.example.com` 各占一个 Custom Domain。管理员创建分组不占额度。CI 配置、OIDC、上传入口、管理登录均保持原样。没有配置 Workers 时继续使用原有域名流程。

1. 在独立预览区域使用 [Worker 源码](bootstrap/workers/preview.ts) 和 [Wrangler 示例](bootstrap/workers/wrangler.toml)。把 `ROOT_DOMAIN` 改为已应用的预览根域名。只使用专用 Worker，关闭 workers.dev 和预览 URL。运行时 Secret `ORIGIN_SECRET` 使用随机 32 字节的小写十六进制值，禁止写进源码、明文示例或 CI 日志。
2. 在同一区域把 `prbeacon-origin.<根域名>` 单独路由到已有预览 Tunnel，保留 HTTP Host。使用本地 Caddy 的 HTTPS 端口，TLS 的 `originServerName` 填源站证书覆盖的主机名。保持源站端口仅本机监听，配置可信代理，不要把回源域名也绑定到 Worker。禁止对此入口启用公共缓存。
3. 在后台服务的私有环境中同时设置 `PRBEACON_PREVIEW_TUNNEL_ID`、`PRBEACON_WORKER_ACCOUNT_ID`、`PRBEACON_WORKER_SERVICE`（与 Wrangler 名称一致）及 `PRBEACON_WORKER_SECRET`（同上）。后台保存目标区域的 Cloudflare Token 和 Zone ID。令牌仅授权目标账户的 Workers 域名管理、账户用量读取，以及目标区域和 DNS 读取。Workers 管理权限可能覆盖同账户其他服务，宜使用独立账户。应用服务配置后使 Caddy 和发布器加载新参数。只在服务端设置这些内容。
4. 发布时先校验归属和产物，再绑定精确域名，等待 HTTPS 探测确认真实 IP 与原主机名。失败保留旧内容，可用相同地址重试。现有同名 DNS、未登记的旧绑定和其他 Worker 一律不接管。已有 CNAME 的历史地址要单独安排迁移，否则重新发布该地址会被拒绝。不会自动购买 ACM、修改套餐或开放源站。

**等待 HTTPS**。手动 ZIP 和 PR 复用发布器与 SQLite。域名绑定成功而 HTTPS 暂未就绪时，发布器保存已校验的静态文件并返回等待状态。每约 30 秒探测一次，成功后自动切换，旧站点在此之前继续提供原内容。刷新页面、离开后台或重启发布器都不会丢失任务。PR 切换前再次检查授权和当前提交。关闭、删除或新部署会取代旧任务。

等待 30 分钟仍未通过时，在「手动站点」或「项目管理」点击「重试部署」。从首次上传起 24 小时内可复用该产物。ZIP 校验失败、DNS 冲突等入队前错误需先修复再提交。上线前同步升级 Worker、服务端和使用方固定的 Action SHA。新版 Action 使用原上传域名的 `GET /deployment-status` 查询随机任务号，仅在发布成功后写入 URL。工作流应预留超过 30 分钟。停止工作流不会撤回后台任务。

**设置 → Cloudflare 预览域名** 显示区域绑定数和账户当天 Workers 请求估计值。按 100 个域名、每日 100,000 次请求预警，达到任一上限的 80% 即提示。请求量来自账户分析，按 UTC 统计，可能有延迟，静态资源也可能计入。缺少数据时显示未知。域名满额时仍允许更新已绑定的站点。请求额度耗尽可能影响全部预览。

管理服务启动及每小时核对一次。在 `.local/worker-domains.sqlite` 记录本服务创建的资源 ID 和归属，随私有配置备份。回收前核对部署目录、发布目录下的 SQLite 记录和远端绑定。普通下线保留域名。删除预览后立即移除产物并保留删除记录。删除、到期下线或失去资格下线满 24 小时后，系统在下一次检查时解绑本服务拥有的 Custom Domain。期间同一 PR 或同一手动站点重新部署可复用原绑定。未发布成功的预留地址从最后一次申请起保留 24 小时。有待处理部署、归属不明或解绑失败时保留并重试。独立 DNS 和共享 Tunnel 不受影响。原有 30 天产物清理与 PR 关闭 7 天后下线策略不变。

**Workers 证书只读监测（可选）**

[Cloudflare 解绑后可能保留高级证书](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#certificates)。PRBeacon 只解绑域名，不删除证书。域名额度和[证书包配额](https://developers.cloudflare.com/api/ssl/certificate-packs/quota/methods/get/)分开计算。

在管理服务私有环境中设置 `PRBEACON_CERTIFICATE_CLEANUP=audit`，将目标区域仅有 SSL and Certificates Read 权限的令牌以单行纯文本保存在 `.local/worker-certificates.token`，权限 0600。旧的 `delete` 模式已移除，升级时请改为 `audit` 并撤销证书写权限。设置页每小时同步，可手动刷新。高级证书用量达到配额的 80% 时预警。无法读取时显示未知，不阻塞部署或解绑。

在已加载后台环境变量的服务目录执行以下命令，可单独核对区域配额、证书包、Worker 归属和解绑后仍匹配原证书 ID 的待核对地址。该命令仅允许在 `audit` 模式运行，不会调用域名解绑流程。未匹配到 Worker 的证书不代表可以删除。

```sh
node --input-type=module -e 'import { previewDomains } from "./bootstrap/bin/cloudflare-domains.mjs"; console.log(JSON.stringify(await previewDomains(process.cwd()).auditCertificates(), null, 2))'
```

## 管理员手动部署独立站点

通过 SSH 打开本机后台并完成现有 Cloudflare Access MFA 后，进入「手动站点」。Workers 模式可直接点击「新建站点」，选择根域名作为地址后缀，输入 `landing` 即可生成 `https://landing.example.com/`，无需分组。已有同名 DNS 或独立服务时停止，不能直接覆盖。

若要多层地址，先点击「创建二级域名」，在弹窗输入分组（例如 `demos`），Workers 模式先登记分组，首次部署时自动配置对应地址。通配模式会在创建分组时验证 DNS 和 HTTPS 回源。已有分组可直接选择。同一个分组可创建多个地址，地址标识与二级域名分组分别支持 1–32 位小写字母、数字或连字符，首尾为字母或数字。

点击「新建站点」，选择二级域名、填写地址标识并选择 ZIP，点击「新建并部署」。例如预览根域名为 `example.com`，分组为 `demos`，地址标识为 `web`，固定地址为 `https://web.demos.example.com/`。完整地址加粗显示在地址标识上方；站点名称字段已移除。域名分组与 GitHub 仓库域名共享占用登记，冲突时拒绝创建，避免影响原 OIDC 预览。

未启用 Workers 时，域名配置跟随当前服务器模式。相同 DNS 记录直接复用，冲突时停止。签发或回源失败时保留已创建的记录，可用相同名称重试。

- Cloudflare Tunnel（Rootless 唯一支持的方式）自动创建代理通配 CNAME。新记录先检查现有边缘证书是否覆盖 `*.demos.example.com`，签发中会短暂等待。已有记录直接验证 HTTPS。普通全托管区域的 [Universal SSL](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/) 通常仅覆盖到 `*.example.com`。不会订购证书、切换套餐或自动开放源站。
- 已显式开启直连的非 Rootless 服务（`PRBEACON_ALLOW_DIRECT_ORIGIN=1` 且未使用 Tunnel）需配置证书邮箱、Certbot 与 Cloudflare DNS 插件。确认条款后创建公开源站 IP 的通配 A 记录，通过 DNS-01 免费申请或复用 Let’s Encrypt 证书。复用仓库的证书校验、Caddy 热加载和每小时同步，续签依赖已有 Certbot 定时任务。源站证书无法代替 Cloudflare 边缘证书。

无需 GitHub 仓库或 PR；仓库白名单留空时拒绝全部 OIDC，仅允许已登录管理员手动部署。

ZIP 根目录须有非空 `index.html`。后台只接受已登录、同源、长度明确的 ZIP 请求，身份由验证过的 Access 配置提供。上传以流传入现有发布容器，通过与 OIDC 上传相同的 ZIP 解包器校验，不在宿主机解包或执行上传的代码。限制为 ZIP 100 MiB、解压 300 MiB、5,000 项，拒绝目录穿越、隐藏路径、重复路径、符号链接及特殊文件。每个手动站点复用仓库存储配额（默认 5 GiB），同时计入全局容量及磁盘预留。所有手动站点共用一份管理员每日上传额度，额度沿用「每个 GitHub 所属方每日上传上限」，计数独立于 GitHub，默认 100 次。公开页面复用现有每日 IP / 每小时站点限流，JS、CSS 等静态资源不计页面访问额度。

站点管理支持「更新 ZIP」「下线」「重新开启」「删除」。更新沿用原地址，失败保留上一版，过期或并发操作基于部署版本核对。删除清除所有版本，主列表隐藏，删除记录保留原地址、发布者、ZIP SHA-256、部署时间和删除时间。删除后的 24 小时内可复用本站的 Workers 绑定。解绑后重新创建时会检查同名 DNS 冲突。共享通配域名无需解绑。复用地址后旧链接会打开新内容，请仅在相同信任范围内复用。成功部署的产物 30 天到期，由现有每日清理任务清理；访问、下线和重新开启不会延长期限。来源统一标记为「管理员手动部署」，后台操作进入现有审计日志。

手动站点元数据存放于现有 `metadata.sqlite` 的独立 `manual_sites` / `manual_deletions` 表，产物位于 `state/public/manual/[分组.]<地址标识>/`，不写入 GitHub PR 记录、不冒用 OIDC 构建证明。新接口仅位于 SSH 后台，公网 CI 上传路由不增加手动上传入口。分组查询与创建使用已登录同源的 `/api/manual-domains`。查询使用 `GET /api/manual-sites`（删除历史为 `?view=deleted`）；管理使用同源、已登录的 `POST /api/manual-sites/manage`。网页预览执行的 JavaScript 仍应视为不可信内容。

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

设置 `CADDY_BIN` 和 `DUFS_BIN` 后，Python 测试还会使用真实 Caddy、Dufs 和 HTTPS，配合本机模拟的 GitHub OIDC 与 PR API，验证两个仓库各自上传、匿名查看、跨仓库拒绝和有效性校验。 手动站点测试同时覆盖 ZIP 解包拒绝、容量、发布中断恢复、并发列表、固定地址更新及删除记录；HTTPS 测试验证手动站点的页面 429、静态资源放行、CI 上传不受影响，以及空仓库白名单拒绝全部 OIDC。Node 测试复用现有 Access 签名测试，检查手动接口的登录、同源和公网隔离，并通过只接受固定命令的测试适配器运行真实 Python 发布模块。

版本更新端到端测试在 Linux 上使用本机 Docker Compose。它模拟 GitHub Releases、GHCR 和 Cloudflare Access 签名身份，再用独立 Compose 项目验证成功安装、健康检查失败后的回滚，以及原 HTTPS 预览、静态资源和同一会话仍可用。管理后台与 HTTPS 测试入口只绑定随机本机端口。先构建后台，再运行：

```sh
npm --prefix bootstrap/admin-ui ci
npm --prefix bootstrap/admin-ui run build
node --test bootstrap/test/e2e/version-updates.test.mjs
```

该测试还通过真实后台 HTTP 接口上传 ZIP，新建独立站点、拒绝重名并更新原地址，随后确认升级和回滚没有丢失手动站点。手动发布与 OIDC 的 Compose 共存测试只能在可丢弃的本地 Linux 虚拟机中运行：

```sh
mkdir -p "$HOME/prbeacon-acceptance"
TMPDIR="$HOME/prbeacon-acceptance" PRBEACON_COMPOSE_TEST=1 python3 -m unittest tests.test_compose_manual -v
```

它复用生产 Compose 的网络、挂载和资源限制，启动真实 Caddy、Dufs、发布器，验证跨挂载点发布、恶意 ZIP 拒绝及原站保留、两个仓库 OIDC 上传和跨仓库拒绝。测试临时目录应放在磁盘上，保留正常的磁盘预留保护，避免小容量 `/tmp` 内存盘触发 507。仅 GitHub 身份、API 与产物来自本地签名夹具；这不替代真实 GitHub Actions 的线上验收。测试身份服务需要对容器可达，故不要在生产服务器运行此测试。

Rootless 的真实 IP、证书续期同步和更新回滚验收见 [运维与验收说明](docs/rootless-acceptance.md)。
