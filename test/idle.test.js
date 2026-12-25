import { afterEach, describe, expect, it, vi } from 'vitest'
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici'
import { Config, DEFAULT_IDLE_MS, apply, createIdleWatch, defaultIdleRoutes, firedAdvice, idleAdvice, suggestedIdleMs } from '../src/index.js'

// apply() installs a global dispatcher; put the original back after each test.
const original = getGlobalDispatcher()
afterEach(() => { setGlobalDispatcher(original) })

const piAi = (providers) => [{ ns: 'web', value: {} }, { ns: 'llm-pi-ai', value: { providers } }]

describe('Config.warnIdleTimeout', () => {
  it('defaults to true and accepts false', () => {
    expect(Config({}).warnIdleTimeout).toBe(true)
    expect(Config({ warnIdleTimeout: false }).warnIdleTimeout).toBe(false)
  })
})

describe('defaultIdleRoutes', () => {
  it('lists routes at 300000 or with no value, in config order', () => {
    const d = piAi({
      a: { baseURL: 'http://127.0.0.1:8080/v1', streamIdleTimeoutMs: 300000 },
      b: { baseURL: 'http://127.0.0.1:8081/v1', streamIdleTimeoutMs: 1800000 },
      c: { baseURL: 'http://10.0.0.2:11434/v1' },
    })
    expect(defaultIdleRoutes(d)).toEqual(['a', 'c'])
  })
  it('returns [] when there is no llm-pi-ai entry, no providers, or bad input', () => {
    expect(defaultIdleRoutes([{ ns: 'web', value: {} }])).toEqual([])
    expect(defaultIdleRoutes([{ ns: 'llm-pi-ai', value: {} }])).toEqual([])
    expect(defaultIdleRoutes(undefined)).toEqual([])
    expect(defaultIdleRoutes('nope')).toEqual([])
    expect(defaultIdleRoutes(piAi({ x: null }))).toEqual(['x'])
  })
  it('exports the llm-pi-ai default', () => {
    expect(DEFAULT_IDLE_MS).toBe(300000)
  })
})

describe('suggestedIdleMs', () => {
  it('uses the body timeout', () => {
    expect(suggestedIdleMs(1800000)).toBe(1800000)
    expect(suggestedIdleMs(3600000)).toBe(3600000)
  })
  it('falls back to 30 minutes when the body timeout is disabled', () => {
    expect(suggestedIdleMs(0)).toBe(1800000)
  })
  it('clamps to the largest timer llm-pi-ai accepts', () => {
    expect(suggestedIdleMs(9e12)).toBe(2147483647)
  })
})

describe('idleAdvice', () => {
  it('startup form names the route, the error, the one line to add and the off switch', () => {
    const text = idleAdvice('pin', 1800000)
    expect(text.startsWith('fetch-timeouts: ')).toBe(true)
    expect(text).toContain('route "pin"')
    expect(text).toContain('pi-ai stream idle timeout')
    expect(text).toContain('existing "- id: llm-pi-ai" row')
    expect(text).toContain('          pin:\n            streamIdleTimeoutMs: 1800000')
    expect(text).toContain('warnIdleTimeout: false')
    expect(text).toContain('dsh picks it up on the next request.')
  })
  it('dsh 0.1 form points at settings.yaml and its llm-pi-ai section', () => {
    const text = idleAdvice('pin', 1800000, undefined, true)
    expect(text).toContain('~/.dsh/settings.yaml')
    expect(text).toContain('existing "llm-pi-ai:" section')
    expect(text).toContain('    llm-pi-ai:\n      providers:\n        pin:\n          streamIdleTimeoutMs: 1800000')
    expect(text).not.toContain('cordis.patch.yml')
    expect(text).toContain('Restart dsh after saving.')
  })
  it('quotes a route name that is not a plain YAML key', () => {
    expect(idleAdvice('my:route #1', 1800000)).toContain('          "my:route #1":\n            streamIdleTimeoutMs: 1800000')
    expect(idleAdvice('llama.cpp-local_2', 1800000)).toContain('          llama.cpp-local_2:\n')
  })
  it('fired form says the limit was just hit and how long it was', () => {
    const text = idleAdvice('pin', 1800000, 300000)
    expect(text).toContain('route "pin" just hit')
    expect(text).toContain('300000 ms')
    expect(text).toContain('streamIdleTimeoutMs: 1800000')
  })
})

const idleFinish = (ms) => ({ type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: `pi-ai stream idle timeout after ${ms}ms` } } })
async function* chunks(...list) { for (const c of list) yield c }
async function drain(iterable) { const out = []; for await (const c of iterable) out.push(c); return out }

