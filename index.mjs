#!/usr/bin/env bun
/**
 * opencode-joyclaw-auth — 京东 JoyClaw 桌面端积分 as a
 * magpie / OpenCode provider.
 *
 * 协议来自 JoyClaw 桌面端 v0.2.2（Electron，OpenClaw 底座）主进程代码，
 * 全部端点均已在本机实测验证（2026-11-22）：
 *
 *   登录态     ptKey（京东账号票据，32 位十六进制）。
 *              桌面端明文存于 %APPDATA%/JoyClaw/state/team-user.json；
 *              浏览器登录走 joyclaw.jdcloud.com/login（与桌面端同一回调协议）。
 *   换取密钥   GET  https://agentrs.jd.com/api/saas/joyClaw-k/v1/getJoyClawUserApiKey
 *              header `ptKey: <ptKey>` → { code:0, data:"JoyClaw-…" }
 *              （后端按账号返回稳定 key；GET 无果时桌面端会 POST
 *              createJoyClawUserApiKey 创建，这里同样兜底。）
 *   模型目录   POST https://agentrs.jd.com/api/saas/model-u/v1/modelPage
 *              header `api-key: <JoyClaw key>`，body {pageNo,pageSize}
 *   对话       POST https://agentrs.jd.com/api/saas/openai-u/v1/chat/completions
 *              header `Authorization: Bearer <JoyClaw key>`，
 *              标准 OpenAI Chat Completions，支持 stream 与 reasoning_content。
 *   积分余额   GET  https://agentrs.jd.com/api/saas/coupon/v1/getUserAmount?channelCode=JoyClaw
 *              Bearer ptKey → data.availablePoints（1 积分 = 1 倍率单位）
 *   每日积分   POST https://joyclaw-api.jd.com/api/saas/joyclawbase/v1/report-client-wakeup
 *              header Bearer ptKey + Ptkey + X-Pin(userId) + X-Timestamp + X-Nonce，
 *              body { joyclawVersion, triggerMoment:"daily_first_wakeup", deviceNo }
 *              → data 只是「今天发没发」的开关（>0 本次发放；-1/0 当日已发放过），
 *                **不是积分数量**。桌面端也只判 `data > 0`，到账提示的 10,000 是
 *                写死文案；实测曾返回 514958（2026-11-24），若当金额用会虚报。
 *                发放额一律取「前后余额差」。
 *              桌面端 team-front 每次启动/唤醒都调它，服务端按 账号+设备+自然日
 *              幂等发放（实测 2026-11-23：启动客户端后余额 0 → 10000）。
 *              注意：desktop/client/v1/telemetry 的登录遥测**不**发积分。
 *   积分倍率   GET  https://joyedit.jd.com/api/v1/saas/config/model-rate/MODEL_RATE
 *              Bearer ptKey + X-Pin → data.models[] {model_id, model_name, model_rate}
 *
 * JoyClaw 网关的偶发故障返回 HTTP 200 + {code:500,msg:"系统异常"}（实测出现过），
 * loader 的 fetch 会把这类裸 JSON 业务错误还原成带状态码的错误响应，
 * 让上层 SDK 走正常重试，而不是把错误 JSON 当作补全内容。
 *
 * Options (magpie plugin options joyclaw '{"…"}'):
 *   { "keyTtlMinutes": 30 }  — JoyClaw API key 的本地缓存时长（默认 30 分钟）
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'

const PROVIDER = 'joyclaw'
const AGENTRS = 'https://agentrs.jd.com'
const OPENAI_BASE = `${AGENTRS}/api/saas/openai-u/v1`
const BACKEND = 'https://joyedit.jd.com'
const LOGIN_URL = 'https://joyclaw.jdcloud.com/login'
const LOGIN_TYPE = 'PIN_JD_CLOUD'

const KEY_GET_PATH = '/api/saas/joyClaw-k/v1/getJoyClawUserApiKey'
const KEY_CREATE_PATH = '/api/saas/joyClaw-k/v1/createJoyClawUserApiKey'
const MODEL_PAGE_PATH = '/api/saas/model-u/v1/modelPage'
const USER_AMOUNT_PATH = '/api/saas/coupon/v1/getUserAmount?channelCode=JoyClaw'
const USER_INFO_PATH = '/api/saas/user/v1/userInfo'
const MODEL_RATE_PATH = '/api/v1/saas/config/model-rate/MODEL_RATE'
const TELEMETRY_PATH = '/api/v1/saas/desktop/client/v1/telemetry'
// 每日积分下发（joyclaw-api 的 joyclawbase 服务；桌面端 team-front 同款）。
const JOYCLAW_API = 'https://joyclaw-api.jd.com/api/saas'
const WAKEUP_PATH = '/joyclawbase/v1/report-client-wakeup'

// 桌面端安装包标识（install-attribution.json 的 packageId）。
const CHANNEL_CODE = 'joyclaw-official'
// 桌面端用于上报的版本号；仅用于遥测事件字段，不影响协议。
const DESKTOP_APP_VERSION = '0.2.2'

/**
 * 静态模型目录，兼作倍率兜底（agentrs 实测，2026-11-22）。
 *
 * rate 以**实际扣费**为准，不照抄倍率接口：JOYAI_FREE 里的模型上游接口
 * 仍返回 1，但调用后积分不变，界面上该显示免费而不是「1 倍」。
 */
