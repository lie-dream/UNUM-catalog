// 条目（entries/<id>.json）与包内清单（unum.json）校验库（零第三方依赖）。
// 规则严格对齐 schemas/unum-manifest-1.schema.json 与 Task 10 spec §3.2。
import { isValidSemver } from "./semver.mjs";
import { MAX_PACKAGE_BYTES } from "./url.mjs";

const ADDON_ID_RE =
  /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.)[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}]/u;
const PERMISSION_RE = /^[^:\s\u0000-\u001f\u007f-\u009f]+(?::[^\s\u0000-\u001f\u007f-\u009f]+)?$/;
const REL_PATH_RE = /^(?![A-Za-z]:)(?!\.\.(?:\/|$))[^/\\]+(?:\/(?!\.\.(?:\/|$))[^/\\]+)*$/;
const ACTION_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const FILE_TYPE_RE = /^[a-z0-9]{1,16}$/;
const SETTING_KEY_RE = /^[a-z][A-Za-z0-9]{0,31}$/;
const HTML_TAG_RE = /<\/?[a-zA-Z][^>]*>/;

export const VALID_TYPES = new Set(["extension", "theme", "pack"]);
export const VALID_PLATFORMS = new Set(["windows", "android"]);
const ALL_PLATFORMS = ["windows", "android"];

/** 校验附加内容 ID（默认禁止 unum. 保留名字空间）。 */
export function validateAddonId(id, options = {}) {
  const allowUnum = Boolean(options.allowUnum);
  if (typeof id !== "string" || id.length === 0 || id.length > 64) {
    return { ok: false, error: `ID 必须为 1..64 字符字符串：${String(id)}` };
  }
  const dot = id.indexOf(".");
  if (dot <= 0) {
    return { ok: false, error: `ID 必须为「名字空间.名字」格式：${id}` };
  }
  const namespace = id.slice(0, dot);
  if (!allowUnum && namespace === "unum") {
    return { ok: false, error: `名字空间 unum 保留给自带附加内容，目录永久拒绝：${id}` };
  }
  if (!ADDON_ID_RE.test(id)) {
    return {
      ok: false,
      error: `ID 不符合规则（仅小写字母/数字/连字符，名字空间 1..39、名字 1..24，禁止 Windows 保留设备名）：${id}`,
    };
  }
  return { ok: true, namespace, name: id.slice(dot + 1) };
}

function isNonEmptySingleLine(val, maxLen) {
  if (typeof val !== "string") return false;
  if (CONTROL_CHAR_RE.test(val)) return false;
  const trimmed = val.trim();
  return trimmed.length >= 1 && trimmed.length <= maxLen;
}

function isOptionalSingleLine(val, maxLen) {
  return typeof val === "string" && val.length <= maxLen && !CONTROL_CHAR_RE.test(val);
}

function isValidIsoUtc(str) {
  if (typeof str !== "string" || !ISO_UTC_RE.test(str)) return false;
  const t = Date.parse(str);
  if (!Number.isFinite(t)) return false;
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z") === str;
}

function validateWithdrawn(withdrawn, errors) {
  if (withdrawn === undefined || withdrawn === null) return;
  if (typeof withdrawn !== "object" || Array.isArray(withdrawn)) {
    errors.push("withdrawn 必须为 null 或对象 { all, versions }。");
    return;
  }
  for (const key of Object.keys(withdrawn)) {
    if (key !== "all" && key !== "versions") {
      errors.push(`withdrawn 包含未知字段：${key}`);
    }
  }
  if (withdrawn.all !== undefined && withdrawn.all !== null) {
    if (typeof withdrawn.all !== "string" || withdrawn.all.trim().length === 0 || CONTROL_CHAR_RE.test(withdrawn.all)) {
      errors.push("withdrawn.all 必须为 null 或非空单行原因字符串。");
    }
  }
  if (withdrawn.versions !== undefined && withdrawn.versions !== null) {
    if (typeof withdrawn.versions !== "object" || Array.isArray(withdrawn.versions)) {
      errors.push("withdrawn.versions 必须为版本号到原因字符串的映射对象。");
    } else {
      for (const [ver, reason] of Object.entries(withdrawn.versions)) {
        if (!isValidSemver(ver)) {
          errors.push(`withdrawn.versions 键不是合法 SemVer：${ver}`);
        }
        if (typeof reason !== "string" || reason.trim().length === 0 || CONTROL_CHAR_RE.test(reason)) {
          errors.push(`withdrawn.versions[${ver}] 原因必须为非空单行字符串。`);
        }
      }
    }
  }
}

