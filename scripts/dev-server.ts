#!/usr/bin/env node
/**
 * 本地开发服务器（Node 运行时适配器，由 tsx 直接运行 TS 源码）
 *
 * 为什么需要它：本机 workerd 二进制无法启动（tcmalloc 申请 1 GiB 对齐 mmap 失败），
 * 因此 `wrangler dev` / miniflare 不可用。这里用 Node 直接跑同一份后端 Hono 应用：
 *   - /api/*  → src/backend/index.ts 导出的 app.fetch
 *   - 其余路径 → dist/ 静态文件（SPA 兜底 index.html）
 *
 * 存储：用 node:sqlite（Node 22.5+ 内置）实现一个 D1 兼容绑定，
 * 数据落在 .dev-data/openlist.sqlite，与线上一样走 DB_DRIVER=d1 / DB_FORMAT=map。
 * 这样本地有真正的持久化，重启不丢数据，也不会碰线上的 D1。
 *
 * 用法：npx tsx scripts/dev-server.ts [--port 8788]
 * 环境变量：PORT / HOST / JWT_SECRET / DB_FORMAT / DEV_DB_FILE
 */
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import app from "../src/backend/index"
import { createLocalD1 } from "./local-d1"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "..")
const DIST = path.join(ROOT, "dist")

const argPort = process.argv.indexOf("--port")
const PORT = Number(argPort > -1 ? process.argv[argPort + 1] : process.env.PORT || 8788)
const HOST = process.env.HOST || "0.0.0.0"

const DB_FILE = process.env.DEV_DB_FILE || path.join(ROOT, ".dev-data", "openlist.sqlite")

/* ────────────────────────── D1 兼容绑定（node:sqlite） ────────────────────────── */

const D1 = createLocalD1(DB_FILE)

/* ────────────────────────────── 静态资源 ────────────────────────────── */

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
}

function resolveStatic(pathname: string): string | null {
  const clean = decodeURIComponent(pathname)
  const target = path.normalize(path.join(DIST, clean))
  if (!target.startsWith(DIST)) return null
  if (fs.existsSync(target) && fs.statSync(target).isFile()) return target
  return null
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
  const stat = fs.statSync(file)
  const ext = path.extname(file).toLowerCase()
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "content-length": stat.size,
    "cache-control": "no-cache",
    "access-control-allow-origin": (req.headers.origin as string) || "*",
  })
  if (req.method === "HEAD") return res.end()
  fs.createReadStream(file).pipe(res)
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || "/", "http://localhost")
  const file = resolveStatic(url.pathname)
  if (file) return sendFile(req, res, file)
  const isAssetLike = /^\/(assets|static|images|streamer|i18n)\//.test(url.pathname)
  if (isAssetLike || path.extname(url.pathname)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
    return res.end("Not Found")
  }
  const index = path.join(DIST, "index.html")
  if (fs.existsSync(index)) return sendFile(req, res, index)
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
  res.end("dist/index.html 不存在，请先执行 node scripts/fetch-frontend.mjs")
}

/* ────────────────────────────── 请求适配 ────────────────────────────── */

const ASSETS = {
  async fetch(request: Request) {
    const url = new URL(request.url)
    // 与 Cloudflare 静态层对齐："/" 与 "/index.html" 都映射到 SPA 壳
    const file =
      resolveStatic(url.pathname) ||
      (url.pathname === "/" || url.pathname === "/index.html"
        ? path.join(DIST, "index.html")
        : null)
    if (!file || !fs.existsSync(file)) return new Response("Not Found", { status: 404 })
    return new Response(fs.readFileSync(file), {
      headers: { "content-type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream" },
    })
  },
}

const env: any = {
  ...process.env,
  ASSETS,
  DB: D1,
  ENVIRONMENT: process.env.ENVIRONMENT || "development",
  JWT_SECRET: process.env.JWT_SECRET || "local-dev-secret-please-change-0123456789",
  DB_DRIVER: process.env.DB_DRIVER || "d1",
  DB_FORMAT: process.env.DB_FORMAT || "map",
}

const ctx = { waitUntil() {}, passThroughOnException() {} }

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url || "/", "http://localhost").pathname
  const isRead = req.method === "GET" || req.method === "HEAD"
  // 只有 dist/ 里真实存在的文件才由 Node 直接出；其余一律交给后端应用，
  // 包括 /api、/d、/sd、/p（下载/代理）、/dav、/s3、/@emby、/@rest 以及 SPA 深链。
  // 之前只放行 /api 等前缀，下载链接 /d/... 会落到静态层 → 404 Not Found。
  if (isRead) {
    const file = resolveStatic(pathname)
    if (file) return sendFile(req, res, file)
  }

  try {
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      headers.set(k, Array.isArray(v) ? v.join(",") : (v as string))
    }
    const hasBody = req.method !== "GET" && req.method !== "HEAD"
    const request = new Request(`http://${req.headers.host || "localhost"}${req.url}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as any) : undefined,
      duplex: hasBody ? "half" : undefined,
    } as any)
    const response = await app.fetch(request, env, ctx as any)
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()))
    if (response.body) Readable.fromWeb(response.body as any).pipe(res)
    else res.end()
  } catch (err: any) {
    console.error("[dev-server] API error:", err)
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" })
    res.end(JSON.stringify({ code: 500, message: String(err?.message || err) }))
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[dev-server] OpenList local dev → http://${HOST}:${PORT}`)
  console.log(`[dev-server] DB_DRIVER=${env.DB_DRIVER} DB_FORMAT=${env.DB_FORMAT} sqlite=${DB_FILE}`)
})