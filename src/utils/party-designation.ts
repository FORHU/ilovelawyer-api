/** A party's designation in the words of its site. Cases store one English value on every site
 * ("Petitioner / Plaintiff", the PARTY_DESIGNATIONS list); UK courts and tribunals say Claimant /
 * Applicant and Defendant / Respondent, so the AI is given those words for a UK case, and the
 * lawyer app shows the same labels (ilovelawyer-app lib/cases/party-designations.ts). PH and KR
 * keep the stored value (the app shows KR's in Korean). A free-text value outside the list, such
 * as the client app's "Opposing party", is passed through as it is. */
const UK_DESIGNATIONS: Record<string, string> = {
  "Petitioner / Plaintiff": "Claimant / Applicant",
  "Respondent / Defendant": "Defendant / Respondent",
  "Intervenor / Third-Party": "Third Party / Intervener",
};

export function partyDesignationFor(designation: string, tenantCode: string | null | undefined): string {
  if (tenantCode === "UK") return UK_DESIGNATIONS[designation] ?? designation;
  return designation;
}
