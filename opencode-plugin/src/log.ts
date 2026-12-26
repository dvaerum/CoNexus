// Logger port (ADR-0034). Pure: the host wiring decides where lines go (OpenCode's own log), so the
// connection runtime and the delivery client never touch a framework or `console`.

export type Level = "debug" | "info" | "warn" | "error"
export type Fields = Readonly<Record<string, string | number | boolean | undefined>>
export type Sink = (level: Level, message: string, fields: Fields) => void

export type Logger = {
  [L in Level]: (message: string, fields?: Fields) => void
} & {
  /** A logger whose lines all carry these fields as well. */
  with(fields: Fields): Logger
}

export function createLogger(sink: Sink, base: Fields = {}): Logger {
  const at = (level: Level) => (message: string, fields?: Fields) => sink(level, message, { ...base, ...fields })
  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    with: (fields) => createLogger(sink, { ...base, ...fields }),
  }
}

export const silent: Logger = createLogger(() => {})

/** Shorter values are not treated as secrets: replacing them would mangle ordinary text. */
const MIN_SECRET_LENGTH = 8
const REDACTED = "[redacted]"
// Field names that must never carry a value: a token or a message body has no business in a log line.
const SENSITIVE_KEY = /token|authorization|secret|password|credential|body|text|content/i

/**
 * A sink that cannot leak the secrets `secrets()` returns (read per line, so a token added later is
 * covered), nor any value under a field name that suggests a token or a message body.
 */
export function redacting(sink: Sink, secrets: () => Iterable<string>): Sink {
  const scrub = (value: string): string => {
    let out = value
    for (const secret of secrets()) if (secret.length >= MIN_SECRET_LENGTH) out = out.split(secret).join(REDACTED)
    return out
  }
  return (level, message, fields) => {
    const clean: Record<string, string | number | boolean | undefined> = {}
    for (const [key, value] of Object.entries(fields)) {
      clean[key] = SENSITIVE_KEY.test(key) && value !== undefined ? REDACTED : typeof value === "string" ? scrub(value) : value
    }
    sink(level, scrub(message), clean)
  }
}

/** Why a `fetch` or stream call failed, without the request: `ECONNREFUSED`, `ENOTFOUND`, `TimeoutError`... */
export function errorCode(e: unknown): string {
  // Bun (OpenCode's runtime) sets the code on the error itself, Node on its `cause`.
  const own = (e as { code?: unknown } | undefined)?.code
  if (typeof own === "string") return own
  const cause = (e as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } } | undefined)?.cause
  if (typeof cause?.code === "string") return cause.code
  // `localhost` resolves to several addresses, and fetch then wraps one failure per address.
  const first = cause?.errors?.[0]?.code
  if (typeof first === "string") return first
  if (e instanceof Error) return e.name
  return "unknown"
}
