/** Only requests created with this consent enter the Korean direct-approval workflow.
 * Older records keep their original viewing, consent and settlement rules. */
export const KR_CONSULTATION_VERSION = "kr-2026-12-01-consultation-v1";

export const KR_SHARING_VERSION = "kr-sharing-2026-12-v1";
export const KR_SELECTIVE_CONSULTATION_VERSION = "kr-2026-12-06-consultation-v2";
export const KR_SCOPED_CONSENT = "kr-scoped-2026-12-v1";
export const KR_SCOPED_SHARING = "kr-scoped-sharing-2026-12-v1";
export const scopedIssuance = () => process.env.KR_UPFRONT_CONSENT_ENABLED === "true";
export const KR_CONSULTATION_VERSIONS = [KR_CONSULTATION_VERSION, KR_SELECTIVE_CONSULTATION_VERSION, KR_SCOPED_CONSENT];
export const isKrConsultationVersion = (version: string | null | undefined) => !!version && KR_CONSULTATION_VERSIONS.includes(version);
export const krSharingVersion = (selective: boolean) => selective ? "kr-sharing-2026-12-v2" : KR_SHARING_VERSION;

export const krSharingPurposes = [
  { purpose: "CASE_AREA", text: "상담 요청 시 사건 분야를 제공합니다." },
  { purpose: "CONFLICT_NAMES", text: "이해충돌 확인을 위해 아래에 입력한 이름을 제공합니다. 이름은 비워 둘 수 있습니다." },
  { purpose: "REQUEST_SENSITIVE", text: "상담 요청에 민감정보가 포함된 경우 해당 정보를 제공합니다." },
  { purpose: "APPROVAL_CASE", text: "이해충돌 확인을 마치고 상담을 승인할 때 사건 내용과 서류, 대화의 업무용 사본을 제공합니다." },
  { purpose: "APPROVAL_SENSITIVE", text: "상담 승인 후 제공되는 사건 자료에 포함된 민감정보를 제공합니다." },
] as const;

export const requestPermissions = krSharingPurposes.slice(0, 3);
export const approvalPermissions = krSharingPurposes.slice(3);

export const krConsultationConsent = {
  workflow: "KR_DIRECT" as const,
  version: KR_CONSULTATION_VERSION,
  sharingVersion: KR_SHARING_VERSION,
  permissions: requestPermissions,
  approvalPermissions,
  consentText: [
    "선택한 변호사 한 명에게만 상담 분야와 일반 상담 요청을 보냅니다. 이 단계에서는 이름, 메모, 문서 및 대화 내용을 제공하지 않습니다.",
    "변호사가 이해충돌 확인을 시작하면 의뢰인이 제공하기로 한 이름을 확인할 수 있습니다.",
    "변호사가 이해충돌이 없음을 확인하고 상담 요청을 승인하면 사건 자료, 첨부 서류 및 기존 상담 대화를 확인할 수 있습니다. 변호사에게는 업무용 사건 사본이 생성됩니다.",
    "동의를 거부하면 이 상담 요청은 전송되지 않습니다. 승인 전에 요청을 철회할 수 있습니다. 승인 후 상담을 종료해도 이미 공유된 사건 사본은 변호사의 업무 공간에 남습니다.",
  ].join("\n\n"),
  referralDisclosure: "",
};
