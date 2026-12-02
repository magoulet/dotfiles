---
name: opencode-go-models
description: Compare opencode-go models by intelligence, monthly quota, price, and context window. Use when the user asks which opencode-go / OpenCode Go model is best, smartest, cheapest, or most usable for a task, or asks what models are available on the Go plan.
---

# opencode-go model intelligence and quota

The `opencode_go_models` tool lists the live opencode-go catalog joined with
OpenRouter intelligence benchmarks, plus each model's subscription allowance.

## When to use it

- "which opencode-go model should I use"
- "what's the smartest model on the Go plan"
- "cheapest opencode-go model with a 1M context"
- "which model can I actually use all month"
- any question about the opencode-go / OpenCode Go model list

## Intelligence alone is misleading

Monthly allowance varies by up to **300x** across the Go catalog. The
highest-scoring models have the smallest buckets, so ranking by `Score` alone
recommends models that are unusable for sustained work.

Always pair a capability question with a capacity question. Pass `minTokens`
when the user needs ongoing usage rather than a one-off hard task.

## Parameters

| Param | Values | Meaning |
|---|---|---|
| `sort` | `intelligence` (default), `price`, `context`, `name` | Ordering |
| `filter` | `all` (default), `free`, `paid`, `reasoning`, `tools` | Row filter |
| `minTokens` | number | Keep only models with at least this many **millions of output tokens per month**. Free and allowance-less models are always kept. |
| `plan` | `go` (default), `go-plus`, `go-teams` | Which allowance column to read |
| `limit` | number | Max rows |

## What the score means

| Source | Meaning |
|---|---|
| `AA` | Artificial Analysis intelligence index, published directly by OpenRouter. Authoritative. |
| `elo` | Estimated from mean design_arena ELO, calibrated onto the same 0-100 scale as the AA index (linear fit across all OpenRouter models publishing both, R² ≈ 0.79). Approximate; shown with `~` in the TUI. |

Rows with no score have no OpenRouter benchmark data yet. Treat those as
unranked, not as weak.

## What the quota columns mean

- `Quota` — the model's monthly usage allowance on the selected plan. Console
  documents this as a usage limit per plan; the unit is not published. Treat the
  number as relative, not as a currency.
- `Mtok/mo` — **derived capacity**: `Quota` ÷ output price, i.e. how many
  millions of output tokens that allowance buys. This is the comparable number.
  `free` means the model costs nothing per token.

## Reading the output

- `In`/`Out` are USD per million tokens (input/output). `free` means $0.
- `Ctx` is the context window.
- `OR model` is the OpenRouter id the benchmark came from. A `-` means no
  OpenRouter counterpart was found, so no benchmark score is available.
- Match quality varies: `canonical` is an exact id match, `vendor-alias` means
  only the vendor namespace differed, `fuzzy(...)` means the match was made by
  stripping a variant suffix. Fuzzy matches are the least certain.

## Account-wide usage

The header line reports live Go consumption across three windows (5h rolling,
weekly, monthly) with reset times. **This is account-wide, not per-model.** The
upstream endpoint ignores model filters, so it cannot tell you how much of one
model's allowance you have spent.

This line refreshes on every call; the model catalog is cached for 6 hours.

## Quantify your own usage: `/go-usage`

`/go-usage [YYYY-MM|all]` reconstructs per-model consumption from pi's own
session files, which record exact tokens and list-price cost per message along
with the provider. This is the only way to get per-model burn, because upstream
refuses to provide it.

| Column | Meaning |
|---|---|
| `Reqs` | Assistant messages sent to that model. A request-count proxy, not a limit. |
| `Tokens` | Input + output + cache read + cache write. |
| `Spent$` | List-price cost. |
| `Allow$` | That model's monthly allowance. |
| `%Bucket` | `Spent$ ÷ Allow$`. How much of that model's quota you have consumed. |

Use **dollars for consumption** (the quota's own unit) and **tokens for capacity**
(how much work fits). Comparing dollars *across* models is meaningless because
the same dollars buy very different token volumes. Comparing each model's dollars
to its *own* allowance is exactly correct.

## The `/go-models` command

`/go-models` opens the same list as an interactive picker in the TUI. Accepts a
sort key and a capacity filter:

```
/go-models price
/go-models minTokens=50
```

## Caveats

- Benchmarks come from OpenRouter, not from OpenCode. OpenCode Go routes to the
  same underlying models, but a Go alias may be a differently-quantized or
  differently-configured build than the OpenRouter listing.
- Allowances are temporary and promotional in places. Console lists expiry dates
  per model, and early-usage tuning means limits can change.
- The Go plan has no Claude Sonnet or Opus. Claude Haiku 5.5 is the strongest
  Anthropic model in the tier.
