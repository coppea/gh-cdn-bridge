# gh-cdn-bridge

通过 **Cloudflare Workers** 将单个 **GitHub 私有仓库** 转为静态资源源站，并结合 **CacheFly CDN** 实现安全回源与全球缓存加速。

```text
GitHub 私有仓库 → Cloudflare Workers（鉴权 / 安全过滤 / 缓存头重写）→ CacheFly CDN → 用户
```

## ✨ 主要特性

- **锁死单库与防路径穿越**：仅允许读取环境变量指定的 `GH_NAME / GH_REPO / GH_BRANCH` 仓库与分支；移除任意 URL 透传，并拦截 `..`、`.`、`\`、`\0` 及畸形编码请求，防止被用作公共代理。
- **CacheFly 回源鉴权（`Bearer`）**：支持通过 Cloudflare 机密变量 `Bearer` 校验 `Authorization: Bearer <密钥>` 请求头，防止他人绕过 CacheFly 直接刷 Worker 额度。
- **CDN 友好缓存策略**：采用响应头白名单，移除上游的 `Vary: Authorization`、`Content-Security-Policy` 与 GitHub 内部追踪头；静态资源显式返回 `Cache-Control: public, max-age=2592000, s-maxage=2592000`（30 天），HTML 返回 `public, max-age=300, s-maxage=600`，错误响应返回 `no-store`。
- **完整静态资源 MIME 映射**：修正 `raw.githubusercontent.com` 默认返回 `text/plain` 导致浏览器拦截的问题，支持 HTML、CSS、JS/MJS、JSON、SVG、PNG/JPG/GIF/WebP/AVIF/ICO、字体、PDF、音视频与 WASM。
- **协议与协商缓存支持**：支持 `GET` / `HEAD` / `OPTIONS`（CORS 预检），透传 `If-None-Match`、`If-Modified-Since` 与 `Range`，正确处理 `304 Not Modified` 与分片加载。
- **根路径伪装 / 跳转**：访问 `/` 时按优先级执行 `URL302` 跳转、`URL` 反代或默认 Nginx 伪装页。

## 📊 环境变量说明

在 Cloudflare Worker 后台 **设置 → 变量和机密** 中配置（名称区分大小写）：

| 变量名 | 类型建议 | 必填 | 示例 | 说明 |
| --- | --- | --- | --- | --- |
| `GH_NAME` | 文本变量 | 是 | `your-username` | GitHub 用户名 |
| `GH_REPO` | 文本变量 | 是 | `your-private-repo` | 私有仓库名称 |
| `GH_BRANCH` | 文本变量 | 是 | `main` | 分支名称（如 `main` 或 `master`） |
| `GH_TOKEN` | **机密（Secret）** | 是 | `github_pat_...` | GitHub PAT，推荐使用单库只读 Fine-grained PAT |
| `Bearer` | **机密（Secret）** | 否 | `your-random-secret` | CacheFly 回源鉴权密钥；不配置则跳过回源校验 |
| `URL302` | 文本变量 | 否 | `https://example.com` | 根路径 `/` 302 跳转地址（支持多个，逗号/空格/换行分隔） |
| `URL` | 文本变量 | 否 | `https://example.com` | 根路径 `/` 反代地址（未配置 `URL302` 时生效） |
| `ERROR` | 文本变量 | 否 | `无法获取文件` | 上游请求失败时的自定义提示文本 |

## 🔑 创建 GitHub Fine-grained PAT

1. 打开 GitHub **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**。
2. **Token name**：填写便于识别的名称（如 `cf-worker-readonly`）。
3. **Expiration**：根据需要选择有效期（避免误用默认 30 天导致过期失联）。
4. **Repository access**：选择 **Only select repositories**，仅勾选你的私有仓库（如 `your-private-repo`）。
5. **Permissions → Repository permissions**：将 **Contents** 设为 **Read-only**（`Metadata` 会自动变为只读），其余保持默认无权限。
6. 生成后立即复制 `github_pat_...`，在 Cloudflare Worker 中存为机密变量 `GH_TOKEN`。

> 提示：如果本地图床工具（如 PicX）需要上传图片，请继续使用具备写入权限的独立令牌，不要替换为上述只读令牌。

## ⚡ CacheFly Origin 配置

在 CacheFly 对应 Service 的 Origin（`WEB`）设置中填写：

- **Origin Hostname**：你的 Worker 域名（如 `your-worker.workers.dev` 或自定义源站域名）
- **Authorization**：勾选开启
- **Authorization method**：选择 `Bearer`
- **Token**：填入与 Cloudflare 机密变量 `Bearer` **完全相同的纯密钥**（无需手动加 `Bearer ` 前缀）
- **Schema**：选择 `Always HTTPS`
- **Cache by Query Param**：建议**不勾选**，防止通过随机查询参数击穿缓存
- **TTL**：图床类静态资源可设为较长值（如 `31536000`）；若覆盖更新了同名 HTML 或图片，在 CacheFly 后台手动 Purge 对应 URL 即可

## ✅ 部署后验证

1. **防绕过验证**：直接请求 Worker 源站路径：
   ```bash
   curl -I https://your-worker.workers.dev/path/to/image.png
   ```
   配置了 `Bearer` 时应返回 `403 Forbidden`。
2. **CDN 加速与缓存验证**：连续两次请求 CacheFly 域名：
   ```bash
   curl -I https://your-cachefly-domain/path/to/image.png
   ```
   应返回 `200 OK`，响应头包含 `Cache-Control: public, max-age=2592000, s-maxage=2592000` 与正确的 `Content-Type`，且第二次请求命中 CacheFly 缓存。

## 🙏 致谢

本项目最初 Fork 自 [cmliu/CF-Workers-Raw](https://github.com/cmliu/CF-Workers-Raw)，现已重构为面向单私有仓库 + CacheFly CDN 加速的独立精简版本。
