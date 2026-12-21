#!/usr/bin/env node
// UNUM 目录仓库 PR 自动校验脚本（纯 Node 22+ ESM，零第三方依赖）。
// 仅对投稿数据文件与 ZIP 字节流做纯数据解析，绝不 import、eval 或执行任何投稿者代码。
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkFileLists, loadFileLists } from "./lib/filelist.mjs";
import { canonicalJson, validateAddonId, validateEntryAgainstManifest, validateEntrySchema, validateManifestObject } from "./lib/schema.mjs";
import { compareSemver } from "./lib/semver.mjs";
import { downloadReleasePackage, MAX_REPO_PACKAGE_BYTES, validateReleaseUrl, validateRepoPath } from "./lib/url.mjs";
import { parseZip } from "./lib/zip.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCHEMAS_DIR = resolve(THIS_DIR, "..", "schemas");

const PROTECTED_FILES = new Set([
  "catalog.json",
  "host.json",
  "README.md",
  "CONTRIBUTING.md",
  "REVIEW_CHECKLIST.md",
]);

const PROTECTED_PREFIXES = [".github/", "scripts/", "schemas/"];

const ENTRY_PATH_RE = /^entries\/([^/]+)\.json$/;
const PACKAGE_PATH_RE = /^packages\/([^/]+)\/([^/]+\.unum)$/;

/** 解析 `git diff --name-status` 输出为统一变更列表。 */
export function parseNameStatus(text) {
  const changes = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split("\t");
    const statusRaw = parts[0];
    const code = statusRaw[0];
    if (code === "R" || code === "C") {
      if (parts.length < 3) throw new Error(`无法解析重命名/复制 diff 行：${line}`);
      const oldPath = normalizeRelPath(parts[1]);
      const newPath = normalizeRelPath(parts[2]);
      if (code === "R") {
        changes.push({ status: "D", path: oldPath });
      }
      changes.push({ status: "A", path: newPath });
    } else if (parts.length >= 2) {
      changes.push({ status: code, path: normalizeRelPath(parts[1]) });
    } else {
      throw new Error(`无法解析 diff 行：${line}`);
    }
  }
  return changes;
}

function normalizeRelPath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isProtectedPath(relPath) {
  if (PROTECTED_FILES.has(relPath)) return true;
  return PROTECTED_PREFIXES.some((prefix) => relPath.startsWith(prefix) || relPath === prefix.slice(0, -1));
}

