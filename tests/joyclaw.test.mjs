#!/usr/bin/env bun
/**
 * joyclaw.test.mjs — 不打真网的纯逻辑测试。
 * 真网联调用 MAGPIE=/path/to/magpie scripts/try.sh joyclaw（市场脚本）。
 */
import { describe, expect, test } from 'bun:test'
import { _internal, JoyClawAuthPlugin, reportClientWakeup } from '../index.mjs'

describe('multiplier', () => {
  test('accepts numbers and numeric strings', () => {
    expect(_internal.multiplier(3)).toBe(3)
    expect(_internal.multiplier('1')).toBe(1)
    expect(_internal.multiplier('2x')).toBe(2)
    expect(_internal.multiplier('1.5×')).toBe(1.5)
  })
  test('rejects junk', () => {
    expect(_internal.multiplier('免费')).toBeUndefined()
    expect(_internal.multiplier(-1)).toBeUndefined()
    expect(_internal.multiplier(null)).toBeUndefined()
  })
})

describe('normalizeGatewayResponse', () => {
  test('passes SSE through untouched', async () => {
    const sse = new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
    const out = await _internal.normalizeGatewayResponse(sse)
    expect(out).toBe(sse)
  })

  test('rewrites HTTP-200 bare gateway error into 502', async () => {
    const bad = new Response(JSON.stringify({ code: 500, data: null, msg: '系统异常' }), {
      headers: { 'content-type': 'application/json' },
    })
    const out = await _internal.normalizeGatewayResponse(bad)
    expect(out.status).toBe(502)
    const body = await out.json()
    expect(body.error.type).toBe('joyclaw_gateway_error')
    expect(body.error.message).toBe('系统异常')
  })

  test('rewrites business 401 into HTTP 401', async () => {
    const bad = new Response(JSON.stringify({ code: 401, msg: '未授权' }), {
      headers: { 'content-type': 'application/json' },
    })
    const out = await _internal.normalizeGatewayResponse(bad)
    expect(out.status).toBe(401)
  })

  test('keeps a valid chat completion response', async () => {
    const ok = new Response(JSON.stringify({ code: 0, choices: [{ message: { role: 'assistant', content: '你好' } }] }), {
      headers: { 'content-type': 'application/json' },
    })
    const out = await _internal.normalizeGatewayResponse(ok)
    expect(out.status).toBe(200)
    const body = await out.json()
    expect(body.choices[0].message.content).toBe('你好')
  })
})

describe('isCountTokensRequest', () => {
  test('matches count-tokens URLs', () => {
    expect(_internal.isCountTokensRequest('https://x/v1/count_tokens')).toBe(true)
    expect(_internal.isCountTokensRequest('https://x/v1/chat/completions')).toBe(false)
  })
})

describe('ptKeyFromCallback', () => {
  const params = (qs) => new URLSearchParams(qs)

  test('reads the token the official login page returns', () => {
    const q = params('ideAppName=JoyClaw&fromIde=ide&authPort=1234&authKey=abc&token=PTKEY123')
    expect(_internal.ptKeyFromCallback(q)).toBe('PTKEY123')
  })

  test('still reads the legacy pt_key form', () => {
    expect(_internal.ptKeyFromCallback(params('authKey=abc&pt_key=PTKEY456'))).toBe('PTKEY456')
    expect(_internal.ptKeyFromCallback(params('authKey=abc&authToken=PTKEY789'))).toBe('PTKEY789')
  })

  test('returns empty when no ticket is present', () => {
    expect(_internal.ptKeyFromCallback(params('authKey=abc&authPort=1'))).toBe('')
    expect(_internal.ptKeyFromCallback(params('token=   '))).toBe('')
  })
})

describe('upstream retry classification', () => {
  test('TLS EOF and fetch failures are transient and retryable', () => {
    expect(_internal.isTransientNetworkError(new Error('peer closed connection without sending TLS close_notify'))).toBe(true)
    expect(_internal.isTransientNetworkError(new Error('unexpected EOF'))).toBe(true)
    expect(_internal.isTransientNetworkError(new TypeError('fetch failed'))).toBe(true)
  })

  test('aborts and business errors are not retried', () => {
    expect(_internal.isTransientNetworkError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false)
    expect(_internal.isTransientNetworkError(new Error('JoyClaw 账号信息校验未通过'))).toBe(false)
  })

  test('detects streaming requests by accept header or body flag', () => {
    expect(_internal.wantsStream({ headers: { accept: 'text/event-stream' } })).toBe(true)
    expect(_internal.wantsStream({ body: JSON.stringify({ stream: true }) })).toBe(true)
    expect(_internal.wantsStream({ body: JSON.stringify({ stream: false }) })).toBe(false)
  })
})

