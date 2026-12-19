/**
 * GitHub 私有仓库 → Cloudflare Worker → CacheFly CDN 加速代理
 *
 * Cloudflare Worker 环境变量说明（注意区分大小写）：
 * ------------------------------------------------------------
 * 【必填】
 * - GH_NAME   : GitHub 用户名（如 your-username）
 * - GH_REPO   : 私有仓库名（如 your-private-repo）
 * - GH_BRANCH : 分支名（如 master 或 main）
 * - GH_TOKEN  : GitHub PAT（建议存为「机密」，推荐使用单库只读 Fine-grained PAT）
 *
 * 【可选】
 * - Bearer    : CacheFly 回源鉴权密钥（建议存为「机密」）
 *               填入与 CacheFly Origin -> Authorization(Bearer) -> Token 相同的纯密钥；
 *               配置后仅允许携带正确 Authorization: Bearer <密钥> 的请求访问，防止绕过 CacheFly 直刷 Worker；
 *               不配置则自动跳过该校验。
 * - URL302    : 访问根路径 "/" 时的 302 跳转地址（支持多个，用逗号/空格/换行分隔，随机跳转）
 * - URL       : 访问根路径 "/" 时的反代地址（未配 URL302 时生效；两者都未配则返回伪装 Nginx 页面）
 * - ERROR     : 上游文件不存在或拉取失败时的自定义提示文本
 */

// 常见静态资源后缀与 MIME 类型映射表
// 用于修正 raw.githubusercontent.com 对 html/css/js/svg/json 等返回 text/plain 导致浏览器拒载的问题
const MIME_TYPES = {
	// 网页与前端代码
	html: 'text/html; charset=utf-8',
	htm: 'text/html; charset=utf-8',
	xhtml: 'text/html; charset=utf-8',
	css: 'text/css; charset=utf-8',
	js: 'application/javascript; charset=utf-8',
	mjs: 'application/javascript; charset=utf-8',
	json: 'application/json; charset=utf-8',
	xml: 'application/xml; charset=utf-8',
	txt: 'text/plain; charset=utf-8',
	wasm: 'application/wasm',

	// 图片（图床常用）
	svg: 'image/svg+xml',
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	avif: 'image/avif',
	ico: 'image/x-icon',

	// 字体
	woff: 'font/woff',
	woff2: 'font/woff2',
	ttf: 'font/ttf',

	// 文档与音视频
	pdf: 'application/pdf',
	mp4: 'video/mp4',
	webm: 'video/webm',
	mp3: 'audio/mpeg',
};

