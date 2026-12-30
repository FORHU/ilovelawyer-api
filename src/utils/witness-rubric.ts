export type WitnessStatusValue = "READY" | "ADVERSE" | "OUTSTANDING";

/**
 * Deterministic witness-credibility scorer. Measures how reliable an account looks on the papers
 * (not truthfulness or demeanour). A classifier only supplies one option per factor; the score,
 * band, flags and suggested status are all computed here so the same answers always give the same
 * result. Weights and band cut-offs are provisional until counsel signs them off.
 */
export const RUBRIC_VERSION = 1;

export const RUBRIC = {
  A: { label: "Basis of knowledge", options: { OWN: 20, MIXED: 10, REPORTED: 0 } },
  B: { label: "Specificity", options: { SPECIFIC: 10, SOME: 5, VAGUE: 0 } },
  C: { label: "Contemporaneity", options: { WEEKS: 10, MONTHS: 5, OVER_YEAR: 0 } },
  D: { label: "Internal consistency", options: { NONE: 15, MINOR: 8, MATERIAL: 0 } },
  E: { label: "Corroboration", options: { CONFIRMED: 20, PARTIAL: 10, UNSUPPORTED: 0 } },
  F: { label: "Contradiction", options: { NONE: 15, PERIPHERAL: 8, CENTRAL: 0 } },
  G: { label: "Interest or motive", options: { NONE: 10, SOME: 5, DIRECT_STAKE: 0 } },
} as const;

export type FactorKey = keyof typeof RUBRIC;
export const FACTOR_KEYS = Object.keys(RUBRIC) as FactorKey[];

/** One option per factor; null/absent = the papers don't show it (not assessable, never zero). */
export type FactorAnswers = Partial<Record<FactorKey, string | null>>;

/** Without these two the score would rest on too little to mean anything. */
const REQUIRED_FACTORS: FactorKey[] = ["A", "D"];
const MIN_ASSESSABLE_POINTS = 60;
/** Below this many assessable points (A and D together are worth 35) no number is given at all:
 * one or two answered factors turn into a 0 or a 100 that reads as a verdict on the witness. */
const MIN_PROVISIONAL_POINTS = 35;

export type CredibilityBand = "HIGH" | "MODERATE" | "LOW" | "WEAK";
const BANDS: { min: number; band: CredibilityBand }[] = [
  { min: 75, band: "HIGH" },
  { min: 55, band: "MODERATE" },
  { min: 35, band: "LOW" },
  { min: 0, band: "WEAK" },
];

export type WitnessFlag = "CENTRAL_CONTRADICTION" | "MAINLY_HEARSAY" | "STATEMENT_NOT_RECEIVED" | "DIRECT_STAKE";

export interface FactorPoints {
  answer: string | null;
  /** Null when not assessable. */
  points: number | null;
  max: number;
}

export interface RubricResult {
  version: number;
  factors: Record<FactorKey, FactorPoints>;
  earned: number;
  assessable: number;
  /** Provisional when `insufficientReason` is set; null only when no factor could be assessed. */
  score: number | null;
  band: CredibilityBand | null;
  insufficientReason: string | null;
  flags: WitnessFlag[];
  suggestedStatus: WitnessStatusValue;
}

function maxPoints(key: FactorKey): number {
  return Math.max(...Object.values(RUBRIC[key].options));
}

/** An answer that isn't one of the factor's options is treated as not assessable. */
function pointsFor(key: FactorKey, answer: string | null | undefined): number | null {
  if (!answer) return null;
  const options = RUBRIC[key].options as Record<string, number>;
  return Object.prototype.hasOwnProperty.call(options, answer) ? options[answer] : null;
}

export function bandFor(score: number): CredibilityBand {
  return BANDS.find((b) => score >= b.min)!.band;
}

/** The language the witness texts the lawyer reads are written in: the KR site's Korean cases get
 * Korean, everything else English. The classifier prompts always use the English wording. */
export type WitnessTextLanguage = "ko" | "en";

/** The factor names in Korean, for what the lawyer reads (the English labels stay in RUBRIC). */
const FACTOR_LABELS_KO: Record<FactorKey, string> = {
  A: "인식의 근거",
  B: "구체성",
  C: "진술 시점",
  D: "내적 일관성",
  E: "다른 자료의 뒷받침",
  F: "모순",
  G: "이해관계 또는 동기",
};

