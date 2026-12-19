# PRBeacon 命令行部署

需要 Git、Node.js 22.13+、支持 `tarfile.data_filter` 的 Python 3（建议 3.12+）、Docker Compose v2 和 `flock`。在新建部署目录中运行。通过 `--repository OWNER/REPO` 或 `PR_PREVIEW_REPOSITORY` 指定要拉取的 GitHub 仓库。部署代码仓库需要凭据时，可在本机使用 Git HTTPS 凭据，或为安装进程提供仅能读取部署代码的 `PR_PREVIEW_GITHUB_TOKEN`。

## Rootless Docker 和源站隔离

按 [Docker Rootless 安装文档](https://docs.docker.com/engine/security/rootless/) 为专用服务账号启动用户级 Docker，并启用 `loginctl enable-linger`。该账号不得加入 `sudo`、`wheel` 或 `docker`，不得拥有单独的 sudoers 授权，也无需 SSH 登录权限。后台监督进程只连接 `/run/user/<uid>/docker.sock` 并校验 Rootless 模式。正式 systemd 单元开启禁止提权、限制宿主文件写入并隐藏 rootful Docker socket。

通过后台应用配置时，Caddy、Dufs 和发布器在各自容器中使用 UID/GID 0，由 Rootless 用户命名空间映射为宿主专用服务账号。三个容器保留只读根文件系统、移除全部 capabilities、禁止获取新权限。部署数据和 TLS 私钥应由服务账号持有。公开源站默认回源 `https://127.0.0.1:8443`，可配置为其他回环地址上的非特权端口。使用 Cloudflare Tunnel 验证源站 TLS。仓库域名自动化仅在配置 Tunnel 时启动，宿主端会重新检查 GitHub 仓库白名单，Rootless 模式不从发布进程申请宿主 Certbot 证书。

迁移已有 rootful 部署时，先备份配置、证书、预览和更新记录。把备份还原到独立的 Rootless 部署目录，在切换前确认目录及私钥由服务账号持有，跳过运行时 socket。用不同的本机回源端口启动候选栈，核对既有预览、静态资源、管理状态和实际发布，再切换 Tunnel。切换失败时恢复原回源。旧栈退役前保留回滚能力。

## 首次启动后台

解压服务器包后，先准备 [SSH 和 Cloudflare Access 登录回调](#ssh--cloudflare-access-登录)。后台只监听服务器的 `127.0.0.1:8941`，可以在配置上传域名、公开预览和证书之前启动。以普通进程启动时，将该节的 Access 参数通过环境变量传入。

```sh
node bootstrap/bin/prbeacon.mjs init
```

Linux systemd 主机可用 `sudo node bootstrap/bin/prbeacon.mjs init --service --service-user prbeacon` 安装后台并开机启动。先为专用账号准备 [Rootless Docker](#rootless-docker-和源站隔离)。该账号应拥有部署目录，无 sudo 权限并且无法访问系统 Docker。重复运行相同命令会复用服务和数据。服务日志可通过 `sudo journalctl -u prbeacon-admin` 查看。可选运行环境保存在安装目录的 `.local/admin.env`，文件由服务操作者维护，权限设为 `0600`。

在同一目录用服务账号运行 `PRBEACON_ROOTLESS=1 node bootstrap/bin/prbeacon.mjs doctor`，检查安装包、磁盘、Docker Compose、`flock`、本机后台和公开发布进程。未配置公开发布时可以先使用后台。

Cloudflare Access 策略管理允许登录的所有者。后台的「操作审计」显示最近 90 天的操作，沿用 `.local/admin-identity/admin.sqlite` 中的审计表。恢复备份时，先停止后台，再运行 `node bootstrap/bin/prbeacon.mjs reset-restored-sessions --dir .` 清除旧会话。使用非默认管理端口时追加 `--port`。

## 通过 SSH 访问后台

服务器和操作电脑各自有一个 `127.0.0.1`。从操作电脑打开后台前，先建立 SSH 本地转发。服务器防火墙只需允许已配置的 SSH 入口，后台端口保持仅在服务器回环地址监听。上传和公开预览使用各自的 HTTPS 域名。

为管理转发创建独立的非特权 SSH 账号，每台电脑使用独立密钥。以下是仅允许连接服务器后台端口的 OpenSSH 配置示例。将其追加到 `sshd_config` 末尾，先运行 `sudo sshd -t`，再用 `sudo sshd -T -C user=preview-admin-forward,host=localhost,addr=127.0.0.1` 检查该账号的生效配置。保留云控制台或既有管理会话，再重新加载 SSH 服务。

```text
Match User preview-admin-forward
    AuthenticationMethods publickey
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8941
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    PermitUserRC no
    MaxSessions 0
```

转发账号不得加入 `sudo`、`docker` 或其他运维权限组。其 `authorized_keys` 上也可以为专用公钥加 `restrict,port-forwarding,permitopen="127.0.0.1:8941"`，作为独立的密钥限制。核对 `sshd -T -C` 的生效配置和账号组后，用同一把密钥确认本机后台可达，Shell、SFTP 和其他转发目标均被拒绝。云防火墙将 SSH 入站限制在可信来源。运维账号使用单独的密钥。

在操作电脑上通过可信渠道核对服务器公钥指纹，再将主机公钥加入 `known_hosts`。以下服务器地址和密钥路径均为示例。

```sh
ssh -N -T \
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -i "$HOME/.ssh/prbeacon-admin" \
  -L 127.0.0.1:8941:127.0.0.1:8941 \
  preview-admin-forward@server.example.net
```

保持 SSH 进程运行，从同一台电脑用 `curl -fsS http://127.0.0.1:8941/healthz` 检查转发，再用浏览器打开 `http://127.0.0.1:8941/`。首次访问时，点击「使用 Cloudflare 登录」完成 Access MFA。macOS 可以用用户级 LaunchAgent 运行同一条 SSH 命令并自动重连。迁移服务器时，把自动重连的目标和对应主机公钥一起更新。遇到连接被拒绝时，先分别检查服务器回环端口、本机监听端口和 SSH 目标。

## SSH + Cloudflare Access 登录

Cloudflare Access 验证配置中指定的所有者邮箱。所有者通过 SSH 打开 `http://127.0.0.1:8941/`，点击「使用 Cloudflare 登录」，验证成功后浏览器会自动回到相同的本机地址。

1. 为登录单独创建 self-hosted Access 应用，例如 `login.example.net/verify`。应用只允许指定 Owner 邮箱，启用 [Independent MFA](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/)，确保匹配的策略没有禁用 MFA，并移除 Bypass 和 Service Auth 策略。这里的 MFA 由 Access 策略执行。服务端验证该应用 AUD 下的已签名身份和有效期。
2. 将 Tunnel 的 `login.example.net` 的 `/verify` 路由指向 `http://127.0.0.1:8942`，保留公网 Host。未匹配的请求返回 404。后台继续只监听服务器的 `127.0.0.1:8941`。SSH 密钥只允许转发 8941，Tunnel 只指向回调端口。防火墙无需开放这两个端口。
3. 在 systemd 部署根目录的 `.local/admin.env` 写入以下变量并启动或重启后台。直接运行时使用同名环境变量。

```dotenv
PRBEACON_ACCESS_LOGIN_HOST=login.example.net
PRBEACON_ACCESS_LOGIN_TEAM=example.cloudflareaccess.com
PRBEACON_ACCESS_LOGIN_AUD=<应用的完整 AUD 标签>
PRBEACON_ACCESS_LOGIN_EMAIL=owner@example.net
PRBEACON_ACCESS_LOGIN_PORT=8942
```

会话只写入本机浏览器和服务器私有目录，最长 8 小时，并受 Access 应用令牌到期时间限制。退出会清除 PRBeacon 会话，Cloudflare 可以按其策略复用仍有效的 MFA 会话。切换 Owner 邮箱、Access 应用或团队并重启后，原 PRBeacon 会话失效。

验收时，从公网直接请求登录域名的后台页面和 API，均应被 Access 拒绝或返回 404。再从 SSH 本机入口用允许的账号完成登录，刷新和切换页面验证会话，最后用另一个 Access 身份验证拒绝。生产上传及 PR 预览继续使用现有配置。

## 从私有 GHCR 更新

只有私有预览包需要以下配置。公开包可以继续匿名拉取。

1. 在 GitHub Packages 向读取账号授予该私有包的 `Read` 权限。由该账号创建有到期日、只勾选 `read:packages` 的 [classic PAT](https://github.com/settings/tokens/new?scopes=read%3Apackages)。如果组织启用了 SSO，按组织要求授权该令牌。
2. 通过本机入口以所有者身份登录后台。在「发布配置」选择更新仓库，然后在「版本更新 → 预览版」点击「配置读取凭据」，输入 GitHub 用户名及令牌。
3. 保存后点击「检测最新版本」，核对读取结果和目标提交 SHA，再点击「下载并安装」。安装器校验固定摘要，健康检查失败时回滚。轮换时在同一位置点击「更新读取凭据」，新令牌通过读取测试后再吊销旧令牌。

后台凭据按仓库保存到部署根目录下的 `.local/ghcr-<owner>@<repo>.credentials`，权限为 `0600`。保存和轮换即时生效。页面只返回配置状态和读取结果。仓库变更后只使用新仓库自己的凭据。备份部署目录时限制这些文件的读取权限。

无人值守部署也可以使用文件配置。在部署根目录的 `.local/admin.env` 设置以下参数并重启后台服务。令牌文件内只保存令牌，权限设为 `0600` 或 `0400`。

```dotenv
PRBEACON_RELEASE_REPOSITORY=example-org/prbeacon
PRBEACON_GHCR_USERNAME=package-reader
PRBEACON_GHCR_TOKEN_FILE=/opt/prbeacon/.local/ghcr.token
```

同一仓库同时配置两种凭据时，后台保存的凭据优先。恢复匿名拉取时，从服务器移除该仓库的凭据文件，清除该仓库对应的环境凭据设置并重启服务。

从只支持匿名 GHCR 的旧版本迁移时，先走下面的手动部署流程。使用有读取权限的工作站或一次性只读凭据拉取固定 SHA 的服务端包和发布器镜像，核对可信 CI 中的摘要。更新 systemd 启动入口指向的监督进程代码以及运行中的后台，再按以上步骤验证私有拉取。迁移保留原部署根目录的配置、证书和已发布预览。

## 现有服务器的手动部署与回滚

这个流程适用于需要从已经验证的本地源码部署，或现有后台暂时无法在线更新的情况。常规升级可直接使用[后台版本更新](../README.md#更新-prbeacon)。

1. 在可信工作区运行 `sh scripts/package-server.sh ./prbeacon-server.tar.gz`。记录源码提交和包的 SHA-256。若构建时写入版本元数据，使用与源码快照一致的提交 SHA。部署包只包含程序和编译好的前端资源。
2. 通过云控制台文件管理器或已授权的 SSH 通道把包传到服务器暂存目录。在服务器上用 `sha256sum prbeacon-server.tar.gz` 对照可信渠道保存的摘要，确认一致后解压到独立候选目录。若使用临时上传凭据，把权限限定在一个指定文件和短有效期，传完立即撤销，并删除服务器上的暂存副本。
3. 切换前备份服务启动配置、当前版本指针、部署配置、证书及已发布预览。一并保存审计 SQLite 的一致性备份。确认备份可以读取，并保留原版本目录和上一版镜像。
4. 比对候选版本和当前版本的公开栈配置与发布器代码。确认都一致后，才可只切换后台，由现有服务管理器重启后台，保留生产的 Caddy、Dufs 和发布器容器。公开栈有变更时走完整升级流程，使用匹配的镜像，并校验后台和 Compose 健康状态。所有版本继续引用同一个生产数据目录。
5. 已使用 SSH + Access 的部署继续使用原回调域名、AUD、邮箱及会话。其他旧登录部署先配置 Access 登录回调和 SSH 转发，再切换新版。旧公网管理域名的转发应下线。保留受保护的旧配置和数据供回滚，更新后的服务不会读取旧登录账户或凭据。公网的上传和预览路由单独保留。
6. 切换后核对后台的 `/healthz`、监听地址和当前版本，确认未登录请求无法读取管理数据。如果是后台单独更新，比较公网容器切换前后的 ID 和启动时间。再从公网检查一条已有预览及其静态资源。只有实际跑过 GitHub Actions 发布，才能记录 OIDC 上传验收通过。
7. 验收失败时，恢复之前的版本指针和服务启动配置，再启动上一版后台。若本次同时变更了公网栈，一并恢复旧 Compose 配置和镜像，随后复测原预览。回滚时沿用现有证书和预览数据。部署验收通过后，清理已确认闲置的旧安装包、暂存目录和重复备份，至少保留最近一次可用回滚点。清理沙盒前，先确认其 Compose 项目和挂载目录独立于生产。

### 公网源站隔离

管理服务的 Rootless 栈默认将 Caddy 的 HTTPS 端口限制在 `127.0.0.1:8443`。直接运行 Compose 时默认是 `127.0.0.1:443`。宿主机网络中的 Cloudflare Tunnel 可回源至对应端口。设置 `PRBEACON_PREVIEW_TUNNEL_ID` 后，管理进程拒绝把该端口绑定到公网。历史直连部署升级前应先在沙盒验证 Tunnel；确需直连时由运维明确设置 `PREVIEW_HTTPS_PUBLISH`，并在入站规则中限制访问。仓库 DNS-only 自动配置另需明确设置 `PRBEACON_ALLOW_DIRECT_ORIGIN=1`。Tunnel 的路由指向本机 HTTPS，并校验源站证书及名称。先确认 Cloudflare 边缘证书覆盖上传和所有仍需保留的预览地址，再切换 DNS、限制公网入站并验证真实 CI 上传。Cloudflare Universal SSL 在完整 DNS 托管时只覆盖根域名和一级子域名。多级预览地址需要单独确认边缘证书覆盖。 已配置代理的仓库通配记录会通过公网 HTTPS 验证，可使用只有 DNS 访问权限的令牌。新增记录前，先在 Cloudflare 让仓库通配证书生效。PRBeacon 不会通过 API 自动下单。

仅在源站已禁止公网直连后，通过 `PREVIEW_CADDY_TRUSTED_PROXIES` 信任 Caddy 实际看到的回源代理地址。宿主机上的 Tunnel 经 Docker 端口转发时，Caddy 看到的地址可能是 Docker 网关。按实际对端设置精确的 `/32` 或 `/128`，并用两个不同网络验证预览访客分别计数。

Caddy 对上传流和发布请求分别限制最多 4 个同时连接。忙碌时返回 `503` 和 `Retry-After`，此时重跑 GitHub Actions 会使用新的上传凭据。访客限额仍单独返回 `429`。浏览和上传分别使用独立的限流 SQLite，避免高基数浏览耗尽上传计数库。首次升级会重置当前访问窗口的访客计数，上传计数保留。发布服务对预览存储总量保留 20 GiB 预算，并至少为宿主文件系统保留 1 GiB 空闲空间。暂存和预览目录应在同一文件系统上。生产机器需要强制物理上限时，可为两个目录共用独立限额卷。

后台热更新会先暂停发布与清理，并在旧发布器停止后备份 SQLite 目录。候选发布器和后台通过健康检查后恢复写入。失败时恢复原版本和 SQLite 状态。只安装支持这一协议的版本包。

部署日志和工单可记录构建 SHA、包摘要、验收结果及是否回滚。公开文档一律使用示例域名、文档保留 IP 和示例账号，凭据及服务器备份留在受控环境。

### 发布服务的宿主机权限

上传产物由非 root 发布器解包，Caddy 只读提供静态内容。发布容器不应挂载 Docker socket、宿主机根目录、后台私有目录或 SSH 目录。仓库域名配置 socket 仅接收指定格式的请求。宿主端按数字 ID 重新核对仓库名称、公开状态及仓库白名单，核验失败时不会申请证书或写 DNS。域名自动化使用的 Cloudflare 令牌应限定在预览域所在区域。

拥有 rootful Docker socket 的后台账号具备宿主机 root 等效权限。迁移到独立账号的 rootless Docker 前，先在沙盒验收映射用户对预览数据、证书和域名配置 socket 的访问，以及 Tunnel 回源、热更新和回滚。沿用低位回源端口时还需验证 rootless 端口限制。保留旧栈直到新栈通过真实上传与预览验收。

## 管理后台

需要公开部署时，再到「发布配置」填写域名和仓库。公开预览和 CI 上传独立于管理入口配置。使用 DNSPod 自动解析与续期时需配置 `PR_PREVIEW_PUBLIC_IPV4` 和 `PR_PREVIEW_CERTIFICATE_EMAIL`。

## 更新签名

由维护者生成一对 Ed25519 密钥。将私钥 PEM 作为 GitHub `release-signing` Environment 的 `PRBEACON_SIGNING_KEY` 密钥。限制该环境只能在受保护的发布分支和正式版标签使用。本仓库当前的发布公钥保存在 `.github/release-signing.pub`，签名阶段会核对私钥与它是否匹配。公钥通过可信渠道交给服务器管理员，写入管理服务可读、其他用户不可修改的文件。管理服务环境设置 `PRBEACON_UPDATE_PUBLIC_KEY_FILE` 为该文件的绝对路径。

```sh
umask 077
openssl genpkey -algorithm ED25519 -out release-signing-private.pem
openssl pkey -in release-signing-private.pem -pubout -out release-signing-public.pem
```

私钥只放维护者的密钥仓和受保护的 GitHub Environment。安装器会在解包和导入 Docker 镜像之前验证签名。签名覆盖来源仓库、版本标签、提交 SHA、服务端包和镜像的 SHA-256 与大小。未签名版本和 PR 测试安装包无法从后台安装。更换公钥时需在服务器重新固定信任，管理后台无法修改公钥。

第一次从旧版升级，应从可信渠道获取并核验新版，先更新并重启服务器上的管理监督进程 `bootstrap/bin/admin-service.mjs` 及其依赖。旧监督进程只会重启后台子进程，无法执行新增的验签规则。

## 命令行初始化公开发布

先把 `upload.example.net` 和 `*.preview.example.net` 解析到服务器，将覆盖这两个名称的证书链和私钥放在导入目录的 `tls/` 下，私钥权限为 `0600`。也可准备 Certbot 的 DNS 插件配置。命令行解析登记仓库的全名和数字 ID，并创建部署配置。

```sh
PR_PREVIEW_PUBLIC_IPV4=192.0.2.5 node bootstrap/bin/prbeacon.mjs init-public \
  --repository example-org/prbeacon --domain example.net --repositories "my-org/site my-user/blog" --config-dir /path/to/config
```

直接使用 Compose 时，在配置目录创建 `repositories.json`。数字 ID 以 GitHub 仓库 API 返回的 `id` 和 `owner.id` 为准。

```json
[
  { "name": "my-org/site", "repository_id": 12345678, "owner_id": 1234567 }
]
```

从所属方白名单升级时，先备份当前配置。解压并核验新版安装包，然后由部署用户运行新版入口以准备白名单，再从后台安装新版。旧版本的回滚配置仍保留原授权范围。

```sh
node /path/to/new-version/bootstrap/bin/prbeacon.mjs stage-repositories \
  --dir /path/to/deployment --repositories "my-org/site my-user/blog"
```

新版启动后只使用仓库白名单。需要继续公开的历史预览也要列出其仓库，未登记的历史预览会在清理任务中下线，保留原产物直到正常清理期限。

如需从终端签发证书，先安装 Certbot 和所需的 DNS 插件，或使用后台配置腾讯云 DNSPod。

### Cloudflare preview domains

See [shared Workers domains](../README.md#共用-workers-预览域名可选) for exact per-site bindings with a dedicated Tunnel origin. The following instructions cover the existing wildcard setup.

After the upload endpoint and its certificate are active, open **Settings → Cloudflare preview domains**. Paste a Cloudflare API Token scoped to **Zone DNS Edit**
for the preview zone. The zone must match the configured preview root. The Zone ID can
be detected automatically or copied from the Cloudflare zone overview. The host can
reuse a pre-existing Certbot credentials file by setting
`PRBEACON_CLOUDFLARE_CREDENTIALS` to its absolute path in the admin service. Leave the
token field empty to reuse it. PRBeacon never returns the token to the browser.

Install Certbot and its Cloudflare DNS plugin on the host, enable the Certbot renewal
timer, and set `PR_PREVIEW_CERTIFICATE_EMAIL` for the admin service. PRBeacon uses the
upload domain’s DNS-only IPv4 or the host’s `PR_PREVIEW_PUBLIC_IPV4`. The first verified
publication allocates one wildcard DNS record and one certificate per repository.
Later publications reuse them. Existing links stay available, and the next publication
additionally returns the new address, for example
`https://pr-4.owner-repo.example.com/`. Keep the original wildcard record and
certificate if you still use those links.

For a Cloudflare Tunnel, set `PRBEACON_PREVIEW_TUNNEL_ID` to the tunnel UUID in the
admin service environment. Use an existing wildcard edge certificate and give the
zone token certificate read access in addition to DNS Edit. Route the upload,
repository and legacy preview hostnames through the tunnel to local Caddy. Keep the
original HTTP Host header. For HTTPS to Caddy, set `originServerName` to the upload
hostname covered by Caddy's existing certificate, with certificate verification enabled.
This lets the tunnel verify one origin certificate while browsers receive their repository
wildcard certificate from Cloudflare. The public management route is separate.

In Tunnel mode new repositories wait for an active edge wildcard certificate before
creating a proxied CNAME for `<UUID>.cfargotunnel.com`. A certificate that takes longer
than the publish request can finish in Cloudflare before the CI workflow is rerun.
Existing conflicting records are left intact. Migrate legacy records only after confirming
their edge certificates and tunnel routes work, then restrict the origin port to loopback.

On a DNS conflict or certificate failure, publication stops before replacing the
current deployment. Once resolved, rerun the workflow. The CI configuration still
requires only `PREVIEW_UPLOAD_URL`.
