/** Synthetic case snapshots for the case brief tests and sample files — invented parties and facts,
 * written the way the PH, UK and KR models actually format their text (markdown headings, bold
 * lead-ins, bullets, numbered lists, HTML citation anchors and markdown citation links). Only the
 * fields buildBriefDocument reads are filled in. */
import type { CaseSnapshotResult } from "../../src/services/case-snapshot.service";

export type SampleJurisdiction = "PH" | "UK" | "KR";

interface SampleText {
  caseName: string;
  actionType: string;
  jurisdiction: string;
  narrative: string;
  court: string;
  opposing: string;
  gaps: string[];
  redTeam: string;
  claimText: string;
  findingLabel: string;
  findingNotes: string;
  strategyLabel: string;
  strategyNotes: string;
  contradiction: { factKey: string; left: string; right: string };
  citation: { quoted: string; cited: string; title: string };
}

const PH: SampleText = {
  caseName: "Reyes v. Northwind Logistics Corp.",
  actionType: "Illegal dismissal",
  jurisdiction: "NLRC Regional Arbitration Branch IV",
  narrative: [
    "## Background",
    "",
    "Elena Reyes worked as a **dispatch coordinator** for *Northwind Logistics* from 2019 until her",
    "dismissal on 3 March 2026.",
    "",
    "### Key events",
    "",
    "- **14 Feb 2026:** written warning for late reports.",
    "- **3 Mar 2026:** termination letter citing *loss of trust*.",
    "",
    "She cites <a href=\"https://juris.ph/case/sillano-v-jgc\" class=\"legal-ref jurisprudence\" target=\"_blank\">Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a> on due process.",
  ].join("\n"),
  court: "**Issue:** whether the two-notice rule was observed.\n\nThe employer served *one* notice only.",
  opposing: "> The employer will say the warning **was** the first notice.\n\n---\n\nThat argument is weak.",
  gaps: ["- No copy of the employment contract.", "Payslips for **2025** are missing."],
  redTeam: [
    "### 4. Damages Deflation & Settlement Reality Check",
    "",
    "**Bottom line:** the claim is strong on procedure, weaker on damages.",
    "",
    "#### D. Employment status is an unresolved exposure",
    "",
    "1. Backwages from dismissal to finality.",
    "2. Separation pay in lieu of reinstatement.",
    "   - only if reinstatement is no longer viable",
    "   - see [Labor Code Art. 294 Law](https://lawphil.net/statutes/presdecs/pd1974/pd_442_1974.html)",
    "",
    "**Risk of Total Loss: 60 percent.** A 5 * 3 multiplier is *not* realistic.",
    "",
    "1. Settle early.",
    "2. Keep the payroll records.",
    "",
    "| Head | Estimate |",
    "|---|---|",
    "| **Backwages** | PHP 420,000 |",
    "| Damages | see [Library](/homepage/library/case/abc) |",
  ].join("\n"),
  claimText: "Ms. Reyes received **one** notice — see <a href=\"https://juris.ph/case/x\" class=\"legal-ref jurisprudence\">Sillano Jurisprudence</a>.",
  findingLabel: "**Procedural due process** was not observed",
  findingNotes: "Only *one* notice was served.",
  strategyLabel: "File a position paper",
  strategyNotes: "- Attach the termination letter\n- Attach the warning",
  contradiction: { factKey: "**dismissal_date**", left: "3 March 2026", right: "*5 March 2026*" },
  citation: {
    quoted: "the **two-notice** rule",
    cited: "<a href=\"https://juris.ph/case/sillano\" class=\"legal-ref jurisprudence\">Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a>",
    title: "Sillano v. JGC Philippines, Inc.",
  },
};

const UK: SampleText = {
  caseName: "Hartley v Brookfield Retail Ltd",
  actionType: "Breach of warranty",
  jurisdiction: "England and Wales — High Court (KBD)",
  narrative: [
    "# Summary",
    "",
    "The buyer acquired the shares under an SPA dated 1 June 2025. The warranty claim turns on",
    "the disclosure letter.",
    "",
    "## Chronology",
    "",
    "* 1 June 2025 — completion.",
    "* 9 Sept 2025 — notice of claim.",
    "  * served by email only",
  ].join("\n"),
  court: "The contractual notice clause is read strictly: [*Nobahar-Cookson v The Hut Group Ltd* [2016] EWCA Civ 128 Jurisprudence](https://caselaw.nationalarchives.gov.uk/ewca/civ/2016/128).",
  opposing: "The seller relies on the **time bar** in clause 9.2 and on `clause 9.4`.",
  gaps: ["The disclosure bundle index", "Board minutes for May 2025"],
  redTeam: [
    "## A. Notice validity",
    "",
    "***Fatal if lost.*** The notice must state the grounds *with reasonable detail*.",
    "",
    "### Authorities",
    "",
    "- <a href=\"https://caselaw.nationalarchives.gov.uk/uksc/2017/24\" class=\"legal-ref jurisprudence\" target=\"_blank\">Wood v Capita Insurance Services Ltd [2017] UKSC 24 Jurisprudence</a>",
    "- [Companies Act 2006, s 172 Law](https://www.legislation.gov.uk/ukpga/2006/46/section/172)",
    "",
    "## B. Quantum",
    "",
    "1. Diminution in value.",
    "2. Costs of remediation.",
    "",
    "An unmatched *asterisk stays as written, and snake_case_names too.",
  ].join("\n"),
  claimText: "Notice was served on *9 September 2025*.",
  findingLabel: "Notice may be **out of time**",
  findingNotes: "AI",
  strategyLabel: "Seek a *standstill* agreement",
  strategyNotes: "AI",
  contradiction: { factKey: "completion_date", left: "1 June 2025", right: "2 June 2025" },
  citation: {
    quoted: "reasonable detail",
    cited: "[Wood v Capita [2017] UKSC 24 Jurisprudence](https://caselaw.nationalarchives.gov.uk/uksc/2017/24)",
    title: "Wood v Capita Insurance Services Ltd",
  },
};