const MODELS = {
  'DeepSeek-V4-pro': {
    name: 'DeepSeek V4 Pro',
    limit: { context: 1000000, output: 64000 },
    tool_call: true,
    rate: 3,
  },
  'DeepSeek-V4-Flash': {
    name: 'DeepSeek V4 Flash',
    limit: { context: 1000000, output: 64000 },
    tool_call: true,
    rate: 0.25,
  },
  'Kimi-K2.5': {
    name: 'Kimi K2.5',
    limit: { context: 256000, output: 64000 },
    tool_call: true,
    rate: 1,
  },
  'JoyAI-1.3T': {
    name: 'JoyAI 1.3T',
    limit: { context: 320000, output: 64000 },
    tool_call: true,
    rate: 0,
    free: true,
  },
}

/**
 * 不计积分的模型：倍率接口对它们返回 1，但真实调用不扣积分，
 * 一律按免费（rate 0）展示，不采信接口值。
 */
const FREE_MODELS = new Set(['JoyAI-1.3T'])

// ---------------------------------------------------------------- 基础请求

/** JoyClaw 的账号错误：401/403 或业务 code 40100x 都意味着 ptKey 失效。 */
function expiredError(status, message) {
  return Object.assign(new Error(message || 'JoyClaw 登录已失效，请重新登录'), { signIn: 'expired', status })
}

async function readJson(response) {
  const text = await response.text()
  if (!text) return null
  try { return JSON.parse(text) } catch { return null }
}

function throwGatewayError(json, status, what) {
  if (json && Number(json.code) === 0) return
  const message = json?.msg ?? json?.message ?? json?.error?.message
  // 业务层 401（HTTP 200 + {code:401,...}）与 HTTP 401/403 同义：票据失效。
  const businessCode = Number(json?.code)
  if (status === 401 || status === 403 || businessCode === 401 || businessCode === 403) {
    throw expiredError(status || businessCode, businessCode === 401 || businessCode === 403 ? undefined : message)
  }
  throw new Error(`JoyClaw ${what}失败（HTTP ${status}）${typeof message === 'string' ? `：${message.slice(0, 300)}` : ''}`)
}

/** 用 ptKey 调 agentrs/joyedit 的通用 GET。
 * 注意：不能同时发小写 `ptkey` 头 —— agentrs 的 coupon 接口会因
 * 大小写两份票据头判 401（实测 2026-11-22），只发 `ptKey` 即可。 */
async function joyGet(url, ptKey, what, { pin } = {}) {
  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${ptKey}`,
    ptKey,
  }
  if (pin) headers['X-Pin'] = pin
  const response = await fetch(url, { headers, cache: 'no-store', signal: AbortSignal.timeout(20_000) })
  const json = await readJson(response)
  throwGatewayError(json, response.status, what)
  return json?.data
}

/**
 * ptKey → JoyClaw API key。后端按账号返回稳定 key；若账号尚未创建 key，
 * 桌面端的兜底是 POST createJoyClawUserApiKey，这里保持同一顺序。
 */
export async function fetchJoyClawApiKey(ptKey) {
  const headers = { Accept: 'application/json', 'Content-Type': 'application/json', ptKey }
  const getRes = await fetch(`${AGENTRS}${KEY_GET_PATH}`, { headers, cache: 'no-store', signal: AbortSignal.timeout(30_000) })
  const getJson = await readJson(getRes)
  if (getJson?.data != null && String(getJson.data).trim()) return String(getJson.data).trim()
  const postRes = await fetch(`${AGENTRS}${KEY_CREATE_PATH}`, { method: 'POST', headers, cache: 'no-store', signal: AbortSignal.timeout(30_000) })
  const postJson = await readJson(postRes)
  if (Number(postJson?.code) === 0 && postJson?.data != null && String(postJson.data).trim()) {
    return String(postJson.data).trim()
  }
  throw expiredError(getRes.status, getJson?.msg ?? getJson?.message)
}

/** 实时模型目录（分页拉全）。 */
export async function fetchModelCatalog(apiKey) {
  const items = []
  let total = Number.POSITIVE_INFINITY
  for (let pageNo = 1; items.length < total && pageNo <= 20; pageNo += 1) {
    const response = await fetch(`${AGENTRS}${MODEL_PAGE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'api-key': apiKey },
      body: JSON.stringify({ pageNo: String(pageNo), pageSize: '50' }),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    })
    const json = await readJson(response)
    throwGatewayError(json, response.status, '模型目录')
    const list = Array.isArray(json?.data?.list) ? json.data.list : []
    total = Number.isFinite(json?.data?.total) ? Number(json.data.total) : items.length + list.length
    items.push(...list)
    if (list.length === 0) break
  }
  return items
}

/**
 * 积分倍率表：[{model_id, model_name, model_rate}]。
 *
 * 这个接口在 joyedit.jd.com，只发 ptKey 会 401 —— 它要 `X-Pin`（用户 id）。
 * 登录时把 userId 一起存进了 auth，这里直接用；老账号没有 userId 时
 * 依次退回本机桌面端的登录态（team-user.json 与 team-auth.json）。
 */
export async function fetchModelRates(ptKey, pin) {
  const attempts = [{ token: ptKey, pin }]
  const local = readLocalJoyClawPtKey()
  if (local?.ptKey && local.ptKey !== ptKey) {
    attempts.push({ token: local.ptKey, pin: local.userId })
  }
  if (!pin && local?.userId) attempts.push({ token: ptKey, pin: local.userId })

  for (const attempt of attempts) {
    try {
      const data = await joyGet(`${BACKEND}${MODEL_RATE_PATH}`, attempt.token, '模型倍率', { pin: attempt.pin })
      const models = Array.isArray(data?.models) ? data.models : []
      if (models.length) return models
    } catch { /* 试下一个来源 */ }
  }
  return [] // 倍率拉不到不影响对话，静默降级
}

