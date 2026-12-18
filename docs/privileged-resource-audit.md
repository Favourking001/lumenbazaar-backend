# Privileged mutation audit and reason codes

Administrative state changes are privileged mutations. Every privileged
mutation must carry a stable reason code from the allowlist for its
operation, plus an optional bounded note, so audit records explain why the
action occurred. A mutation without a valid reason code is rejected with
`400 VALIDATION_FAILED` (the error details list the allowed codes) before any
state change. Reason codes are stable: once shipped they are never renamed
or reused for a different meaning; new codes are added to the allowlist in
`packages/shared/src/privilegedReason.ts` instead.

## Privileged operations and reason codes

| Operation              | Entry point                                | Reason codes                                                                                              |
| ---------------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `seller.suspend`       | `SellerService.suspendSeller` (operator)   | `policy_violation`, `fraud_suspected`, `abuse_report`, `compliance_hold`, `operator_review`, `other`      |
| `seller.reinstate`     | `SellerService.reinstateSeller` (operator) | `appeal_approved`, `issue_resolved`, `compliance_cleared`, `suspension_expired`, `other`                  |
| `resource.update`      | `PATCH /v1/resources/:id`                  | `content_correction`, `pricing_update`, `metadata_update`, `moderation_action`, `seller_request`, `other` |
| `resource.rollback`    | `POST /v1/resources/:id/rollback`          | `defective_update`, `moderation_action`, `seller_request`, `incident_recovery`, `other`                   |
| `resource.soft_delete` | `DELETE /v1/resources/:id`                 | `seller_request`, `moderation_action`, `duplicate_listing`, `compliance_hold`, `other`                    |
| `resource.restore`     | `POST /v1/resources/:id/restore`           | `seller_request`, `moderation_reversed`, `accidental_deletion`, `compliance_cleared`, `other`             |

Resource updates include status changes/moderation, so they are privileged
even when the owning seller performs them. There is no separate admin
privilege or endpoint; seller suspension/reinstatement remain operator
service calls with no HTTP route.

## Supplying the reason

- `PATCH /v1/resources/:id` and `POST /v1/resources/:id/rollback` take
  `reasonCode` (required) and `reasonNote` (optional) in the JSON body.
- `DELETE /v1/resources/:id` and `POST /v1/resources/:id/restore` take them
  in the JSON body, or in the `x-reason-code` / `x-reason-note` headers for
  clients that cannot send a DELETE body.
- Service callers pass `{ reasonCode, reasonNote }` (see
  `PrivilegedReasonInput`); stores validate again at the persistence
  boundary, so bypassing a route does not bypass the requirement.

The catch-all code `other` requires a `reasonNote` explaining the action.

## The note

`reasonNote` is optional, at most 500 characters; a longer note is rejected,
not truncated. The note is trimmed and redacted (bearer tokens, Stellar
secret keys, and `token=`/`password=`-style assignments) before it is
persisted or exposed. Raw mutation input, payment data and secrets are never
included in audit records.

## Persistence and exposure

Each privileged mutation writes an append-only `PrivilegedMutationAudit` row
in the same Prisma transaction as the business change; audit failure aborts
the change. The row records the actor (the authenticated seller ID when
present, otherwise the internal system identity), the operation, the target,
the reason code (`reason`), the redacted note (`reasonNote`), request
correlation and the success outcome. The general audit log
(`AuditLogService.list()`) exposes the same safe reason metadata
(`reasonCode`, redacted `reasonNote`) for every operation. For seller
suspension, only the stable code is stored on the seller row
(`suspensionReason`) and exposed by seller reads; the note stays on the
audit record. No public audit endpoint is introduced: audit records are not
exposed over HTTP.

A transaction-scoped PostgreSQL advisory lock serializes SHA-256 chain
extension. Each hash covers the canonical insertion fields (including the
reason code and note) and the previous hash. Database triggers reject
UPDATE, DELETE and TRUNCATE. Database owners can bypass triggers: export
chain heads to independent storage for protection against privileged
database tampering.

Failed requests roll back the success audit with the mutation; existing
denial logs remain separate. Authorization (seller ownership) is checked
before the reason, so a denied caller learns nothing about the allowlist;
the reason is still required before any state change.
