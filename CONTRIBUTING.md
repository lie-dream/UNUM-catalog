# 向 UNUM 目录投稿指南

欢迎向 UNUM 公开附加内容目录提交你的扩展、主题或内容包。投稿与更新均通过 Pull Request 完成，经 CI 自动校验通过并由维护者人工审核合并后，CI 会自动重建 `catalog.json` 生效。

---

## 1. 账号与名字空间规则

- **仅支持个人 GitHub 账号**：不支持 GitHub 组织账号作为名字空间。
- **名字空间与用户名一致**：附加内容 ID 写法为「名字空间.名字」（例如 `alice.my-theme`），仅允许小写字母、数字和连字符，名字空间不超过 39 字符，名字不超过 24 字符，总长不超过 64 字符，不能使用 Windows 保留设备名（`con`、`prn`、`aux`、`nul`、`com1`–`com9`、`lpt1`–`lpt9`）。
- **永久保留 `unum.`**：名字空间 `unum` 保留给随 UNUM 发布的自带附加内容，CI 永久拒绝 `unum.` 名字空间。
- **不可变 `githubUserId` 绑定**：首次投稿必须在 `entries/<id>.json` 中填写你本人的 GitHub 数字用户 ID（`githubUserId`）。后续该条目的任何版本更新 PR，均要求提交者数字 ID 与原记录一致，防止账号改名后被抢注；`githubUserId` 仅留存在 `entries/<id>.json` 供 CI 校验，不会下发到 `catalog.json`。

### 如何查询自己的 `githubUserId`

在浏览器打开 `https://api.github.com/users/<你的GitHub用户名>`，或在终端运行：

```powershell
(Invoke-RestMethod "https://api.github.com/users/<你的GitHub用户名>").id
```

---

## 2. 打包 `.unum` 包文件

`.unum` 包文件是一个普通 ZIP 压缩包，最外层直接包含清单 `unum.json`（不得多套一层根目录文件夹），且不能加密、不能包含符号链接、不能包含路径穿越或重复路径。

建议使用 UNUM 主仓库自带的零依赖打包脚本生成可复现包文件：

```powershell
node tools/pack/pack.mjs <你的附加内容目录>
```

---

## 3. 选择包文件托管方式

| 托管方式（`download.kind`） | 适用范围 | 要求 |
|---|---|---|
| `"release"`（GitHub Release） | **所有扩展**，以及体积 > 256 KiB 的主题与内容包 | 上传至你本人账号下的公开仓库固定 tag Release，地址严格为 `https://github.com/<你的用户名>/<仓库名>/releases/download/<固定tag>/<文件名>.unum`。严禁使用 `latest` tag，严禁附带 `?` 查询参数、`#` 片段或 `..` 路径穿越。单包与解包总大小上限均为 200 MiB。 |
| `"repo"`（目录仓库直托） | 仅限**主题**与**内容包**，且包文件 ≤ 256 KiB（`262144` 字节） | 直接放在本仓库 `packages/<id>/<id>-<version>.unum`，`download.url` 严格填该相对路径。已发布的旧版本直托包不可修改或删除。 |

---

## 4. 计算 SHA-256、包体积与解包体积

在 Windows PowerShell 中计算 `sha256` 与 `packageBytes`：

```powershell
$pkg = ".\path\to\alice.sample-1.0.0.unum"
(Get-FileHash -Algorithm SHA256 $pkg).Hash.ToLower()
(Get-Item $pkg).Length
```

解包体积 `unpackedBytes` 为 `.unum` 包内全部普通文件解包后的精确字节数之和（不含目录项），可用 Node 核对：

```powershell
node -e "import { readFileSync } from 'node:fs'; import { parseZip } from './scripts/lib/zip.mjs'; console.log(parseZip(readFileSync(process.argv[1])).unpackedBytes);" ".\path\to\alice.sample-1.0.0.unum"
```

---

## 5. 填写 `entries/<id>.json`

每个附加内容独占一份 UTF-8（无 BOM）JSON 文件，文件名必须严格等于 `<id>.json`：

```json
{
  "formatVersion": 1,
  "id": "alice.sample-pack",
  "githubUserId": 12345678,
  "name": "示例内容包",
  "type": "pack",
  "author": "alice",
  "description": "供示例扩展使用的一份离线数据内容包。",
  "platforms": ["windows", "android"],
  "minHost": "0.1.0",
  "permissions": [],
  "extension": "unum.dictionary",
  "version": "1.0.0",
  "releaseNotes": "首次发布。",
  "download": {
    "kind": "repo",
    "url": "packages/alice.sample-pack/alice.sample-pack-1.0.0.unum"
  },
  "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "packageBytes": 1234,
  "unpackedBytes": 4567,
  "updatedAt": "2026-12-20T00:00:00Z",
  "withdrawn": null
}
```

字段要求：
- `name`、`type`、`author`、`description`、`platforms`、`minHost`、`permissions`、`extension`（仅 `pack` 必填，其他两类不得出现）、`version` 必须与 `.unum` 包内根目录 `unum.json` 逐项一致（主题或内容包在 `unum.json` 中省略 `platforms` 时视为全平台 `["windows", "android"]`）。
- 主题与内容包的 `permissions` 必须为空数组 `[]`，且包内文件必须通过 `schemas/file-lists.json` 的白名单/黑名单及程序魔数检查（**主题和内容包不会被当作代码运行**）。
- `releaseNotes` 为可选单段纯文本，不超过 500 字符，不允许包含 HTML 标签。
- `updatedAt` 必须是 ISO-8601 UTC 时间戳（`YYYY-MM-DDTHH:MM:SSZ`）。
- `withdrawn` 投稿时必须为 `null`，且后续更新 PR 严禁自行增、删或修改 `withdrawn`。

---

## 6. 提交 PR 与版本更新

1. Fork 本仓库，仅新增或修改你自己的 `entries/<id>.json`（以及符合直托条件的新版本 `packages/<id>/<id>-<version>.unum`）。
2. **严禁修改** `catalog.json`、`host.json`、`.github/`、`scripts/`、`schemas/`、`README.md`、`CONTRIBUTING.md`、`REVIEW_CHECKLIST.md`，也**严禁删除**任何既有 `entries/<id>.json`。
3. 提交指向 `main` 的 Pull Request，等待 `validate-pr` 自动校验全部通过，再由维护者依据 `REVIEW_CHECKLIST.md` 人工审核并合并。
4. **发布新版本**：每次发新版本都需重新提交 PR；`version` 必须按 SemVer 2.0.0 严格大于原版本，且不得更改 `id`、`type` 与 `githubUserId`。若扩展的 `permissions` 有增减，CI 会在检查摘要中醒目标出 `[ADDED]` / `[REMOVED]` 供维护者重点审阅。
5. **关于撤下与安全边界**：若发现安全隐患、版权问题或严重缺陷，维护者可以对某个版本或整项条目添加 `withdrawn` 撤下标记并写明原因；撤下仅向用户提示警告并停止新装，不会远程删除或禁用用户设备上的附加内容。同时请理解：**人工审核无法保证零缺陷或零风险**，作者应对自己发布的内容承担责任。
