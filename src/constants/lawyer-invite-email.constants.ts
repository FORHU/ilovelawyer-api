/**
 * The words of an admin's invitation email to a lawyer (LawyerInviteSvc.sendInvite), per site. The
 * links, token, expiry and sending stay in the service; this file only says what the email reads:
 * the subject, which template holds the HTML body, the plain-text body and the footer line. UK and
 * PH are in English; KR is in Korean, like the KR lawyer app and its dates (formatDay). Prices,
 * plans and limits stay out: the invitation is about joining and the free trial.
 */
import { isLawyerCountry, type LawyerCountry } from "./lawyer-application.constants";

/** What every version of the invitation fills in. */
export interface LawyerInviteEmailVars {
  trialDays: number;
  signupLink: string;
  expiresOn: string;
}

interface LawyerInviteEmailCopy {
  subject: string;
  /** The file in src/templates (without .mjml) that holds the HTML body. */
  template: string;
  /** The layout's footer line in place of its default ("activity on your account"), since the
   * person invited has no account yet. */
  footerNote: string;
  text: (vars: LawyerInviteEmailVars) => string;
}

const ENGLISH_FOOTER =
  "You're receiving this email because the ilovelawyer team invited this address. If you weren't expecting it, you can ignore it and no account will be created.";

const COPY: Record<LawyerCountry, LawyerInviteEmailCopy> = {
  UK: {
    subject: "Your invitation to the ilovelawyer UK lawyer pilot",
    template: "lawyer-invite",
    footerNote: ENGLISH_FOOTER,
    text: ({ trialDays, signupLink, expiresOn }) =>
      [
        "Hello,",
        `We'd like to invite you to the ilovelawyer UK lawyer pilot. ilovelawyer is a workspace where lawyers prepare cases and explore research questions with AI assistance, and your invitation includes a ${trialDays}-day free trial.`,
        "Getting started takes a few minutes:\n1. Create your account with this email address.\n2. Complete your lawyer application.\n3. Your free trial starts as soon as your application is in. Because we invited you, there's no review to wait for.",
        `Accept your invitation: ${signupLink}`,
        "During the pilot, please use only the fictional materials supplied for it. You can't upload your own case files.",
        `This invitation expires on ${expiresOn}.`,
        "The ilovelawyer team",
      ].join("\n\n"),
  },
  PH: {
    subject: "You're invited to join ilovelawyer",
    template: "lawyer-invite-ph",
    footerNote: ENGLISH_FOOTER,
    text: ({ trialDays, signupLink, expiresOn }) =>
      [
        "Hello,",
        `We'd like to invite you to ilovelawyer, a case workspace built for Philippine lawyers. Your invitation includes a ${trialDays}-day free trial.`,
        "Keep a case's documents and key dates in one place, review a case with an AI chat grounded in its documents, and get research answers that cite Philippine jurisprudence, with each source there to check.",
        "Getting started takes a few minutes:\n1. Create your account with this email address.\n2. Complete your lawyer application.\n3. Your free trial starts as soon as your application is in. Because we invited you, there's no review to wait for.",
        `Accept your invitation: ${signupLink}`,
        `This invitation expires on ${expiresOn}.`,
        "The ilovelawyer team",
      ].join("\n\n"),
  },
  KR: {
    subject: "ilovelawyer 변호사 초대장이 도착했습니다",
    template: "lawyer-invite-kr",
    footerNote:
      "ilovelawyer 팀이 이 이메일 주소로 초대를 보내 드려 이 메일을 받으셨습니다. 예상하지 못한 메일이라면 무시하셔도 되며, 계정은 만들어지지 않습니다.",
    text: ({ trialDays, signupLink, expiresOn }) =>
      [
        "안녕하세요,",
        `ilovelawyer에 변호사님을 초대합니다. 이번 초대에는 ${trialDays}일 무료 체험이 포함되어 있습니다.`,
        "ilovelawyer는 사건 기록과 문서, 주요 일자를 한곳에서 관리하고, 한국 법령·자치법규·법원 판결을 근거로 한 AI 리서치 답변을 인용된 원문과 함께 검토할 수 있는 변호사용 업무 공간입니다.",
        "시작하는 데 몇 분이면 충분합니다.\n1. 이 이메일 주소로 계정을 만드세요.\n2. 변호사 신청서를 작성하세요.\n3. 신청서를 제출하는 즉시 무료 체험이 시작됩니다. 초대받으신 분은 별도 심사를 기다리지 않으셔도 됩니다.",
        `초대 수락하기: ${signupLink}`,
        `이 초대는 ${expiresOn}에 만료됩니다.`,
        "ilovelawyer 팀 드림",
      ].join("\n\n"),
  },
};

/** The invitation's words for a site; an unknown code gets the UK (default) English version. */
export function lawyerInviteEmailCopy(site: string): LawyerInviteEmailCopy {
  return COPY[isLawyerCountry(site) ? site : "UK"];
}

/** Every site's subject, for tests and for anything that has to recognise an invitation email. */
export const LAWYER_INVITE_SUBJECTS: readonly string[] = Object.values(COPY).map((c) => c.subject);
