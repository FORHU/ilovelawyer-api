/**
 * The words people read about a client request, one file per market (uk.ts, ph.ts, kr.ts), so a
 * lawyer, a counsel or a translator can replace one file without reading the code around it.
 * Nothing in uk.ts, ph.ts or kr.ts imports another market's file; index.ts picks one by site code.
 *
 * EVERYTHING HERE IS DRAFT. Not approved by Joel. UK needs a solicitor's review, PH counsel's, and
 * the Korean text Korean counsel's (Hana's drafts). Where a string is not from a drafted text it
 * says "PLACEHOLDER" next to it: nobody has written that one yet.
 *
 * Strings use {name} placeholders, filled by fill().
 */
export interface RemovalNoticeWording {
  /** Sent once to the lawyer whose quote the one-off job withdrew. */
  lawyer: {
    subject: string;
    heading: string;
    /** The request was sent to this lawyer alone: they can still approve it. {ref} {until} */
    direct: string;
    /** The request had several lawyers on it: nothing more for the lawyer to do. {ref} */
    other: string;
    button: string;
  };
  /** Sent once to the client whose request had a quote. */
  client: {
    subject: string;
    heading: string;
    /** Their lawyer can still approve the case. */
    direct: string;
    /** Several lawyers were on it: the request will close, they pick one lawyer. */
    other: string;
    button: string;
  };
}

export interface RequestWording {
  removalNotice: RemovalNoticeWording;
}

/** Replaces each {name} with its value; a name with no value is left as it is, so a typo shows. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? values[name]! : whole));
}
