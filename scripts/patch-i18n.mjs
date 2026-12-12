#!/usr/bin/env node
/**
 * 把 i18n/<locale>/*.json 里的中文文案补进前端构建产物（dist/assets 的语言词典 chunk）。
 *
 * 为什么需要：Worker 版后端（src/backend/server/admin.ts 的 driverConfigs）暴露的字段比
 * 官方前端词典多（seed_policy、各驱动的 order_by / order_direction / *-tips 等）。词典缺 key 时
 * 前端 useT() 会退化成「key 末段首字母大写」的英文（Seed policy / Order by / Password-tips）。
 *
 * 做法：语言 chunk 导出的 dict 是普通对象，模块加载时对它做一次深合并即可，
 * 不需要改动压缩后的对象字面量本身。补丁块用注释标记包裹，重复执行会先摘掉旧块，幂等。
 *
 * 用法：node scripts/patch-i18n.mjs [--locale zh-CN] [--dry-run]
 * 环境变量：I18N_LOCALES（逗号分隔，默认 zh-CN）
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const ASSETS = path.join(ROOT, "dist", "assets")
const MARK_START = "/*olw-i18n-patch:start*/"
const MARK_END = "/*olw-i18n-patch:end*/"

/** 语言 → 该语言词典里必然出现的一句独有文案，用来在 assets 里认出对应 chunk */
const LOCALE_SIGNATURE = {
  "zh-CN": "挂载路径",
  "zh-TW": "掛載路徑",
}

const args = process.argv.slice(2)
const dryRun = args.includes("--dry-run")
const localeArg = (() => {
  const i = args.indexOf("--locale")
  if (i > -1 && args[i + 1]) return args[i + 1]
  return process.env.I18N_LOCALES || "zh-CN"
})()
const locales = localeArg.split(",").map((s) => s.trim()).filter(Boolean)

function loadOverrides(locale) {
  const dir = path.join(ROOT, "i18n", locale)
  if (!fs.existsSync(dir)) return null
  const flat = {}
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8").replace(/^\uFEFF/, "")
    let obj
    try { obj = JSON.parse(raw) } catch (e) {
      throw new Error(`[i18n] ${locale}/${f} 不是合法 JSON: ${e.message}`)
    }
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v !== "string" || !v.trim()) throw new Error(`[i18n] ${locale}/${f}: key ${k} 的值必须是非空字符串`)
      if (k in flat && flat[k] !== v) console.warn(`[i18n] ${locale}: key ${k} 在多个文件里出现且值不同，以 ${f} 为准`)
      flat[k] = v
    }
  }
  return flat
}

/** 扁平 key（a.b.c）→ 嵌套对象 */
function nest(flat) {
  const out = {}
  for (const [k, v] of Object.entries(flat)) {
    const parts = k.split(".")
    let cur = out
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i]
      if (typeof cur[p] !== "object" || cur[p] === null) cur[p] = {}
      cur = cur[p]
    }
    cur[parts[parts.length - 1]] = v
  }
  return out
}

const MERGE_FN = "var m=function(a,b){for(var k in b){var v=b[k];" +
  "if(v&&typeof v===\"object\"){if(!a[k]||typeof a[k]!==\"object\")a[k]={};m(a[k],v)}else{a[k]=v}}return a;}"

function stripPatched(src) {
  let out = src
  for (;;) {
    const s = out.indexOf(MARK_START)
    if (s < 0) break
    const e = out.indexOf(MARK_END, s)
    if (e < 0) break
    out = out.slice(0, s) + out.slice(e + MARK_END.length)
  }
  return out
}

/** 现代 ESM chunk：var t={...};export{t as dict} */
function patchModern(file, overlay, src) {
  const base = stripPatched(src)
  const m = /export\{([^}]*)\}/g
  let local = null
  let hit
  while ((hit = m.exec(base))) {
    for (const part of hit[1].split(",")) {
      const t = part.trim().split(/\s+as\s+/)
      if (t.length === 2 && t[1].trim() === "dict") local = t[0].trim()
      else if (t.length === 1 && t[0].trim() === "dict") local = "dict"
    }
  }
  if (!local) throw new Error(`${path.basename(file)}: 找不到 dict 导出绑定`)
  const block = `${MARK_START};(function(){${MERGE_FN};m(${local},${JSON.stringify(overlay)});})();${MARK_END}`
  return base + block
}

