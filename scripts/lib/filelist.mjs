// 依据 schemas/file-lists.json 对主题与内容包文件做白/黑名单与魔数头检查。
// 规则与主仓库 crates/unum-core/src/addon/filelist.rs 完全一致，零第三方依赖。
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** 读取并预编译 schemas/file-lists.json。 */
export function loadFileLists(schemasDir) {
  const raw = JSON.parse(readFileSync(join(schemasDir, "file-lists.json"), "utf8"));
  return compileFileLists(raw);
}

/** 将 file-lists.json 对象编译成便于查询的集合与字节前缀。 */
export function compileFileLists(raw) {
  if (!raw || raw.version !== 1) {
    throw new Error(`不支持的 file-lists.json 版本：${String(raw?.version)}`);
  }
  return {
    version: raw.version,
    ignoredDotPrefixed: Boolean(raw.ignored?.dotPrefixed),
    ignoredNamesLower: new Set((raw.ignored?.names ?? []).map((n) => n.toLowerCase())),
    themeAllowedFiles: new Set(raw.theme?.allowedFiles ?? []),
    themeAllowedNames: new Set(raw.theme?.allowedNames ?? []),
    themeAllowedExtensions: new Set((raw.theme?.allowedExtensions ?? []).map((e) => e.toLowerCase())),
    packBlockedExtensions: new Set((raw.pack?.blockedExtensions ?? []).map((e) => e.toLowerCase())),
    blockedHeads: (raw.blockedHeads ?? []).map((h) => ({
      name: h.name,
      hex: h.hex,
      bytes: Buffer.from(h.hex, "hex"),
    })),
  };
}

/** 判断单段文件/文件夹名是否属于忽略项（点开头或 ignored.names 不分大小写）。 */
export function isIgnoredName(name, lists) {
  if (lists.ignoredDotPrefixed && name.startsWith(".")) return true;
  return lists.ignoredNamesLower.has(name.toLowerCase());
}

/** 判断相对路径的任一段是否属于忽略项。 */
export function isIgnoredPath(relPath, lists) {
  return relPath.split("/").some((seg) => isIgnoredName(seg, lists));
}

function fileNameOf(relPath) {
  const idx = relPath.lastIndexOf("/");
  return idx === -1 ? relPath : relPath.slice(idx + 1);
}

function extensionLowerOf(relPath) {
  const name = fileNameOf(relPath);
  const dot = name.lastIndexOf(".");
  if (dot === -1 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
}

/** 判断文件开头字节是否命中程序魔数（如 MZ、ELF）。命中返回对象，否则返回 null。 */
export function matchedBlockedHead(bytes, lists) {
  for (const head of lists.blockedHeads) {
    if (bytes.length >= head.bytes.length && bytes.subarray(0, head.bytes.length).equals(head.bytes)) {
      return head;
    }
  }
  return null;
}

/**
 * 核对包内全部文件是否满足 file-lists.json。
 * - `type === "theme"`：白名单（allowedFiles / allowedNames / allowedExtensions）+ blockedHeads
 * - `type === "pack"`：黑名单（blockedExtensions）+ blockedHeads
 * - `type === "extension"`：不适用文件名单（直接返回空数组）
 * 返回按路径字典序排好的违规项列表 `Array<{ path, reason }>`。
 */
export function checkFileLists(type, filesMap, lists) {
  if (type !== "theme" && type !== "pack") return [];

  const violations = [];
  const sortedPaths = [...filesMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const relPath of sortedPaths) {
    if (isIgnoredPath(relPath, lists)) continue;
    const content = filesMap.get(relPath);

    const head = matchedBlockedHead(content, lists);
    if (head) {
      violations.push({
        path: relPath,
        reason: `文件头命中禁止的程序魔数 ${head.name}（0x${head.hex}）`,
      });
      continue;
    }

    if (type === "theme") {
      const base = fileNameOf(relPath);
      const ext = extensionLowerOf(relPath);
      const allowed =
        lists.themeAllowedFiles.has(relPath) ||
        lists.themeAllowedNames.has(base) ||
        (ext !== null && lists.themeAllowedExtensions.has(ext));
      if (!allowed) {
        violations.push({
          path: relPath,
          reason: "主题仅允许清单 unum.json、LICENSE 及白名单图片/文档扩展名（png/jpg/jpeg/webp/svg/md/txt）",
        });
      }
    } else if (type === "pack") {
      const ext = extensionLowerOf(relPath);
      if (ext !== null && lists.packBlockedExtensions.has(ext)) {
        violations.push({
          path: relPath,
          reason: `内容包禁止包含 .${ext} 可执行或脚本类文件`,
        });
      }
    }
  }

  return violations;
}
