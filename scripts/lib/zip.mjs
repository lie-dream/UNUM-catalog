// 纯 JS ZIP 字节流解析器（仅依赖 node:zlib，零第三方依赖）。
// 严格拒绝：加密条目、路径穿越、绝对路径、反斜杠、符号链接、重复路径、非法压缩法、CRC 不符与 Zip Bomb。
import { inflateRawSync } from "node:zlib";

export const MAX_UNPACKED_BYTES = 200 * 1024 * 1024;
export const MAX_FILE_COUNT = 5000;

const SIG_LFH = 0x04034b50;
const SIG_CD = 0x02014b50;
const SIG_EOCD = 0x06054b50;

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

/** 计算缓冲区 IEEE CRC-32。 */
export function computeCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function findEocdOffset(buf) {
  if (buf.length < 22) {
    throw new Error("无效的 .unum 包：文件长度不足 ZIP 结尾记录。");
  }
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) === SIG_EOCD) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        return pos;
      }
    }
  }
  throw new Error("无效的 .unum 包：未找到合法的 ZIP EOCD 结尾记录。");
}

function validateZipEntryPath(rawName) {
  if (rawName.length === 0) {
    throw new Error("ZIP 内存在空路径条目。");
  }
  if (rawName.includes("\0")) {
    throw new Error(`ZIP 条目路径包含空字符：${JSON.stringify(rawName)}`);
  }
  if (rawName.includes("\\")) {
    throw new Error(`ZIP 条目路径禁止使用反斜杠：${rawName}`);
  }
  if (rawName.startsWith("/") || /^[A-Za-z]:/.test(rawName)) {
    throw new Error(`ZIP 条目路径禁止为绝对路径：${rawName}`);
  }
  const isDir = rawName.endsWith("/");
  const trimmed = isDir ? rawName.slice(0, -1) : rawName;
  if (trimmed.length === 0) {
    throw new Error(`ZIP 条目路径非法：${rawName}`);
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      throw new Error(`ZIP 条目路径包含路径穿越或非法段（. / .. / 空段）：${rawName}`);
    }
    if (/[\u0000-\u001f\u007f]/.test(seg)) {
      throw new Error(`ZIP 条目路径包含控制字符：${rawName}`);
    }
  }
  return { isDir, normalized: trimmed };
}

/**
 * 解析 .unum（ZIP）字节缓冲，返回全部普通文件内容映射与精确解包总字节数。
 * 绝不写盘、绝不执行任何包内内容。
 */
