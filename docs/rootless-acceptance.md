# Rootless 运维与验收

以下操作针对服务端。使用者 CI 仍只填写 PREVIEW_UPLOAD_URL，上传 OIDC 不变。

## 真实 IP 和限流

只通过 Cloudflare Tunnel 回源时，HTTPS 绑定 `127.0.0.1:端口:8443`，禁止开放源站端口。
Caddy 只信任直接连接它的代理地址。Rootless 端口转发可能改写源地址，不要把 Cloudflare 公网网段直接当成回源地址，也不要信任整个 Docker/私网网段。

首次尚无日志时，先在未接通公网、只监听本机的测试栈取得回源地址，再启用 Tunnel。

1. 请求一个自己的预览首页，使用 `Accept: text/html`。
2. 在 `state/visits/preview-visits.json` 对应记录的 `proxy_peer` 中读取 Caddy 实际看到的连接来源。日志会轮转。
3. 在当前生效配置和草稿 `.env` 设置，例如 `PREVIEW_CADDY_TRUSTED_PROXIES='trusted_proxies static 172.20.0.1/32'`。这里只是例子，必须填实测地址。
4. 重启后从两个真实网络访问独立测试预览，确认各自计数。仅在测试预览临时设置 3 次，第四次应 429，JS/CSS/图片应继续 200，上传仍由 OIDC 独立认证。
5. 验收后恢复默认每 IP、每预览每天 100 次，每 PR 每小时上限默认关闭。计数使用 UTC 自然日。

Tunnel 缺少可信代理配置，或配置为整个网段时，部署会拒绝执行。不要把伪造 `CF-Connecting-IP` 的直连请求当作真实 Cloudflare 流量。启动、续期和更新还会通过本机探测请求检查可信代理是否实际生效，填错地址则拒绝激活并恢复原配置。探测响应只返回请求自己的客户端地址。网络重建后重新核对 `proxy_peer`，并重做两网络验收。

## Certbot 续期同步

Cloudflare 边缘证书由 Cloudflare 维护。回源证书由现有 Certbot 续期，不重复申请证书，也不把 DNS 凭据交给上传容器。

部署代码更新到支持同步命令后，以 root 安装一次钩子，示例：

```sh
sudo bash scripts/install-certbot-hook.sh /opt/prbeacon prbeacon-service /usr/bin/node preview-origin
sudo certbot renew --dry-run --run-deploy-hooks
```

`preview-origin` 必须是 `/etc/letsencrypt/live/` 下对应的 Certbot 证书名称。保留已有 Certbot timer。安装脚本还会创建每小时的证书同步 timer，只同步已有证书，不额外请求 CA；续期钩子因更新占用部署锁而失败时，会自动重试。同步等待部署锁最多 120 秒，不会强行中断更新。不要同时让另一个 ACME 定时任务管理同一张证书。

安装器会识别该证书以前的 PRBeacon rootful 钩子，保留 root 专有恢复副本后将其移出执行目录；不识别的旧钩子会停止安装，避免覆盖其他服务。

钩子仅处理这一条证书 lineage。root 只读取 Certbot 文件，证书和私钥通过标准输入传递，写入部署目录、加载配置和调用 Docker 均在非 root 服务账号下执行。root 不加载服务账号可写的代码或 `.env`。私钥不出现在命令参数或日志中。

同步复用部署锁和配置快照，检查域名、有效期、私钥匹配和到期时间不倒退。Caddy 通过实际本机 TLS 握手确认加载了新的证书指纹，失败恢复上一份配置。证书没有变化时不重启。服务账号的 `.local/admin.env` 可保留自定义回源端口和 Docker 配置路径。

Certbot dry-run 不会替换正式证书，deploy-hook 通常收到现有正式 lineage，因此还必须运行下面的本地 E2E，以新测试证书验证实际替换行为。不要将 staging 证书安装到生产配置。检查 Certbot 日志及钩子结果，并定期检查公网与回源证书的有效期。

## 更新与回滚

更新必须配置可信 Ed25519 发布公钥 `PRBEACON_UPDATE_PUBLIC_KEY_FILE`。GHCR 读取凭据是可选的，不能替代发布签名。更新先验证签名、摘要、大小和提交，再加载镜像。生产安装不接受未受信任签名的 PR 包。

更新器暂停发布及清理，保存 SQLite 目录，检查候选容器和后台健康状态。Rootless 候选还必须通过实际回源 TLS 握手。失败恢复原镜像、SQLite、版本指针，并保留配置、证书、已发布文件和管理会话。回滚失败仍保留恢复记录，不能显示为更新成功。

本地非 root Linux 账号已有 Rootless Docker 时：

```sh
PRBEACON_ROOTLESS=1 DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock" \
  node --test bootstrap/test/e2e/version-updates.test.mjs
```

先构建管理 UI。测试使用临时目录、独立 Compose project、模拟 GitHub/GHCR/Access 发布源及本地测试签名，不需要生产凭据。覆盖实际代理源地址、3 次测试限流、证书替换、不匹配私钥拒绝、损坏签名拒绝、升级、失败回滚和会话/静态资源/SQLite 保留。CI 在临时 GitHub runner 中运行 `scripts/test-rootless-updates.sh`，不要在生产主机运行这个 runner 初始化脚本。

本地验收不能替代部署后两真实网络、实际 Certbot lineage 和正式签名更新链路的复验。

更新解包使用 Python 标准库 `tarfile` 的显式 `data` 过滤器，保留路径及文件类型白名单、签名和摘要校验，不关闭 `RestrictSUIDSGID`。服务安装前会检查安全过滤器是否可用。CI 分别运行完整 Rootless Compose 更新回滚验收，以及非 root、`NoNewPrivileges`、`RestrictSUIDSGID`、`PrivateTmp` 和只读系统目录下的实际签名解包及镜像加载验收；产物构建与受限的管理进程分开。