/** 校验源条目 entries/<id>.json 的全部字段约束（spec §3.2）。 */
export function validateEntrySchema(entry, expectedIdFromFilename) {
  const errors = [];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return ["条目文件顶层必须是 JSON 对象。"];
  }

  if (entry.formatVersion !== 1) {
    errors.push(`formatVersion 必须为整数 1，当前为：${String(entry.formatVersion)}`);
  }

  const idCheck = validateAddonId(entry.id, { allowUnum: false });
  if (!idCheck.ok) {
    errors.push(idCheck.error);
  }
  if (expectedIdFromFilename && entry.id !== expectedIdFromFilename) {
    errors.push(`entry.id（${String(entry.id)}）必须与文件名（${expectedIdFromFilename}.json）严格一致。`);
  }

  if (!Number.isSafeInteger(entry.githubUserId) || entry.githubUserId <= 0) {
    errors.push(`githubUserId 必须为正整数，当前为：${String(entry.githubUserId)}`);
  }

  if (!isNonEmptySingleLine(entry.name, 40)) {
    errors.push("name 必须为 1..40 字符的非空单行文字。");
  }

  if (!VALID_TYPES.has(entry.type)) {
    errors.push(`type 必须是 extension、theme 或 pack，当前为：${String(entry.type)}`);
  }

  if (!isOptionalSingleLine(entry.author, 40) || entry.author.trim().length === 0) {
    errors.push("author 必须为 1..40 字符的非空单行文字。");
  }

  if (!isOptionalSingleLine(entry.description, 120)) {
    errors.push("description 必须为不超过 120 字符的单行文字。");
  }

  if (!Array.isArray(entry.platforms) || entry.platforms.length === 0) {
    errors.push("platforms 必须为非空数组（仅含 windows / android）。");
  } else {
    const seen = new Set();
    for (const p of entry.platforms) {
      if (!VALID_PLATFORMS.has(p)) {
        errors.push(`platforms 包含不支持的值：${String(p)}（仅允许 windows / android）。`);
      } else if (seen.has(p)) {
        errors.push(`platforms 包含重复项：${p}`);
      } else {
        seen.add(p);
      }
    }
  }

  if (entry.minHost !== undefined && entry.minHost !== null) {
    if (!isValidSemver(entry.minHost)) {
      errors.push(`minHost 必须是合法 SemVer：${String(entry.minHost)}`);
    }
  }

  if (!Array.isArray(entry.permissions)) {
    errors.push("permissions 必须是字符串数组（theme/pack 必须为 []）。");
  } else if (entry.type === "theme" || entry.type === "pack") {
    if (entry.permissions.length > 0) {
      errors.push(`${entry.type} 的 permissions 必须为空数组 []。`);
    }
  } else {
    const seen = new Set();
    for (const perm of entry.permissions) {
      if (typeof perm !== "string" || perm.length > 100 || !PERMISSION_RE.test(perm)) {
        errors.push(`permissions 包含格式非法的权限：${String(perm)}`);
      } else if (seen.has(perm)) {
        errors.push(`permissions 包含重复权限：${perm}`);
      } else {
        seen.add(perm);
      }
    }
  }

  if (entry.type === "pack") {
    const extCheck = validateAddonId(entry.extension, { allowUnum: true });
    if (!extCheck.ok) {
      errors.push(`pack 条目必须提供合法的 extension 所属扩展 ID：${extCheck.error}`);
    } else if (entry.extension === entry.id) {
      errors.push("pack 条目的 extension 不能等于自身 id。");
    }
  } else if (entry.extension !== undefined) {
    errors.push(`${String(entry.type)} 类型条目不得包含 extension 字段。`);
  }

  if (!isValidSemver(entry.version)) {
    errors.push(`version 必须是合法 SemVer 2.0.0：${String(entry.version)}`);
  }

  if (entry.releaseNotes !== undefined && entry.releaseNotes !== null) {
    if (typeof entry.releaseNotes !== "string") {
      errors.push("releaseNotes 必须为字符串或省略。");
    } else if (entry.releaseNotes.length > 500) {
      errors.push(`releaseNotes 超过 500 字符上限（当前 ${entry.releaseNotes.length}）。`);
    } else if (CONTROL_CHAR_RE.test(entry.releaseNotes)) {
      errors.push("releaseNotes 必须为单段纯文本，不得包含换行或控制字符。");
    } else if (HTML_TAG_RE.test(entry.releaseNotes)) {
      errors.push("releaseNotes 不允许包含 HTML 标签。");
    }
  }

  if (!entry.download || typeof entry.download !== "object" || Array.isArray(entry.download)) {
    errors.push("download 必须为对象 { kind, url }。");
  } else {
    if (entry.download.kind !== "release" && entry.download.kind !== "repo") {
      errors.push(`download.kind 必须是 release 或 repo，当前为：${String(entry.download.kind)}`);
    }
    if (typeof entry.download.url !== "string" || entry.download.url.length === 0) {
      errors.push("download.url 必须为非空字符串。");
    }
  }

  if (typeof entry.sha256 !== "string" || !SHA256_RE.test(entry.sha256)) {
    errors.push("sha256 必须为 64 位小写十六进制字符串。");
  }

  if (!Number.isSafeInteger(entry.packageBytes) || entry.packageBytes <= 0 || entry.packageBytes > MAX_PACKAGE_BYTES) {
    errors.push(`packageBytes 必须为 1..${MAX_PACKAGE_BYTES} 之间的正整数。`);
  }

  if (
    !Number.isSafeInteger(entry.unpackedBytes) ||
    entry.unpackedBytes <= 0 ||
    entry.unpackedBytes > MAX_PACKAGE_BYTES
  ) {
    errors.push(`unpackedBytes 必须为 1..${MAX_PACKAGE_BYTES} 之间的正整数。`);
  }

  if (!isValidIsoUtc(entry.updatedAt)) {
    errors.push(`updatedAt 必须为 ISO-8601 UTC 时间戳（YYYY-MM-DDTHH:MM:SSZ），当前为：${String(entry.updatedAt)}`);
  }

  validateWithdrawn(entry.withdrawn, errors);

  return errors;
}

