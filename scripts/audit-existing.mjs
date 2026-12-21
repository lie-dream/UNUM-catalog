#!/usr/bin/env node
// 目录存量只读巡检脚本（纯 Node 22+ ESM，零第三方依赖）。
// 在 schemas/file-lists.json 变更或手动触发时，仅复查所有未整项撤下的 theme 与 pack；
// 命中不合格时标红退出（非 0）并列出清单供维护者评估走撤下流程，绝不修改或删除任何条目文件。
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkFileLists, loadFileLists } from "./lib/filelist.mjs";
import { downloadReleasePackage } from "./lib/url.mjs";
import { parseZip } from "./lib/zip.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..");
const DEFAULT_SCHEMAS_DIR = resolve(THIS_DIR, "..", "schemas");

function isFullyWithdrawn(entry) {
  return Boolean(entry?.withdrawn && typeof entry.withdrawn.all === "string" && entry.withdrawn.all.trim().length > 0);
}

/**
 * 巡检全部未整项撤下的 theme 与 pack。
 * 绝不修改或删除 repoRoot 下任何文件。
 */
export async function auditExisting(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const schemasDir = resolve(options.schemasDir ?? DEFAULT_SCHEMAS_DIR);
  const testBaseUrl = options.testBaseUrl ?? null;

  const fileLists = loadFileLists(schemasDir);
  const entriesDir = join(repoRoot, "entries");

  const checked = [];
  const skipped = [];
  const failures = [];

  if (existsSync(entriesDir)) {
    const fileNames = readdirSync(entriesDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".json") && !d.name.startsWith("."))
      .map((d) => d.name)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const fileName of fileNames) {
      const absPath = join(entriesDir, fileName);
      let entry;
      try {
        entry = JSON.parse(readFileSync(absPath, "utf8"));
      } catch (err) {
        failures.push({ id: fileName, reasons: [`条目 JSON 解析失败：${err.message}`] });
        continue;
      }

      if (entry.type !== "theme" && entry.type !== "pack") {
        skipped.push({ id: entry.id ?? fileName, reason: `类型 ${entry.type} 不在文件名单巡检范围` });
        continue;
      }

      if (isFullyWithdrawn(entry)) {
        skipped.push({ id: entry.id ?? fileName, reason: "已整项撤下（withdrawn.all）" });
        continue;
      }

      const itemReasons = [];
      let pkgBuffer = null;
      let actualSha256 = null;
      let actualBytes = null;

      try {
        if (entry.download?.kind === "repo") {
          const absPkg = join(repoRoot, ...String(entry.download.url).split("/"));
          if (!existsSync(absPkg)) {
            itemReasons.push(`直托包不存在：${entry.download.url}`);
          } else {
            pkgBuffer = readFileSync(absPkg);
            actualBytes = pkgBuffer.length;
            actualSha256 = createHash("sha256").update(pkgBuffer).digest("hex");
          }
        } else if (entry.download?.kind === "release") {
          const dl = await downloadReleasePackage(entry.download.url, { testBaseUrl });
          pkgBuffer = dl.buffer;
          actualBytes = dl.bytes;
          actualSha256 = dl.sha256;
        } else {
          itemReasons.push(`未知下载类型：${String(entry.download?.kind)}`);
        }
      } catch (err) {
        itemReasons.push(`获取包失败：${err.message}`);
      }

      if (pkgBuffer) {
        if (actualBytes !== entry.packageBytes) {
          itemReasons.push(`包体积不符（声明 ${entry.packageBytes}，实测 ${actualBytes}）`);
        }
        if (actualSha256 !== entry.sha256) {
          itemReasons.push(`SHA-256 不符（声明 ${entry.sha256}，实测 ${actualSha256}）`);
        }
        try {
          const zip = parseZip(pkgBuffer);
          const violations = checkFileLists(entry.type, zip.files, fileLists);
          for (const v of violations) {
            itemReasons.push(`文件名单拦截 ${v.path}：${v.reason}`);
          }
        } catch (err) {
          itemReasons.push(`ZIP 解析失败：${err.message}`);
        }
      }

      checked.push({ id: entry.id, type: entry.type, version: entry.version, ok: itemReasons.length === 0 });
      if (itemReasons.length > 0) {
        failures.push({ id: entry.id, type: entry.type, version: entry.version, reasons: itemReasons });
      }
    }
  }

  const ok = failures.length === 0;
  const summaryMarkdown = buildAuditSummary(ok, checked, skipped, failures);
  const targetSummary = options.summaryFile ?? process.env.GITHUB_STEP_SUMMARY ?? null;
  if (targetSummary) {
    appendFileSync(targetSummary, summaryMarkdown + "\n", "utf8");
  }
  return { ok, checked, skipped, failures, summaryMarkdown };
}

function buildAuditSummary(ok, checked, skipped, failures) {
  const lines = [];
  lines.push("## UNUM 目录存量只读巡检报告");
  lines.push("");
  lines.push(
    `- 结果：${ok ? "全部合格" : `发现 ${failures.length} 项不合格（已保留原条目，请维护者人工评估并按需走撤下流程）`}`,
  );
  lines.push(`- 已巡检（未整项撤下的 theme/pack）：${checked.length} 项`);
  lines.push(`- 已跳过（extension 或已整项撤下）：${skipped.length} 项`);
  lines.push("");

  if (failures.length > 0) {
    lines.push("### 不合格条目清单");
    lines.push("");
    for (const f of failures) {
      lines.push(`- \`${f.id}\`${f.version ? ` (${f.version})` : ""}`);
      for (const r of f.reasons) {
        lines.push(`  - ${r}`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    schemasDir: DEFAULT_SCHEMAS_DIR,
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
    else if (a === "--schemas-dir") opts.schemasDir = next();
    else if (a === "--summary-file") opts.summaryFile = next();
    else if (a === "--test-base-url") opts.testBaseUrl = next();
    else throw new Error(`未知参数：${a}`);
  }
  return opts;
}

export async function main(argv) {
  const opts = parseCliArgs(argv);
  const res = await auditExisting(opts);
  if (res.ok) {
    console.log(res.summaryMarkdown);
    return 0;
  }
  console.error(res.summaryMarkdown);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[audit-existing] 运行失败：${err.message}`);
      process.exitCode = 1;
    });
}
