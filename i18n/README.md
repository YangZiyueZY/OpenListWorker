# zh-CN 翻译覆盖层（i18n overrides）

## 背景：为什么会出现英文/怪异标签

前端（`dist/`，官方 OpenList-Frontend 发布产物）渲染存储表单时按下面的路径取文案：

- 公共字段：`storages.common.<field>`，说明文字 `storages.common.<field>-tips`，下拉选项 `storages.common.<field>s.<option>`
- 驱动字段：`drivers.<Driver>.<field>`，说明文字 `drivers.<Driver>.<field>-tips`，下拉选项 `drivers.<Driver>.<field>s.<option>`

而 Worker 版后端（`src/backend/server/admin.ts` 里的 `driverConfigs`）暴露的字段比 Go 版前端词典多（例如 `seed_policy`，
以及各驱动的 `order_by` / `order_direction` / `*-tips`）。词典里没有这些 key 时，前端 `useT`
（`src/hooks/useT.ts` → `formatKeyAsDisplay`）会退化成「key 最后一段，首字母大写、下划线换空格、连字符保留」，
于是界面上就出现 `Seed policy`、`Order by`、`Order direction`、`Password-tips`、`Share password-tips` 这类文案。

## 修复机制

1. 本目录下的 `*.json`（扁平 key → 中文文案）是唯一事实来源。
2. `scripts/patch-i18n.mjs` 把它们深合并进 `dist/assets/` 里对应语言词典导出的 `dict` 对象
   （现代 + legacy 两套 chunk），并带幂等标记，可重复执行。
3. `package.json` 的 `fetch:frontend` 会串联该脚本，所以重新拉取前端产物后自动重新打补丁。

## 文件约定

- 每个 json 都是**扁平**的：`{ "drivers.Lanzou.order_by": "排序依据", ... }`
- 只用双引号、UTF-8、无 BOM、结尾换行。

## 术语表（用于保持全站一致）

| 英文 key/值 | 中文 |
| --- | --- |
| order_by | 排序依据 |
| order_direction | 排序方式 |
| order_bys.name / filename / file_name | 文件名称（与同驱动既有写法保持一致，取「名称」亦可） |
| order_bys.size / filesize / file_size | 文件大小 |
| order_bys.modified / modified_time / lastOpTime / updated_at / user_utime | 修改时间 |
| order_bys.created_at | 创建时间 |
| order_directions.asc / ASC | 升序 |
| order_directions.desc / DESC | 降序 |
| seed_policy | 种子策略 |
| seed_policys.inherit / on / off | 继承全局 / 开启 / 关闭 |
| web_proxy | 网页代理 |
| web_proxys.302_redirect / use_proxy_url / native_proxy | 302 重定向 / 使用代理地址 / 本机代理 |
| webdav_policy | WebDAV 策略 |
| down_proxy_url | 下载代理地址 |
| remark-tips | 给这个存储写一句备注，仅自己可见 |

### 不翻译的部分

专有名词与技术名词保持原样：`WebDAV` `S3` `OSS` `Azure Blob` `SMB` `SFTP` `FTP` `URL` `API` `Cookie` `Token`
`Access Key` `Secret Key` `UA` `User-Agent` `SHA-1` `MD5` `R2` `CDN`，以及品牌名（阿里云盘、百度网盘、OneDrive…按现有中文写法）。

### 文案风格

- 字段名：短名词（2–6 字），不带句号。
- `-tips`：一句说明，讲清「什么时候需要填 / 填什么 / 默认值含义」，一般 8–40 字；
  与同驱动已有 tips 保持一致（有的带句号有的不带，跟随该驱动既有风格）。
- 不要出现「请」「您」等多余敬语堆叠，直接说明即可。
## 工具

| 命令 | 作用 |
| --- | --- |
| `node scripts/patch-i18n.mjs` | 把 `i18n/<locale>/*.json` 合并进 `dist/assets` 的语言词典（幂等，可反复执行） |
| `node scripts/patch-i18n.mjs --dry-run` | 只报告会改哪些 chunk，不落盘 |
| `node scripts/check-i18n.mjs` | 扫 `src/backend/server/admin.ts` 的字段，检查每个 `storages.common.*` / `drivers.*` key 是否都有译文 |
| `node scripts/check-i18n.mjs --strict` | 同上，缺失时以退出码 1 结束（适合接 CI） |

`pnpm fetch:frontend` / `pnpm build` 已经串联了 `patch-i18n.mjs`，重新拉取官方前端产物后补丁会自动重打。

## 新增驱动的流程

1. 在 `src/backend/server/admin.ts` 的 `driverConfigs` 里加字段后，跑 `node scripts/check-i18n.mjs`，它会列出缺哪些 key。
2. 把对应的 `drivers.<Driver>.<field>` / `-tips` / `<field>s.<option>` 写进 `i18n/zh-CN/` 下的任一 json。
3. `node scripts/patch-i18n.mjs` 重新打补丁即可。