/** 积分余额：{availablePoints, couponAmount, walletAmount, arrearAmount}。 */
export async function fetchUserAmount(ptKey, pin) {
  return await joyGet(`${AGENTRS}${USER_AMOUNT_PATH}`, ptKey, '积分余额', { pin })
}

/**
 * 「积分用完」判据 —— 余额读数，不是上游文案。
 *
 * 对话接口在积分耗尽时返回 `{"code":401,"msg":"账号未登录"}`（实测 HTTP 406），
 * 与真正的票据失效**文案、业务码完全一样**，光看响应分不开。但余额接口用的是同一个
 * ptKey：余额查得动就说明票据有效，那这个 401 只可能是「没积分了」。
 *
 * 返回：余额（可能为负=欠费）；查不到 / 票据确实失效时返回 null，交给原逻辑按登录问题处理。
 */
export async function probeExhaustion(ptKey, pin) {
  let amount
  try {
    amount = await fetchUserAmount(ptKey, pin)
  } catch {
    return null // 余额也查不动：票据真失效，或网络问题 —— 都不该在这里改判
  }
  const points = Number(amount?.availablePoints)
  if (!Number.isFinite(points)) return null
  return { points, exhausted: points <= 0 }
}

/** 429 + quota_exceeded：宿主据此判「额度耗尽」（换号/等重置），不会标成登录失效。 */
function quotaResponse(points, resetsAt) {
  const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format
  const detail = Number.isFinite(points)
    ? `当前余额 ${format(points)} 积分${points < 0 ? '（已欠费）' : ''}`
    : '余额为 0'
  return Response.json(
    {
      error: {
        type: 'joyclaw_quota_exhausted',
        code: 'quota_exceeded',
        message: `JoyClaw 今日免费积分已用完（${detail}）—— 这是额度耗尽，不是登录失效，不需要重新登录；次日 0 点重置后自动恢复。`,
      },
      resetAt: resetsAt,
    },
    { status: 429, headers: { 'retry-after': String(Math.max(1, Math.ceil((resetsAt - Date.now()) / 1000))) } },
  )
}

/**
 * 每日积分下发：客户端唤起上报（桌面端 team-front 每次启动/唤醒时的同款调用）。
 *
 * 服务端按 账号 + 设备 + 自然日 幂等发放，返回 data 为本次发放的积分：
 *   data > 0  本次新发放（桌面端据此弹「今日登录免费赠送 10,000 积分已到账」）
 *   data ≤ 0  当日已发放过，不再重复发放
 */
export async function reportClientWakeup(ptKey, pin, deviceNo, triggerMoment = 'daily_first_wakeup') {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    Authorization: `Bearer ${ptKey}`,
    Ptkey: ptKey,
    'X-Timestamp': String(Date.now()),
    'X-Nonce': randomUUID(),
  }
  if (pin) headers['X-Pin'] = pin
  const response = await fetch(`${JOYCLAW_API}${WAKEUP_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      joyclawVersion: DESKTOP_APP_VERSION,
      triggerMoment,
      ...(deviceNo ? { deviceNo } : {}),
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  })
  const json = await readJson(response)
  throwGatewayError(json, response.status, '每日积分上报')
  return json?.data ?? null
}

/** 账号信息（userId/realName），也用作 ptKey 的登录态校验。 */
export async function fetchUserInfo(ptKey) {
  return await joyGet(`${AGENTRS}${USER_INFO_PATH}`, ptKey, '账号信息')
}

// ---------------------------------------------------------------- 浏览器登录

/**
 * magpie oauth method contract:
 *   authorize() returns { url, method: "auto", callback }
 * 入口与 JoyClaw 桌面端一致（index.js buildDesktopLoginUrl）：
 *   打开 joyclaw.jdcloud.com/login?ideAppName=JoyClaw&fromIde=ide&redirect=0
 *        &authPort=<port>&authKey=<hex>&returnUrl=desktop://control-ui
 *
 * 回跳由官方登录页的 AuthorizeLogin 组件发起（loginfe.js buildLocalAuthCallbackUrl），
 * 与桌面端一致：`/auth/callback`，票据放在 **`token`** 参数里 ——
 *   http://127.0.0.1:<port>/auth/callback?ideAppName=…&fromIde=ide
 *        &authPort=<port>&authKey=<hex>&token=<ptKey>&login_type=PIN&tenant=…
 * 桌面端旧版 `/` 路径与 joyclaw:// 深链用的是 `pt_key`，这里一并兼容。
 */

/**
 * 从回跳参数里取登录票据。当前网页登录用 `token`（生产流程），
 * 桌面端旧版路径用 `pt_key` / `authToken`，按此优先级取第一个非空值。
 */
function ptKeyFromCallback(params) {
  for (const name of ['token', 'pt_key', 'authToken']) {
    const value = params.get(name)?.trim()
    if (value) return value
  }
  return ''
}

async function browserLogin() {
  const authKey = randomBytes(16).toString('hex')

  let resolveLogin
  const promise = new Promise((resolve) => { resolveLogin = resolve })

  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://localhost')
    const q = u.searchParams
    const finish = (ok, message, ptKey = '', userId = '') => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><meta charset="utf-8"><body style="font:16px/1.6 system-ui;padding:40px">${
        ok
          ? '<h2>JoyClaw 登录成功 ✓</h2><p>可以回到 magpie 了，此页面会自动关闭。</p>'
          : `<h2>JoyClaw 登录失败</h2><p>${message}</p><p>请回到 magpie 重新开始登录。</p>`
      }<script>setTimeout(()=>window.close(),2000)</script></body>`)
      clearTimeout(expiry)
      server.close()
      resolveLogin(ok ? { ok: true, ptKey, userId } : { ok: false, error: message })
    }
    // authKey 必须与本次登录一致；authPort 官方登录页会原样回传，能对上就用它兜底校验。
    if (q.get('authKey') !== authKey) {
      res.writeHead(404)
      return res.end()
    }
    const echoedPort = Number(q.get('authPort'))
    if (Number.isFinite(echoedPort) && echoedPort !== server.address()?.port) {
      res.writeHead(404)
      return res.end()
    }
    const ptKey = ptKeyFromCallback(q)
    if (!ptKey) return finish(false, '登录页没有返回登录票据')
    fetchUserInfo(ptKey)
      .then((info) => finish(true, '', ptKey, info?.userId ?? ''))
      .catch(() => finish(false, 'JoyClaw 账号信息校验未通过，请重新登录'))
  })

  await new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const expiry = setTimeout(() => {
    try { server.close() } catch {}
    resolveLogin({ ok: false, error: '登录超时（10 分钟未完成）' })
  }, 600_000)
  expiry.unref?.()

  const port = server.address().port
  const url = `${LOGIN_URL}?ideAppName=JoyClaw&fromIde=ide&redirect=0&authPort=${port}&authKey=${authKey}&returnUrl=desktop://control-ui`
  return {
    url,
    instructions: '在打开的浏览器里登录你的京东账号（可扫码）。完成后此窗口会自动继续。',
    method: 'auto',
    async callback() {
      const result = await promise
      if (!result.ok) return { type: 'failed', error: result.error }
      // userId 一并存下：倍率接口要 X-Pin（用户 id），这样不依赖本机桌面端。
      return { type: 'success', key: result.ptKey, ...(result.userId ? { userId: result.userId } : {}) }
    },
  }
}

