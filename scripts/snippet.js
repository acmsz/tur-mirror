export default {
  async fetch(request, env) {
    if (!ALLOWED_METHODS.has(request.method)) {
      return withSecurityHeaders(
        new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: [...ALLOWED_METHODS].join(", "), "Content-Type": "text/plain" },
        }),
        "no-store",
      );
    }

    const work = handleRequest(request);
    const racers = [work];
    if (typeof AbortSignal.timeout === "function") {
      racers.push(timeoutAfter(REQUEST_TIMEOUT_MS));
    }
    const response = await Promise.race(racers).catch(
      (err) => new Response(err.stack, { status: 500 }),
    );
    return withSecurityHeaders(
      response,
      cacheControl(new URL(request.url).pathname, response.status),
    );
  },
};

const CHINA_MIRROR = "https://all.hlmirror.com/";
const PAGES_ORIGIN = "https://acmsz.github.io/tur-mirror/";
// 有扩展名，或 apt 约定无扩展名的元数据文件
const isFileRequest = (path) =>
  /\.[^/]+$/.test(path) ||
  path.includes("/by-hash/") ||
  /(^|\/)(InRelease|Release|Packages|Sources|Contents[^/]*|Translation[^/]*)$/.test(path);

const ALLOWED_METHODS = new Set(["GET", "HEAD"]);
const MAX_PATH_LENGTH = 1024;
const REQUEST_TIMEOUT_MS = 30000;

const textResponse = (body, status) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain" } });

// 超时只返回 504，已发出的子请求在 handler 结束时由 runtime 取消
const timeoutAfter = (ms) =>
  new Promise((resolve) =>
    AbortSignal.timeout(ms).addEventListener(
      "abort",
      () => resolve(textResponse("Gateway Timeout", 504)),
      { once: true },
    ),
  );

// 拒绝路径穿越（含 %2e%2e / %2f 编码变体）、控制字符、反斜杠、空字节
function isSafePath(path) {
  let decoded;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  for (const value of [path, decoded]) {
    if (/[\u0000-\u001f\u007f\\]/.test(value)) return false;
  }
  return !decoded.split("/").includes("..");
}

const PREFIX = "/tur";

const SECURITY_HEADERS = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'unsafe-inline' https://cdn.tailwindcss.com; style-src 'unsafe-inline' https://cdn.tailwindcss.com; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy":
    "geolocation=(), microphone=(), camera=(), payment=(), usb=(), fullscreen=(), interest-cohort=()",
  "X-XSS-Protection": "1; mode=block",
};

// Response.redirect() 的 headers 是 immutable 的，只能新建一个响应
function withSecurityHeaders(response, cacheControl) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value);
  }
  if (cacheControl) headers.set("Cache-Control", cacheControl);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// 制品名里带版本 ⇒ 内容不可变；Release/Packages 等元数据必须保持新鲜
function cacheControl(pathname, status) {
  if (status >= 400) return "no-store";
  if (pathname.includes("/by-hash/") || pathname.endsWith(".deb")) {
    return "public, max-age=31536000, immutable";
  }
  if (/(Packages|Sources|Contents|Translation|InRelease|Release)(\.[a-z0-9]+)?(\.gpg)?$/.test(pathname)) {
    return "public, max-age=60, must-revalidate";
  }
  return "public, max-age=300";
}

async function handleRequest(request) {
  const { pathname } = new URL(request.url);

  if (pathname.length > MAX_PATH_LENGTH) {
    return textResponse("URI Too Long", 414);
  }

  // 只服务 /tur 前缀；/tur 本身留给下面的 301
  if (pathname !== PREFIX && !pathname.startsWith(PREFIX + "/")) {
    return textResponse("Not Found", 404);
  }

  // 只做子目录剥离，其余逻辑保持原样
  let subPath = pathname;
  if (pathname === PREFIX) {
    subPath = "/";
  } else if (pathname.startsWith(PREFIX + "/")) {
    subPath = pathname.slice(PREFIX.length);
  }

  if (!isSafePath(subPath)) {
    return textResponse("Bad Request", 400);
  }

  const pathArray = subPath.split("/");

  if (pathname === PREFIX) {
    return Response.redirect(new URL(PREFIX + "/", request.url).href, 301);
  }

  // 目录返回索引页，文件走原逻辑；相对链接改写到本站前缀，点击后仍走反代
  if (!isFileRequest(subPath)) {
    const dir = subPath.slice(1).replace(/\/+$/, "") + (subPath.length > 1 ? "/" : "");
    const upstream = await fetch(PAGES_ORIGIN + dir);
    const linkBase = new URL(PREFIX + "/" + dir, request.url).href;
    const html = (await upstream.text()).replace(
      /(href|src)="(?!https?:|data:|mailto:|#)([^"]*)"/g,
      (_, attr, url) => `${attr}="${new URL(url, linkBase).href}"`,
    );
    return new Response(html, {
      status: upstream.status,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (subPath.startsWith("/dists")) {
    // 保持原逻辑：GitHub Pages 仓库名就是 dists
    // 透传 Range / 条件请求头，否则上游只能返回完整 200，断点续传与 304 全部失效
    /** @type {Record<string, string>} */
    const forward = {};
    for (const name of ["range", "if-none-match", "if-modified-since"]) {
      const value = request.headers.get(name);
      if (value) forward[name] = value;
    }
    // 加时间戳参数绕过上游/边缘缓存（GitHub Pages 忽略未知 query，内容不变）；HEAD 也用 HEAD，少传一遍 body
    return fetch(
      "https://termux-user-repository.github.io/dists" + subPath + "?_=" + Date.now(),
      { method: request.method, headers: forward },
    );
  }

  if (subPath.startsWith("/pool")) {
    const packageDebName = pathArray.at(-1);
    let decodedName;
    try {
      decodedName = decodeURIComponent(packageDebName);
    } catch {
      return textResponse("Bad Request", 400);
    }
    // Debian 文件名白名单：冒号仅用于 epoch 版本（URL 中通常写作 %3a）
    if (!/^[A-Za-z0-9][A-Za-z0-9._+~:-]*\.deb$/.test(decodedName)) {
      return textResponse("Bad Request", 400);
    }
    const packageDebNameModified = packageDebName.replaceAll(
      /[^a-zA-Z0-9-_+%]+/g,
      ".",
    );
    // 中国大陆走镜像前缀，海外直连 GitHub
    const toRedirect = (url) =>
      Response.redirect(
        request.cf?.country === "CN" ? CHINA_MIRROR + url : url,
        302,
      );
    const fallbackUrl =
      "https://github.com/termux-user-repository/dists/releases/download/0.1/" +
      packageDebNameModified;
    try {
      const packageArray = packageDebNameModified.split("_");
      const packageName = packageArray.at(0);
      const packageVersion = packageArray.at(1);
      // Try packages from tur-dists
      let url = `https://github.com/tur-dists/${packageName}/releases/download/${packageVersion}/${packageDebNameModified}`;
      let response = await fetch(url, { method: "HEAD" });
      if (response.ok) {
        return toRedirect(url);
      }
      // Try the new package_name tag
      url = `https://github.com/termux-user-repository/dists/releases/download/${packageName}/${packageDebNameModified}`;
      response = await fetch(url, { method: "HEAD" });
      if (response.ok) {
        return toRedirect(url);
      }
      // Fallback to legacy 0.1 tag
      return toRedirect(fallbackUrl);
    } catch (err) {
      // Fallback to legacy 0.1 tag
      return toRedirect(fallbackUrl);
    }
  }

  return textResponse("Not Found", 404);
}
