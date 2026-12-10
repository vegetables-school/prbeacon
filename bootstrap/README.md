# PRBeacon 命令行部署

需要 Git、Node.js 22.13+、Docker Compose v2 和 `flock`。在新建部署目录中运行。通过 `--repository OWNER/REPO` 或 `PR_PREVIEW_REPOSITORY` 指定要拉取的 GitHub 仓库。部署代码仓库需要凭据时，可在本机使用 Git HTTPS 凭据，或为安装进程提供仅能读取部署代码的 `PR_PREVIEW_GITHUB_TOKEN`。

## 首次启动后台

解压服务器包后，在部署目录运行以下命令。后台只监听服务器的 `127.0.0.1:8941`。这一步无需准备域名、HTTPS 证书或预览仓库，也无需启动公开发布服务。

```sh
node bootstrap/bin/prbeacon.mjs init
```

Linux systemd 主机可用 `sudo node bootstrap/bin/prbeacon.mjs init --service --service-user "$USER"` 安装后台并开机启动。使用已能读取安装包、写入部署目录的现有用户。重复运行相同命令会复用服务和数据。服务日志可通过 `sudo journalctl -u prbeacon-admin` 查看。可选运行环境保存在安装目录的 `.local/admin.env`，文件由服务操作者维护，权限设为 `0600`。

在同一目录运行 `node bootstrap/bin/prbeacon.mjs doctor`，检查安装包、磁盘、Docker Compose、`flock`、本机后台和公开发布进程。未配置公开发布时可以先使用后台。

通过 SSH 本机端口转发访问 `http://127.0.0.1:8941`，或在服务器本机打开。输入启动日志中的一次性设置码和本机用户名，在 Authy 中手动添加绑定密钥并输入六位动态码。首次绑定后保存页面给出的恢复码。日常登录使用用户名加动态码，会话固定 8 小时，用户可以分别退出。

所有者在「账号与审计」邀请预览管理员。每个人使用独立 SSH 密钥和邀请码，在本机后台绑定自己的 Authy。预览管理员可以关闭或重新开启预览。永久删除部署仅限所有者。所有者执行生成或重发邀请、停用账号、永久删除预览、启用公网管理、改更新源或安装版本时，需要在确认窗口使用新的 Authy 动态码。审计记录默认保留 90 天。停用账号当场撤销其会话，同时应从服务器撤销该用户的 SSH 公钥。

Authy 数据库存放在 `.local/admin-identity/admin.sqlite`，加密密钥位于 `.local/admin-auth.key`。用 SQLite 一致性备份保存数据库，同时在独立的安全位置备份密钥。恢复时先停后台，将数据库和匹配的密钥恢复为 `0600`，执行 `node bootstrap/bin/prbeacon.mjs reset-restored-sessions --dir .` 清除备份里的旧会话、邀请码和未完成绑定。启动前核对备份日期与当前停用名单。备份中已经失效的账号、绑定或恢复码可能仍存在，需要按实际情况停用受影响账号或重新绑定。丢失 Authy 时可以用一次性恢复码重新绑定。无法取得任何恢复码时，使用腾讯云服务器控制台执行 `node bootstrap/bin/prbeacon.mjs recover-admin --dir . --admin-user USER`，在登录页选择「使用恢复码」。该命令会撤销所有者现有会话及旧绑定。

已通过环境变量配置 GitHub 的本机后台可以暂时沿用旧入口。切换时加入 `PRBEACON_LOCAL_AUTH=authy` 并在本机完成绑定。公网 Cloudflare 登录单独配置，不使用本机 Authy 会话。

## 通过 SSH 访问后台

服务器和操作电脑各自有一个 `127.0.0.1`。从操作电脑打开后台前，先建立 SSH 本地转发。服务器防火墙只需允许已配置的 SSH 入口，后台端口保持仅在服务器回环地址监听。上传和公开预览使用各自的 HTTPS 域名。

为管理转发创建独立的非特权 SSH 账号，每台电脑使用独立密钥。以下是仅允许连接服务器后台端口的 OpenSSH 配置示例。将其追加到 `sshd_config` 末尾，先运行 `sudo sshd -t`，再用 `sudo sshd -T -C user=preview-admin-forward,host=localhost,addr=127.0.0.1` 检查该账号的生效配置。保留云控制台或既有管理会话，再重新加载 SSH 服务。