describe('firedAdvice', () => {
  it('gives the one-line fix for a dict route below the suggested value', () => {
    const text = firedAdvice('pin', 300000, { suggested: 1800000, dictRoutes: new Set(['pin']) })
    expect(text).toContain('route "pin" just hit')
    expect(text).toContain('streamIdleTimeoutMs: 1800000')
  })
  it('gives the fix when the routes are unknown (settings not read)', () => {
    expect(firedAdvice('pin', 300000, { suggested: 1800000 })).toContain('streamIdleTimeoutMs: 1800000')
  })
  it('does not repeat the fix for a route already at or above the suggested value', () => {
    const text = firedAdvice('pin', 1800000, { suggested: 1800000, dictRoutes: new Set(['pin']) })
    expect(text).toContain('route "pin" hit its stream idle limit (1800000 ms)')
    expect(text).not.toContain('add one line')
  })
  it('never suggests lowering the limit when bodyTimeoutMs is below 5 minutes', () => {
    const text = firedAdvice('pin', 300000, { suggested: 120000, dictRoutes: new Set(['pin']) })
    expect(text).not.toContain('streamIdleTimeoutMs: 120000')
    expect(text).not.toContain('add one line')
  })
  it('points a route from a provider row at that row', () => {
    const text = firedAdvice('row-route', 300000, { suggested: 1800000, dictRoutes: new Set(['pin']) })
    expect(text).toContain('provider row that declares this route')
    expect(text).not.toContain('- id: llm-pi-ai')
  })
  it('uses the settings.yaml form on dsh 0.1', () => {
    expect(firedAdvice('pin', 300000, { suggested: 1800000, legacy: true, dictRoutes: new Set(['pin']) })).toContain('~/.dsh/settings.yaml')
  })
})

describe('createIdleWatch', () => {
  it('passes every chunk through unchanged', async () => {
    const report = vi.fn()
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report })
    const list = [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }, { type: 'finish', reason: { kind: 'stop' } }]
    expect(await drain(watch({ provider: 'pin' }, () => chunks(...list)))).toEqual(list)
    expect(report).not.toHaveBeenCalled()
  })
  it('reports an idle-timeout finish once per route, still yielding it', async () => {
    const report = vi.fn()
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report })
    const out = await drain(watch({ provider: 'pin' }, () => chunks(idleFinish(300000))))
    expect(out).toEqual([idleFinish(300000)])
    await drain(watch({ provider: 'pin' }, () => chunks(idleFinish(300000))))
    await drain(watch({ provider: 'other' }, () => chunks(idleFinish(300000))))
    expect(report).toHaveBeenCalledTimes(2)
    expect(report.mock.calls[0][0]).toContain('route "pin" just hit')
    expect(report.mock.calls[1][0]).toContain('route "other" just hit')
  })
  it('ignores other errors', async () => {
    const report = vi.fn()
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report })
    await drain(watch({ provider: 'pin' }, () => chunks({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', message: 'terminated' } } })))
    await drain(watch({ provider: 'pin' }, () => chunks({ type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'x' } } })))
    expect(report).not.toHaveBeenCalled()
  })
  it('reports a thrown idle timeout (older dsh) and rethrows it', async () => {
    const report = vi.fn()
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report })
    const error = new Error('pi-ai stream idle timeout after 300000ms')
    async function* throwing() { throw error }
    await expect(drain(watch({ provider: 'pin' }, throwing))).rejects.toBe(error)
    expect(report).toHaveBeenCalledTimes(1)
  })
  it('skips requests without a route name', async () => {
    const report = vi.fn()
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report })
    await drain(watch({}, () => chunks(idleFinish(300000))))
    expect(report).not.toHaveBeenCalled()
  })
  it('never lets a failing reporter break the stream', async () => {
    const watch = createIdleWatch({ advise: (r, ms) => idleAdvice(r, 1800000, ms), report: () => { throw new Error('boom') } })
    expect(await drain(watch({ provider: 'pin' }, () => chunks(idleFinish(300000))))).toEqual([idleFinish(300000)])
  })
})

function wiredCtx({ descriptors, rootKey = 'symbol', describeThrows = false, legacy = false } = {}) {
  const listeners = {}
  const disposers = []
  let settle
  const loader = { await: () => new Promise((r) => { settle = r }) }
  const settings = { describe: () => { if (describeThrows) throw new Error('no'); return descriptors } }
  if (legacy) settings.get = () => undefined
  const ctx = {
    effect: (setup) => { disposers.push(setup()) },
    on: (name, fn) => { listeners[name] = fn; return () => { delete listeners[name] } },
    get: (name) => (name === 'settings' && descriptors !== undefined ? settings : undefined),
    logger: { info: vi.fn(), exporter: vi.fn() },
  }
  if (rootKey === 'symbol') ctx[Symbol.for('cordis.root')] = { loader }
  if (rootKey === 'root') ctx.root = { loader }
  return { ctx, listeners, settle: async () => { settle?.(); await new Promise((r) => setTimeout(r, 0)) },
    dispose: () => { for (const d of disposers.splice(0)) d?.() },
    lines: () => ctx.logger.info.mock.calls.map((c) => c[0]) }
}