// ---------------------------------------------------------------- 本机 JoyClaw 登录态

/**
 * 读取本机已登录 JoyClaw 桌面端的 ptKey（明文 team-user.json）。
 * 只在 JoyClaw 桌面端安装并登录过的机器上有值；供测试与手动导入使用，
 * 不在 loader 里隐式调用 —— 账号以 magpie 存储的登录态为准。
 */
export function readLocalJoyClawPtKey() {
  const candidates = process.platform === 'win32'
    ? [join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'JoyClaw', 'state', 'team-user.json')]
    : process.platform === 'darwin'
      ? [join(homedir(), 'Library', 'Application Support', 'JoyClaw', 'state', 'team-user.json')]
      : []
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf-8'))
      const ptKey = typeof parsed?.ptKey === 'string' ? parsed.ptKey.trim() : ''
      if (ptKey) return { ptKey, file, userId: parsed.userId ?? '', realName: parsed.realName ?? '' }
    } catch { /* 损坏的文件跳过 */ }
  }
  return null
}

/** 复刻桌面端 deviceId：sha256(`${hostname}|${username}|${stateDir}`)。 */
export function joyClawDeviceId() {
  const stateDir = process.platform === 'win32'
    ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'JoyClaw', 'state')
    : process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'JoyClaw', 'state')
      : join(homedir(), '.joyclaw', 'state')
  try {
    return createHash('sha256').update(`${hostname()}|${userInfo().username}|${stateDir}`).digest('hex')
  } catch {
    return createHash('sha256').update(`${hostname()}|${stateDir}`).digest('hex')
  }
}

/**
 * 复刻桌面端的登录遥测事件（desktop-operations-reporter.js 的 client.account.login）。
 *
 * 注意：这是运维遥测，服务端**不**据此发积分——实测（2026-11-22）上报被接收
 * （reportAccepted=true）但余额不变。每日积分走 reportClientWakeup()，
 * 保留本函数只是让插件行为与桌面端一致，checkin 已不再依赖它。
 */
async function sendLoginTelemetry(ptKey) {
  const deviceId = joyClawDeviceId()
  const occurredAt = new Date().toISOString()
  const eventId = `dre-${createHash('sha256').update(['client.account.login', deviceId, occurredAt.slice(0, 19)].join('|')).digest('hex').slice(0, 32)}`
  const payload = {
    deviceId,
    platform: process.platform,
    arch: process.arch,
    appVersion: DESKTOP_APP_VERSION,
    releaseChannel: 'stable',
    report: { snapshotType: 'app_start', presence: 'online' },
    events: [{
      key: eventId,
      payload: {
        eventId,
        reportType: 'login',
        eventType: 'client.account.login',
        eventStatus: 'success',
        occurredAt,
        channelCode: CHANNEL_CODE,
        pin: null,
        accountName: null,
        releaseChannel: 'stable',
        message: '每日登录领积分（由 opencode-joyclaw-auth 上报）',
      },
    }],
  }
  const response = await fetch(`${BACKEND}${TELEMETRY_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${ptKey}`, ptKey, ptkey: ptKey },
    body: JSON.stringify(payload),
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  })
  return response.ok
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 免费积分的重置时刻：次日 0 点（本地时区）。
 *
 * 官方规则是「每日发放的免费积分有效期为一个自然日，到期未消耗的过期」，
 * 但余额、倍率等接口都不返回过期时间 —— 只能按自然日推算。
 * 取次日 0 点而非「现在 + 24 小时」，因为清零发生在日切，与首次查询时刻无关。
 */
