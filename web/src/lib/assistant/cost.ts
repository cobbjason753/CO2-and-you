// Rough cost estimate for the admin pages (list prices in USD per million tokens, standard speed).
// For billing, use the Anthropic Console; this is only to spot unusually expensive chats.
const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
}

export type TokenTotals = { input_tokens: number | string; output_tokens: number | string; cache_read_tokens: number | string; cache_write_tokens: number | string }

/** Estimated USD, or null for a model not in the table. */
export function estimateCost(model: string, t: TokenTotals): number | null {
  const p = PRICES[model]
  if (!p) return null
  return (Number(t.input_tokens) * p.input + Number(t.output_tokens) * p.output + Number(t.cache_read_tokens) * p.cacheRead + Number(t.cache_write_tokens) * p.cacheWrite) / 1e6
}

export const fmtUsd = (n: number | null) => (n == null ? '—' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`)
