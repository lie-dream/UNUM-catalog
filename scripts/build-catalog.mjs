#!/usr/bin/env node
// 从 entries/*.json 确定性汇总生成公开目录文件 catalog.json（零第三方依赖）。
// 输出按 id ASCII 字典序排列，并显式剥离仅用于 CI 身份绑定的 githubUserId。
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { validateEntrySchema } from "./lib/schema.mjs";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..");

/** 将单条 entries/<id>.json 转换为下发至 catalog.json 的公开条目（剥离 githubUserId）。 */
function toPublicEntry(entry) {
  const out = {
    id: entry.id,
    name: entry.name,
    type: entry.type,
    author: entry.author,
    description: entry.description,
    platforms: [...entry.platforms],
  };
  if (entry.minHost !== undefined && entry.minHost !== null) {
    out.minHost = entry.minHost;
  }
  out.permissions = [...entry.permissions];
  if (entry.type === "pack") {
    out.extension = entry.extension;
  }
  out.version = entry.version;
  if (entry.releaseNotes !== undefined && entry.releaseNotes !== null) {
    out.releaseNotes = entry.releaseNotes;
  }
  out.download = {
    kind: entry.download.kind,
    url: entry.download.url,
  };
  out.sha256 = entry.sha256;
  out.packageBytes = entry.packageBytes;
  out.unpackedBytes = entry.unpackedBytes;
  out.updatedAt = entry.updatedAt;
  out.withdrawn = entry.withdrawn ?? null;
  return out;
}

/**
 * 汇总 entries/ 生成 catalog.json 对象并按需写盘。
 * 未指定 generatedAt 时，取全部条目中最新的 updatedAt（空目录为 1970-01-01T00:00:00Z），保证同输入逐字节可复现。
 */
export function buildCatalog(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const entriesDir = join(repoRoot, "entries");
  const outFile = options.outFile ? resolve(options.outFile) : join(repoRoot, "catalog.json");
  const shouldWrite = options.write !== false;

  const publicEntries = [];
  let maxUpdatedAt = null;

  if (existsSync(entriesDir)) {
    const fileNames = readdirSync(entriesDir, { withFileTypes: true })
      .filter((d) => !d.name.startsWith("."))
      .map((d) => {
        if (!d.isFile() || !d.name.endsWith(".json")) {
          throw new Error(`entries/ 目录仅允许存放 <id>.json 文件，发现非法项：${d.name}`);
        }
        return d.name;
      })
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const fileName of fileNames) {
      const idFromFilename = fileName.slice(0, -".json".length);
      const absPath = join(entriesDir, fileName);
      const buf = readFileSync(absPath);
      if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
        throw new Error(`entries/${fileName} 不得包含 UTF-8 BOM。`);
      }
      const entry = JSON.parse(buf.toString("utf8"));
      const errors = validateEntrySchema(entry, idFromFilename);
      if (errors.length > 0) {
        throw new Error(`entries/${fileName} 校验失败：\n- ${errors.join("\n- ")}`);
      }
      if (maxUpdatedAt === null || entry.updatedAt > maxUpdatedAt) {
        maxUpdatedAt = entry.updatedAt;
      }
      publicEntries.push(toPublicEntry(entry));
    }
  }

  publicEntries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const catalog = {
    formatVersion: 1,
    generatedAt: options.generatedAt ?? maxUpdatedAt ?? "1970-01-01T00:00:00Z",
    entries: publicEntries,
  };

  const jsonText = JSON.stringify(catalog, null, 2) + "\n";
  if (shouldWrite) {
    writeFileSync(outFile, jsonText, "utf8");
  }
  return { catalog, jsonText, outFile };
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    outFile: null,
    generatedAt: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`参数 ${a} 缺少取值`);
      return argv[++i];
    };
    if (a === "--repo-root") opts.repoRoot = next();
    else if (a === "--out") opts.outFile = next();
    else if (a === "--generated-at") opts.generatedAt = next();
    else throw new Error(`未知参数：${a}`);
  }
  return opts;
}

export function main(argv) {
  const opts = parseCliArgs(argv);
  const { catalog, outFile } = buildCatalog({
    repoRoot: opts.repoRoot,
    outFile: opts.outFile ?? undefined,
    generatedAt: opts.generatedAt ?? undefined,
    write: true,
  });
  console.log(`已生成 ${outFile}（共 ${catalog.entries.length} 条记录，generatedAt=${catalog.generatedAt}）`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`[build-catalog] 失败：${err.message}`);
    process.exitCode = 1;
  }
}
