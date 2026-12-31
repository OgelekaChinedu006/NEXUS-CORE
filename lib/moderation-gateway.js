import { normalizeJid } from './helpers.js';
import { identityJids } from './identity.js';
import { resolveFeatureId } from './protection.js';

export function moderationGatewayDecision({
  db,
  feature,
  targetJid,
  groupJid = null,
  groupMeta = null,
  extraAliases = [],
  existingExempt = false,
  manualAdministratorAction = false,
  action = 'consequence',
} = {}) {
  const target = normalizeJid(targetJid);
  if (!target) return { exempt: false, reason: 'missing-target', action };
  const canonicalFeature = resolveFeatureId(feature) || feature;

  const aliases = new Set(extraAliases.map(normalizeJid).filter(Boolean));
  aliases.add(target);
  for (const alias of identityJids(groupMeta, target, extraAliases)) aliases.add(alias);

  for (const alias of aliases) {
    if (db?.isGloballyBanned?.(alias)) {
      return { exempt: false, reason: 'global-ban', action };
    }
    if (groupJid && db?.isBannedFromGroup?.(groupJid, alias)) {
      return { exempt: false, reason: 'group-ban', action };
    }
  }

  if (manualAdministratorAction) {
    return { exempt: false, reason: 'manual-administrator-action', action };
  }
  if (existingExempt) return { exempt: true, reason: 'existing-privilege', action };
  if (db?.protection?.isExalted(groupMeta, target, [...aliases])) {
    return { exempt: true, reason: 'exalt', action };
  }
  if (canonicalFeature && db?.protection?.isElevated(canonicalFeature, groupMeta, target, [...aliases])) {
    return { exempt: true, reason: 'elevate', action };
  }
  return { exempt: false, reason: 'not-protected', action };
}

export async function executeModerationAction(request = {}, execute) {
  const decision = moderationGatewayDecision(request);
  if (decision.exempt) {
    return { ...decision, executed: false, result: null };
  }
  if (typeof execute !== 'function') {
    return { ...decision, executed: false, result: null, reason: 'no-action-handler' };
  }
  try {
    const result = await execute(request);
    return { ...decision, executed: true, result };
  } catch (error) {
    return {
      ...decision,
      executed: false,
      failed: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