// 上游发完数据后直接断 TCP、不回 TLS close_notify，宿主会把这次尾部断连报成错误。
// 数据其实已经收全，不能因此让整次请求失败。
const tailEof = () => new Error(
  'error decoding response body → request or response body error → '
  + 'error reading a body from connection → peer closed connection without sending TLS close_notify',
)

/** 先吐若干块，然后抛出尾部断连错误。 */
const streamThenFail = (chunks, type) => {
  let i = 0
  return new Response(new ReadableStream({
    pull(controller) {
      if (i < chunks.length) { controller.enqueue(new TextEncoder().encode(chunks[i])); i += 1; return }
      controller.error(tailEof())
    },
  }), { status: 200, headers: { 'content-type': type } })
}

describe('tail TLS cutoff tolerance', () => {
  test('SSE that dies right after [DONE] ends normally', async () => {
    const res = _internal.tolerantSseResponse(streamThenFail([
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
      'data: [DONE]\n\n',
    ], 'text/event-stream'))
    const text = await res.text()
    expect(text).toContain('你好')
    expect(text).toContain('[DONE]')
  })

  test('SSE that dies before [DONE] still surfaces the error', async () => {
    const res = _internal.tolerantSseResponse(streamThenFail([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
    ], 'text/event-stream'))
    let failed = false
    try { await res.text() } catch { failed = true }
    expect(failed).toBe(true)
  })

  test('complete JSON survives a tail read error', async () => {
    const body = JSON.stringify({ choices: [{ message: { role: 'assistant', content: '好了' } }] })
    const out = await _internal.normalizeGatewayResponse(streamThenFail([body], 'application/json'))
    expect(out.status).toBe(200)
    expect((await out.json()).choices[0].message.content).toBe('好了')
  })

  test('half-read JSON is treated as a retryable failure', async () => {
    let failed = false
    try {
      await _internal.normalizeGatewayResponse(streamThenFail(['{"choices":[{"mess'], 'application/json'))
    } catch { failed = true }
    expect(failed).toBe(true)
  })

  test('upstream 429 keeps its status and carries retry-after', async () => {
    const limited = new Response(JSON.stringify({ error: { code: '429', message: '请稍后再试' } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })
    const out = await _internal.normalizeGatewayResponse(limited)
    expect(out.status).toBe(429)
    expect(out.headers.get('retry-after')).toBe('5')
  })
})

describe('nextLocalMidnight', () => {
  test('lands on local 00:00:00.000 of the following day', () => {
    const now = new Date(2026, 10, 22, 19, 56, 0).getTime()
    const next = new Date(_internal.nextLocalMidnight(now))
    expect(next.getFullYear()).toBe(2026)
    expect(next.getMonth()).toBe(10)
    expect(next.getDate()).toBe(23)
    expect(next.getHours()).toBe(0)
    expect(next.getMinutes()).toBe(0)
    expect(next.getSeconds()).toBe(0)
    expect(next.getMilliseconds()).toBe(0)
  })

  test('rolls over the month correctly', () => {
    const now = new Date(2026, 10, 30, 23, 59, 59, 999).getTime()
    const next = new Date(_internal.nextLocalMidnight(now))
    expect(next.getMonth()).toBe(11)
    expect(next.getDate()).toBe(1)
    expect(next.getHours()).toBe(0)
  })

  test('is always in the future and within a day', () => {
    for (const h of [0, 6, 12, 18, 23]) {
      const now = new Date(2026, 10, 22, h, 30, 0).getTime()
      const next = _internal.nextLocalMidnight(now)
      expect(next).toBeGreaterThan(now)
      expect(next - now).toBeLessThanOrEqual(24 * 3600 * 1000)
    }
  })
})

describe('MODELS static catalog', () => {
  test('carries the four live models with context limits', () => {
    for (const id of ['DeepSeek-V4-pro', 'DeepSeek-V4-Flash', 'Kimi-K2.5', 'JoyAI-1.3T']) {
      expect(_internal.MODELS[id].limit.context).toBeGreaterThan(0)
    }
  })

  test('every model carries a rate so the UI never shows a blank multiplier', () => {
    for (const [id, model] of Object.entries(_internal.MODELS)) {
      expect(typeof model.rate).toBe('number')
      expect(model.rate).toBeGreaterThanOrEqual(0)
      if (model.rate === undefined) throw new Error(`${id} 缺倍率`)
    }
  })

  test('JoyAI is free even though the upstream rate table reports 1', () => {
    expect(_internal.FREE_MODELS.has('JoyAI-1.3T')).toBe(true)
    expect(_internal.MODELS['JoyAI-1.3T'].rate).toBe(0)
    expect(_internal.MODELS['JoyAI-1.3T'].free).toBe(true)
  })

  test('billed models are not in the free list', () => {
    for (const id of ['DeepSeek-V4-pro', 'DeepSeek-V4-Flash', 'Kimi-K2.5']) {
      expect(_internal.FREE_MODELS.has(id)).toBe(false)
      expect(_internal.MODELS[id].rate).toBeGreaterThan(0)
    }
  })

  test('Flash is billed below Pro', () => {
    expect(_internal.MODELS['DeepSeek-V4-Flash'].rate).toBeLessThan(_internal.MODELS['DeepSeek-V4-pro'].rate)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 每日积分（report-client-wakeup）
//
// 背景：checkin 以前走的是登录遥测（desktop/client/v1/telemetry），实测服务端
// 收到该事件也不发积分；真正发放走 joyclawbase 的 report-client-wakeup，服务端按
// 「账号 + 设备 + 自然日」幂等。下面把这套语义钉住，避免再退回错误的链路。
// ─────────────────────────────────────────────────────────────────────────────

const AMOUNT_URL = 'https://agentrs.jd.com/api/saas/coupon/v1/getUserAmount?channelCode=JoyClaw'
const WAKEUP_URL = 'https://joyclaw-api.jd.com/api/saas/joyclawbase/v1/report-client-wakeup'
const API_AUTH = { type: 'api', key: 'pt-test-key', userId: 'pin-test' }

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** 按 URL 分派的 fetch 桩：记录每次调用，便于断言「打了哪个接口、带了什么」。 */
function stubFetch(handler) {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), init, body: init.body ? JSON.parse(init.body) : null }
    calls.push(call)
    return handler(call, calls)
  }
  return { calls, restore() { globalThis.fetch = original } }
}

async function runCheckin(handler, getAuth = async () => API_AUTH) {
  const stub = stubFetch(handler)
  try {
    const plugin = await JoyClawAuthPlugin({}, {})
    return { result: await plugin.auth.checkin(getAuth), calls: stub.calls }
  } finally {
    stub.restore()
  }
}

describe('reportClientWakeup', () => {
  test('打的是 joyclaw-api 的唤起上报接口，请求头与 body 和桌面端一致', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: 10000 }))
    try {
      await reportClientWakeup('pt-test-key', 'pin-test', 'dev-abc')
    } finally {
      stub.restore()
    }
    expect(stub.calls.length).toBe(1)
    const { url, init, body } = stub.calls[0]
    expect(url).toBe(WAKEUP_URL)
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer pt-test-key')
    expect(init.headers.Ptkey).toBe('pt-test-key')
    expect(init.headers['X-Pin']).toBe('pin-test')
    expect(Number(init.headers['X-Timestamp'])).toBeGreaterThan(0)
    expect(init.headers['X-Nonce'].length).toBeGreaterThan(0)
    expect(body.triggerMoment).toBe('daily_first_wakeup')
    expect(body.deviceNo).toBe('dev-abc')
    expect(body.joyclawVersion).toBe('0.2.2')
  })

  test('返回服务端本次发放的积分（data>0）', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: 10000 }))
    try {
      expect(await reportClientWakeup('pt-test-key', 'pin-test', 'dev-abc')).toBe(10000)
    } finally {
      stub.restore()
    }
  })

  test('当日已发放时原样返回 -1，而不是 0 或抛错', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: -1 }))
    try {
      expect(await reportClientWakeup('pt-test-key', 'pin-test', 'dev-abc')).toBe(-1)
    } finally {
      stub.restore()
    }
  })

  test('网关报错时抛出，不静默返回 null 让调用方误判', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 500, message: 'boom' }))
    let err = null
    try {
      await reportClientWakeup('pt-test-key', 'pin-test', 'dev-abc')
    } catch (e) {
      err = e
    } finally {
      stub.restore()
    }
    expect(err instanceof Error).toBe(true)
    expect(err.message).toContain('每日积分上报失败')
  })
})

