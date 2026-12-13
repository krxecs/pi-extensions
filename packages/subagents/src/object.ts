export const isObjectLike = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export const isJsonNumber = (value: number): boolean =>
  Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));

export function validateJsonNumbersAndDepth(
  value: unknown,
  maxDepth = 128,
): { ok: true } | { ok: false; reason: "number" | "depth" } {
  const pending = [{ value, depth: 0 }];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    if (typeof current.value === "number") {
      if (!isJsonNumber(current.value)) return { ok: false, reason: "number" };
      continue;
    }
    if (current.value === null || typeof current.value !== "object" || seen.has(current.value))
      continue;
    if (current.depth >= maxDepth) return { ok: false, reason: "depth" };
    seen.add(current.value);
    for (const nested of Object.values(current.value))
      pending.push({ value: nested, depth: current.depth + 1 });
  }
  return { ok: true };
}