export function factorLabel(key: FactorKey, language: WitnessTextLanguage = "en"): string {
  return language === "ko" ? FACTOR_LABELS_KO[key] : RUBRIC[key].label;
}

export function scoreWitness(answers: FactorAnswers, statementReceived: boolean, language: WitnessTextLanguage = "en"): RubricResult {
  const factors = {} as Record<FactorKey, FactorPoints>;
  let earned = 0;
  let assessable = 0;
  for (const key of FACTOR_KEYS) {
    const points = pointsFor(key, answers[key]);
    factors[key] = { answer: points === null ? null : (answers[key] as string), points, max: maxPoints(key) };
    if (points !== null) {
      earned += points;
      assessable += factors[key].max;
    }
  }

  const missing = REQUIRED_FACTORS.filter((k) => factors[k].points === null);
  let insufficientReason: string | null = null;
  if (missing.length) {
    insufficientReason =
      language === "ko"
        ? `서류만으로는 ${missing.map((k) => FACTOR_LABELS_KO[k]).join(", ")}을(를) 평가할 수 없습니다.`
        : `${missing.map((k) => RUBRIC[k].label).join(" and ")} could not be assessed from the papers.`;
  } else if (assessable < MIN_ASSESSABLE_POINTS) {
    insufficientReason =
      language === "ko"
        ? `100점 중 ${assessable}점만 평가할 수 있습니다(최소 ${MIN_ASSESSABLE_POINTS}점).`
        : `Only ${assessable} of 100 points could be assessed (minimum ${MIN_ASSESSABLE_POINTS}).`;
  }

  // A thin record still gets a number — what the assessable factors show — but it stays provisional:
  // `insufficientReason` is kept, and no band is given, so the suggested status doesn't lean on it.
  // Null when fewer than MIN_PROVISIONAL_POINTS could be assessed: a 0 or 100 from 10 points of 100
  // says nothing about the witness, and the panel then shows "Not enough data to score".
  const score = assessable >= MIN_PROVISIONAL_POINTS ? Math.round((earned / assessable) * 100) : null;
  const band = score === null || insufficientReason ? null : bandFor(score);

  const flags: WitnessFlag[] = [];
  if (answers.F === "CENTRAL") flags.push("CENTRAL_CONTRADICTION");
  if (answers.A === "REPORTED") flags.push("MAINLY_HEARSAY");
  if (!statementReceived) flags.push("STATEMENT_NOT_RECEIVED");
  if (answers.G === "DIRECT_STAKE") flags.push("DIRECT_STAKE");

  let suggestedStatus: WitnessStatusValue;
  // OUTSTANDING means something is missing (statement or information); a scored witness is
  // READY when credible and otherwise ADVERSE, so a Low band is not left in limbo.
  if (flags.includes("CENTRAL_CONTRADICTION") || band === "WEAK" || band === "LOW") suggestedStatus = "ADVERSE";
  else if (!statementReceived || score === null || insufficientReason) suggestedStatus = "OUTSTANDING";
  else suggestedStatus = "READY";

  return { version: RUBRIC_VERSION, factors, earned, assessable, score, band, insufficientReason, flags, suggestedStatus };
}

/**
 * The wording each classifier is given, one place so the Chat Wonder prompt and the Jev questions
 * can't drift apart. Options are defined by what the papers show, never by an impression.
 */
export const FACTOR_DEFINITIONS: Record<FactorKey, { question: string; options: Record<string, string> }> = {
  A: {
    question: "On what basis does the witness know what they say?",
    options: {
      OWN: "they describe what they personally saw, did or heard, or cite their own records",
      MIXED: "part is first-hand and part is repeated from others or unsourced",
      REPORTED: "most of it is repeated from others, or the source of their knowledge is not stated",
    },
  },
  B: {
    question: "How specific is the account?",
    options: {
      SPECIFIC: "it gives named dates, places, people or amounts for the key events",
      SOME: "some key events are specific and others are general",
      VAGUE: "the key events are described only in general terms",
    },
  },
  C: {
    question: "How soon after the events was the account made?",
    options: {
      WEEKS: "within a few weeks of the events, or it is a contemporaneous record",
      MONTHS: "within a year but more than a few weeks after",
      OVER_YEAR: "more than a year after the events",
    },
  },
  D: {
    question: "Is the account consistent within itself?",
    options: {
      NONE: "no part of the account conflicts with another part",
      MINOR: "small inconsistencies on points that do not affect the substance",
      MATERIAL: "parts of the account conflict on a point that matters to the case",
    },
  },
  E: {
    question: "Do other documents in the case bear out the account?",
    options: {
      CONFIRMED: "independent documents or other witnesses confirm the key points",
      PARTIAL: "some key points are confirmed and others are not addressed",
      UNSUPPORTED: "other documents that could confirm the account exist and do not support it",
    },
  },
  F: {
    question: "Does anything in the case contradict the account?",
    options: {
      NONE: "no listed contradiction or other document conflicts with it",
      PERIPHERAL: "a conflict exists but on a side point",
      CENTRAL: "a conflict exists on a point the case depends on",
    },
  },
  G: {
    question: "Does the witness have an interest in the outcome?",
    options: {
      NONE: "nothing in the papers suggests any stake or motive",
      SOME: "a relationship, employment or loyalty that could colour the account",
      DIRECT_STAKE: "the witness stands to gain or lose directly from the outcome",
    },
  },
};

