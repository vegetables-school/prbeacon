# PRBeacon 腾讯云沙盒验收

使用独立部署目录、测试根域名，以及两个分别登记的公开 GitHub 测试仓库。沙盒对外只需要 HTTPS 预览和上传入口。管理后台可复用同一台轻量服务器和已有 SSH 隧道，仅监听本机 8941。公开预览服务采用独立目录和独立产物数据。

## 启动和证书

1. 解压服务器安装包，在沙盒目录运行 `node bootstrap/bin/prbeacon.mjs init`。使用独立的回环端口时追加 `--port`，并将 SSH 转发指向该端口。在后台完成首次管理身份验证，再运行 `node bootstrap/bin/prbeacon.mjs doctor` 检查安装和监听状态。
2. 保存测试根域名及允许发布的两个 GitHub 仓库（每个填写完整的 owner/repo）。按面板生成的 CAM 策略，为这个测试域名授权 DNSPod 操作。
3. 点击 **配置解析并绑定证书**。预期创建或复用 `upload.example.net`、`*.preview.example.net`，签发通配证书。检查通过后应用配置。
4. 使用 `sudo sh scripts/install-renewal.sh "$PWD" "$(id -un)" "$(command -v node)"` 安装续期定时器。

## 两个仓库

两个公开仓库在默认分支都使用 [构建工作流](../examples/github-actions/build-preview.yml) 和名为 [`publish-preview.yml`](../examples/github-actions/publish-preview.yml) 的发布工作流。将 Action 引用锁定到测试仓库可访问的提交 SHA，并设置唯一的仓库变量 `PREVIEW_UPLOAD_URL=https://upload.example.net`。

每个仓库分别开一个可区分内容的测试 PR，例如首页显示各自仓库名。保留两条预览链接及各一条静态资源地址，方便做后续对比。

| 检查 | 预期 |
| --- | --- |
| 公网 DNS | `upload.example.net` 和任一新 PR 预览子域均解析到 你的测试服务器公网 IPv4（示例地址 `192.0.2.5`） |
| HTTPS | 证书链受信任，SAN 覆盖 `upload.example.net` 与 `*.preview.example.net` |
| 仓库 A、B 正常上传 | 两次 Actions 各自返回 `pr-<编号>--<仓库名>.preview.example.net`，页面内容对应各自仓库 |
| 跨仓库请求 | 两个方向均返回 HTTP 403，接收方已发布的页面和静态资源内容保持一致 |
| 匿名访问 | 在无痕窗口打开两个链接，网页和静态资源返回 HTTP 200，页面无需 GitHub 登录 |

仓库隔离测试覆盖发布者只能访问所属仓库的预览。先确认两个测试仓库都能发布各自的 PR，再检查 [自动化隔离测试](../tests/test_oidc_smoke.py) 中的拒绝和产物不变断言。

核查公网证书时保留主机名校验：

```sh
dig +short A upload.example.net
dig +short A pr-1--example-org-demo.preview.example.net
openssl s_client -connect upload.example.net:443 -servername upload.example.net -verify_hostname upload.example.net -verify_return_error </dev/null
```

如果现有 Action 提交使用旧的项目名上传协议，需要为两个仓库准备能访问的新固定 SHA，或经授权将当前上传客户端放在测试仓库的默认分支。首次接入工作流或触发真实 CI 前，确认测试仓库和变更权限。

验证续期时，在沙盒执行 `node bootstrap/bin/prbeacon.mjs renew --dir "$PWD" --now`，确认新证书生效且预览仍可访问。生产域通常交由定时器处理续期。
