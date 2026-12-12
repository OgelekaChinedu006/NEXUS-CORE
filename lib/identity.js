import { normalizeJid, toUserJid } from './helpers.js';

const ALIAS_FIELDS = ['id', 'lid', 'jid', 'phoneNumber', 'lidJid'];

// Only `phoneNumber` is, by name, a phone. A strictly digits-only value there
// is converted with the project's existing toUserJid convention
// (`<digits>@s.whatsapp.net`, 7-20 digits). No country code is added, and
// bare digits in any other field (id, lid, ...) are never converted because
// they could be a LID.
function aliasFromField(field, value) {
  if (field === 'phoneNumber' && typeof value === 'string' && /^\d+$/.test(value.trim())) {
    return toUserJid(value.trim());
  }
  return normalizeJid(value);
}

/**
 * Every normalized JID a group participant may be known by.
 * Missing, empty or non-JID fields are skipped. Order follows ALIAS_FIELDS
 * and duplicates are removed.
 */
export function participantAliases(participant) {
  if (typeof participant === 'string') {
    return [normalizeJid(participant)].filter(Boolean);
  }
  if (!participant || typeof participant !== 'object') return [];
  const aliases = [];
  for (const field of ALIAS_FIELDS) {
    const normalized = aliasFromField(field, participant[field]);
    if (normalized && !aliases.includes(normalized)) aliases.push(normalized);
  }
  return aliases;
}

function participantId(participant) {
  return normalizeJid(typeof participant === 'string' ? participant : participant?.id);
}

/**
 * Resolve a participant alias only when it identifies one distinct participant.
 * Duplicate metadata records with the same normalized participant ID are one identity.
 */
export function resolveParticipantIdentity(groupMeta, jid) {
  const target = normalizeJid(jid);
  if (!target) return { participant: null, canonicalJid: null, ambiguous: false };

  const matches = [];
  for (const participant of Array.isArray(groupMeta?.participants) ? groupMeta.participants : []) {
    if (!participantAliases(participant).includes(target)) continue;
    const id = participantId(participant);
    const duplicate = matches.some((match) => (
      id ? match.id === id : !match.id && match.participant === participant
    ));
    if (!duplicate) matches.push({ participant, id });
  }

  if (matches.length > 1) {
    return { participant: null, canonicalJid: null, ambiguous: true };
  }
  if (!matches.length) {
    return { participant: null, canonicalJid: target, ambiguous: false };
  }

  return {
    participant: matches[0].participant,
    canonicalJid: matches[0].id || target,
    ambiguous: false,
  };
}

/**
 * Resolve a JID to the normalized `id` of the group participant that owns it
 * (matching on any alias), so LID and phone forms of one user compare equal.
 * Falls back to the normalized input JID when there is no group metadata or
 * no participant matches. Returns null when an alias matches distinct participants.
 */
export function canonicalUserJid(groupMeta, jid) {
  const resolution = resolveParticipantIdentity(groupMeta, jid);
  return resolution.ambiguous ? null : resolution.canonicalJid;
}

/** True when both JIDs resolve to the same canonical user. */
export function sameUser(groupMeta, a, b) {
  const first = canonicalUserJid(groupMeta, a);
  const second = canonicalUserJid(groupMeta, b);
  return Boolean(first && second && first === second);
}

/**
 * Every known identity for a JID: the JID itself plus participant LID/phone aliases.
 */
export function identityJids(groupMeta, jid, aliases = []) {
  const target = normalizeJid(jid);
  if (!target) return [];
  const found = [];
  const add = (value) => {
    const normalized = normalizeJid(value);
    if (normalized && !found.includes(normalized)) found.push(normalized);
  };
  const addIdentity = (value) => {
    const normalized = normalizeJid(value);
    if (!normalized) return;
    const resolution = resolveParticipantIdentity(groupMeta, normalized);
    if (resolution.ambiguous) return;
    add(normalized);
    if (!resolution.participant) return;
    for (const participantAlias of participantAliases(resolution.participant)) {
      const aliasResolution = resolveParticipantIdentity(groupMeta, participantAlias);
      if (
        !aliasResolution.ambiguous
        && aliasResolution.canonicalJid === resolution.canonicalJid
      ) {
        add(participantAlias);
      }
    }
  };
  addIdentity(target);
  for (const alias of aliases) addIdentity(alias);
  return found;
}

export function identitiesOverlap(left = [], right = []) {
  if (!left.length || !right.length) return false;
  const pool = new Set(right);
  return left.some((jid) => pool.has(jid));
}

export function sessionIdentityJids(user) {
  if (!user || typeof user !== 'object') return [];
  const jids = [];
  const add = (value, field = 'id') => {
    const normalized = aliasFromField(field, value);
    if (normalized && !jids.includes(normalized)) jids.push(normalized);
  };
  add(user.id);
  add(user.lid);
  add(user.jid);
  add(user.lidJid);
  add(user.phoneNumber, 'phoneNumber');
  return jids;
}
