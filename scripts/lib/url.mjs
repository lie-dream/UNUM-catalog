// 下载地址规则校验、直托路径校验与白名单流式下载器（零第三方依赖）。
import { createHash } from "node:crypto";
import http from "node:http";
import https from "node:https";

/** 单包下载与解包硬上限：200 MiB。 */
export const MAX_PACKAGE_BYTES = 200 * 1024 * 1024;
/** 目录仓库直托包硬上限：256 KiB。 */
export const MAX_REPO_PACKAGE_BYTES = 256 * 1024;
/** 下载重定向最多跳数。 */
export const MAX_REDIRECTS = 5;
/** 下载超时：60 秒。 */
export const DOWNLOAD_TIMEOUT_MS = 60_000;

/** 生产模式允许的 Release 下载及重定向主机白名单（小写）。 */
export const ALLOWED_DOWNLOAD_HOSTS = new Set([
  "github.com",
  "release-assets.githubusercontent.com",
  "objects.githubusercontent.com",
]);

const RELEASE_PATH_RE =
  /^\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})\/releases\/download\/([^/?#\s]+)\/([^/?#\s]+\.unum)$/;

const CONTROL_OR_WS_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

/** 判断 testBaseUrl 是否为合法本机回环假源基址（仅用于单测）。 */
function parseLoopbackTestBase(testBaseUrl) {
  if (!testBaseUrl) return null;
  let parsed;
  try {
    parsed = new URL(testBaseUrl);
  } catch {
    throw new Error(`--test-base-url 不是合法 URL：${testBaseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--test-base-url 仅允许 http/https：${testBaseUrl}`);
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost" && parsed.hostname !== "::1") {
    throw new Error(`--test-base-url 仅允许本机回环地址：${testBaseUrl}`);
  }
  return {
    origin: parsed.origin,
    host: parsed.host.toLowerCase(),
    protocol: parsed.protocol,
  };
}

/**
 * 校验 Release 下载地址。
 * 返回 `{ ok: true, owner, repo, tag, fileName }` 或 `{ ok: false, error }`。
 */
export function validateReleaseUrl(rawUrl, expectedOwnerLower, options = {}) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return { ok: false, error: "download.url 必须为非空字符串。" };
  }
  if (rawUrl.length > 512) {
    return { ok: false, error: "download.url 长度不得超过 512 字符。" };
  }
  if (CONTROL_OR_WS_RE.test(rawUrl)) {
    return { ok: false, error: "download.url 不得包含空白或控制字符。" };
  }
  if (rawUrl.includes("?") || rawUrl.includes("#")) {
    return { ok: false, error: "Release 下载地址严禁包含查询参数（?）或片段（#）。" };
  }
  if (rawUrl.includes("\\") || /(?:^|\/)\.\.(?:\/|$)/.test(rawUrl) || /%2e%2e|%2f|%5c/i.test(rawUrl)) {
    return { ok: false, error: "Release 下载地址严禁包含路径穿越或转义斜杠。" };
  }

  const testBase = parseLoopbackTestBase(options.testBaseUrl);
  let pathPart;
  if (testBase && rawUrl.startsWith(testBase.origin + "/")) {
    pathPart = rawUrl.slice(testBase.origin.length);
  } else {
    if (!rawUrl.startsWith("https://github.com/")) {
      return {
        ok: false,
        error: "Release 下载地址必须以 https://github.com/ 开头（严禁明文 http 或第三方域名）。",
      };
    }
    pathPart = rawUrl.slice("https://github.com".length);
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: `download.url 不是合法 URL：${rawUrl}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "download.url 不得包含 userinfo（用户名或密码）。" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Release 下载地址严禁包含查询参数或片段。" };
  }

  const m = RELEASE_PATH_RE.exec(pathPart);
  if (!m) {
    return {
      ok: false,
      error:
        "Release 下载地址格式必须为 https://github.com/<owner>/<repo>/releases/download/<tag>/<file>.unum。",
    };
  }
  const [, owner, repo, tag, fileName] = m;

  if (expectedOwnerLower && owner.toLowerCase() !== expectedOwnerLower.toLowerCase()) {
    return {
      ok: false,
      error: `Release 地址的仓库所有者（${owner}）必须与 PR 作者名字空间（${expectedOwnerLower}）一致。`,
    };
  }

  let decodedTag;
  let decodedFile;
  try {
    decodedTag = decodeURIComponent(tag);
    decodedFile = decodeURIComponent(fileName);
  } catch {
    return { ok: false, error: "Release 下载地址包含无效的百分号编码。" };
  }

  if (
    decodedTag.toLowerCase() === "latest" ||
    decodedTag === "." ||
    decodedTag === ".." ||
    decodedTag.includes("/") ||
    decodedTag.includes("\\") ||
    decodedTag.includes("..") ||
    CONTROL_OR_WS_RE.test(decodedTag)
  ) {
    return {
      ok: false,
      error: `Release tag 非法（严禁使用 latest、.、.. 或路径字符）：${tag}`,
    };
  }

  if (
    decodedFile.includes("/") ||
    decodedFile.includes("\\") ||
    decodedFile.includes("..") ||
    CONTROL_OR_WS_RE.test(decodedFile)
  ) {
    return { ok: false, error: `Release 文件名非法：${fileName}` };
  }

  return { ok: true, owner, repo, tag: decodedTag, fileName: decodedFile };
}

/**
 * 校验目录仓库直托包的相对路径。
 * 必须严格等于 `packages/<id>/<id>-<version>.unum`。
 */
export function validateRepoPath(relUrl, id, version) {
  const expected = `packages/${id}/${id}-${version}.unum`;
  if (typeof relUrl !== "string" || relUrl !== expected) {
    return {
      ok: false,
      error: `直托包 download.url 必须严格等于 ${expected}，当前为：${String(relUrl)}`,
    };
  }
  return { ok: true, expected };
}

function assertAllowedHop(urlObj, testBase) {
  if (urlObj.username || urlObj.password) {
    throw new Error(`下载地址或重定向包含 userinfo，已拒绝：${urlObj.origin}`);
  }
  const hostWithPort = urlObj.host.toLowerCase();
  const hostname = urlObj.hostname.toLowerCase();

  if (testBase && hostWithPort === testBase.host && urlObj.protocol === testBase.protocol) {
    return;
  }
  if (urlObj.protocol !== "https:") {
    throw new Error(`下载仅允许 HTTPS，拒绝协议 ${urlObj.protocol}（主机 ${hostWithPort}）`);
  }
  if (urlObj.port && urlObj.port !== "443") {
    throw new Error(`下载禁止非默认端口：${hostWithPort}`);
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(hostname)) {
    throw new Error(`下载主机不在白名单中：${hostname}`);
  }
}

/**
 * 逐跳校验白名单并流式下载包文件，计算精确 SHA-256 与字节数。
 * 绝不执行远端返回内容，仅作为原始字节流读取。
 */
export async function downloadReleasePackage(rawUrl, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_PACKAGE_BYTES;
  const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const testBase = parseLoopbackTestBase(options.testBaseUrl);

  let currentUrl;
  try {
    currentUrl = new URL(rawUrl);
  } catch {
    throw new Error(`无效的下载地址：${rawUrl}`);
  }

  const deadline = Date.now() + timeoutMs;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    assertAllowedHop(currentUrl, testBase);

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error(`下载超时（超过 ${timeoutMs} ms）`);
    }

    const res = await fetchOnce(currentUrl, remainingMs, maxBytes);
    if (res.redirectLocation) {
      if (hop === maxRedirects) {
        throw new Error(`下载重定向超过上限（${maxRedirects} 跳）`);
      }
      try {
        currentUrl = new URL(res.redirectLocation, currentUrl);
      } catch {
        throw new Error(`重定向目标不是合法 URL：${res.redirectLocation}`);
      }
      continue;
    }

    return {
      buffer: res.buffer,
      bytes: res.bytes,
      sha256: res.sha256,
      finalUrl: currentUrl.toString(),
    };
  }

  throw new Error(`下载重定向超过上限（${maxRedirects} 跳）`);
}

function fetchOnce(urlObj, timeoutMs, maxBytes) {
  return new Promise((resolve, reject) => {
    const client = urlObj.protocol === "https:" ? https : http;
    let settled = false;
    const finishErr = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    const finishOk = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };

    const req = client.request(
      urlObj,
      {
        method: "GET",
        headers: {
          "User-Agent": "UNUM-Catalog-CI",
          Accept: "application/octet-stream",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          finishOk({ redirectLocation: res.headers.location });
          return;
        }
        if (status !== 200) {
          res.resume();
          finishErr(new Error(`下载失败，HTTP 状态码 ${status}（${urlObj.origin}${urlObj.pathname}）`));
          return;
        }

        const declaredLen = res.headers["content-length"]
          ? Number.parseInt(String(res.headers["content-length"]), 10)
          : NaN;
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          req.destroy();
          finishErr(new Error(`包体积超过上限 ${maxBytes} 字节（响应头声明 ${declaredLen} 字节）`));
          return;
        }

        const hash = createHash("sha256");
        const chunks = [];
        let total = 0;

        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            finishErr(new Error(`包体积超过上限 ${maxBytes} 字节`));
            return;
          }
          hash.update(chunk);
          chunks.push(chunk);
        });

        res.on("end", () => {
          if (settled) return;
          finishOk({
            buffer: Buffer.concat(chunks, total),
            bytes: total,
            sha256: hash.digest("hex"),
          });
        });

        res.on("error", (err) => finishErr(new Error(`读取响应流失败：${err.message}`)));
      },
    );

    req.on("timeout", () => {
      req.destroy();
      finishErr(new Error(`下载超时（超过 ${timeoutMs} ms）`));
    });
    req.on("error", (err) => finishErr(new Error(`下载请求失败：${err.message}`)));
    req.end();
  });
}