describe('checkin（每日积分）', () => {
  test('服务端本次发放 → claimed，credit 取余额差（不是 data 的数值）', async () => {
    const amounts = [0, 10000]
    const { result, calls } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: amounts.shift() } })
      // data 故意给一个离谱的值：它只是「发没发」的开关，不能被当成积分数量
      : jsonResponse({ code: 0, data: 514958 }))
    expect(result.outcome).toBe('claimed')
    expect(result.credit).toBe(10000)
    expect(result.message).toBe('积分 +10,000（当前余额 10,000）')
    expect(calls.filter((c) => c.url === WAKEUP_URL).length).toBe(1)
    expect(calls.filter((c) => c.url === AMOUNT_URL).length).toBe(2)
  })

  test('当日已发放且余额没变 → done，credit 为 0，不虚报', async () => {
    const { result } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: 10000 } })
      : jsonResponse({ code: 0, data: -1 }))
    expect(result.outcome).toBe('done')
    expect(result.credit).toBe(0)
    expect(result.message).toBe('今日积分已领取过（当前余额 10,000）')
  })

  test('data=-1 但余额涨了（桌面端同时领过）→ 按增量算 claimed', async () => {
    const amounts = [5000, 15000]
    const { result } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: amounts.shift() } })
      : jsonResponse({ code: 0, data: -1 }))
    expect(result.outcome).toBe('claimed')
    expect(result.credit).toBe(10000)
  })

  test('data>0 但余额没涨 → 到账已计入，credit 为 0，绝不虚报发放额', async () => {
    const { result } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: 10000 } })
      : jsonResponse({ code: 0, data: 514958 }))
    expect(result.outcome).toBe('claimed')
    expect(result.credit).toBe(0)
    expect(result.message).toBe('今日积分已到账（当前余额 10,000）')
  })

  test('上报时带上本机 deviceId（64 位十六进制，与 joyClawDeviceId 同源）', async () => {
    const amounts = [0, 10000]
    const { calls } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: amounts.shift() } })
      : jsonResponse({ code: 0, data: 10000 }))
    const wake = calls.find((c) => c.url === WAKEUP_URL)
    expect(wake.body.deviceNo).toBe(_internal.joyClawDeviceId())
    expect(wake.body.deviceNo.length).toBe(64)
  })

  test('没有 api 票据 → inactive，且一个请求都不发', async () => {
    const { result, calls } = await runCheckin(() => jsonResponse({ code: 0, data: {} }), async () => ({ type: 'oauth' }))
    expect(result.outcome).toBe('inactive')
    expect(calls.length).toBe(0)
  })

  test('余额查不到 → failed，不假装领到', async () => {
    const { result } = await runCheckin(() => jsonResponse({ code: 500, message: 'boom' }))
    expect(result.outcome).toBe('failed')
    expect(result.message).toBe('查询积分余额失败')
  })

  test('唤起上报失败 → failed，且不再查第二次余额', async () => {
    const { result, calls } = await runCheckin((call) => call.url === AMOUNT_URL
      ? jsonResponse({ code: 0, data: { availablePoints: 1000 } })
      : jsonResponse({ code: 500, message: 'boom' }))
    expect(result.outcome).toBe('failed')
    expect(result.message).toBe('每日积分上报失败')
    expect(calls.filter((c) => c.url === AMOUNT_URL).length).toBe(1)
  })
})