function readJsonNoBom(absPath, label) {
  const buf = readFileSync(absPath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`${label} 不得包含 UTF-8 BOM。`);
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${err.message}`);
  }
}

function parseJsonBufferNoBom(buf, label) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`${label} 不得包含 UTF-8 BOM。`);
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch (err) {
    throw new Error(`${label} 不是合法 JSON：${err.message}`);
  }
}

function computePermissionDiff(basePerms, nextPerms) {
  const baseSet = new Set(basePerms ?? []);
  const nextSet = new Set(nextPerms ?? []);
  const added = [...nextSet].filter((p) => !baseSet.has(p)).sort();
  const removed = [...baseSet].filter((p) => !nextSet.has(p)).sort();
  return { added, removed };
}

function formatByteDelta(before, after) {
  if (before === null || before === undefined) return `${after} B`;
  const diff = after - before;
  const sign = diff > 0 ? "+" : "";
  return `${before} B -> ${after} B (${sign}${diff} B)`;
}

/**
 * 执行 PR 全部校验项。
 * 返回 `{ ok, errors, warnings, inspected, summaryMarkdown }`。
 */
export async function validatePr(options) {
  const repoRoot = resolve(options.repoRoot);
  const baseRoot = options.baseRoot ? resolve(options.baseRoot) : null;
  const schemasDir = resolve(options.schemasDir ?? DEFAULT_SCHEMAS_DIR);
  const prLogin = typeof options.prLogin === "string" ? options.prLogin.trim() : "";
  const prUserId = Number(options.prUserId);
  const testBaseUrl = options.testBaseUrl ?? null;

  const errors = [];
  const warnings = [];
  const inspected = [];

  if (!prLogin || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(prLogin)) {
    errors.push(`PR 作者 login 非法或缺失：${JSON.stringify(options.prLogin)}`);
  }
  if (!Number.isSafeInteger(prUserId) || prUserId <= 0) {
    errors.push(`PR 作者 userId 必须为正整数：${String(options.prUserId)}`);
  }

  let changes = [];
  if (Array.isArray(options.changes)) {
    changes = options.changes.map((c) => ({ status: c.status, path: normalizeRelPath(c.path) }));
  } else {
    for (const p of options.changedFiles ?? []) {
      changes.push({ status: "M", path: normalizeRelPath(p) });
    }
    for (const p of options.deletedFiles ?? []) {
      changes.push({ status: "D", path: normalizeRelPath(p) });
    }
  }

  if (changes.length === 0) {
    errors.push("PR 未包含任何改动文件，无法通过校验。");
    return finish(errors, warnings, inspected, options.summaryFile);
  }

  // 1. 改动路径守卫
  const changedEntryIds = new Map();
  const changedPackagePaths = new Map();

  for (const ch of changes) {
    const p = ch.path;
    if (p.includes("..") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) {
      errors.push(`改动路径越界或非法：${p}`);
      continue;
    }

    if (isProtectedPath(p)) {
      errors.push(
        `禁止在投稿 PR 中修改受保护文件或目录：${p}（仅允许增改自己的 entries/<id>.json 与直托包 packages/<id>/<id>-<version>.unum）。`,
      );
      continue;
    }

    const entryMatch = ENTRY_PATH_RE.exec(p);
    if (entryMatch) {
      if (ch.status === "D") {
        errors.push(`禁止删除既有条目文件（防止静默删除撤下记录）：${p}`);
        continue;
      }
      changedEntryIds.set(entryMatch[1], p);
      continue;
    }

    const pkgMatch = PACKAGE_PATH_RE.exec(p);
    if (pkgMatch) {
      if (ch.status === "D") {
        errors.push(`禁止删除已发布的直托包文件：${p}`);
        continue;
      }
      if (baseRoot && existsSync(join(baseRoot, ...p.split("/")))) {
        errors.push(`禁止修改或覆盖已存在的旧版本直托包文件：${p}`);
        continue;
      }
      changedPackagePaths.set(p, { id: pkgMatch[1], fileName: pkgMatch[2] });
      continue;
    }

    errors.push(
      `不允许改动该路径：${p}（投稿 PR 仅允许增改 entries/<id>.json 与 packages/<id>/<id>-<version>.unum）。`,
    );
  }

  if (changedEntryIds.size === 0 && errors.length === 0) {
    errors.push("投稿 PR 必须至少新增或更新一个 entries/<id>.json 条目。");
  }

  // 读取受信任 base schemas/file-lists.json
  let fileLists;
  try {
    fileLists = loadFileLists(schemasDir);
  } catch (err) {
    errors.push(`无法加载受信任的 schemas/file-lists.json：${err.message}`);
    return finish(errors, warnings, inspected, options.summaryFile);
  }

  // 记录被合法条目引用的直托包路径，用来发现孤立的 packages/ 文件
  const referencedRepoPackages = new Set();

  // 2. 逐条校验改动的 entries/<id>.json
  const sortedIds = [...changedEntryIds.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const idFromFile of sortedIds) {
    const relEntryPath = changedEntryIds.get(idFromFile);
    const absEntryPath = join(repoRoot, ...relEntryPath.split("/"));
    if (!existsSync(absEntryPath)) {
      errors.push(`条目文件不存在：${relEntryPath}`);
      continue;
    }

    let entry;
    try {
      entry = readJsonNoBom(absEntryPath, relEntryPath);
    } catch (err) {
      errors.push(err.message);
      continue;
    }

    const entryErrors = validateEntrySchema(entry, idFromFile);
    if (entryErrors.length > 0) {
      for (const e of entryErrors) errors.push(`[${idFromFile}] ${e}`);
      continue;
    }

    const idInfo = validateAddonId(entry.id, { allowUnum: false });
    const prLoginLower = prLogin.toLowerCase();

    // 查 base 是否存在既有条目
    let baseEntry = null;
    if (baseRoot) {
      const baseEntryPath = join(baseRoot, "entries", `${idFromFile}.json`);
      if (existsSync(baseEntryPath)) {
        try {
          baseEntry = readJsonNoBom(baseEntryPath, `base/${relEntryPath}`);
        } catch (err) {
          errors.push(`[${idFromFile}] 读取 base 条目失败：${err.message}`);
          continue;
        }
      }
    }

    const isUpdate = baseEntry !== null;

    // 身份绑定、版本递增与撤下保护
    if (!isUpdate) {
      if (idInfo.namespace !== prLoginLower) {
        errors.push(
          `[${entry.id}] 名字空间（${idInfo.namespace}）必须与 PR 作者 GitHub 用户名小写（${prLoginLower}）一致，禁止冒充他人名字空间。`,
        );
      }
      if (entry.githubUserId !== prUserId) {
        errors.push(
          `[${entry.id}] 新增条目的 githubUserId（${entry.githubUserId}）必须等于 PR 作者的 GitHub 数字用户 ID（${prUserId}）。`,
        );
      }
      if (entry.withdrawn !== undefined && entry.withdrawn !== null) {
        errors.push(`[${entry.id}] 投稿 PR 禁止自行设置 withdrawn 字段（须为 null）。`);
      }
    } else {
      if (entry.githubUserId !== baseEntry.githubUserId) {
        errors.push(
          `[${entry.id}] 禁止修改既有条目的 githubUserId（原 ${baseEntry.githubUserId}，现 ${entry.githubUserId}）。`,
        );
      }
      if (prUserId !== baseEntry.githubUserId) {
        errors.push(
          `[${entry.id}] 更新 PR 作者数字 ID（${prUserId}）与条目绑定的 githubUserId（${baseEntry.githubUserId}）不符，拒绝更新（防改名抢注或越权修改）。`,
        );
      }
      if (entry.id !== baseEntry.id) {
        errors.push(`[${entry.id}] 更新 PR 禁止修改条目 id。`);
      }
      if (entry.type !== baseEntry.type) {
        errors.push(`[${entry.id}] 更新 PR 禁止修改条目 type（原 ${baseEntry.type}，现 ${entry.type}）。`);
      }
      const verCmp = compareSemver(entry.version, baseEntry.version);
      if (verCmp <= 0) {
        errors.push(
          `[${entry.id}] 更新 PR 的 version 必须严格大于既有版本（原 ${baseEntry.version}，现 ${entry.version}）。`,
        );
      }
      if (canonicalJson(entry.withdrawn ?? null) !== canonicalJson(baseEntry.withdrawn ?? null)) {
        errors.push(`[${entry.id}] 投稿 PR 严禁增、删或修改 withdrawn 字段。`);
      }
    }

    // 3. 下载地址与直托限额校验 + 4. 包获取与哈希/双体积核对
    let pkgBuffer = null;
    let actualSha256 = null;
    let actualBytes = null;

    if (entry.download.kind === "repo") {
      if (entry.type !== "pack" && entry.type !== "theme") {
        errors.push(
          `[${entry.id}] 扩展（extension）禁止直托于目录仓库，请发布到作者本人 GitHub Release 并使用 download.kind = "release"。`,
        );
        continue;
      }
      const repoPathCheck = validateRepoPath(entry.download.url, entry.id, entry.version);
      if (!repoPathCheck.ok) {
        errors.push(`[${entry.id}] ${repoPathCheck.error}`);
        continue;
      }
      if (entry.packageBytes > MAX_REPO_PACKAGE_BYTES) {
        errors.push(
          `[${entry.id}] 直托包声明体积 ${entry.packageBytes} 字节超过 256 KiB（${MAX_REPO_PACKAGE_BYTES} 字节）上限，请改用 GitHub Release 托管。`,
        );
        continue;
      }
      const absPkgPath = join(repoRoot, ...entry.download.url.split("/"));
      if (!existsSync(absPkgPath)) {
        errors.push(`[${entry.id}] 直托包文件不存在：${entry.download.url}`);
        continue;
      }
      const st = statSync(absPkgPath);
      if (!st.isFile()) {
        errors.push(`[${entry.id}] 直托包路径不是普通文件：${entry.download.url}`);
        continue;
      }
      if (st.size > MAX_REPO_PACKAGE_BYTES) {
        errors.push(
          `[${entry.id}] 直托包实测体积 ${st.size} 字节超过 256 KiB（${MAX_REPO_PACKAGE_BYTES} 字节）上限，请改用 GitHub Release 托管。`,
        );
        continue;
      }
      referencedRepoPackages.add(entry.download.url);
      pkgBuffer = readFileSync(absPkgPath);
      actualBytes = pkgBuffer.length;
      actualSha256 = createHash("sha256").update(pkgBuffer).digest("hex");
    } else {
      const urlCheck = validateReleaseUrl(entry.download.url, prLoginLower, { testBaseUrl });
      if (!urlCheck.ok) {
        errors.push(`[${entry.id}] ${urlCheck.error}`);
        continue;
      }
      try {
        const dl = await downloadReleasePackage(entry.download.url, { testBaseUrl });
        pkgBuffer = dl.buffer;
        actualBytes = dl.bytes;
        actualSha256 = dl.sha256;
      } catch (err) {
        errors.push(`[${entry.id}] 下载 Release 包失败：${err.message}`);
        continue;
      }
    }

    if (actualBytes !== entry.packageBytes) {
      errors.push(
        `[${entry.id}] packageBytes 不符：条目声明 ${entry.packageBytes} 字节，实测 ${actualBytes} 字节。`,
      );
    }
    if (actualSha256 !== entry.sha256) {
      errors.push(
        `[${entry.id}] SHA-256 校验失败：条目声明 ${entry.sha256}，实测 ${actualSha256}。`,
      );
    }

    // 解析 ZIP 字节流并校验解包体积
    let zip;
    try {
      zip = parseZip(pkgBuffer);
    } catch (err) {
      errors.push(`[${entry.id}] .unum 包 ZIP 解析失败：${err.message}`);
      continue;
    }

    if (zip.unpackedBytes !== entry.unpackedBytes) {
      errors.push(
        `[${entry.id}] unpackedBytes 不符：条目声明 ${entry.unpackedBytes} 字节，实测解包总计 ${zip.unpackedBytes} 字节。`,
      );
    }

    // 5. 包内 unum.json 与 file-lists.json 检查
    const manifestBuf = zip.files.get("unum.json");
    if (!manifestBuf) {
      errors.push(`[${entry.id}] .unum 包根目录缺少 unum.json 清单。`);
      continue;
    }

    let manifest;
    try {
      manifest = parseJsonBufferNoBom(manifestBuf, `${entry.id}:unum.json`);
    } catch (err) {
      errors.push(`[${entry.id}] ${err.message}`);
      continue;
    }

    for (const mErr of validateManifestObject(manifest, zip.files)) {
      errors.push(`[${entry.id}] ${mErr}`);
    }
    for (const cmpErr of validateEntryAgainstManifest(entry, manifest)) {
      errors.push(`[${entry.id}] ${cmpErr}`);
    }

    const listViolations = checkFileLists(entry.type, zip.files, fileLists);
    for (const v of listViolations) {
      errors.push(`[${entry.id}] 文件名单拦截 ${v.path}：${v.reason}`);
    }

    // 6. 汇总人工审核信息
    const permDiff = isUpdate ? computePermissionDiff(baseEntry.permissions, entry.permissions) : null;
    inspected.push({
      id: entry.id,
      type: entry.type,
      action: isUpdate ? "update" : "add",
      oldVersion: isUpdate ? baseEntry.version : null,
      newVersion: entry.version,
      downloadKind: entry.download.kind,
      oldPackageBytes: isUpdate ? baseEntry.packageBytes : null,
      packageBytes: actualBytes,
      oldUnpackedBytes: isUpdate ? baseEntry.unpackedBytes : null,
      unpackedBytes: zip.unpackedBytes,
      sha256: actualSha256,
      permissions: entry.permissions,
      permDiff,
    });
  }

  // 检查是否存在未被任何改动条目引用的孤立直托包
  for (const pkgRelPath of changedPackagePaths.keys()) {
    if (!referencedRepoPackages.has(pkgRelPath)) {
      errors.push(
        `提交了未被对应 entries/<id>.json 引用的直托包文件：${pkgRelPath}（请检查路径或同 PR 更新对应条目）。`,
      );
    }
  }

  return finish(errors, warnings, inspected, options.summaryFile);
}

function buildSummaryMarkdown(ok, errors, inspected) {
  const lines = [];
  lines.push("## UNUM 目录 PR 自动校验报告");
  lines.push("");
  lines.push(`- 结果：${ok ? "通过（等待维护者人工审核）" : `未通过（共 ${errors.length} 项错误）`}`);
  lines.push("");

  if (inspected.length > 0) {
    lines.push("### 变更条目摘要");
    lines.push("");
    lines.push("| ID | 类型 | 操作 | 版本 | 托管 | 包体积 | 解包体积 |");
    lines.push("|---|---|---|---|---|---|---|");
    for (const item of inspected) {
      const verText = item.action === "update" ? `${item.oldVersion} -> ${item.newVersion}` : item.newVersion;
      lines.push(
        `| \`${item.id}\` | ${item.type} | ${item.action === "update" ? "更新" : "新增"} | \`${verText}\` | ${item.downloadKind} | ${formatByteDelta(item.oldPackageBytes, item.packageBytes)} | ${formatByteDelta(item.oldUnpackedBytes, item.unpackedBytes)} |`,
      );
    }
    lines.push("");

    for (const item of inspected) {
      if (item.action === "update") {
        lines.push(`### 权限变更（\`${item.id}\`：${item.oldVersion} -> ${item.newVersion}）`);
        lines.push("");
        const { added, removed } = item.permDiff;
        if (added.length === 0 && removed.length === 0) {
          lines.push("- 权限无变化");
        } else {
          for (const p of added) lines.push(`- \`[ADDED]\` \`${p}\``);
          for (const p of removed) lines.push(`- \`[REMOVED]\` \`${p}\``);
        }
        lines.push("");
      }
    }
  }

  if (errors.length > 0) {
    lines.push("### 校验错误清单");
    lines.push("");
    for (const err of errors) {
      lines.push(`- ${err}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

function finish(errors, warnings, inspected, summaryFile) {
  const ok = errors.length === 0;
  const summaryMarkdown = buildSummaryMarkdown(ok, errors, inspected);
  const targetSummary = summaryFile ?? process.env.GITHUB_STEP_SUMMARY ?? null;
  if (targetSummary) {
    appendFileSync(targetSummary, summaryMarkdown + "\n", "utf8");
  }
  return { ok, errors, warnings, inspected, summaryMarkdown };
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: process.cwd(),
    baseRoot: null,
    schemasDir: DEFAULT_SCHEMAS_DIR,
    prLogin: "",
    prUserId: "",
    nameStatusFile: null,
    changedFiles: [],
    deletedFiles: [],
    summaryFile: null,
    testBaseUrl: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`);
      return argv[++i];
    };
    if (a === "--repo-root") opts.repoRoot = next();
    else if (a === "--base-root") opts.baseRoot = next();
    else if (a === "--schemas-dir") opts.schemasDir = next();
    else if (a === "--pr-login") opts.prLogin = next();
    else if (a === "--pr-user-id") opts.prUserId = next();
    else if (a === "--name-status-file") opts.nameStatusFile = next();
    else if (a === "--changed-files") opts.changedFiles = JSON.parse(next());
    else if (a === "--deleted-files") opts.deletedFiles = JSON.parse(next());
    else if (a === "--summary-file") opts.summaryFile = next();
    else if (a === "--test-base-url") opts.testBaseUrl = next();
    else throw new Error(`未知参数：${a}`);
  }
  return opts;
}

export async function main(argv) {
  const opts = parseCliArgs(argv);
  const changes = opts.nameStatusFile ? parseNameStatus(readFileSync(opts.nameStatusFile, "utf8")) : undefined;
  const result = await validatePr({
    repoRoot: opts.repoRoot,
    baseRoot: opts.baseRoot,
    schemasDir: opts.schemasDir,
    prLogin: opts.prLogin,
    prUserId: opts.prUserId,
    changes,
    changedFiles: opts.changedFiles,
    deletedFiles: opts.deletedFiles,
    summaryFile: opts.summaryFile,
    testBaseUrl: opts.testBaseUrl,
  });

  if (result.ok) {
    console.log(result.summaryMarkdown);
    return 0;
  }
  console.error(result.summaryMarkdown);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[validate-pr] 运行失败：${err.message}`);
      process.exitCode = 1;
    });
}
