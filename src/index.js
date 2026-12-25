import z from '@deepseek-ai/schemastery'
import { EnvHttpProxyAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici'

export const name = 'fetch-timeouts'
export const inject = []

const DEFAULT_MS = 30 * 60 * 1000

export const Config = z.object({
  headersTimeoutMs: z.number().step(1).min(0).default(DEFAULT_MS),
  bodyTimeoutMs: z.number().step(1).min(0).default(DEFAULT_MS),
  warnIdleTimeout: z.boolean().default(true),
})

/** Node honours HTTP_PROXY and friends only when NODE_USE_ENV_PROXY is set; keep that behaviour. */
export function envProxyAgent(env, options) {
  return env.NODE_USE_ENV_PROXY ? new EnvHttpProxyAgent(options) : undefined
}

/** The same dispatcher, with our timeouts on every request that does not set its own. */
export function withTimeouts(dispatcher, headersTimeout, bodyTimeout) {
  const dispatch = (opts, handler) => dispatcher.dispatch({
    ...opts,
    headersTimeout: opts.headersTimeout ?? headersTimeout,
    bodyTimeout: opts.bodyTimeout ?? bodyTimeout,
  }, handler)
  return new Proxy(dispatcher, { get: (target, key) => key === 'dispatch' ? dispatch : target[key] })
}

/** llm-pi-ai's own stream idle limit. Only real model output resets it; this plugin cannot change it. */
export const DEFAULT_IDLE_MS = 300000
const MAX_TIMER_MS = 2147483647

/** The routes dict in llm-pi-ai's live config, or undefined if it cannot be read. */
function piAiRoutes(descriptors) {
  if (!Array.isArray(descriptors)) return undefined
  const providers = descriptors.find((d) => d?.ns === 'llm-pi-ai')?.value?.providers
  return providers !== null && typeof providers === 'object' ? providers : undefined
}

/** Routes in llm-pi-ai's live config that still use the default stream idle limit. */
export function defaultIdleRoutes(descriptors) {
  return Object.entries(piAiRoutes(descriptors) ?? {})
    .filter(([, route]) => (route?.streamIdleTimeoutMs ?? DEFAULT_IDLE_MS) === DEFAULT_IDLE_MS)
    .map(([name]) => name)
}

/** The value we suggest: the body timeout, so both limits move together. llm-pi-ai rejects 0. */
export function suggestedIdleMs(bodyTimeout) {
  return bodyTimeout > 0 ? Math.min(bodyTimeout, MAX_TIMER_MS) : DEFAULT_MS
}

const yamlKey = (name) => (/^[A-Za-z0-9_.-]+$/.test(name) ? name : JSON.stringify(name))

/** The message for one route. `firedMs` set means the limit just fired. `legacy` is dsh 0.1, which keeps routes in settings.yaml. */
export function idleAdvice(route, suggested, firedMs, legacy = false) {
  const head = firedMs === undefined
    ? `fetch-timeouts: route "${route}" still uses llm-pi-ai's 300 s stream idle limit. If the model sends nothing for longer (a long prompt read or a long compaction), the request fails with "pi-ai stream idle timeout". This plugin cannot raise that limit for you.`
    : `fetch-timeouts: route "${route}" just hit llm-pi-ai's stream idle limit (${firedMs} ms). This plugin cannot raise that limit for you.`
  const where = legacy
    ? [
        `  To fix it, open ~/.dsh/settings.yaml and add one line under this route in your existing "llm-pi-ai:" section.`,
        '    llm-pi-ai:',
        '      providers:',
        `        ${yamlKey(route)}:`,
        `          streamIdleTimeoutMs: ${suggested}`,
      ]
    : [
        `  To fix it, open ~/.dsh/profiles/<profile>/cordis.patch.yml and add one line under this route in your existing "- id: llm-pi-ai" row. If that row is in ~/.dsh/cordis.patch.yml, the file for all profiles, change it there. Do not add a second llm-pi-ai row: it would replace the first one.`,
        '    - id: llm-pi-ai',
        '      config:',
        '        providers:',
        `          ${yamlKey(route)}:`,
        `            streamIdleTimeoutMs: ${suggested}`,
      ]
  const after = legacy ? 'Restart dsh after saving.' : 'dsh picks it up on the next request.'
  return [head, ...where, `  ${after} To hide this message, set warnIdleTimeout: false on fetch-timeouts.`].join('\n')
}

/** What to print when a route hits the limit. `dictRoutes` holds the routes found in the llm-pi-ai dict, if read. */
export function firedAdvice(route, firedMs, { suggested, legacy = false, dictRoutes }) {
  if (firedMs >= suggested) {
    return `fetch-timeouts: route "${route}" hit its stream idle limit (${firedMs} ms) after the model sent nothing for that long. Raise streamIdleTimeoutMs on this route if the model needs longer.`
  }
  if (dictRoutes !== undefined && !dictRoutes.has(route)) {
    return `fetch-timeouts: route "${route}" just hit llm-pi-ai's stream idle limit (${firedMs} ms). This plugin cannot raise that limit for you. Set streamIdleTimeoutMs: ${suggested} in the provider row that declares this route.`
  }
  return idleAdvice(route, suggested, firedMs, legacy)
}

const IDLE_ERROR = /pi-ai stream idle timeout after (\d+)\s*ms/

/** Pass-through llm/stream listener: tells the user the fix the first time each route hits the idle limit. */
export function createIdleWatch({ advise, report }) {
  const told = new Set()
  const check = (route, message) => {
    if (typeof route !== 'string') return
    const hit = IDLE_ERROR.exec(typeof message === 'string' ? message : '')
    if (hit === null || told.has(route)) return
    told.add(route)
    try { report(advise(route, Number(hit[1]))) } catch { /* never break the stream */ }
  }
  return async function* watch(options, next) {
    try {
      for await (const chunk of next()) {
        if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') check(options?.provider, chunk.reason.failure?.message)
        yield chunk
      }
    } catch (error) {
      check(options?.provider, error?.message)
      throw error
    }
  }
}

// stdout carries dsh's answer in headless mode and its protocol with --json, ACP and the SDK, so lines go to stderr.
// A write to a closed stderr pipe (a tee that died) comes back as an 'error' event, which ends dsh when nobody listens.
// Listen only while a line of ours is on its way, so dsh's own writes behave as they do without this plugin.
const swallow = () => {}
let writing = 0
const written = () => { if (--writing === 0) process.stderr.off('error', swallow) }
function print(line) {
  if (writing++ === 0) process.stderr.on('error', swallow)
  // Node reports a failed write to the callback first and emits the error on the next tick, before any setImmediate.
  let once = () => { once = () => {}; setImmediate(written) }
  try { process.stderr.write(`${line}\n`, () => once()) } catch { once = () => {}; written() }
}

export function apply(ctx, config = {}) {
  const headersTimeout = config?.headersTimeoutMs ?? DEFAULT_MS
  const bodyTimeout = config?.bodyTimeoutMs ?? DEFAULT_MS

  // The dsh host keeps plugin logs in memory only; print just this plugin's lines.
  ctx.logger.exporter({
    export: (message) => {
      const line = message.args[0]
      if (typeof line === 'string' && line.startsWith('fetch-timeouts:')) print(line)
    },
  })

  ctx.effect(() => {
    // Node's built-in fetch and npm undici share one global dispatcher. Going through
    // setGlobalDispatcher (not the raw global symbol) keeps Node's fetch compatible.
    // dsh 0.2 installs its own proxy router there before plugins mount, so wrap whatever
    // is installed instead of replacing it.
    const previous = getGlobalDispatcher()
    const own = envProxyAgent(process.env, { headersTimeout, bodyTimeout })
    const agent = withTimeouts(own ?? previous, headersTimeout, bodyTimeout)
    setGlobalDispatcher(agent)
    ctx.logger.info(`fetch-timeouts: headers ${headersTimeout} ms, body ${bodyTimeout} ms (process-wide${own ? ', env proxy' : ''})`)
    return () => {
      // Only step back if nobody installed another dispatcher after us.
      if (getGlobalDispatcher() === agent) setGlobalDispatcher(previous)
      own?.close().catch(() => {})
    }
  }, 'fetch-timeouts: global dispatcher')

  if (config?.warnIdleTimeout === false) return
  const suggested = suggestedIdleMs(bodyTimeout)
  const report = (text) => ctx.logger.info(text)
  let live = true
  let legacy = false        // dsh 0.1: settings service has get() and routes live in settings.yaml
  let dictRoutes            // route names in the llm-pi-ai dict, once read
  ctx.effect(() => () => { live = false }, 'fetch-timeouts: idle check lifetime')

  // Settings mount after this plugin, so read them once the loader has settled every entry.
  // dsh 0.3 exposes the root through a well-known symbol, dsh 0.2 as ctx.root.
  const root = ctx[Symbol.for('cordis.root')] ?? ctx.root
  let settled
  try { settled = root?.loader?.await?.() } catch { /* no startup check */ }
  if (settled !== undefined) {
    Promise.resolve(settled).then(() => {
      if (!live) return
      let descriptors
      try {
        const settings = ctx.get('settings')
        legacy = typeof settings?.get === 'function'
        descriptors = settings?.describe?.()
      } catch { return }
      const routes = piAiRoutes(descriptors)
      if (routes !== undefined) dictRoutes = new Set(Object.keys(routes))
      // A suggestion at or below the default would lower the limit, so say nothing then.
      if (suggested <= DEFAULT_IDLE_MS) return
      for (const route of defaultIdleRoutes(descriptors)) report(idleAdvice(route, suggested, undefined, legacy))
    }).catch(() => {})
  }

  const advise = (route, firedMs) => {
    // Read again: dsh applies a route that was added on the Models page without a restart.
    try {
      const routes = piAiRoutes(ctx.get('settings')?.describe?.())
      if (routes !== undefined) dictRoutes = new Set(Object.keys(routes))
    } catch { /* keep what was read at startup */ }
    return firedAdvice(route, firedMs, { suggested, legacy, dictRoutes })
  }
  ctx.effect(() => ctx.on('llm/stream', createIdleWatch({ advise, report })), 'fetch-timeouts: idle limit watch')
}