export function nextLocalMidnight(now = Date.now()) {
  const next = new Date(now)
  next.setHours(24, 0, 0, 0) // 走到次日 00:00:00.000
  return next.getTime()
}

// ---------------------------------------------------------------- 模型映射

function multiplier(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?\s*[x×]?$/i.test(value.trim())) return undefined
  return multiplier(Number(value.trim().replace(/[x×]$/i, '').trim()))
}

/** 账号实时模型目录 + 倍率，映射成 magpie 模型表。 */
async function accountModels(_provider, { auth } = {}) {
  if (auth?.type !== 'api' || !auth.key) return MODELS
  const apiKey = await fetchJoyClawApiKey(auth.key).catch((error) => {
    if (error.signIn === 'expired') throw error
    return null // 换 key 失败时退回静态目录，签名过期由 loader 上报
  })
  if (!apiKey) return MODELS
  const [catalogue, rates] = await Promise.all([
    fetchModelCatalog(apiKey).catch(() => []),
    fetchModelRates(auth.key, auth.userId),
  ])
  if (catalogue.length === 0) return MODELS
  const rateByModel = new Map()
  for (const row of rates) {
    if (typeof row?.model_name === 'string') rateByModel.set(row.model_name, multiplier(row.model_rate))
  }
  const models = {}
  for (const model of catalogue) {
    const id = model?.chatApiModel
    if (typeof id !== 'string' || !id || model.hidden || model.isHidden) continue
    const functionType = String(model.modelFunctionType ?? '').trim()
    if (functionType && !['ALL', 'chat', 'agent'].includes(functionType.toLowerCase())) continue
    const base = MODELS[id] ?? {}
    const features = Array.isArray(model.features) ? model.features : []
    const image = features.includes('vision')
    const context = Number.isFinite(model.maxTotalTokens) && model.maxTotalTokens > 0 ? model.maxTotalTokens : base.limit?.context ?? 200000
    const output = Number.isFinite(model.respMaxTokens) && model.respMaxTokens > 0 ? model.respMaxTokens : base.limit?.output ?? 64000
    // 倍率优先级：免费名单 → 目录自带 billingRate → 实时倍率表 → 静态表兜底。
    // 免费名单必须最先判：接口对 JoyAI 也返回 1，但这个 1 是错的。
    const rate = FREE_MODELS.has(id)
      ? 0
      : multiplier(model.billingRate) ?? rateByModel.get(id) ?? base.rate
    models[id] = {
      ...base,
      id,
      name: model.label || base.name || id,
      api: { id, url: OPENAI_BASE, npm: '@ai-sdk/openai-compatible' },
      limit: { context, output },
      capabilities: {
        toolcall: features.includes('function_call') || base.tool_call === true,
        input: { text: true, image },
      },
      modalities: { input: image ? ['text', 'image'] : ['text'] },
      ...(rate !== undefined ? { rate, free: rate === 0 } : {}),
    }
  }
  return Object.keys(models).length ? models : MODELS
}

// ---------------------------------------------------------------- loader

function isCountTokensRequest(input) {
  const url = typeof input === 'string' ? input : input?.url ?? ''
  return /count[-_]tokens/i.test(url)
}

/**
 * 上游在响应末尾直接断 TCP、不回 TLS close_notify。宿主用的 rustls 会把这次
 * 「尾部断连」判成错误（error decoding response body → peer closed connection…
 * without sending TLS close_notify），即使数据已经收全也报失败。
 *
 * 这类错误的特征就是：报错时内容其实已经完整（抓包能看到结尾的 data: [DONE]）。
 */
function isTlsTailError(error) {
  if (!error || error?.name === 'AbortError') return false
  return /close_notify|unexpected eof|decoding response body/i.test(String(error?.message ?? error))
}

/** SSE 里出现过 [DONE] 就说明模型已经吐完，之后连接怎么断都不该算失败。 */
const SSE_DONE = /data:\s*\[DONE\]/

const isEventStream = (response) => (response.headers.get('content-type') ?? '').includes('text/event-stream')

/**
 * 读完整个 body。尾部断连时把已收到的字节留下，交给上层判断内容是否完整，
 * 而不是丢掉全部结果直接报错。
 */
async function readBodyTolerant(response) {
  const reader = response.body?.getReader?.()
  if (!reader) return { text: await response.text(), tailError: null }
  const decoder = new TextDecoder()
  let text = ''
  let tailError = null
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      text += decoder.decode(part.value, { stream: true })
    }
    text += decoder.decode()
  } catch (error) {
    if (!isTlsTailError(error) && !isTransientNetworkError(error)) throw error
    tailError = error
  }
  return { text, tailError }
}

/**
 * 流式响应包一层，逐块转发，不改变下发时序。
 * 尾部只是 TLS 断连、且已经收到 [DONE] 时按正常结束收口。
 */
