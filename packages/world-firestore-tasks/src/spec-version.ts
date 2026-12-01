import { WorkflowWorldError } from '@workflow/errors';
import {
  mintedSpecVersion,
  SPEC_VERSION_ENV_VAR,
  SPEC_VERSION_RATE_LIMITS,
  SPEC_VERSION_SINGLE_ORCHESTRATOR,
  SPEC_VERSION_SUPPORTS_SLOT_IDENTITY,
} from '@workflow/world';

interface MintOptions {
  inBandFence?: boolean;
  rateLimits?: boolean;
}

/**
 * The spec version this world stamps on new runs. `mintedSpecVersion` only
 * warns and downgrades when the environment forces a version the world cannot
 * honour; a world must refuse instead, so a typo-free but unsupported setting
 * cannot quietly create runs of another version than the operator asked for.
 * Malformed values keep the helper's warn-and-default behaviour.
 */
export function resolveMintedSpecVersion(
  options: MintOptions,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const requested = env[SPEC_VERSION_ENV_VAR]?.trim();
  if (requested !== undefined && /^\d+$/.test(requested)) {
    const version = Number(requested);
    if (version >= SPEC_VERSION_SUPPORTS_SLOT_IDENTITY) {
      const missing =
        version >= SPEC_VERSION_RATE_LIMITS && options.rateLimits !== true
          ? 'rateLimits'
          : version >= SPEC_VERSION_SINGLE_ORCHESTRATOR && options.inBandFence !== true
            ? 'inBandFence'
            : undefined;
      if (missing !== undefined && version <= SPEC_VERSION_RATE_LIMITS) {
        throw new WorkflowWorldError(
          `${SPEC_VERSION_ENV_VAR}=${version} is not supported: this world does not declare capabilities.${missing}. Unset it or use a lower version.`,
          { status: 500 },
        );
      }
    }
  }
  return mintedSpecVersion(env, options);
}
