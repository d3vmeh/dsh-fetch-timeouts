# dsh-fetch-timeouts

Raises Node's HTTP timeouts for the whole [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) process, so a slow local model is not cut off after 5 minutes of silence. It also tells you which routes still have dsh's own 5-minute stream idle limit, which no plugin can raise, and the line to add for each one.

Tested on dsh 0.1.1, 0.2.2 and 0.3.0.

## Which error do you have?

| You see | What fired | Fix |
|---|---|---|
| `terminated`, `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT`, or `Request timed out.` after 5 minutes with no data | Node's HTTP client (undici) | Install this plugin. |
| `pi-ai stream idle timeout after 300000ms` | dsh's stream idle limit on that route | Add `streamIdleTimeoutMs` to the route (see [below](#the-second-5-minute-limit)). This plugin prints the exact line. |
| `Request timed out.` at 10:00, with this plugin installed | the OpenAI SDK's timer for the first response headers | Add `timeoutMs` to the route, next to `streamIdleTimeoutMs`. |
| `/compact` stops after 5 minutes with `This operation was aborted`, only in the DeepSeek Harness desktop app | the desktop app's own internal forwarder | No plugin can reach it. Open the same session in `dsh web` in a browser and run `/compact` there. |

## Install

In the desktop app, or on dsh 0.3, open the Plugins page and install `dsh-fetch-timeouts` by name. Or from a terminal:

```
dsh plugin --profile web add dsh-fetch-timeouts
```

Use the profile you run (`web` for `dsh web`, `headless` for scripts). Restart dsh. One line confirms it at startup:

```
fetch-timeouts: headers 1800000 ms, body 1800000 ms (process-wide)
```

The desktop app has no terminal. There you can see these lines with `/logs` if you also install [dsh-logbook](https://github.com/d3vmeh/dsh-logbook).

The defaults raise both timeouts to 30 minutes. To change them, add a row to `~/.dsh/profiles/<profile>/cordis.patch.yml` (the profile is `desktop` for the desktop app). A new file ends with a line that is only `[]`. Replace that line, because dsh won't start if there is anything after it.

```yaml
- id: fetch-timeouts
  config:
    headersTimeoutMs: 3600000   # time allowed before response headers arrive; 0 disables
    bodyTimeoutMs: 3600000      # time allowed between body chunks; 0 disables
    warnIdleTimeout: true       # print the stream idle limit messages described below
```

## The problem it fixes

Node's built-in `fetch`, which dsh's model adapters use, gives up when a server sends no response headers for 300 seconds, or no body bytes for 300 seconds. dsh has no setting for those two timers, and dsh 0.3 still leaves them at 300 seconds.

Servers that stay silent that long include Ollama and LM Studio while a model thinks or generates a large tool call (for example the whole contents of a file for `write`), and any backend that does not send keepalive pings. llama.cpp's `llama-server` sends a ping every 30 seconds by default, which keeps this timer alive, so llama.cpp users usually only need the next section.

## The second 5-minute limit

dsh's llm-pi-ai adapter has its own watchdog, `streamIdleTimeoutMs`, 300000 ms by default. It restarts only when the model sends actual output. Keepalive pings do not count, so a long prompt read or a long compaction can trip it even on llama.cpp. The error is `pi-ai stream idle timeout after 300000ms`.

A plugin cannot change this value while dsh runs, and this one never edits your files. It prints messages in the terminal where dsh runs:

- Once dsh has started, one message for each llm-pi-ai route still at the default, with the line to add. This happens when `bodyTimeoutMs` is above 5 minutes, which it is by default.
- If a route hits the limit anyway, a message right then, once per route until dsh restarts. This works for normal turns and for compaction. If the route's limit was already raised, the message only says it fired.

The fix is one line under the route in your **existing** llm-pi-ai row. Do not add a second `- id: llm-pi-ai` row with only this line: dsh would use it in place of the first one, and the route would lose its `baseURL` and models. The plugin suggests the same value as `bodyTimeoutMs`, or 30 minutes if `bodyTimeoutMs` is 0.

On dsh 0.2 and 0.3, in `~/.dsh/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: llm-pi-ai
  config:
    providers:
      ollama:                          # your route name
        baseURL: http://127.0.0.1:11434/v1
        # ...your other lines stay as they are...
        streamIdleTimeoutMs: 1800000   # add this line
```

dsh picks up the change on the next request.

On dsh 0.1, the same line goes in `~/.dsh/settings.yaml`, under `llm-pi-ai:`, then `providers:`, then your route. Restart dsh after saving.

A route declared in its own provider row (a `@deepseek-ai/dsh-llm-pi-ai/provider` row, usually in `~/.dsh/cordis.patch.yml`) gets no startup message. If it hits the limit, the plugin tells you to set `streamIdleTimeoutMs` in that row.

To turn the messages off, set `warnIdleTimeout: false` on `fetch-timeouts`.

## What you should know

- It is process-wide. Every `fetch` that uses Node's global dispatcher (model calls, web search, HTTP MCP servers, cloud providers) gets the same longer limits. `web_fetch` is not affected because it builds its own per-request agent. A dead connection therefore takes up to the configured time to be noticed, and once you have raised `streamIdleTimeoutMs` as well, nothing else stops a model server that hangs. Reasonable on a single-user machine; think twice on a shared host.
- It works by wrapping Node's global fetch dispatcher so every request gets your timeouts. Whatever dispatcher was installed before keeps doing the routing, so the proxy that dsh 0.2 and later set up from `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` keeps working. If `NODE_USE_ENV_PROXY` is set, the plugin uses undici's proxy-aware agent instead, as it did in 0.1.0. On dsh 0.2 and later you do not need that variable, and setting it swaps dsh's proxy rules for undici's, which differ slightly (for example on loopback addresses other than 127.0.0.1).
- Tested on Node 22 and 24 with undici 8 (undici 8 requires Node 22.19 or newer). Confirmed by a user on Windows with Ollama on a 20 minute file write (discussion #4518).
- Loading the plugin's `undici` dependency already swaps Node's default dispatcher for undici's own (same 300 second defaults); the plugin then applies your timeouts. undici only installs its default when no global dispatcher exists yet, so another plugin loading undici later cannot replace the plugin's wrapper. Unloading the plugin puts back the dispatcher it wrapped.
- The stream idle messages only read dsh's settings. They never write to them.

## License

MIT