/** 校验包内 unum.json（对齐 schemas/unum-manifest-1.schema.json 与宿主要求）。 */
export function validateManifestObject(manifest, filesMap) {
  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["包内 unum.json 顶层必须是 JSON 对象。"];
  }
  if (manifest.manifest !== 1) {
    errors.push(`包内 unum.json 的 manifest 必须为 1，当前为：${String(manifest.manifest)}`);
  }

  const idCheck = validateAddonId(manifest.id, { allowUnum: false });
  if (!idCheck.ok) {
    errors.push(`包内 unum.json 的 id 非法：${idCheck.error}`);
  }
  if (!isNonEmptySingleLine(manifest.name, 40)) {
    errors.push("包内 unum.json 的 name 必须为 1..40 字符单行文字。");
  }
  if (!isValidSemver(manifest.version)) {
    errors.push(`包内 unum.json 的 version 不是合法 SemVer：${String(manifest.version)}`);
  }
  if (!VALID_TYPES.has(manifest.type)) {
    errors.push(`包内 unum.json 的 type 必须是 extension、theme 或 pack，当前为：${String(manifest.type)}`);
  }
  if (manifest.minHost !== undefined && !isValidSemver(manifest.minHost)) {
    errors.push(`包内 unum.json 的 minHost 不是合法 SemVer：${String(manifest.minHost)}`);
  }
  if (manifest.author !== undefined && !isOptionalSingleLine(manifest.author, 40)) {
    errors.push("包内 unum.json 的 author 必须是不超过 40 字符的单行文字。");
  }
  if (manifest.description !== undefined && !isOptionalSingleLine(manifest.description, 120)) {
    errors.push("包内 unum.json 的 description 必须是不超过 120 字符的单行文字。");
  }
  if (manifest.icon !== undefined) {
    if (typeof manifest.icon !== "string" || !REL_PATH_RE.test(manifest.icon)) {
      errors.push(`包内 unum.json 的 icon 路径非法：${String(manifest.icon)}`);
    } else if (filesMap && !filesMap.has(manifest.icon)) {
      errors.push(`包内 unum.json 声明的图标文件不存在于包内：${manifest.icon}`);
    }
  }

  if (manifest.platforms !== undefined) {
    if (!Array.isArray(manifest.platforms) || manifest.platforms.length === 0) {
      errors.push("包内 unum.json 的 platforms 必须是非空字符串数组。");
    } else if (manifest.platforms.some((p) => typeof p !== "string")) {
      errors.push("包内 unum.json 的 platforms 元素必须为字符串。");
    }
  }

  if (manifest.type === "extension") {
    if (!Array.isArray(manifest.platforms) || manifest.platforms.length === 0) {
      errors.push("扩展的 unum.json 必须声明非空 platforms。");
    }
    if (manifest.permissions !== undefined) {
      if (!Array.isArray(manifest.permissions)) {
        errors.push("扩展的 unum.json 的 permissions 必须是数组。");
      } else {
        const seen = new Set();
        for (const p of manifest.permissions) {
          if (typeof p !== "string" || p.length > 100 || !PERMISSION_RE.test(p)) {
            errors.push(`包内 unum.json 包含非法权限：${String(p)}`);
          } else if (seen.has(p)) {
            errors.push(`包内 unum.json 包含重复权限：${p}`);
          } else {
            seen.add(p);
          }
        }
      }
    }
    const entryFile = manifest.entry ?? "index.html";
    if (manifest.entry !== undefined && (typeof manifest.entry !== "string" || !REL_PATH_RE.test(manifest.entry))) {
      errors.push(`包内 unum.json 的 entry 路径非法：${String(manifest.entry)}`);
    } else if (filesMap && !filesMap.has(entryFile)) {
      errors.push(`扩展包内缺少入口页面文件：${entryFile}`);
    }
    if (manifest.packName !== undefined && !isNonEmptySingleLine(manifest.packName, 10)) {
      errors.push("包内 unum.json 的 packName 必须为 1..10 字符单行文字。");
    }
    if (manifest.actions !== undefined) {
      if (!Array.isArray(manifest.actions) || manifest.actions.length > 20) {
        errors.push("包内 unum.json 的 actions 必须是最多 20 项的数组。");
      } else {
        const actionIds = new Set();
        for (const act of manifest.actions) {
          if (!act || typeof act !== "object" || Array.isArray(act)) {
            errors.push("包内 unum.json 的 action 项必须是对象。");
            continue;
          }
          if (typeof act.id !== "string" || !ACTION_ID_RE.test(act.id)) {
            errors.push(`包内 unum.json 的 action.id 非法：${String(act.id)}`);
          } else if (actionIds.has(act.id)) {
            errors.push(`包内 unum.json 的 action.id 重复：${act.id}`);
          } else {
            actionIds.add(act.id);
          }
          if (!isNonEmptySingleLine(act.name, 24)) {
            errors.push(`包内 unum.json 的 action.name 非法：${String(act.name)}`);
          }
          if (typeof act.accepts !== "string" || act.accepts.length === 0 || act.accepts.length > 32) {
            errors.push(`包内 unum.json 的 action.accepts 非法：${String(act.accepts)}`);
          }
          if (act.accepts === "text") {
            if ("fileTypes" in act || "packFileTypes" in act || "multiple" in act) {
              errors.push(`包内 unum.json 的 text 动作不得声明 fileTypes/packFileTypes/multiple（${act.id}）。`);
            }
          }
        }
      }
    }
    if (manifest.settings !== undefined) {
      if (!Array.isArray(manifest.settings) || manifest.settings.length > 30) {
        errors.push("包内 unum.json 的 settings 必须是最多 30 项的数组。");
      } else {
        const keys = new Set();
        for (const s of manifest.settings) {
          if (!s || typeof s !== "object" || Array.isArray(s)) {
            errors.push("包内 unum.json 的 setting 项必须是对象。");
            continue;
          }
          if (typeof s.key !== "string" || !SETTING_KEY_RE.test(s.key)) {
            errors.push(`包内 unum.json 的 setting.key 非法：${String(s.key)}`);
          } else if (keys.has(s.key)) {
            errors.push(`包内 unum.json 的 setting.key 重复：${s.key}`);
          } else {
            keys.add(s.key);
          }
          if (!isNonEmptySingleLine(s.label, 40)) {
            errors.push(`包内 unum.json 的 setting.label 非法：${String(s.label)}`);
          }
        }
      }
    }
  } else if (manifest.type === "pack") {
    const extCheck = validateAddonId(manifest.extension, { allowUnum: true });
    if (!extCheck.ok) {
      errors.push(`内容包的 unum.json 必须声明合法的 extension：${extCheck.error}`);
    } else if (manifest.extension === manifest.id) {
      errors.push("内容包的 unum.json 中 extension 不能等于自身 id。");
    }
    if (manifest.fileTypes !== undefined) {
      if (!Array.isArray(manifest.fileTypes) || manifest.fileTypes.length < 1 || manifest.fileTypes.length > 100) {
        errors.push("内容包的 unum.json 中 fileTypes 必须为 1..100 项数组。");
      } else {
        const seen = new Set();
        for (const ft of manifest.fileTypes) {
          if (typeof ft !== "string" || !FILE_TYPE_RE.test(ft) || seen.has(ft)) {
            errors.push(`内容包的 unum.json 中 fileTypes 包含非法或重复扩展名：${String(ft)}`);
          }
          seen.add(ft);
        }
      }
    }
  } else if (manifest.type === "theme") {
    if (
      !Array.isArray(manifest.modes) ||
      manifest.modes.length < 1 ||
      manifest.modes.length > 2 ||
      new Set(manifest.modes).size !== manifest.modes.length ||
      manifest.modes.some((m) => m !== "light" && m !== "dark")
    ) {
      errors.push("主题的 unum.json 必须声明合法的 modes（light / dark，去重，1..2 项）。");
    }
    if (manifest.vars !== undefined && (typeof manifest.vars !== "object" || manifest.vars === null || Array.isArray(manifest.vars))) {
      errors.push("主题的 unum.json 中 vars 必须是对象。");
    }
  }

  return errors;
}

