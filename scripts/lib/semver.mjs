// 严格语义化版本 2.0.0（SemVer 2.0.0）解析与比较，零第三方依赖。
// 正则与 schemas/unum-manifest-1.schema.json 中的 version 保持一致。

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

const NUMERIC_RE = /^(?:0|[1-9]\d*)$/;

/** 判断字符串是否为合法 SemVer 2.0.0 版本号。 */
export function isValidSemver(value) {
  return typeof value === "string" && SEMVER_RE.test(value);
}

/** 解析合法 SemVer 2.0.0；非法时返回 null。 */
export function parseSemver(value) {
  if (typeof value !== "string") return null;
  const m = SEMVER_RE.exec(value);
  if (!m) return null;
  return {
    major: BigInt(m[1]),
    minor: BigInt(m[2]),
    patch: BigInt(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
    build: m[5] ? m[5].split(".") : [],
  };
}

/**
 * 按 SemVer 2.0.0 第 11 节严格比较两个版本号。
 * 返回 -1（a < b）、0（a == b，忽略 build metadata）或 1（a > b）。
 * 任一参数非法时抛出 Error。
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa) throw new Error(`无效版本号：${String(a)}`);
  if (!pb) throw new Error(`无效版本号：${String(b)}`);

  for (const field of ["major", "minor", "patch"]) {
    if (pa[field] < pb[field]) return -1;
    if (pa[field] > pb[field]) return 1;
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = NUMERIC_RE.test(ai);
    const bNum = NUMERIC_RE.test(bi);
    if (aNum && bNum) {
      const na = BigInt(ai);
      const nb = BigInt(bi);
      return na < nb ? -1 : 1;
    }
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  if (aPre.length < bPre.length) return -1;
  if (aPre.length > bPre.length) return 1;
  return 0;
}
