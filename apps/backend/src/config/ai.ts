/**
 * AI spend controls.
 *
 * Context: an unauthenticated `/api/ai-search` called Claude on every request,
 * behind nothing but a 1000-req/15-min general limiter. Combined with an API
 * key that had leaked into a committed log file, this cost ~$100 in 24 hours —
 * spent on a model this codebase never asks for.
 *
 * Three independent controls, so no single mistake can repeat that:
 *
 *   1. AI is OFF unless explicitly enabled. Default-deny, not default-allow.
 *   2. Only cheap models may be requested. The allowlist is hardcoded — not
 *      env-driven — so a mis-set environment variable cannot select an
 *      expensive model.
 *   3. Every call goes through `createMessage()`, which pins the model and caps
 *      max_tokens. Callers cannot pass a model at all.
 *
 * Never call the Anthropic SDK directly elsewhere in this codebase.
 */
import { wellFormed } from '../utils/text.js';
import Anthropic from '@anthropic-ai/sdk';
import { prisma } from '@propgroup/db';
import { assertAiBudget } from '../utils/ai-budget.js';
import { logger } from '../utils/logger.js';

/**
 * The only models this platform may use. Cheap tiers only.
 *
 * Deliberately hardcoded. Adding an expensive model here should require a code
 * review, not an environment change.
 */
const ALLOWED_MODELS = ['claude-haiku-4-5-20251001'] as const;

export type AllowedModel = (typeof ALLOWED_MODELS)[number];

/** The model every AI feature uses. */
export const AI_MODEL: AllowedModel = 'claude-haiku-4-5-20251001';

/** Hard ceiling per response, regardless of what a caller asks for. */
const MAX_OUTPUT_TOKENS = 1200;

/**
 * Filling a whole property (twenty units, their finishes, a description) does
 * not fit in that. Only this feature gets more room and more time: at most about
 * 2 cents of output, and still well inside Cloudflare's 100 seconds.
 */
const FILL_OUTPUT_TOKENS = 5000;
const FILL_TIMEOUT_MS = 75_000;

/** A picture for the model to read, base64 without the data: prefix. */
export type AiImage = { mediaType: 'image/jpeg' | 'image/png' | 'image/webp'; data: string };

/**
 * Master switch. AI stays off unless `AI_ENABLED=true` is set explicitly.
 *
 * This is the "turn it all off right now" lever: unset it and redeploy, and no
 * code path can reach the Anthropic API — no need to find and edit call sites
 * under pressure.
 */
export function isAiEnabled(): boolean {
  return process.env.AI_ENABLED === 'true' && Boolean(process.env.ANTHROPIC_API_KEY);
}

let client: Anthropic | null = null;

/**
 * One call, bounded — and bounded well inside the gateway's own limit.
 *
 * The SDK defaults to a 10-minute timeout and 2 retries. Cloudflare gives up on
 * this API after about 100 seconds, so anything slower never reaches the
 * browser as our response: the browser gets a gateway 502 carrying no CORS
 * headers, reports it as "blocked by CORS", and the actual reason is lost. That
 * is exactly what a server that cannot reach api.anthropic.com looks like — the
 * call hangs, nothing is ever generated, and Anthropic records no usage.
 *
 * 20 seconds with no retry means the worst case is ~20s, so THIS server always
 * answers first, with a real message. Haiku writes these 600-token replies in a
 * few seconds (1,200 for the longest); a request still running at 20s is broken, not slow.
 */
function getClient(): Anthropic {
  return new Anthropic({ timeout: 20_000, maxRetries: 0 });
}

/**
 * Why an AI call failed, in words an admin can act on. The SDK's own error
 * classes carry the status; a generic "AI generation failed" told nobody
 * whether the key, the model, the quota or the network was at fault.
 */
export function aiFailureMessage(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) {
    return 'Anthropic rejected the API key. Check ANTHROPIC_API_KEY.';
  }
  if (err instanceof Anthropic.NotFoundError) {
    return `Model "${AI_MODEL}" is not available to this API key.`;
  }
  if (err instanceof Anthropic.RateLimitError) {
    return 'Rate limited by Anthropic. Wait a moment and try again.';
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return 'Anthropic did not answer in time. Try again.';
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return 'Could not reach Anthropic from the server.';
  }
  if (err instanceof Anthropic.APIError) {
    return `Anthropic error ${err.status ?? '?'}: ${err.message}`;
  }
  return err instanceof Error ? err.message : 'Unknown error';
}