/** 强校 entries/<id>.json 与包内 unum.json 关键元数据逐项一致。 */
export function validateEntryAgainstManifest(entry, manifest) {
  const errors = [];

  for (const field of ["id", "name", "version", "type"]) {
    if (entry[field] !== manifest[field]) {
      errors.push(
        `条目与包内 unum.json 的 ${field} 不一致：条目为 ${JSON.stringify(entry[field])}，包内为 ${JSON.stringify(manifest[field])}。`,
      );
    }
  }

  const manifestAuthor = manifest.author ?? "";
  if (entry.author !== manifestAuthor) {
    errors.push(
      `条目与包内 unum.json 的 author 不一致：条目为 ${JSON.stringify(entry.author)}，包内为 ${JSON.stringify(manifestAuthor)}。`,
    );
  }

  const manifestDesc = manifest.description ?? "";
  if (entry.description !== manifestDesc) {
    errors.push(
      `条目与包内 unum.json 的 description 不一致：条目为 ${JSON.stringify(entry.description)}，包内为 ${JSON.stringify(manifestDesc)}。`,
    );
  }

  const entryMinHost = entry.minHost ?? null;
  const manifestMinHost = manifest.minHost ?? null;
  if (entryMinHost !== manifestMinHost) {
    errors.push(
      `条目与包内 unum.json 的 minHost 不一致：条目为 ${JSON.stringify(entryMinHost)}，包内为 ${JSON.stringify(manifestMinHost)}。`,
    );
  }

  // platforms：theme/pack 在 unum.json 中省略时等价于全部平台 ["windows", "android"]
  const effectiveManifestPlatforms =
    manifest.platforms === undefined && (manifest.type === "theme" || manifest.type === "pack")
      ? ALL_PLATFORMS
      : Array.isArray(manifest.platforms)
        ? manifest.platforms
        : [];
  const normEntryPlatforms = [...entry.platforms].sort();
  const normManifestPlatforms = [...new Set(effectiveManifestPlatforms)].sort();
  if (
    effectiveManifestPlatforms.length !== normManifestPlatforms.length ||
    normEntryPlatforms.length !== normManifestPlatforms.length ||
    normEntryPlatforms.some((p, i) => p !== normManifestPlatforms[i])
  ) {
    errors.push(
      `条目与包内 unum.json 的 platforms 不一致：条目为 ${JSON.stringify(entry.platforms)}，包内为 ${JSON.stringify(manifest.platforms ?? "(省略=全平台)")}。`,
    );
  }

  // permissions
  const manifestPerms = manifest.type === "extension" ? (manifest.permissions ?? []) : [];
  if (manifest.type !== "extension" && Array.isArray(manifest.permissions) && manifest.permissions.length > 0) {
    errors.push(`包内 unum.json 中 ${manifest.type} 不得声明 permissions。`);
  }
  const normEntryPerms = [...entry.permissions].sort();
  const normManifestPerms = [...manifestPerms].sort();
  if (
    normEntryPerms.length !== normManifestPerms.length ||
    normEntryPerms.some((p, i) => p !== normManifestPerms[i])
  ) {
    errors.push(
      `条目与包内 unum.json 的 permissions 不一致：条目为 ${JSON.stringify(entry.permissions)}，包内为 ${JSON.stringify(manifestPerms)}。`,
    );
  }

  // extension（仅 pack）
  if (entry.type === "pack") {
    if (entry.extension !== manifest.extension) {
      errors.push(
        `条目与包内 unum.json 的 extension 不一致：条目为 ${JSON.stringify(entry.extension)}，包内为 ${JSON.stringify(manifest.extension)}。`,
      );
    }
  } else if (manifest.extension !== undefined) {
    errors.push(`非 pack 类型的包内 unum.json 不得包含 extension 字段。`);
  }

  return errors;
}

/** 确定性 JSON 序列化（对象键递归按 ASCII 排序），用于深度等价比对。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalJson).join(",") + "]";
  }
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",") + "}";
}
