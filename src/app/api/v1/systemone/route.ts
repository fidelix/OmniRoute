/**
 * POST /v1/systemone — System One typed decisions (#13987).
 *
 * Body: `{ model?, state, questions }` where questions map ids to typed
 * questions (`noul`, `choice`, `score`). Response: `{ model, answers, usage }`
 * passthrough with calibrated probabilities. Models: `typesafe/jev-*` or bare
 * `jev-*` aliases (native api.typesafe.ai), `openrouter/<vendor>/<model>` for
 * OpenRouter-hosted decisions models, `cloudflare-ai/<jev|clef|clef-flash>` (or
 * `cf/`) for Cloudflare Workers AI. GET lists decisions-capable models.
 *
 * Fill-first/priority combos can fail over across System One backends, including
 * keyless OpenCode Free, OpenCode Go, CommandCode Jev and Gemini Decision 1.
 * Gemini uses `input` upstream; callers still send `state` to this route.
 *
 * Not a chat endpoint.
 */

import { createSystemOneRouteHandlers } from "@/app/api/v1/_shared/systemOneRoute";

const handlers = createSystemOneRouteHandlers("/v1/systemone");

export const dynamic = "force-dynamic";

export const OPTIONS = handlers.OPTIONS;
export const GET = handlers.GET;
export const POST = handlers.POST;
