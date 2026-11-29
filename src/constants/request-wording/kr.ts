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
};