export function parseZip(buffer, options = {}) {
  const maxUnpackedBytes = options.maxUnpackedBytes ?? MAX_UNPACKED_BYTES;
  const maxFileCount = options.maxFileCount ?? MAX_FILE_COUNT;

  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const eocdPos = findEocdOffset(buf);

  const diskNumber = buf.readUInt16LE(eocdPos + 4);
  const cdStartDisk = buf.readUInt16LE(eocdPos + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdPos + 8);
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error("不支持分卷或多磁盘 ZIP 包。");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("不支持 ZIP64 哨兵格式或超限条目数。");
  }
  if (cdOffset + cdSize > eocdPos) {
    throw new Error("ZIP 中央目录偏移或长度越界。");
  }

  const files = new Map();
  const order = [];
  const seenLower = new Set();
  const dirPrefixes = new Set();
  let unpackedBytes = 0;

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd) {
      throw new Error("ZIP 中央目录记录截断。");
    }
    if (buf.readUInt32LE(cursor) !== SIG_CD) {
      throw new Error(`ZIP 中央目录签名无效（偏移 ${cursor}）。`);
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const lfhOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error("ZIP 中央目录条目长度越界。");
    }

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = recordEnd;

    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw new Error(`拒绝加密的 ZIP 包（条目 ${rawName} 启用了加密标志）。`);
    }

    // 检查 Unix 符号链接（S_IFLNK = 0o120000）
    const hostOs = versionMadeBy >> 8;
    if (hostOs === 3) {
      const mode = (externalAttrs >>> 16) & 0o170000;
      if (mode === 0o120000) {
        throw new Error(`ZIP 包禁止包含符号链接：${rawName}`);
      }
    }

    const { isDir, normalized } = validateZipEntryPath(rawName);
    if (isDir) {
      if (compSize !== 0 || uncompSize !== 0) {
        throw new Error(`ZIP 目录条目不得携带数据：${rawName}`);
      }
      dirPrefixes.add(normalized.toLowerCase());
      continue;
    }

    const lowerPath = normalized.toLowerCase();
    if (seenLower.has(lowerPath)) {
      throw new Error(`ZIP 包内存在重复路径（含大小写冲突）：${normalized}`);
    }
    seenLower.add(lowerPath);

    if (order.length + 1 > maxFileCount) {
      throw new Error(`ZIP 包内文件数超过上限 ${maxFileCount}。`);
    }

    // 记录所有祖先目录前缀，防文件与目录同名冲突
    const parts = normalized.split("/");
    for (let p = 1; p < parts.length; p++) {
      dirPrefixes.add(parts.slice(0, p).join("/").toLowerCase());
    }

    if (method !== 0 && method !== 8) {
      throw new Error(`不支持的 ZIP 压缩方式（${method}，仅支持 Stored/Deflate）：${normalized}`);
    }

    if (lfhOffset + 30 > cdOffset) {
      throw new Error(`ZIP 本地文件头偏移越界：${normalized}`);
    }
    if (buf.readUInt32LE(lfhOffset) !== SIG_LFH) {
      throw new Error(`ZIP 本地文件头签名无效：${normalized}`);
    }
    const lfhFlags = buf.readUInt16LE(lfhOffset + 6);
    const lfhMethod = buf.readUInt16LE(lfhOffset + 8);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);
    if ((lfhFlags & 0x0001) !== 0 || (lfhFlags & 0x0040) !== 0) {
      throw new Error(`拒绝加密的 ZIP 包（本地文件头标志，条目 ${normalized}）。`);
    }
    if (lfhMethod !== method) {
      throw new Error(`ZIP 本地文件头与中央目录压缩方式不一致：${normalized}`);
    }

    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP 压缩数据区间越界：${normalized}`);
    }

    const remaining = maxUnpackedBytes - unpackedBytes;
    if (uncompSize > remaining) {
      throw new Error(`ZIP 解包总大小超过上限 ${maxUnpackedBytes} 字节。`);
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      if (compSize !== uncompSize) {
        throw new Error(`ZIP Stored 条目压缩前后长度不一致：${normalized}`);
      }
      content = Buffer.from(compressed);
    } else {
      try {
        content = inflateRawSync(compressed, { maxOutputLength: remaining + 1 });
      } catch (err) {
        if (err && err.code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`ZIP 解包总大小超过上限 ${maxUnpackedBytes} 字节（疑似 Zip Bomb）。`);
        }
        throw new Error(`ZIP 条目解压失败（${normalized}）：${err.message}`);
      }
    }

    if (content.length !== uncompSize) {
      throw new Error(
        `ZIP 条目解压后长度与声明不符（${normalized}：声明 ${uncompSize}，实测 ${content.length}）。`,
      );
    }
    if (unpackedBytes + content.length > maxUnpackedBytes) {
      throw new Error(`ZIP 解包总大小超过上限 ${maxUnpackedBytes} 字节。`);
    }
    const actualCrc = computeCrc32(content);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP 条目 CRC-32 校验失败（${normalized}：声明 ${expectedCrc.toString(16)}，实测 ${actualCrc.toString(16)}）。`,
      );
    }

    unpackedBytes += content.length;
    files.set(normalized, content);
    order.push(normalized);
  }

  if (cursor !== cdEnd) {
    throw new Error("ZIP 中央目录末尾存在未消费的多余字节。");
  }

  for (const path of order) {
    if (dirPrefixes.has(path.toLowerCase())) {
      throw new Error(`ZIP 包内存在文件与目录同名冲突：${path}`);
    }
  }

  return {
    files,
    order,
    unpackedBytes,
    fileCount: order.length,
  };
}