```text
Match User preview-admin-forward
    AuthenticationMethods publickey
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8941
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    MaxSessions 0
```

在操作电脑上通过可信渠道核对服务器公钥指纹，再将主机公钥加入 `known_hosts`。以下服务器地址和密钥路径均为示例。

```sh
ssh -N -T \
  -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -i "$HOME/.ssh/prbeacon-admin" \
  -L 127.0.0.1:8941:127.0.0.1:8941 \
  preview-admin-forward@server.example.net
```

保持 SSH 进程运行，从同一台电脑用 `curl -fsS http://127.0.0.1:8941/healthz` 检查转发，再用浏览器打开 `http://127.0.0.1:8941/`。首次访问时，Owner 从服务启动日志读取一次性设置码并在自己的验证器里完成 Authy 绑定。macOS 可以用用户级 LaunchAgent 运行同一条 SSH 命令并自动重连。迁移服务器时，把自动重连的目标和对应主机公钥一起更新。遇到连接被拒绝时，先分别检查服务器回环端口、本机监听端口和 SSH 目标。

## SSH + Cloudflare Access 登录

这个模式由 Cloudflare Access 验证 Owner。首次启动时在服务器上配置 Owner 邮箱，即可跳过 PRBeacon 本地账号和 Authy 绑定。用户仍通过 SSH 打开 `http://127.0.0.1:8941/`，点击「使用 Cloudflare 登录」，验证成功后浏览器会自动回到相同的本机地址。

1. 为登录单独创建 self-hosted Access 应用，例如 `login.example.net/verify`。应用只允许指定 Owner 邮箱，启用 [Independent MFA](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/mfa-requirements/)，确保匹配的策略没有禁用 MFA，并移除 Bypass 和 Service Auth 策略。这里的 MFA 由 Access 策略执行。服务端验证该应用 AUD 下的已签名身份和有效期。
2. 将 Tunnel 的 `login.example.net` 的 `/verify` 路由指向 `http://127.0.0.1:8942`，保留公网 Host。未匹配的请求返回 404。后台继续只监听服务器的 `127.0.0.1:8941`。SSH 密钥只允许转发 8941，Tunnel 只指向回调端口。防火墙无需开放这两个端口。
3. 向管理服务写入以下环境变量并重启后台。若之前通过环境变量启用了旧公网管理模式，先移除旧的 `PRBEACON_ADMIN_HOST` 与 `PRBEACON_ACCESS_TEAM`、`PRBEACON_ACCESS_AUD`、`PRBEACON_ACCESS_EMAIL`。保留原有 Authy 数据以便回滚。

```dotenv
PRBEACON_LOCAL_AUTH=cloudflare-access
PRBEACON_ACCESS_LOGIN_HOST=login.example.net
PRBEACON_ACCESS_LOGIN_TEAM=example.cloudflareaccess.com
PRBEACON_ACCESS_LOGIN_AUD=<应用的完整 AUD 标签>
PRBEACON_ACCESS_LOGIN_EMAIL=owner@example.net
PRBEACON_ACCESS_LOGIN_PORT=8942
```

会话只写入本机浏览器和服务器私有目录，最长 8 小时，并受 Access 应用令牌到期时间限制。退出会清除 PRBeacon 会话，Cloudflare 可以按其策略复用仍有效的 MFA 会话。切换 Owner 邮箱、Access 应用或团队并重启后，原 PRBeacon 会话失效。

验收时，从公网直接请求登录域名的后台页面和 API，均应被 Access 拒绝或返回 404。再从 SSH 本机入口用允许的账号完成登录，刷新和切换页面验证会话，最后用另一个 Access 身份验证拒绝。生产上传及 PR 预览继续使用现有配置。

## 现有服务器的手动部署与回滚

