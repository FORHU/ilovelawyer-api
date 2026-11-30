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
  // PLACEHOLDER: no draft exists for an old request that went to several lawyers. Hana to write; Pixel's stand-in only.
  clientExpiredBroadcast: {
    heading: "이번 요청이 종료되었습니다",
    reason: "정해진 시간 안에 사건을 맡은 변호사가 없어 요청이 종료되었습니다. 사건 화면에서 변호사를 직접 선택해 다시 요청하실 수 있습니다.",
  },
  approved: {
    heading: "{lawyer}가 사건을 승인했습니다",
    message:
      "{lawyer}가 이해충돌이 없음을 확인하고 사건을 승인했습니다. 이제 이 변호사가 사건 내용, 서류, AI와의 대화 내용을 볼 수 있습니다. 사건 화면에서 변호사와 메시지를 주고받을 수 있습니다. 선임 조건은 변호사와 직접 정하세요.",
  },

  // Hana's consent text, section 5A (her bold marks dropped). DRAFT, NOT APPROVED. Needs Korean counsel's
  // review, and Joel's answer on the fee sentence (her Q-J2): this text says nothing about fees.
  directConsent: {
    version: "kr-2026-11-29-approve-draft-1",
    text: [
      "선택한 변호사 1명에게 사건 정보를 제공하는 것에 대한 동의",
      "1. 제공받는 사람과 목적. 직접 선택하신 변호사 1명에게, 그 변호사가 사건을 맡을 수 있는지 검토하고 이해충돌 여부를 확인할 목적으로 정보를 제공합니다.",
      "2. 1단계: 먼저 보내는 정보. 이름과 서류를 뺀 사건 요약(사건 분야, 긴급도, 사실관계 요약)만 먼저 보냅니다.",
      "3. 2단계: 변호사가 요청을 수락하면. 이해충돌 확인을 위해서만, 의뢰인과 사건 관련 인물·단체의 이름을 볼 수 있습니다.",
      "4. 3단계: 변호사가 사건을 승인하면. 변호사는 이해충돌이 없음을 확인한 뒤 승인합니다. 승인한 때부터 그 변호사는 사건 내용, 서류, AI와의 대화 내용, 의뢰인의 이름과 연락처를 볼 수 있습니다.",
      "5. 승인하지 않으면. 변호사가 24시간 안에 승인하지 않거나 사건을 맡지 않기로 하면 요청이 끝나고, 그 변호사는 더 이상 사건 정보와 이름을 볼 수 없습니다. 다만 변호사가 이미 확인한 내용은 기억하고 있을 수 있으며, 변호사는 법에 따라 직무상 알게 된 비밀을 지킬 의무가 있습니다. 다른 변호사에게 자동으로 전달되지 않으며, 원하시면 다른 변호사를 직접 선택해 다시 요청할 수 있습니다.",
      "6. 보관 기간. 승인된 변호사는 의뢰가 끝난 뒤에도 법령과 직무상 의무에 따라 사건 기록의 사본을 보관할 수 있습니다. 이 사본은 변호사가 관리하며 ilovelawyer가 삭제할 수 없습니다.",
      "7. 거부할 권리. 동의하지 않으셔도 사건 만들기, 서류 보관 등 다른 기능은 이용할 수 있습니다. 다만 변호사에게 요청을 보낼 수 없습니다. 동의는 요청이 승인되기 전까지 요청을 취소하여 철회할 수 있습니다.",
      "8. ilovelawyer의 역할. ilovelawyer는 의뢰인이 변호사를 직접 선택해 요청을 전달하는 도구이며, 변호사 선임 계약의 당사자가 아닙니다. 선임 여부와 그 조건은 의뢰인과 변호사 사이에서 직접 정합니다.",
    ].join("\n\n"),
  },
};
