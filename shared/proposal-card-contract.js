export const PROPOSAL_CARD_KIND = "orbit_proposal";

/** Proposal ids are `prop-` + 6 lowercase Crockford base32 characters. */
export const PROPOSAL_ID_RE = /^prop-[0-9a-hjkmnp-tv-z]{6}$/;

const HEX64_RE = /^[0-9a-f]{64}$/;
const TARGET_KINDS = new Set(["tool", "workflow", "udt"]);
const INPUT_SRCS = new Set(["hda", "hdca", "ldda"]);
const STATUSES = new Set(["pending", "approved", "revoked"]);

function isRecord(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}

export function isValidProposalId(value) {
  return typeof value === "string" && PROPOSAL_ID_RE.test(value);
}

export function isProposalCardDetails(value) {
  if (!isRecord(value)) return false;
  if (value.kind !== PROPOSAL_CARD_KIND) return false;
  if (!isValidProposalId(value.proposalId)) return false;
  if (typeof value.contentDigest !== "string" || !HEX64_RE.test(value.contentDigest)) return false;
  if (!isNonEmptyString(value.stepAnchor)) return false;
  if (value.label !== undefined && typeof value.label !== "string") return false;

  if (!isRecord(value.target)) return false;
  if (!TARGET_KINDS.has(value.target.kind)) return false;
  if (!isNonEmptyString(value.target.id)) return false;
  if (!isNonEmptyString(value.target.version)) return false;
  if (
    value.target.resolvedVersion !== undefined &&
    typeof value.target.resolvedVersion !== "string"
  ) {
    return false;
  }

  if (!isNonEmptyString(value.historyId)) return false;
  if (!Array.isArray(value.inputs)) return false;
  for (const inp of value.inputs) {
    if (!isRecord(inp)) return false;
    if (!isNonEmptyString(inp.slot) || !INPUT_SRCS.has(inp.src) || !isNonEmptyString(inp.id)) {
      return false;
    }
    if (inp.mappedOver !== undefined && typeof inp.mappedOver !== "boolean") return false;
  }

  if (!Array.isArray(value.overrides)) return false;
  for (const ov of value.overrides) {
    if (!isRecord(ov)) return false;
    if (
      !isNonEmptyString(ov.param) ||
      typeof ov.value !== "string" ||
      typeof ov.rationale !== "string"
    ) {
      return false;
    }
  }

  if (!isNonEmptyString(value.predicate)) return false;
  if (value.formatsUnchecked !== undefined) {
    if (
      !Array.isArray(value.formatsUnchecked) ||
      !value.formatsUnchecked.every((s) => typeof s === "string")
    ) {
      return false;
    }
  }
  if (!STATUSES.has(value.status)) return false;
  if (
    value.specRevision !== undefined &&
    (typeof value.specRevision !== "string" || !HEX64_RE.test(value.specRevision))
  ) {
    return false;
  }
  return true;
}

export function isProposalStatusUpdate(value) {
  if (!isRecord(value)) return false;
  if (!isValidProposalId(value.proposalId)) return false;
  if (!STATUSES.has(value.status)) return false;
  if (
    value.specRevision !== undefined &&
    (typeof value.specRevision !== "string" || !HEX64_RE.test(value.specRevision))
  ) {
    return false;
  }
  if (value.attemptId !== undefined && !isNonEmptyString(value.attemptId)) return false;
  if (
    value.contentDigest !== undefined &&
    (typeof value.contentDigest !== "string" || !HEX64_RE.test(value.contentDigest))
  ) {
    return false;
  }
  if (value.details !== undefined) {
    if (!isProposalCardDetails(value.details)) return false;
    if (value.details.proposalId !== value.proposalId) return false;
  }
  return true;
}