describe('joyClawDeviceId', () => {
  test('是稳定的 64 位十六进制（同机同账号不变）', () => {
    const id = _internal.joyClawDeviceId()
    expect(/^[0-9a-f]{64}$/.test(id)).toBe(true)
    expect(_internal.joyClawDeviceId()).toBe(id)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 积分用完 ≠ 登录失效
//
// 现场（2026-11-25 18:53:59）：当天积分花完后对话接口回
//   HTTP 406 + {"code":401,"data":null,"msg":"账号未登录"}
// 与真正的票据失效**完全同形**。插件原先一律当票据失效，宿主就把账号标成
// 「登录失效」、界面提示「上游拒绝了这个登录态（会话已失效）需要重新登录」；
// 而事实上 5 秒后同一 ptKey 查余额仍然成功（availablePoints = -61.93，负数=欠费）。
//
// 判据只能是余额：余额接口查得动 = 票据有效 ⇒ 这个 401 是「没积分了」。
// ─────────────────────────────────────────────────────────────────────────────

describe('probeExhaustion', () => {
  test('余额为负（欠费）→ 判定用完，并带回负余额', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: { availablePoints: -61.93, arrearAmount: 61.93 } }))
    try {
      const probe = await _internal.probeExhaustion('pt-test-key', 'pin-test')
      expect(probe.exhausted).toBe(true)
      expect(probe.points).toBe(-61.93)
    } finally {
      stub.restore()
    }
  })

  test('余额恰好为 0 → 也算用完', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: { availablePoints: 0 } }))
    try {
      expect((await _internal.probeExhaustion('pt-test-key')).exhausted).toBe(true)
    } finally {
      stub.restore()
    }
  })

  test('还有余额 → 不算用完（说明 401 另有原因，交给登录逻辑处理）', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: { availablePoints: 12000 } }))
    try {
      const probe = await _internal.probeExhaustion('pt-test-key')
      expect(probe.exhausted).toBe(false)
    } finally {
      stub.restore()
    }
  })

  test('余额接口也查不动（票据真失效）→ 返回 null，不改判', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 401, msg: '账号未登录' }))
    try {
      expect(await _internal.probeExhaustion('pt-test-key')).toBeNull()
    } finally {
      stub.restore()
    }
  })

  test('余额接口报错但不带 at → 返回 null', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: {} }))
    try {
      expect(await _internal.probeExhaustion('pt-test-key')).toBeNull()
    } finally {
      stub.restore()
    }
  })
})