function tolerantSseResponse(response) {
  const reader = response.body?.getReader?.()
  if (!reader) return response
  const decoder = new TextDecoder()
  let tail = ''
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read()
        if (part.done) { controller.close(); return }
        tail = (tail + decoder.decode(part.value, { stream: true })).slice(-2048)
        controller.enqueue(part.value)
      } catch (error) {
        if (SSE_DONE.test(tail)) {
          reader.cancel().catch(() => {})
          controller.close()
          return
        }
        reader.cancel(error).catch(() => {})
        controller.error(error)
      }
    },
    cancel(reason) { reader.cancel(reason).catch(() => {}) },
  })
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/**
 * 把网关的裸 JSON 业务错误（HTTP 200 + {code:500,msg:"系统异常"}）还原成
 * 带状态码的错误响应；合法补全与 SSE 原样透传。
 */
async function normalizeGatewayResponse(response) {
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/event-stream')) return response
  const { text, tailError } = await readBodyTolerant(response)
  // 上游直接返回 HTTP 429（瞬时过载/调度拒绝）：保留 429 交给重试层退避重发，
  // 不能转成 502——宿主会把 502 判成 fatal 不重试，反而直接置限流。
  if (response.status === 429) {
    return Response.json(
      { error: { type: 'joyclaw_rate_limited', message: 'JoyClaw 网关限流，请稍后再试' } },
      { status: 429, headers: { 'retry-after': String(RATE_LIMIT_RETRY_DELAY_MS / 1000) } },
    )
  }
  // 一个字节都没收到：按失败处理，交给外层重试。
  if (!text) {
    if (tailError) throw tailError
    return response
  }
  if (!contentType.includes('application/json')) {
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed.choices) || Number(parsed.code) === 0) {
    // 半截 JSON 属于真的被截断，交给外层重试；否则原样返回。
    if (!parsed && tailError) throw tailError
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  const code = Number(parsed.code ?? parsed.error?.code)
  const message = typeof parsed.msg === 'string'
    ? parsed.msg
    : (typeof parsed.message === 'string'
      ? parsed.message
      : (typeof parsed.error?.message === 'string' ? parsed.error.message : 'JoyClaw 网关错误'))
  // 上游限流要给宿主一个明确的 429 + 等待时间，它会据此排冷却而不是直接判失败。
  if (code === 429) {
    return Response.json(
      { error: { type: 'joyclaw_rate_limited', message, code } },
      { status: 429, headers: { 'retry-after': '10' } },
    )
  }
  const status = code === 401 || code === 403 ? 401 : 502
  return Response.json({ error: { type: 'joyclaw_gateway_error', message, code: parsed.code } }, { status })
}

/**
 * 上游偶发失败时重试。
 *
 * 背景：JoyClaw 网关会偶发返回 HTTP 200 + {code:500}，也会偶发返回 HTTP 429
 *（瞬时过载/调度拒绝）。agent2api 宿主把 502 判成 fatal 不重试，所以只能在插件这层
 * 做有限重试。429 退避 5 秒重发——这类 429 重发即可恢复；重试耗尽才交给宿主按
 * retry-after 排冷却，避免立刻重发把冷却撞得更久。
 *
 * 只重试可安全重放的短时故障：还没拿到响应、body 一个字节都没读到、5xx/网关裸错误、429。
 * 401/403 换 key 仍按原逻辑处理。
 */
const RETRYABLE_STATUS = new Set([500, 502, 503, 504])
const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_DELAY_MS = 400
// 上游 429 多为瞬时过载/调度拒绝，退避 5 秒重发即可恢复，不必直接置限流。
const RATE_LIMIT_RETRY_DELAY_MS = 5000

function isTransientNetworkError(error) {
  if (!error || error?.name === 'AbortError') return false
  const message = String(error?.message ?? error)
  return /fetch failed|socket|hang up|eof|close_notify|connection (?:reset|closed|terminated)|network|broken pipe|terminated|premature/i.test(message)
    || error?.name === 'TypeError'
}

function wantsStream(init, request) {
  const headers = init?.headers ?? request?.headers
  const accept = headers instanceof Headers ? headers.get('accept') : (headers?.accept ?? '')
  if (String(accept).includes('text/event-stream')) return true
  try { return JSON.parse(init?.body)?.stream === true } catch { return false }
}


const KEY_TTL_MS = 30 * 60 * 1000

