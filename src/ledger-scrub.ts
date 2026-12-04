const BLANK = new Set(["content", "text", "displayName", "username", "globalName", "nick", "name", "custom", "url", "title", "description"]);
const DROP = new Set(["avatarUrl", "avatar", "picture"]);
const KEPT_WHOLE = new Set(["room", "emoji"]);
const ID = /^(?:\d+|[0-9a-f]{17,128})$/;

function clean(value: unknown, key: string, changed: { value: boolean }): unknown {
  if (typeof value === "string") {
    if (value === "") return value;
    if (DROP.has(key)) { changed.value = true; return null; }
    if (BLANK.has(key) || /\s/.test(value) || (key === "mentions" && !ID.test(value))) { changed.value = true; return ""; }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => clean(item, key, changed));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) out[name] = KEPT_WHOLE.has(name) && item !== null && typeof item === "object" ? item : clean(item, name, changed);
  return out;
}

export function scrubPayload(payload: Record<string, unknown>): { payload: Record<string, unknown>; changed: boolean } {
  const changed = { value: false };
  const out = clean(payload, "", changed) as Record<string, unknown>;
  return changed.value ? { payload: out, changed: true } : { payload, changed: false };
}
