import type { RegistryEntry } from "../../shared.ts";
import {
  OPENCODE_SYSTEMONE_MODEL,
  OPENCODE_SYSTEMONE_PROVIDER_ID,
  OPENCODE_SYSTEMONE_URL,
} from "../../../systemOneRegistry.ts";

/**
 * OpenCode Free Jev (DBolt fork): keyless gateway serving Jev 1.13 decisions.
 * No credential exists for this provider; dispatch is POST /v1/systemone only.
 */
export const opencodeSystemOneProvider: RegistryEntry = {
  id: OPENCODE_SYSTEMONE_PROVIDER_ID,
  alias: OPENCODE_SYSTEMONE_PROVIDER_ID,
  format: "systemone",
  executor: "systemone",
  baseUrl: OPENCODE_SYSTEMONE_URL,
  authType: "none",
  authHeader: "none",
  // The System One model is listed by the specialty catalog (static row).
  models: [
    {
      id: OPENCODE_SYSTEMONE_MODEL.id,
      name: OPENCODE_SYSTEMONE_MODEL.name,
      targetFormat: "systemone",
      contextLength: 32000,
    },
  ],
};