/**
 * Is the key valid and the model reachable? Asks the Models API, which returns
 * metadata and costs nothing — no tokens are generated. This is the way to
 * check a deployment, rather than burning a real generation to find out.
 */
export async function checkAiAccess(): Promise<{ ok: boolean; detail: string }> {
  if (!isAiEnabled()) {
    return {
      ok: false,
      detail: process.env.ANTHROPIC_API_KEY
        ? 'AI_ENABLED is not "true".'
        : 'ANTHROPIC_API_KEY is not set.',
    };
  }
  try {
    const model = await getClient().models.retrieve(AI_MODEL);
    return { ok: true, detail: `Key valid, model available: ${model.id}` };
  } catch (err) {
    return { ok: false, detail: aiFailureMessage(err) };
  }
}

/** Throws unless the model is on the allowlist. */
function assertAllowedModel(model: string): asserts model is AllowedModel {
  if (!(ALLOWED_MODELS as readonly string[]).includes(model)) {
    throw new Error(
      `Model "${model}" is not permitted. Allowed: ${ALLOWED_MODELS.join(', ')}. ` +
        'Expensive models are blocked by policy — see config/ai.ts.',
    );
  }
}

export type GuardedMessageParams = {
  system?: string;
  messages: Array<{ role: 'user' | 'assistant'; content: string; images?: AiImage[] }>;
  /** Clamped to MAX_OUTPUT_TOKENS (FILL_OUTPUT_TOKENS for 'property-fill'). */
  maxTokens?: number;
  /** What it was for, on the AI usage page. */
  feature?: 'seo' | 'property-check' | 'payment-plan' | 'property-fill';
};

/**
 * The only way to call Claude in this codebase.
 *
 * Note there is no `model` parameter — it cannot be overridden by a caller,
 * a request body, or an environment variable.
 */
export async function createMessage(params: GuardedMessageParams) {
  if (!isAiEnabled()) {
    throw new Error('AI is disabled (set AI_ENABLED=true and ANTHROPIC_API_KEY to enable).');
  }

  assertAllowedModel(AI_MODEL);
  // The hard stop, shared with every other AI feature.
  await assertAiBudget();

  if (!client) client = getClient();

  const fill = params.feature === 'property-fill';
  const ceiling = fill ? FILL_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
  const maxTokens = Math.min(params.maxTokens ?? ceiling, ceiling);

  const startedAt = Date.now();
  const response = await client.messages.create({
    model: AI_MODEL,
    max_tokens: maxTokens,
    ...(params.system ? { system: wellFormed(params.system) } : {}),
    // Half an emoji anywhere in the text and the whole request is refused.
    messages: params.messages.map(({ role, content, images }) => ({
      role,
      content: images?.length
        ? [
            ...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.mediaType, data: i.data } })),
            { type: 'text' as const, text: wellFormed(content) },
          ]
        : wellFormed(content),
    })),
  }, fill ? { timeout: FILL_TIMEOUT_MS } : undefined);

  // Cost visibility: without this, a runaway loop is invisible until the bill.
  const u = response.usage;
  // Haiku 4.5: $1 in / $5 out per million tokens.
  const costUsd = ((u.input_tokens ?? 0) * 1 + (u.output_tokens ?? 0) * 5) / 1e6;
  logger.info(
    `AI call: model=${AI_MODEL} in=${u.input_tokens} out=${u.output_tokens} ` +
      `≈$${costUsd.toFixed(5)} ${Date.now() - startedAt}ms`,
  );
  // Same ledger as the chat AI, so one panel shows all AI spend.
  void prisma.aiUsage
    .create({
      data: {
        feature: params.feature ?? 'seo',
        model: AI_MODEL,
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        costUsd,
      },
    })
    .catch((err) => logger.warn('AI usage not recorded', { error: (err as Error).message }));

  return response;
}

/** Plain text from a guarded call. */
export async function createText(params: GuardedMessageParams): Promise<string> {
  const response = await createMessage(params);
  return response.content
    .filter((b): b is Extract<typeof b, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('');
}