async function loaderFor(ptKey, options, pin) {
  const ttl = Number(options?.keyTtlMinutes) > 0 ? Number(options.keyTtlMinutes) * 60_000 : KEY_TTL_MS
  const maxAttempts = Number(options?.maxAttempts) >= 1 ? Number(options.maxAttempts) : DEFAULT_MAX_ATTEMPTS
  const retryDelay = Number(options?.retryDelayMs) >= 0 ? Number(options.retryDelayMs) : DEFAULT_RETRY_DELAY_MS
  let cached = null // { key, at }

  async function currentKey(force = false) {
    if (!force && cached && Date.now() - cached.at < ttl) return cached.key
    const key = await fetchJoyClawApiKey(ptKey)
    cached = { key, at: Date.now() }
    return key
  }

  return {
    baseURL: OPENAI_BASE,

    async fetch(input, init) {
      if (isCountTokensRequest(input)) {
        return Response.json({
          error: { type: 'unsupported_endpoint', message: 'JoyClaw does not provide token counting' },
        }, { status: 404 })
      }

      const request = input instanceof Request ? input : undefined
      const url = typeof input === 'string' ? input : request?.url ?? input?.url
      const signal = init?.signal ?? request?.signal
      const stream = wantsStream(init, request)
      const headers = new Headers(init?.headers ?? request?.headers)
      headers.delete('x-api-key')
      headers.delete('api-key')
      headers.delete('content-length')
      headers.delete('host')

      let lastError
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        signal?.throwIfAborted?.()
        try {
          const apiKey = await currentKey(attempt > 1 && lastError?.auth)
          headers.set('authorization', `Bearer ${apiKey}`)

          // body 必须每次重建：Request 流只能读一次。
          let body
          if (init?.body !== undefined) {
            body = typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : JSON.stringify(init.body)
          } else if (request) {
            body = await request.clone().text()
          }
          let response = await fetch(url, {
            method: init?.method ?? request?.method ?? 'GET',
            headers,
            body,
            signal,
            ...(init?.duplex ? { duplex: init.duplex } : {}),
          })

          // key 被服务端吊销时换新 key 再发一次（本地缓存可能落后）。
          if (response.status === 401 || response.status === 403 || response.status === 406) {
            // 先分清楚：是「积分用完」还是「票据真失效」。
            // 两者的响应体一模一样（{code:401,msg:"账号未登录"}），只看响应分不开；
            // 但余额接口用同一个 ptKey —— 余额查得动 = 票据有效 = 只是没积分了。
            const probe = await probeExhaustion(ptKey, pin)
            if (probe?.exhausted) {
              return quotaResponse(probe.points, nextLocalMidnight())
            }
            if (attempt >= maxAttempts) return await normalizeGatewayResponse(response)
            cached = null
            lastError = Object.assign(new Error('JoyClaw key 已失效'), { auth: true })
            await sleep(retryDelay * attempt)
            continue
          }

          // 流式响应不在 fetch 里读 body（读了会打乱下发时序），只包一层把
          // 尾部 TLS 断连收口；非流式读成完整 JSON，顺便还原网关裸错误。
          if (stream && isEventStream(response)) response = tolerantSseResponse(response)
          else response = await normalizeGatewayResponse(response)

          // 上游 429 多为瞬时过载，退避 5 秒重发；重试耗尽才交给宿主按 retry-after 排冷却。
          if (response.status === 429 && attempt < maxAttempts) {
            lastError = new Error('JoyClaw 网关限流')
            await sleep(RATE_LIMIT_RETRY_DELAY_MS)
            continue
          }
          // 网关偶发的裸 5xx / 网关业务错误转出的 502，交给下一轮重试。
          if (RETRYABLE_STATUS.has(response.status) && attempt < maxAttempts) {
            lastError = new Error(`JoyClaw 网关返回 ${response.status}`)
            await sleep(retryDelay * attempt)
            continue
          }
          return response
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError') throw error
          if (!isTransientNetworkError(error) || attempt >= maxAttempts) throw error
          lastError = error
          await sleep(retryDelay * attempt)
        }
      }
      // 循环里的每次失败都已 continue，正常不会走到这里。
      throw lastError ?? new Error('JoyClaw 请求重试后仍失败')
    },
  }
}

// ---------------------------------------------------------------- plugin