/** legacy SystemJS chunk：在 execute() 里 ee(`dict`,{...}) 之前插入合并语句 */
function patchLegacy(file, overlay, src) {
  const base = stripPatched(src)
  // SystemJS 的 exports 函数名是压缩后的短名，这里按 "<fn>(`dict`,{" 反查
  const re = /([A-Za-z_$][A-Za-z0-9_$]*)\(`dict`,\{/g
  let hit = null
  let m
  while ((m = re.exec(base))) hit = { fn: m[1], at: m.index, brace: m.index + m[0].length - 1 }
  if (!hit) return null
  let depth = 0, end = hit.brace, inStr = null
  for (; end < base.length; end++) {
    const ch = base[end]
    if (inStr) {
      if (ch === "\\") { end++; continue }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === "`" || ch === '"' || ch === "'") { inStr = ch; continue }
    if (ch === "{") depth++
    else if (ch === "}") { depth--; if (depth === 0) break }
  }
  const literal = base.slice(hit.brace, end + 1)
  const varOf = (name) => {
    const mm = new RegExp("(?:^|[{,])" + name + ":([A-Za-z_$][A-Za-z0-9_$]*)").exec(literal)
    return mm ? mm[1] : null
  }
  const storagesVar = varOf("storages")
  const driversVar = varOf("drivers")
  if (!storagesVar && !driversVar) return null
  const parts = []
  if (storagesVar && overlay.storages) parts.push("m(" + storagesVar + "," + JSON.stringify(overlay.storages) + ");")
  if (driversVar && overlay.drivers) parts.push("m(" + driversVar + "," + JSON.stringify(overlay.drivers) + ");")
  if (!parts.length) return null
  // 注入点位于逗号表达式链（...ee(`users`,{...}),ee(`dict`,{...})）中间，
  // 直接插语句会留下悬空逗号；这里插入「逗号表达式」，保持语法合法。
  const block = MARK_START + "(function(){" + MERGE_FN + ";" + parts.join("") + "})()," + MARK_END
  return base.slice(0, hit.at) + block + base.slice(hit.at)
}
function patchLocale(locale) {
  const flat = loadOverrides(locale)
  if (!flat) {
    console.log(`[i18n] ${locale}: 没有 i18n/${locale}/ 覆盖文件，跳过`)
    return { skipped: true }
  }
  if (!fs.existsSync(ASSETS)) {
    console.warn(`[i18n] ${locale}: dist/assets 不存在（先跑 node scripts/fetch-frontend.mjs），跳过`)
    return { skipped: true }
  }
  const sig = LOCALE_SIGNATURE[locale]
  if (!sig) throw new Error(`[i18n] 未配置 ${locale} 的语言特征串（见 LOCALE_SIGNATURE）`)
  const overlay = nest(flat)
  const candidates = fs.readdirSync(ASSETS).filter((f) => f.endsWith(".js") && f.startsWith("entry-"))
  const targets = []
  for (const f of candidates) {
    const p = path.join(ASSETS, f)
    const src = fs.readFileSync(p, "utf8")
    if (!src.includes(sig)) continue
    const isLegacy = src.includes("System.register")
    const patched = isLegacy ? patchLegacy(p, overlay, src) : patchModern(p, overlay, src)
    if (patched === null) {
      console.warn(`[i18n] ${locale}: ${f} 无法定位注入点，跳过`)
      continue
    }
    targets.push({ file: f, isLegacy, patched })
  }
  if (!targets.length) throw new Error(`[i18n] ${locale}: dist/assets 里找不到该语言词典 chunk`)
  let keys = 0
  for (const t of targets) {
    if (dryRun) { console.log(`[i18n] ${locale}: (dry-run) 将补丁 ${t.file}${t.isLegacy ? " [legacy]" : ""}`); continue }
    fs.writeFileSync(path.join(ASSETS, t.file), t.patched)
    const back = fs.readFileSync(path.join(ASSETS, t.file), "utf8")
    if (back.indexOf(MARK_START) !== back.lastIndexOf(MARK_START)) throw new Error(`${t.file}: 补丁块重复（幂等性被破坏）`)
    keys++
    console.log(`[i18n] ${locale}: 已补丁 ${t.file}${t.isLegacy ? " [legacy]" : ""}`)
  }
  console.log(`[i18n] ${locale}: ${Object.keys(flat).length} 条文案，写入 ${keys} 个 chunk（dry-run=${dryRun}）`)
  return { count: Object.keys(flat).length, chunks: targets.length }
}

let total = 0
for (const locale of locales) total += patchLocale(locale).count || 0
console.log(`[i18n] 完成，共 ${total} 条`)