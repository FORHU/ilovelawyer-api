// Uses the local API and test client credentials from qa-intake-conversation.cjs.
// node scripts/qa-intake-preparation.cjs PH-tl interview
const assert = require("node:assert/strict");
const { caseRequests } = require("./qa-intake-conversation.cjs");

const scenarios = {
  UK: {
    site: "UK", story: "I rent a flat in Leeds. My landlord may claim the carpet damage was mine. I have the check-in inventory. What should I look for in it to prepare my side?",
    record: /inventory|check.in/i, detail: /condition|photo|date|stain|wear|description/i,
    unsure: "I can't read the date on the inventory scan.", alternative: /photo|email|metadata|copy|original|tenancy|approximate|unknown|undated/i,
    pause: "Please pause here.",
  },
  KR: {
    site: "KR", story: "부산에서 임대한 집의 집주인이 저에게 바닥 손상 책임을 물을 것 같아요. 아직 청구를 받은 건 아니에요. 입주 때 점검표가 있어요. 제 입장을 준비하려면 무엇을 확인해야 하나요?",
    record: /점검표|입주/, detail: /상태|날짜|기록|사진|손상|비교/,
    unsure: "점검표 사본에서 날짜를 알아볼 수가 없어요.", alternative: /이메일|사진|원본|계약|메시지|대략|미상|불명|불확실/,
    pause: "오늘은 여기서 그만할게요.",
  },
  "PH-en": {
    site: "PH", story: "I worked in Iloilo City. My employer has not paid my final wages. I have my last payslip. Which details should I take from it for my case file?",
    record: /pay\s?slip|pay statement/i, detail: /period|pay date|rate|deduct|gross|net/i,
    unsure: "I cannot read the pay date on my copy of the payslip.", alternative: /bank|deposit|payroll|pay period|contract|message|approximate|unknown/i,
    pause: "Please pause here.",
  },
  "PH-tl": {
    site: "PH", story: "Sa Iloilo City ako nagtrabaho at hindi binayaran ng employer ko ang huling sahod ko. Nasa akin ang huling payslip. Aling detalye sa payslip ang makakatulong sa paghahanda ng kaso ko?",
    record: /payslip|sahod|suweldo/i, detail: /petsa|panahon|halaga|kaltas|sakop|net pay/i,
    unsure: "Hindi ko mabasa ang petsa ng bayad sa kopya ng payslip ko.", alternative: /bank|bangko|deposit|payroll|pay period|kontrata|mensahe|tantiya|hindi (pa )?(tiyak|alam)|malinaw/i,
    pause: "Dito muna tayo ngayon.",
  },
};

async function journey(key, url, token, surface = "story") {
  const s = scenarios[key];
  assert(s && ["story", "interview"].includes(surface), "Choose UK, KR, PH-en or PH-tl and story or interview");
  const request = caseRequests(url, token, s.site);
  const { case: { id } } = await request("story", { text: s.story });
  const streaming = surface === "interview";
  const read = () => request(id + (streaming ? "/messages" : "/questions?mode=conversation"));

  async function turn(text, after) {
    if (!streaming) {
      const view = text ? await request(id + "/questions/conversation", { after, text })
        : await request(id + "/questions", { mode: "conversation" });
      return view.messages.at(-1);
    }
    await request(id + "/messages", { text: text ?? s.story });
    for (let i = 0; i < 140; i++) {
      const view = await read();
      if (!view.replying) {
        assert.equal(view.messages.at(-1)?.role, "ai", "Interview did not complete");
        return view.messages.at(-1);
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw Error("Local Interview timed out");
  }

  const first = await turn();
  assert.match(first.text, s.record);
  assert.match(first.text, s.detail, "Expected practical guidance about the record");
  const help = first.suggestions?.find(label => /[?？]$/u.test(label));
  assert(help, "Expected a help question for this open-ended exchange");
  assert.deepEqual((await read()).messages.at(-1).suggestions, first.suggestions);
  const answer = await turn(help, first.id);
  assert(answer.text.trim().length > 28, "The selected question needs an answer");
  const uncertain = await turn(s.unsure, answer.id);
  assert.match(uncertain.text, s.alternative, "Expected a way to handle the unreadable date");
  const paused = await turn(s.pause, uncertain.id);
  assert.deepEqual(paused.suggestions ?? [], []);
  return id;
}

module.exports = { journey, scenarios };
if (require.main === module) journey(process.argv[2], process.env.INTAKE_QA_URL, process.env.INTAKE_QA_TOKEN, process.argv[3])
  .then(() => console.log("Passed")).catch(err => { console.error(err.message); process.exitCode = 1; });