这个流程适用于需要从已经验证的本地源码部署，或现有后台暂时无法在线更新的情况。常规升级可直接使用[后台版本更新](../README.md#更新-prbeacon)。

1. 在可信工作区运行 `sh scripts/package-server.sh ./prbeacon-server.tar.gz`。记录源码提交和包的 SHA-256。若构建时写入版本元数据，使用与源码快照一致的提交 SHA。部署包只包含程序和编译好的前端资源。
2. 通过云控制台文件管理器或已授权的 SSH 通道把包传到服务器暂存目录。在服务器上用 `sha256sum prbeacon-server.tar.gz` 对照可信渠道保存的摘要，确认一致后解压到独立候选目录。若使用临时上传凭据，把权限限定在一个指定文件和短有效期，传完立即撤销，并删除服务器上的暂存副本。
3. 切换前备份服务启动配置、当前版本指针、部署配置、证书及已发布预览。已有 Authy 账号时，按上文保存一致的 SQLite 备份和对应密钥。确认备份可以读取，并保留原版本目录和上一版镜像。
4. 比对候选版本和当前版本的公开栈配置与发布器代码。确认都一致后，才可只切换后台，由现有服务管理器重启后台，保留生产的 Caddy、Dufs 和发布器容器。公开栈有变更时走完整升级流程，使用匹配的镜像，并校验后台和 Compose 健康状态。所有版本继续引用同一个生产数据目录。
5. 如需从旧的 GitHub 登录迁移到私有 Authy 后台，为管理服务设置 `PRBEACON_LOCAL_AUTH=authy`，并停用旧的公网管理入口。检查是否仍通过服务环境设置了 `PRBEACON_ADMIN_HOST` 和 `PRBEACON_ACCESS_*`，或导入了 `.local/admin-public-access.json`。只保留本机管理时，先备份这些配置，再将其移出后台的生效位置。公网的上传和预览路由单独保留。
6. 切换后核对后台的 `/healthz`、监听地址和当前版本，确认未登录请求无法读取管理数据。如果是后台单独更新，比较公网容器切换前后的 ID 和启动时间。再从公网检查一条已有预览及其静态资源。只有实际跑过 GitHub Actions 发布，才能记录 OIDC 上传验收通过。
7. 验收失败时，恢复之前的版本指针和服务启动配置，再启动上一版后台。若本次同时变更了公网栈，一并恢复旧 Compose 配置和镜像，随后复测原预览。回滚时沿用现有证书和预览数据。部署验收通过后，清理已确认闲置的旧安装包、暂存目录和重复备份，至少保留最近一次可用回滚点。清理沙盒前，先确认其 Compose 项目和挂载目录独立于生产。

### 公网源站隔离

使用宿主机网络中的 Cloudflare Tunnel 时，可在运行 Compose 的服务环境中设置 `PREVIEW_HTTPS_PUBLISH=127.0.0.1:443:8443`，将 Caddy 的宿主机 HTTPS 端口限制为本机监听。Tunnel 的路由指向本机 HTTPS，并校验源站证书及名称。先确认 Cloudflare 边缘证书覆盖上传和所有仍需保留的预览地址，再切换 DNS、限制公网入站并验证真实 CI 上传。Cloudflare Universal SSL 在完整 DNS 托管时只覆盖根域名和一级子域名。多级预览地址需要单独确认边缘证书覆盖。

仅在源站已禁止公网直连后，通过 `PREVIEW_CADDY_TRUSTED_PROXIES` 信任 Caddy 实际看到的回源代理地址。宿主机上的 Tunnel 经 Docker 端口转发时，Caddy 看到的地址可能是 Docker 网关。按实际对端设置精确的 `/32` 或 `/128`，并用两个不同网络验证预览访客分别计数。

Caddy 对上传流和发布请求分别限制最多 4 个同时连接。忙碌时返回 `503` 和 `Retry-After`，此时重跑 GitHub Actions 会使用新的上传凭据。访客限额仍单独返回 `429`。

后台热更新会先暂停发布与清理，并在旧发布器停止后备份 SQLite 目录。候选发布器和后台通过健康检查后恢复写入。失败时恢复原版本和 SQLite 状态。只安装支持这一协议的版本包。

部署日志和工单可记录构建 SHA、包摘要、验收结果及是否回滚。公开文档一律使用示例域名、文档保留 IP 和示例账号，凭据、绑定密钥、一次性设置码、恢复码及服务器备份留在受控环境。

## 管理后台

需要公开部署时，再到「发布配置」填写域名和仓库。公开预览和 CI 上传独立于管理入口配置。使用 DNSPod 自动解析与续期时需配置 `PR_PREVIEW_PUBLIC_IPV4` 和 `PR_PREVIEW_CERTIFICATE_EMAIL`。

## 命令行初始化公开发布

先把 `upload.example.net` 和 `*.preview.example.net` 解析到服务器，将覆盖这两个名称的证书链和私钥放在导入目录的 `tls/` 下，私钥权限为 `0600`。也可准备 Certbot 的 DNS 插件配置。命令行保存所属方的 GitHub 数字 ID，并创建部署配置。

```sh
PR_PREVIEW_PUBLIC_IPV4=192.0.2.5 node bootstrap/bin/prbeacon.mjs init-public \
  --repository example-org/prbeacon --domain example.net --owners "my-org my-user" --config-dir /path/to/config
```

如需从终端签发证书，先安装 Certbot 和所需的 DNS 插件，或使用后台配置腾讯云 DNSPod。

### Cloudflare repository preview domains

After the upload endpoint and its certificate are active, open **Settings → Cloudflare
repository preview domains**. Paste a Cloudflare API Token scoped to **Zone DNS Edit**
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
admin service environment. Enable Advanced Certificate Manager separately and give the
zone token **SSL and Certificates Write** in addition to DNS Edit. Route the upload,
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

### 导入已有的 Cloudflare 管理入口

在本机后台选择「管理访问 → 检测并导入」，输入管理主机名和临时 Cloudflare 只读 API Token。凭据需读取域和 DNS、客户端证书、区域与账户 WAF、Access 团队、应用、策略和 Tunnel。向导只发起读取请求，不保存 Token。

检查通过后，使用已导入客户端证书的浏览器打开公网验证页，按 Cloudflare 提示完成 TOTP，再通过同一个 GitHub 管理员登录。验证页在本机确认启用前只提供登录与状态查询。返回本机查看验证结果并点击「启用公网管理」。验证窗口为 15 分钟，超时、取消或后台重启后需要重新导入。

下面的配置适用于手工准备 Cloudflare 资源。使用导入向导时，Tunnel 应指向同一个本机后台端口，不需要再手工添加 `PRBEACON_ADMIN_*` 或 `PRBEACON_ACCESS_*`。这些环境变量仍可用于已有的外部管理方式。

### Restrict remote administration to Cloudflare Access

The admin process listens on `127.0.0.1`. To add remote administration, use a
dedicated hostname, preferably under a different registered domain from anonymous
previews. Before creating the public Tunnel hostname, create a self-hosted Cloudflare
Access application for that exact hostname and all paths.

1. Add one Allow policy for the administrator's exact email. For a browser-only
   device check, issue a client certificate using a local CSR and enable zone-level
   mTLS for the exact admin hostname. Add a host-scoped WAF Block rule for missing,
   invalid, revoked, or unrecognized certificates. Compare the SHA-256 fingerprint
   to the specific certificate you issued. Keep the private key in the device's
   login keychain. A copied private key can pass this check from a different device.
2. Require Independent MFA with the authenticator application (TOTP) on the admin
   application. Avoid policies that bypass the identity, MFA, or device check.
3. Configure the admin service environment as follows. The audience comes from
   this specific Access application. Keep the existing GitHub OAuth Client ID and
   administrator username configured.

   ```dotenv
   PRBEACON_ADMIN_HOST=admin.example.net
   PRBEACON_ACCESS_TEAM=your-team.cloudflareaccess.com
   PRBEACON_ACCESS_AUD=<full application audience tag>
   PRBEACON_ACCESS_EMAIL=owner@example.net
   ```

4. Route only the admin hostname to `http://127.0.0.1:8941` using an outbound
   Cloudflare Tunnel on the same host. Preserve the public Host header and enable
   **Protect with Access** for the team and audience above. Do not publish port
   `8941` or use a wildcard hostname for the admin service. Keep a server console
   available for recovery. Restart the admin service after changing the settings.

The app checks the Access assertion's signature, team, audience, expiry, and owner
email on each remote request. The independent GitHub device login is still
required. Authenticated sessions use Secure, host-only cookies scoped to the Access
identity. The local supervisor can still check `/healthz`, and the remainder of the
admin interface requires Access when the remote config is enabled.

Before relying on the remote site, verify that the browser with the approved
certificate can sign in with TOTP and the allowed GitHub account. Check that a
browser without a certificate, a different certificate, a missing Access assertion,
an incorrect GitHub account, and a direct request to the origin IP cannot access
the admin APIs. A public preview hostname must also be unable to submit a
management request. To revoke access for a missing device, revoke its certificate
and corresponding Access and PRBeacon sessions.
