/** Active case rosters include manual entries and pre-provenance records. The
 * extraction worker separately reads the intake tool's proposals for review. */
export const filedPartyWhere = { OR: [{ intakeToolDraft: false }, { intakeToolDraft: null }] };