describe('积分用完时的出站信号', () => {
  /** 上游：对话接口回 406 + code 401（实测形态）；余额接口照常可用。 */
  const upstream = (points) => (call) => call.url.startsWith(AMOUNT_URL)
    ? jsonResponse({ code: 0, data: { availablePoints: points } })
    : call.url.includes('/getJoyClawUserApiKey')
      ? jsonResponse({ code: 0, data: 'JoyClaw-fake-key' })
      : jsonResponse({ code: 401, data: null, msg: '账号未登录' }, 406)

  async function callThrough(points) {
    const stub = stubFetch(upstream(points))
    try {
      const loader = await _internal.loaderFor('pt-test-key', { maxAttempts: 1 }, 'pin-test')
      const response = await loader.fetch('https://agentrs.jd.com/api/saas/openai-u/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'DeepSeek-V4-Flash', messages: [{ role: 'user', content: 'hi' }] }),
      })
      const body = await response.clone().json().catch(() => null)
      return { response, body, calls: stub.calls }
    } finally {
      stub.restore()
    }
  }

  test('余额为负 → 429 + quota_exceeded（宿主据此判「额度耗尽」，不标登录失效）', async () => {
    const { response, body } = await callThrough(-61.93)
    expect(response.status).toBe(429)
    expect(body.error.code).toBe('quota_exceeded')
    expect(body.error.type).toBe('joyclaw_quota_exhausted')
  })

  test('提示语必须点明「不是登录失效、不用重新登录」，并带重置时间', async () => {
    const { body } = await callThrough(-61.93)
    expect(body.error.message).toContain('积分已用完')
    expect(body.error.message).toContain('不是登录失效')
    expect(body.error.message).toContain('不需要重新登录')
    expect(body.error.message).toContain('-61.93')
    expect(body.resetAt).toBeGreaterThan(Date.now())
  })

  test('retry-after 指向次日 0 点，而不是让宿主几秒后反复重撞', async () => {
    const { response } = await callThrough(-61.93)
    const seconds = Number(response.headers.get('retry-after'))
    const hours = seconds / 3600
    expect(hours).toBeGreaterThan(0)
    expect(hours).toBeLessThanOrEqual(24)
  })

  test('余额正常但上游仍回 401 → 维持登录失效语义，不许误报成额度问题', async () => {
    const { response, body } = await callThrough(12000)
    expect(response.status).toBe(401)
    expect(body?.error?.code).not.toBe('quota_exceeded')
  })

  test('查出用完时只多打一次余额接口，不会反复重试对话接口', async () => {
    const { calls } = await callThrough(-61.93)
    expect(calls.filter((c) => c.url.startsWith(AMOUNT_URL)).length).toBe(1)
    expect(calls.filter((c) => c.url.includes('/chat/completions')).length).toBe(1)
  })
})

