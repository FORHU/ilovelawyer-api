export interface CategoryDisclosure {
  model: string;
  source: string;
  recipients: string;
  lastChanged?: string;
}

/** Category descriptions, not a log of transfers. Only identify integrations relevant
 * to the account's own market and to this type of record. */
export function exportCategory(model: string, site: string | undefined, role: string, updatedAt?: Date): CategoryDisclosure {
  const market = site === "PH" || site === "UK";
  let source = "Information entered by workspace participants or recorded by ilovelawyer when the feature is used.";
  let recipients = "ilovelawyer and people authorised to access this record.";
  if (model === "User") {
    source = "You at sign-up or in your profile; Google if you used Google sign-in.";
    recipients = "ilovelawyer account services and hosting providers.";
    if (market) recipients += " Amazon Web Services hosts account data. Google processes sign-in details when you choose Google sign-in.";
  } else if (/^(Document|Transcription|CaseDocumentChunk|CaseBriefExport)/.test(model)) {
    source = "Documents or recordings added by you or your workspace; extracts generated from those files.";
    if (market) {
      recipients += " Amazon Web Services stores files and may process scans or recordings. Where enabled, AI providers such as OpenAI process relevant content.";
    }
  } else if (model === "LawyerClientProfile") {
    source = "Professional details you submit when applying and the outcome of our verification review.";
    if (site === "PH") source += " Philippine registration information includes the Roll of Attorneys and IBP details you supply.";
    if (site === "UK") source += " UK registration information includes the regulator and registration number you supply.";
    recipients = "ilovelawyer verification staff; users can see the details published on your professional profile.";
  } else if (model === "Case" || model === "ClientRequest") {
    source = "Details supplied by the case owner or an authorised participant.";
    if (site === "UK") recipients += " A selected solicitor can receive consultation details when a client requests a consultation.";
    if (site === "PH" && role === "USER") recipients += " The Philippine client site does not currently send consultation requests to lawyers.";
  } else if (/Payment|Subscription|Billing|Refund|Charge|TopUp/.test(model)) {
    source = "Your purchase or subscription activity, payment provider confirmations and service records.";
    if (market) recipients += " Stripe processes payment details for transactions made through Stripe.";
  } else if (/Consultation|^Message|^AiGeneration/.test(model)) {
    source = "Workspace requests, submitted material, and service-generated responses or events.";
    if (market) recipients += " When AI is used, the configured AI provider processes the submitted content. OpenAI is the default; DeepSeek may receive content only if approved for the market and audience.";
    if (role === "LAWYER" && site === "PH") recipients += " Philippine legal research may send search terms to juris.ph.";
    if (role === "LAWYER" && site === "UK") recipients += " UK legal research may send search terms to UK Legal MCP.";
  } else if (/^Event$|^Calendar/.test(model)) {
    source = "Workspace calendar entries and connected calendar events.";
    if (market) recipients += " Google handles calendar data when Google Calendar is connected.";
  } else if (/Audit|Consent|^Notification$/.test(model)) {
    source = "Account choices and events recorded by ilovelawyer.";
  }
  return { model, source, recipients, ...(updatedAt && { lastChanged: updatedAt.toISOString() }) };
}
