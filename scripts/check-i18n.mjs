#!/usr/bin/env node
/**
 * 校验：Worker 后端（src/backend/server/admin.ts 的 driverConfigs）下发给存储表单的每个字段，
 * 在 zh-CN 词典里都有对应文案 —— 前端按下面的路径取词：
 *   公共字段 storages.common.<field> / .<field>-tips / .<field>s.<option>
 *   驱动字段 drivers.<Driver>.<field> / .<field>-tips / .<field>s.<option>
 * 缺 key 时 useT() 会退化成「key 末段首字母大写」的英文（Seed policy / Order by / Password-tips…）。
 *
 * 用法：node scripts/check-i18n.mjs         # 检查 dist 里已打补丁的词典
 *      node scripts/check-i18n.mjs --strict # 发现缺失就以退出码 1 结束（适合 CI）
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const strict = process.argv.includes("--strict")

/** 从 admin.ts 里静态提取字段定义（不引入运行时依赖） */
function parseBackendFields() {
  const src = fs.readFileSync(path.join(ROOT, "src/backend/server/admin.ts"), "utf8")
  const sliceObject = (text, startIdx) => {
    let depth = 0
    let inStr = null
    for (let i = startIdx; i < text.length; i++) {
      const ch = text[i]
      if (inStr) {
        if (ch === "\\") { i++; continue }
        if (ch === inStr) inStr = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue }
      if (ch === "{") depth++
      else if (ch === "}") { depth--; if (depth === 0) return text.slice(startIdx, i + 1) }
    }
    return text.slice(startIdx)
  }
  const commonRegion = src.slice(src.indexOf("const BASE_FIELDS"), src.indexOf("const driverConfigs"))
  const common = []
  const commonOptions = {}
  for (const m of commonRegion.matchAll(/name:\s*"([^"]+)"/g)) if (!common.includes(m[1])) common.push(m[1])
  for (const m of commonRegion.matchAll(/name:\s*"([^"]+)"[\s\S]{0,200}?options:\s*"([^"]+)"/g)) commonOptions[m[1]] = m[2].split(",")

  const cfg = src.slice(src.indexOf("const driverConfigs"))
  const starts = []
  let offset = 0
  for (const line of cfg.split(String.fromCharCode(10))) {
    const m = /^ {2}([A-Za-z0-9_ ]+):\s*\{$/.exec(line)
    if (m) starts.push({ driver: m[1].trim(), at: offset })
    offset += line.length + 1
  }
  const drivers = []
  for (const s of starts) {
    const block = sliceObject(cfg, s.at + cfg.slice(s.at).indexOf("{"))
    const addIdx = block.indexOf("additional:")
    if (addIdx < 0) continue
    const arrStart = block.indexOf("[", addIdx)
    let depth = 0
    let end = arrStart
    for (; end < block.length; end++) {
      const ch = block[end]
      if (ch === "[") depth++
      else if (ch === "]") { depth--; if (depth === 0) break }
    }
    const arr = block.slice(arrStart, end + 1)
    const fields = []
    const positions = []
    const reN = /name:\s*"([^"]+)"/g
    let mf
    while ((mf = reN.exec(arr))) positions.push({ name: mf[1], at: mf.index })
    for (let i = 0; i < positions.length; i++) {
      const seg = arr.slice(positions[i].at, i + 1 < positions.length ? positions[i + 1].at : arr.length)
      const opt = /options:\s*"([^"]+)"/.exec(seg)
      fields.push({ name: positions[i].name, options: opt ? opt[1].split(",") : null })
    }
    drivers.push({ driver: s.driver, fields })
  }
  return { common, commonOptions, drivers }
}

/** 找到 zh-CN 词典 chunk 并导入，返回 flatten 后的 key 集合 */
async function loadZhDict() {
  const assets = path.join(ROOT, "dist", "assets")
  if (!fs.existsSync(assets)) throw new Error("dist/assets 不存在，先执行 node scripts/fetch-frontend.mjs")
  const sig = "挂载路径"
  const file = fs.readdirSync(assets).find((f) => f.startsWith("entry-") && !f.includes("legacy") && fs.readFileSync(path.join(assets, f), "utf8").includes(sig))
  if (!file) throw new Error("找不到 zh-CN 词典 chunk")
  const mod = await import(pathToFileURL(path.join(assets, file)).href)
  return { dict: mod.dict || mod.default, file }
}

function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? prefix + "." + k : k
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, key, out)
    else out[key] = v
  }
  return out
}

const be = parseBackendFields()
const { dict, file } = await loadZhDict()
const flat = flatten(dict)

const missing = []
const check = (key) => { if (!(key in flat)) missing.push(key) }
const plural = (n) => n + "s"
for (const f of be.common) {
  check("storages.common." + f)
  check("storages.common." + f + "-tips")
  const opts = be.commonOptions[f]
  if (opts) for (const o of opts) check("storages.common." + (f === "webdav_policy" ? "webdav_policys" : plural(f)) + "." + o)
}
for (const d of be.drivers) {
  for (const f of d.fields) {
    check("drivers." + d.driver + "." + f.name)
    check("drivers." + d.driver + "." + f.name + "-tips")
    if (f.options) for (const o of f.options) check("drivers." + d.driver + "." + plural(f.name) + "." + o)
  }
}

const total = be.common.length * 2 + Object.values(be.commonOptions).reduce((a, o) => a + o.length, 0) +
  be.drivers.reduce((a, d) => a + d.fields.length * 2 + d.fields.reduce((x, f) => x + (f.options ? f.options.length : 0), 0), 0)
console.log(`[i18n-check] 词典 chunk: ${file}`)
console.log(`[i18n-check] 后端字段 ${be.common.length} 公共 + ${be.drivers.length} 驱动字段 ${be.drivers.reduce((a, d) => a + d.fields.length, 0)}，应覆盖 ${total} 个文案 key`)
console.log(`[i18n-check] 缺失 ${missing.length} 个`)
if (missing.length) {
  console.log(missing.slice(0, 40).join("\n"))
  if (missing.length > 40) console.log(`... 还有 ${missing.length - 40} 个`)
  if (strict) process.exit(1)
}