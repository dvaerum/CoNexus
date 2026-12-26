import { test } from "node:test"
import assert from "node:assert/strict"
import { createLogger, errorCode, redacting, silent, type Fields, type Level, type Sink } from "./log.ts"

const capture = () => {
  const lines: Array<{ level: Level; message: string; fields: Fields }> = []
  const sink: Sink = (level, message, fields) => void lines.push({ level, message, fields })
  return { lines, sink }
}

test("each level reaches the sink with its message and fields", () => {
  const { lines, sink } = capture()
  const log = createLogger(sink)
  log.debug("d")
  log.info("i", { a: 1 })
  log.warn("w", { b: "x", c: true })
  log.error("e")
  assert.deepEqual(
    lines.map((l) => [l.level, l.message, l.fields]),
    [["debug", "d", {}], ["info", "i", { a: 1 }], ["warn", "w", { b: "x", c: true }], ["error", "e", {}]],
  )
})

test("with() adds fields to every later line, and a line's own field wins", () => {
  const { lines, sink } = capture()
  const log = createLogger(sink).with({ connection: "dir:/a", n: 1 })
  log.with({ extra: "y" }).info("m", { n: 2 })
  assert.deepEqual(lines[0]!.fields, { connection: "dir:/a", n: 2, extra: "y" })
})

test("the silent logger drops everything", () => {
  silent.error("nothing happens")
})

test("redacting replaces a secret in the message and in any string field", () => {
  const { lines, sink } = capture()
  const out = redacting(sink, () => ["tok-SECRET-0123456789"])
  out("warn", "failed for tok-SECRET-0123456789", { endpoint: "http://h/?k=tok-SECRET-0123456789&x=1", port: 80, ok: false, none: undefined })
  assert.deepEqual(lines[0], {
    level: "warn",
    message: "failed for [redacted]",
    fields: { endpoint: "http://h/?k=[redacted]&x=1", port: 80, ok: false, none: undefined },
  })
})

test("redacting reads the secrets for every line, so a token added later is covered", () => {
  const { lines, sink } = capture()
  const secrets: string[] = []
  const out = redacting(sink, () => secrets)
  out("info", "before abcdefghij", {})
  secrets.push("abcdefghij")
  out("info", "after abcdefghij", {})
  assert.deepEqual(lines.map((l) => l.message), ["before abcdefghij", "after [redacted]"])
})

test("a short secret is left alone: replacing it would mangle ordinary text", () => {
  const { lines, sink } = capture()
  redacting(sink, () => ["t1"])("info", "status t1 at port 8080", {})
  assert.equal(lines[0]!.message, "status t1 at port 8080")
})

test("a field named like a token or a message body never carries its value", () => {
  const { lines, sink } = capture()
  redacting(sink, () => [])("info", "m", { token: "abc", Authorization: "Bearer abc", body: "hello", text: "hi", content: "c", bytes: 5, missing: undefined })
  assert.deepEqual(lines[0]!.fields, { token: "[redacted]", Authorization: "[redacted]", body: "[redacted]", text: "[redacted]", content: "[redacted]", bytes: 5, missing: undefined })
})

test("errorCode names why a request failed without quoting it", () => {
  assert.equal(errorCode(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })), "ECONNREFUSED")
  assert.equal(errorCode(Object.assign(new TypeError("ECONNREFUSED: Unable to connect."), { code: "ECONNREFUSED" })), "ECONNREFUSED", "Bun")
  assert.equal(errorCode(Object.assign(new TypeError("fetch failed"), { cause: { errors: [{ code: "ECONNREFUSED" }] } })), "ECONNREFUSED", "localhost resolves to several addresses")
  assert.equal(errorCode(new RangeError("x")), "RangeError")
  assert.equal(errorCode("a string"), "unknown")
  assert.equal(errorCode(undefined), "unknown")
})