const KR: SampleText = {
  caseName: "김민수 대 한빛건설 주식회사",
  actionType: "공사대금 청구",
  jurisdiction: "서울중앙지방법원",
  narrative: [
    "## 사건 개요",
    "",
    "원고 **김민수**는 2024년 5월 피고 *한빛건설*과 인테리어 공사 계약을 체결하였다.",
    "",
    "- 계약금: 3,000만 원",
    "- 잔금: 미지급",
  ].join("\n"),
  court: "**쟁점:** 하자 보수 의무의 이행 여부.",
  opposing: "피고는 *하자가 경미하다*고 주장할 것이다.",
  gaps: ["준공 검사 확인서", "하자 사진 원본"],
  redTeam: [
    "### 1. 손해배상 범위",
    "",
    "**결론:** 잔금 청구는 유리하나 지연손해금은 다툼이 있다.",
    "",
    "1. 잔금 2,000만 원",
    "2. 지연손해금",
    "",
    "참고: [대법원 2019다12345 판결 Jurisprudence](https://glaw.scourt.go.kr/case/2019da12345)",
    "",
    "#### 가. 하자 주장",
    "",
    "- 하자는 *경미*하다.",
  ].join("\n"),
  claimText: "원고는 **잔금**을 받지 못하였다.",
  findingLabel: "**계약 위반** 가능성",
  findingNotes: "잔금 미지급",
  strategyLabel: "내용증명 발송",
  strategyNotes: "AI",
  contradiction: { factKey: "준공일", left: "2024-09-01", right: "*2024-09-15*" },
  citation: { quoted: "하자 보수", cited: "민법 제667조", title: "민법" },
};

const SAMPLES: Record<SampleJurisdiction, SampleText> = { PH, UK, KR };

export function sampleSnapshot(jurisdiction: SampleJurisdiction): CaseSnapshotResult {
  const t = SAMPLES[jurisdiction];
  const snapshot = {
    case: { caseName: t.caseName, actionType: t.actionType, jurisdiction: t.jurisdiction },
    lastRefreshedAt: new Date("2026-12-01T00:00:00Z"),
    reconstruction: {
      narrative: t.narrative,
      narrativeCourt: t.court,
      narrativeOpposing: t.opposing,
      gaps: t.gaps,
      claims: [{ text: t.claimText, category: "GROUNDED", sourceLabel: "evidence-01.pdf" }],
    },
    findings: [
      { category: "LEGAL_ISSUE", label: t.findingLabel, notes: t.findingNotes, sourceLabel: "evidence-01.pdf" },
      { category: "STRENGTH", label: t.findingLabel, notes: null, sourceLabel: null },
    ],
    procedure: {
      items: [{ kind: "STRATEGY", label: t.strategyLabel, notes: t.strategyNotes, sourceLabel: "evidence-02.pdf" }],
    },
    redTeamAssessment: {
      content: t.redTeam,
      claims: [{ text: t.claimText, category: "INFERENCE", sourceLabel: null }],
    },
    documents: [
      { id: "doc-1", name: "evidence-01.pdf", isExhibit: true, ragStatus: "READY" },
      { id: "doc-2", name: "evidence-02.pdf", isExhibit: false, ragStatus: "READY" },
    ],
    evidence: {
      contradictions: [
        {
          factKey: t.contradiction.factKey,
          leftDocumentId: "doc-1",
          leftValue: t.contradiction.left,
          rightDocumentId: "doc-2",
          rightValue: t.contradiction.right,
          confidence: 0.82,
        },
      ],
    },
    law: {
      citations: [
        {
          quotedText: t.citation.quoted,
          citedReference: t.citation.cited,
          status: "VERIFIED",
          resolvedAuthority: { title: t.citation.title },
        },
      ],
    },
  };
  return snapshot as unknown as CaseSnapshotResult;
}
