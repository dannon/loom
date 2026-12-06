export declare const PROPOSAL_CARD_KIND: "orbit_proposal";

export declare const PROPOSAL_ID_RE: RegExp;

export type ProposalCardStatus = "pending" | "approved" | "revoked";

export interface ProposalCardInput {
  slot: string;
  src: "hda" | "hdca" | "ldda";
  id: string;
  mappedOver?: boolean;
}

export interface ProposalCardOverride {
  param: string;
  value: string;
  rationale: string;
}

export interface ProposalCardDetails {
  kind: "orbit_proposal";
  proposalId: string;
  contentDigest: string;
  stepAnchor: string;
  label?: string;
  target: {
    kind: "tool" | "workflow" | "udt";
    id: string;
    version: string;
    resolvedVersion?: string;
  };
  historyId: string;
  inputs: ProposalCardInput[];
  overrides: ProposalCardOverride[];
  predicate: string;
  formatsUnchecked?: string[];
  status: ProposalCardStatus;
  specRevision?: string;
}

export interface ProposalStatusUpdate {
  proposalId: string;
  status: ProposalCardStatus;
  specRevision?: string;
  attemptId?: string;
  contentDigest?: string;
  details?: ProposalCardDetails;
}

export declare function isValidProposalId(value: unknown): value is string;

export declare function isProposalCardDetails(value: unknown): value is ProposalCardDetails;

export declare function isProposalStatusUpdate(value: unknown): value is ProposalStatusUpdate;
