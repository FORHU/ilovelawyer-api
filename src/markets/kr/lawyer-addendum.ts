export interface LawyerAddendum {
  version: string;
  title: string;
  sections: { title: string; paragraphs: string[] }[];
  subprocessors: { name: string; purpose: string }[];
}

// Publish the reviewed Korean agreement and its recipient list together, with a new immutable
// version for every revision. No agreement is offered or accepted while counsel's text is pending.
export const publishedLawyerAddendum: LawyerAddendum | null = null;