describe('usage 卡片：用完时说清楚是额度问题', () => {
  async function usageOf(points) {
    const stub = stubFetch(() => jsonResponse({ code: 0, data: { availablePoints: points } }))
    try {
      const plugin = await JoyClawAuthPlugin({}, {})
      return await plugin.auth.usage(async () => API_AUTH)
    } finally {
      stub.restore()
    }
  }

  test('按套餐日额度 10,000 上报进度：plan / limit / used / amount，窗口不再带 balance', async () => {
    const report = await usageOf(9966.47)
    expect(report.plan).toBe('JoyClaw 免费积分')
    const w = report.windows[0]
    expect(w.limit).toBe(10000)
    expect(w.amount).toBe(33.53)
    expect(w.used).toBeCloseTo(0.3353, 10)
    expect(w.unit).toBe('积分')
    expect(w.balance).toBeUndefined()
  })

  test('余额归零 → 已用 100%；欠费 → 已用超过 100%', async () => {
    expect((await usageOf(0)).windows[0].used).toBe(100)
    const arrears = (await usageOf(-61.93)).windows[0]
    expect(arrears.used).toBeGreaterThan(100)
    expect(arrears.amount).toBe(10061.93)
    expect((await usageOf(5000)).windows[0].used).toBe(50)
  })

  test('欠费时显示「已用完 / 欠费」，并写明不需要重新登录', async () => {
    const report = await usageOf(-61.93)
    expect(report.windows[0].display).toContain('已用完')
    expect(report.windows[0].display).toContain('欠费 61.93')
    expect(report.error).toContain('不需要重新登录')
    // 仍然给出窗口读数：宿主据此渲染额度卡片，而不是把账号判成登录失效
    expect(report.windows[0].used).toBeGreaterThan(100)
  })

  test('有余额时是普通读数，不带「用完」警告', async () => {
    const report = await usageOf(9966.47)
    expect(report.windows[0].display).toBe('剩余 9,966.47 积分')
    expect(report.error).toBeUndefined()
  })

  test('欠费时 used>100：宿主算出 remainingPercent<0 判耗尽，负数要靠这个才能被本地挡住', async () => {
    const report = await usageOf(-61.93)
    expect(report.windows[0].used).toBeGreaterThan(100)
    // 有余额时 used < 100，宿主不会把可用账号判成额度耗尽
    expect((await usageOf(9966.47)).windows[0].used).toBeLessThan(100)
  })

  test('余额查得动 → 上报 renewed，让宿主摘掉误挂的 needsRelogin（否则只能手动重新登录）', async () => {
    // 宿主侧 needsRelogin 是粘性的：只有 expired / renewed 能改，且为 true 时
    // 账号被挡在路由外、余额也不自动刷新 —— 误标一次就等于逼用户重新登录。
    expect((await usageOf(-61.93)).signIn).toBe('renewed')
    expect((await usageOf(9966.47)).signIn).toBe('renewed')
  })

  test('余额查询失败仍按登录失效上报（这条路径不能被改坏）', async () => {
    const stub = stubFetch(() => jsonResponse({ code: 401, msg: '账号未登录' }, 401))
    try {
      const plugin = await JoyClawAuthPlugin({}, {})
      const report = await plugin.auth.usage(async () => API_AUTH)
      expect(report.signIn).toBe('expired')
    } finally {
      stub.restore()
    }
  })
})