export const JoyClawAuthPlugin = async (_input, options) => {
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: 'JoyClaw',
        npm: '@ai-sdk/openai-compatible', // chat completions
        api: OPENAI_BASE,
        models: MODELS,
      }
    },

    provider: { id: PROVIDER, models: accountModels },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          type: 'oauth',
          label: '浏览器登录（京东账号，与 JoyClaw 桌面端同一登录页）',
          authorize: browserLogin,
        },
        {
          type: 'api',
          label: 'JoyClaw ptKey',
          placeholder: 'ptKey…（JoyClaw 桌面端 %APPDATA%/JoyClaw/state/team-user.json，或任意京东登录态）',
        },
      ],

      loader: async (getAuth) => {
        const auth = await getAuth()
        if (auth?.type !== 'api' || !auth.key) return {}
        return await loaderFor(auth.key, options, auth.userId)
      },

      // 积分余额 = 用量页的额度卡片。
      async usage(getAuth) {
        const auth = await getAuth().catch(() => null)
        if (auth?.type !== 'api' || !auth.key) return { windows: [] }
        try {
          const amount = await fetchUserAmount(auth.key)
          const points = Number(amount?.availablePoints)
          if (!Number.isFinite(points)) throw new Error('JoyClaw 未返回积分数据')
          const arrears = Number(amount?.arrearAmount)
          const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format
          const resetsAt = nextLocalMidnight()
          // 余额 ≤ 0 就是「今天用完了」——这是唯一可信的判据（见 probeExhaustion 的说明）。
          // 此时余额常是负数（欠费），文案必须点明「用完」而不是让用户以为登录坏了：
          // 对话接口那边回的是 {code:401,"账号未登录"}，很容易被当成票据失效。
          const exhausted = points <= 0
          const view = exhausted
            ? `今日免费积分已用完${points < 0 ? `（欠费 ${format(-points)} 积分）` : ''} · 次日 0 点重置`
            : `剩余 ${format(points)} 积分${Number.isFinite(arrears) && arrears > 0 ? ` · 欠费 ${format(arrears)}` : ''}`
          // 套餐额度：每日免费积分 10,000（桌面端到账提示的 10,000 即套餐日额度）。
          // 注意：wakeup 返回的 data 只当「今天发没发」的开关，不是积分数量，所以这里
          // 按用户确认的「套餐日额度 10,000」上报进度；如果实际发放额不是 10,000，
          // 希望做成可配置项（见 PR 说明）。
          const DAILY_PLAN_POINTS = 10000
          const spentToday = Math.max(0, DAILY_PLAN_POINTS - points)
          const usedPct = (spentToday / DAILY_PLAN_POINTS) * 100
          return {
            plan: 'JoyClaw 免费积分',
            balance: `${format(points)} 积分`,
            windows: [{
              name: '每日免费积分',
              window: 'daily',
              display: view,
              // 免费积分按自然日发放，未用掉的部分次日 0 点清零；接口不返回过期时间，按自然日推算。
              resetsAt,
              used: usedPct,
              amount: Math.round(spentToday * 100) / 100,
              limit: DAILY_PLAN_POINTS,
              unit: '积分',
              // 上报为 used/amount/limit 百分比窗口后，宿主按 remainingPercent 挡请求：
              // 欠费（负余额）spentToday 会 > 10,000，usedPct > 100，宿主算出 remainingPercent
              // 为负同样判「额度耗尽」，负数余额和归零同效，本地挡住对话请求，不必等上游回 401。
              // 免费模型不耗积分，余额归零也不该拦它们（其余模型会被额度检查挡住，等到重置后恢复）。
              notModels: [...FREE_MODELS],
            }],
            // 宿主只把 error 透出成卡片上的 warnings（有窗口读数时不会因此判成登录失效），
            // 正好用来把「积分用完 ≠ 需要重新登录」写到账号页上。
            ...(exhausted
              ? { error: `今日免费积分已用完${points < 0 ? `（欠费 ${format(-points)} 积分）` : ''}：这不是登录失效，不需要重新登录，次日 0 点自动恢复；JoyAI-1.3T 等免费模型不受影响。` }
              : {}),
            // 余额查得到就说明票据有效 —— 这是对「登录已失效」最硬的否证。
            // 上报 renewed 让宿主摘掉之前误挂的 needsRelogin 标记：
            // 那个标记是粘性的（只有 expired/renewed 能改），一旦被误标，
            // 账号会被一直挡在路由之外、余额也不再自动刷新，只能靠手动重新登录脱困。
            signIn: 'renewed',
          }
        } catch (error) {
          return {
            error: error.message,
            windows: [],
            signIn: error.signIn === 'expired' ? 'expired' : 'kept',
          }
        }
      },

      /**
       * 每日签到 = 调 joyclawbase 的 report-client-wakeup（桌面端启动/唤醒同款）。
       * 服务端按 账号+设备+自然日 幂等；结果据返回值与前后余额给出，绝不虚报。
       */
      async checkin(getAuth) {
        const auth = await getAuth().catch(() => null)
        if (auth?.type !== 'api' || !auth.key) return { outcome: 'inactive' }
        const format = (v) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(v)
        const before = await fetchUserAmount(auth.key).then((a) => Number(a?.availablePoints)).catch(() => null)
        if (!Number.isFinite(before)) return { outcome: 'failed', message: '查询积分余额失败' }
        // 真正的每日积分下发：唤起上报（桌面端 team-front 每次启动/唤醒都会调）。
        const granted = await reportClientWakeup(auth.key, auth.userId, joyClawDeviceId()).catch(() => null)
        if (granted === null) return { outcome: 'failed', message: '每日积分上报失败' }
        await sleep(1000)
        const after = await fetchUserAmount(auth.key).then((a) => Number(a?.availablePoints)).catch(() => null)
        // data 只当「今天发没发」的开关（>0 = 本次发放，-1/0 = 当日已发过），**不是积分数量**：
        // 桌面端也只判 `data > 0`，到账提示里的 10,000 是写死的文案，从不显示 data 的数值。
        // 发放额一律以「前后余额差」为准，余额是唯一可信的事实。
        const gained = Number.isFinite(after) ? after - before : 0
        const balance = Number.isFinite(after) ? `（当前余额 ${format(after)}）` : ''
        // 余额涨了就是本次到账，发放额取差额；没涨则按「今日已领过」。
        if (Number.isFinite(after) && gained > 0) {
          return { outcome: 'claimed', credit: gained, message: `积分 +${format(gained)}${balance}` }
        }
        // data>0 但余额没涨：通常是桌面端同时领过、积分已在前一次查询时计入。
        if (granted > 0 && Number.isFinite(after)) {
          return { outcome: 'claimed', credit: 0, message: `今日积分已到账${balance}` }
        }
        if (!Number.isFinite(after)) return { outcome: 'failed', message: '查询积分余额失败' }
        return { outcome: 'done', credit: 0, message: `今日积分已领取过（当前余额 ${format(after)}）` }
      },
    },
  }
}

// Test surface（bun test）。除插件本身外的可测逻辑都挂在这里，
// 参见 joycode 包对入口导出的约定。
export const _internal = {
  AGENTRS,
  OPENAI_BASE,
  MODELS,
  FREE_MODELS,
  multiplier,
  normalizeGatewayResponse,
  isCountTokensRequest,
  joyClawDeviceId,
  ptKeyFromCallback,
  nextLocalMidnight,
  isTransientNetworkError,
  isTlsTailError,
  wantsStream,
  isEventStream,
  readBodyTolerant,
  tolerantSseResponse,
  probeExhaustion,
  quotaResponse,
  loaderFor,
}

// OpenCode v1 form：宿主只取 default 的 server。
export default { id: PROVIDER, server: JoyClawAuthPlugin }