describe('apply: idle limit warnings', () => {
  const routes = piAi({ pin: { streamIdleTimeoutMs: 300000 }, ok: { streamIdleTimeoutMs: 1800000 } })

  it('warns once per default route after the loader settles (0.3 root symbol)', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, { bodyTimeoutMs: 3600000 })
    expect(w.lines().some((l) => l.includes('route "pin"'))).toBe(false)
    await w.settle()
    const warned = w.lines().filter((l) => l.includes('stream idle limit'))
    expect(warned).toHaveLength(1)
    expect(warned[0]).toContain('route "pin" still uses')
    expect(warned[0]).toContain('streamIdleTimeoutMs: 3600000')
    w.dispose()
  })
  it('finds the loader through ctx.root on dsh 0.2', async () => {
    const w = wiredCtx({ descriptors: routes, rootKey: 'root' })
    apply(w.ctx, {})
    await w.settle()
    expect(w.lines().filter((l) => l.includes('route "pin" still uses'))).toHaveLength(1)
    w.dispose()
  })
  it('uses the settings.yaml form on dsh 0.1 (settings service has get) for both messages', async () => {
    const w = wiredCtx({ descriptors: routes, legacy: true })
    apply(w.ctx, {})
    await w.settle()
    await drain(w.listeners['llm/stream']({ provider: 'pin' }, () => chunks(idleFinish(300000))))
    const both = w.lines().filter((l) => l.includes('stream idle limit'))
    expect(both).toHaveLength(2)
    for (const l of both) expect(l).toContain('~/.dsh/settings.yaml')
    w.dispose()
  })
  it('skips the startup message when bodyTimeoutMs is not above 5 minutes', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, { bodyTimeoutMs: 120000 })
    await w.settle()
    expect(w.lines().some((l) => l.includes('still uses'))).toBe(false)
    w.dispose()
  })
  it('points a fired route that is not in the providers dict at its provider row', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, {})
    await w.settle()
    await drain(w.listeners['llm/stream']({ provider: 'row-route' }, () => chunks(idleFinish(300000))))
    expect(w.lines().filter((l) => l.includes('provider row that declares this route'))).toHaveLength(1)
    w.dispose()
  })
  it('knows a route that was added on the Models page after dsh started', async () => {
    const descriptors = piAi({ pin: { streamIdleTimeoutMs: 1800000 } })
    const w = wiredCtx({ descriptors })
    apply(w.ctx, {})
    await w.settle()
    descriptors[1].value.providers.lmstudio = {}
    await drain(w.listeners['llm/stream']({ provider: 'lmstudio' }, () => chunks(idleFinish(300000))))
    const told = w.lines().filter((l) => l.includes('route "lmstudio" just hit'))
    expect(told).toHaveLength(1)
    expect(told[0]).toContain('lmstudio:\n            streamIdleTimeoutMs: 1800000')
    expect(told[0]).not.toContain('provider row that declares this route')
    w.dispose()
  })
  it('says that the row can also be in the patch file for all profiles', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, {})
    await w.settle()
    expect(w.lines().find((l) => l.includes('route "pin" still uses'))).toContain('~/.dsh/cordis.patch.yml')
    w.dispose()
  })
  it('survives a loader whose await throws synchronously', () => {
    const w = wiredCtx({ descriptors: routes })
    w.ctx[Symbol.for('cordis.root')].loader.await = () => { throw new Error('sync') }
    expect(() => apply(w.ctx, {})).not.toThrow()
    w.dispose()
  })
  it('stays quiet without a settings service, without a loader, or when describe throws', async () => {
    for (const opts of [{ descriptors: undefined }, { descriptors: routes, rootKey: 'none' }, { descriptors: routes, describeThrows: true }]) {
      const w = wiredCtx(opts)
      apply(w.ctx, {})
      await w.settle()
      expect(w.lines().some((l) => l.includes('stream idle limit'))).toBe(false)
      w.dispose()
    }
  })
  it('does nothing when warnIdleTimeout is false', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, { warnIdleTimeout: false })
    await w.settle()
    expect(w.lines().some((l) => l.includes('stream idle limit'))).toBe(false)
    expect(w.listeners['llm/stream']).toBeUndefined()
    w.dispose()
  })
  it('does not warn if disposed before the loader settles', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, {})
    w.dispose()
    await w.settle()
    expect(w.lines().some((l) => l.includes('stream idle limit'))).toBe(false)
  })
  it('registers the llm/stream watch and reports a fired limit', async () => {
    const w = wiredCtx({ descriptors: routes })
    apply(w.ctx, {})
    const out = await drain(w.listeners['llm/stream']({ provider: 'pin' }, () => chunks(idleFinish(300000))))
    expect(out).toEqual([idleFinish(300000)])
    expect(w.lines().filter((l) => l.includes('route "pin" just hit'))).toHaveLength(1)
    w.dispose()
  })
})
