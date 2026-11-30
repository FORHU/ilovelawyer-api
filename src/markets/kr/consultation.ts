/** Only requests created with this consent enter the Korean direct-approval workflow.
 * Older records keep their original viewing, consent and settlement rules. */
export const KR_CONSULTATION_VERSION = "kr-2026-12-01-consultation-v1";

export const krConsultationConsent = {
  workflow: "KR_DIRECT" as const,
  version: KR_CONSULTATION_VERSION,
  consentText: [
    "선택한 변호사 한 명에게만 상담 분야와 일반 상담 요청을 보냅니다. 이 단계에서는 이름, 메모, 문서 및 대화 내용을 제공하지 않습니다.",
    "변호사가 이해충돌 확인을 시작하면 의뢰인과 사건 당사자의 이름을 확인할 수 있습니다.",
    "변호사가 이해충돌이 없음을 확인하고 상담 요청을 승인하면 사건 자료, 첨부 서류 및 기존 상담 대화를 확인할 수 있습니다. 변호사에게는 업무용 사건 사본이 생성됩니다.",
    "동의를 거부하면 이 상담 요청은 전송되지 않습니다. 승인 전에 요청을 철회할 수 있습니다. 승인 후 상담을 종료해도 이미 공유된 사건 사본은 변호사의 업무 공간에 남습니다.",
  ].join("\n\n"),
  referralDisclosure: "",
};