/** FACTOR_DEFINITIONS in Korean, for the questions and options the lawyer reads in the witness
 * pane. Same keys and meaning; the classifiers keep the English wording above. */
export const FACTOR_DEFINITIONS_KO: Record<FactorKey, { question: string; options: Record<string, string> }> = {
  A: {
    question: "증인은 무엇을 근거로 진술 내용을 알고 있습니까?",
    options: {
      OWN: "직접 보고, 하고, 들은 것을 진술하거나 자신의 기록을 근거로 듭니다",
      MIXED: "일부는 직접 경험이고 일부는 다른 사람에게서 들었거나 출처가 없습니다",
      REPORTED: "대부분 다른 사람에게서 들은 것이거나 인식의 출처가 밝혀져 있지 않습니다",
    },
  },
  B: {
    question: "진술은 얼마나 구체적입니까?",
    options: {
      SPECIFIC: "핵심 사건의 날짜, 장소, 사람 또는 금액을 특정합니다",
      SOME: "핵심 사건 중 일부는 구체적이고 일부는 일반적입니다",
      VAGUE: "핵심 사건을 일반적인 표현으로만 설명합니다",
    },
  },
  C: {
    question: "진술은 사건 후 얼마나 지나서 이루어졌습니까?",
    options: {
      WEEKS: "사건 후 몇 주 안이거나 당시의 기록입니다",
      MONTHS: "몇 주 이상 지났지만 1년 안입니다",
      OVER_YEAR: "사건 후 1년이 넘었습니다",
    },
  },
  D: {
    question: "진술은 그 자체로 일관됩니까?",
    options: {
      NONE: "진술의 어느 부분도 다른 부분과 충돌하지 않습니다",
      MINOR: "실질에 영향이 없는 점에서 작은 불일치가 있습니다",
      MATERIAL: "사건에 중요한 점에서 진술의 일부가 서로 충돌합니다",
    },
  },
  E: {
    question: "사건의 다른 자료가 진술을 뒷받침합니까?",
    options: {
      CONFIRMED: "독립된 문서나 다른 증인이 핵심 사항을 확인합니다",
      PARTIAL: "핵심 사항 중 일부는 확인되고 일부는 다뤄지지 않습니다",
      UNSUPPORTED: "진술을 확인할 수 있는 다른 문서가 있지만 진술을 뒷받침하지 않습니다",
    },
  },
  F: {
    question: "사건의 자료 중 진술과 모순되는 것이 있습니까?",
    options: {
      NONE: "목록의 모순이나 다른 문서와 충돌하는 부분이 없습니다",
      PERIPHERAL: "충돌이 있지만 부수적인 점에 관한 것입니다",
      CENTRAL: "사건의 핵심이 되는 점에서 충돌이 있습니다",
    },
  },
  G: {
    question: "증인은 결과에 이해관계가 있습니까?",
    options: {
      NONE: "서류상 어떤 이해관계나 동기도 보이지 않습니다",
      SOME: "진술에 영향을 줄 수 있는 관계, 고용 또는 충성 관계가 있습니다",
      DIRECT_STAKE: "증인은 결과에 따라 직접 이익을 얻거나 손해를 봅니다",
    },
  },
};

/** The question and options the lawyer reads for a factor, in their language. */
export function factorDefinition(key: FactorKey, language: WitnessTextLanguage = "en"): { question: string; options: Record<string, string> } {
  return language === "ko" ? FACTOR_DEFINITIONS_KO[key] : FACTOR_DEFINITIONS[key];
}