export default {
	async fetch(request, env) {
		// 1. 回源 Bearer Token 校验（配置环境变量 Bearer 后生效，防止绕过 CacheFly 直接访问 Worker）
		if (env.Bearer) {
			const expectedToken = env.Bearer.trim();
			// 兼容用户误填 "Bearer xxx" 或只填纯密钥 "xxx" 两种情况
			const expectedAuth = expectedToken.startsWith('Bearer ')
				? expectedToken
				: `Bearer ${expectedToken}`;

			if (request.headers.get('Authorization') !== expectedAuth) {
				return new Response('Forbidden', {
					status: 403,
					headers: { 'Cache-Control': 'no-store' },
				});
			}
		}

		// 2. 处理跨域预检请求（CORS Preflight）
		if (request.method === 'OPTIONS') {
			return new Response(null, {
				status: 204,
				headers: {
					'Access-Control-Allow-Origin': '*',
					'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
					'Access-Control-Max-Age': '86400',
				},
			});
		}

		// 3. 仅放行只读请求方法，拒绝 POST/PUT/DELETE 等非法方法
		if (request.method !== 'GET' && request.method !== 'HEAD') {
			return new Response('Method Not Allowed', { status: 405 });
		}

		const url = new URL(request.url);

		// 4. 根路径 "/" 处理：优先 URL302 跳转 → 其次 URL 反代 → 默认返回 Nginx 伪装页
		if (url.pathname === '/') {
			const envKey = env.URL302 ? 'URL302' : (env.URL ? 'URL' : null);
			if (envKey) {
				const urls = parseList(env[envKey]);
				if (urls.length > 0) {
					const target = urls[Math.floor(Math.random() * urls.length)];
					return envKey === 'URL302'
						? Response.redirect(target, 302)
						: fetch(new Request(target, request));
				}
			}
			return new Response(nginx(), {
				headers: { 'Content-Type': 'text/html; charset=UTF-8' },
			});
		}

		// 5. 校验必备环境变量，确保严格锁死在指定的单个仓库与分支
		if (!env.GH_NAME || !env.GH_REPO || !env.GH_BRANCH || !env.GH_TOKEN) {
			return new Response('服务器 GitHub 环境变量配置不完整', {
				status: 500,
				headers: { 'Cache-Control': 'no-store' },
			});
		}

		// 6. 路径安全校验：防止畸形编码崩溃、目录穿越（..）或拼接任意 GitHub 仓库地址被白嫖代理
		let decodedPath;
		try {
			decodedPath = decodeURIComponent(url.pathname);
		} catch {
			return new Response('Bad Request', { status: 400 });
		}

		const segments = decodedPath.split('/');
		if (
			segments.some((seg) => seg === '..' || seg === '.') ||
			decodedPath.includes('\\') ||
			decodedPath.includes('\0') ||
			/raw\.githubusercontent\.com/i.test(decodedPath)
		) {
			return new Response('Forbidden', { status: 403 });
		}

		// 合并多余斜杠（如 //a.png -> /a.png），拼接唯一允许的私库 Raw 地址
		const cleanPath = url.pathname.replace(/\/{2,}/g, '/');
		const githubRawUrl = `https://raw.githubusercontent.com/${env.GH_NAME}/${env.GH_REPO}/${env.GH_BRANCH}${cleanPath}`;

		// 7. 构造发往 GitHub 的回源请求头（局部变量，彻底避免跨请求泄漏 Token）
		const upstreamHeaders = new Headers({
			Authorization: `token ${env.GH_TOKEN}`,
			'User-Agent': 'CF-Worker-Private-CDN',
		});

		// 透传缓存校验头与断点续传头，让 CacheFly 支持 304 协商缓存和大文件 Range 请求
		for (const headerName of ['If-None-Match', 'If-Modified-Since', 'Range']) {
			const value = request.headers.get(headerName);
			if (value) upstreamHeaders.set(headerName, value);
		}

		// 8. 发起上游请求（保留 GET/HEAD 方法，HEAD 请求不会拉取完整文件体）
		const response = await fetch(githubRawUrl, {
			method: request.method,
			headers: upstreamHeaders,
		});

		// 9. 错误响应处理（注意：304 Not Modified 的 response.ok 为 false，需要放行）
		//    错误响应显式禁止缓存，避免刚上传的图片因短暂 404 被 CacheFly 长时间缓存
		if (!response.ok && response.status !== 304) {
			const errorText = env.ERROR || '无法获取文件，请检查路径是否正确。';
			return new Response(errorText, {
				status: response.status,
				headers: {
					'Content-Type': 'text/plain; charset=utf-8',
					'Cache-Control': 'no-store',
				},
			});
		}

		// 10. 采用白名单方式构造返回给 CacheFly 的响应头
		//     避免透传 GitHub 的 Vary: Authorization、Content-Security-Policy、X-Frame-Options 及内部追踪头
		const respHeaders = new Headers();
		for (const headerName of ['etag', 'last-modified', 'content-range', 'accept-ranges']) {
			const value = response.headers.get(headerName);
			if (value) respHeaders.set(headerName, value);
		}
		// 未压缩传输时才透传 content-length，防止与边缘压缩后的长度不一致
		if (!response.headers.get('content-encoding')) {
			const contentLength = response.headers.get('content-length');
			if (contentLength) respHeaders.set('content-length', contentLength);
		}

		// 11. 识别文件后缀并修正 Content-Type（确保 HTML 可渲染、SVG/CSS/JS 不被 nosniff 拦截）
		const extMatch = cleanPath.match(/\.([a-z0-9]+)$/i);
		const ext = extMatch ? extMatch[1].toLowerCase() : '';
		const upstreamType = (response.headers.get('content-type') || '').toLowerCase();
		const isHtml =
			ext === 'html' ||
			ext === 'htm' ||
			ext === 'xhtml' ||
			upstreamType.includes('text/html');

		if (MIME_TYPES[ext]) {
			respHeaders.set('Content-Type', MIME_TYPES[ext]);
		} else if (isHtml) {
			respHeaders.set('Content-Type', 'text/html; charset=utf-8');
		} else if (upstreamType) {
			respHeaders.set('Content-Type', response.headers.get('content-type'));
		}

		// 12. 显式设置 Cache-Control，解决 GitHub 私库默认 max-age=300/private 导致 CacheFly 频繁回源的问题
		//     - HTML 页面：浏览器缓存 5 分钟，CDN 缓存 10 分钟，方便页面更新
		//     - 图床图片及其他静态文件：浏览器与 CDN 均缓存 30 天
		respHeaders.set(
			'Cache-Control',
			isHtml
				? 'public, max-age=300, s-maxage=600'
				: 'public, max-age=2592000, s-maxage=2592000'
		);

		// 允许任意站点跨域引用图片/字体/脚本，并开启标准 MIME 安全防护
		respHeaders.set('Access-Control-Allow-Origin', '*');
		respHeaders.set('X-Content-Type-Options', 'nosniff');

		// 304 响应必须不带 body
		return new Response(response.status === 304 ? null : response.body, {
			status: response.status,
			headers: respHeaders,
		});
	},
};

/**
 * 解析环境变量中的多值列表（支持空格、制表符、引号、换行、逗号分隔）
 */
function parseList(str) {
	return str
		.replace(/[\s|"'\r\n]+/g, ',')
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean);
}

/**
 * 根路径默认伪装页
 */
function nginx() {
	return `<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
	body {
		width: 35em;
		margin: 0 auto;
		font-family: Tahoma, Verdana, Arial, sans-serif;
	}
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and
working. Further configuration is required.</p>

<p>For online documentation and support please refer to
<a href="http://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at
<a href="http://nginx.com/">nginx.com</a>.</p>

<p><em>Thank you for using nginx.</em></p>
</body>
</html>`;
}
