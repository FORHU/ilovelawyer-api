import type { RequestWording } from "./types";

/** KR wording (Korean, text only). DRAFT, needs Korean counsel's review (Hana). */
export const KR_WORDING: RequestWording = {
  removalNotice: {
    // PLACEHOLDER: no draft exists for these two notices yet. Hana to write; Pixel's stand-in only,
    // built from Hana's own phrases (2026-11-29 KR e2e note, section 5). Check every sentence.
    lawyer: {
      subject: "보낸 견적이 철회되었습니다",
      heading: "보낸 견적이 철회되었습니다",
      direct: "더 이상 견적을 사용하지 않아 의뢰 요청 {ref}의 견적이 철회되었습니다. 지급하거나 받을 금액은 없습니다. 의뢰인이 변호사님을 선택하셨으므로 {until}까지 이해충돌 여부를 확인한 뒤 사건을 승인하실 수 있습니다.",
      other: "더 이상 견적을 사용하지 않아 의뢰 요청 {ref}의 견적이 철회되었습니다. 지급하거나 받을 금액은 없으며, 따로 하실 일은 없습니다.",
      button: "의뢰 요청 보기",
    },
    client: {
      subject: "변호사의 견적이 종료되었습니다",
      heading: "요청에 대한 견적이 종료되었습니다",
      direct: "더 이상 견적을 사용하지 않아 요청에 대한 견적이 철회되었습니다. 청구된 금액은 없습니다. 선택하신 변호사가 사건을 승인할 수 있으며, 따로 하실 일은 없습니다.",
      other: "더 이상 견적을 사용하지 않아 요청에 대한 견적이 철회되었고 요청은 종료됩니다. 청구된 금액은 없습니다. 변호사를 한 명 직접 선택해 다시 요청하실 수 있습니다.",
      button: "사건 화면으로 이동",
    },
  },

  // From Hana's 2026-11-29 draft (hana/2026-11-29-e2e-kr-requirements.md, section 5C and 5D), except where marked.
  announceNamed: "의뢰인이 변호사님께 의뢰를 요청했습니다: {area}. 긴급도: {urgency}. {closes}까지 수락할 수 있으며, 그 시간이 지나면 요청은 종료됩니다.",
  announceNamedParagraph: "", // unused: KR email is text only
  reminder: {
    subject: "의뢰 요청 수락 시간이 2시간 후 끝납니다",
    text: "의뢰 요청의 24시간 검토 시간이 {ends}에 끝납니다. 그 전에 사건을 승인하지 않으면 요청이 종료되고 변호사님은 이름 등 정보를 더 이상 볼 수 없습니다.",
    paragraph: "", // unused: KR email is text only
  },
  holdLapsed: {
    title: "검토 시간이 끝났습니다",
    message: "24시간 안에 사건을 승인하지 않아 요청이 종료되었습니다.",
  },
  // PLACEHOLDER: not in any draft. Hana to write. Built from her own phrases.
  requestClosedForLawyer: {
    title: "의뢰 요청이 종료되었습니다",
    message: "사건이 승인되지 않은 채 요청이 종료되어 더 이상 사건 정보를 볼 수 없습니다.",
  },
  clientExpired: {
    heading: "이번 요청이 종료되었습니다",
    reason:
      "선택하신 변호사가 24시간 안에 사건을 승인하지 않아 요청이 종료되었습니다. 변호사는 더 이상 사건 정보와 이름을 볼 수 없습니다. 사건 화면에서 다른 변호사를 직접 선택해 다시 요청하실 수 있습니다.",
  },
  approved: {
    heading: "{lawyer}가 사건을 승인했습니다",
    message:
      "{lawyer}가 이해충돌이 없음을 확인하고 사건을 승인했습니다. 이제 이 변호사가 사건 내용, 서류, AI와의 대화 내용을 볼 수 있습니다. 사건 화면에서 변호사와 메시지를 주고받을 수 있습니다. 선임 조건은 변호사와 직접 정하세요.",
  },
};
