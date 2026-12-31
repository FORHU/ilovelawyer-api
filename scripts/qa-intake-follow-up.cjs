// With an authenticated local test client, run: node scripts/qa-intake-follow-up.cjs KR-en
// Uses the same INTAKE_QA_URL and INTAKE_QA_TOKEN as qa-intake-conversation.cjs.
const assert = require("node:assert/strict");
const { caseRequests } = require("./qa-intake-conversation.cjs");

const english = {
  story: "My last wages never arrived after I left work. I want to recover them.",
  pause: "Can I upload my payslip later? I want to pause here for today.",
  upload: /later|tomorrow|another time|when.{0,18}ready/iu,
};
const scenarios = {
  UK: { ...english, site: "UK", town: "Leeds", employer: "Cedar Dispatch", place: /part of the UK|where in the UK|England and Wales|Scotland|Northern Ireland/iu,
    workplace: "I worked at Cedar Dispatch in Leeds. Rowan Pike supervised my shifts and Robin Vale was the director.",
    wages: "I left on 30 September 2025. My final £800 was due on 5 October 2025. Nothing was paid and there was no offer." },
  KR: { site: "KR", town: "인천", employer: "하늘물류", place: /어디|지역|시.{0,6}도|도시|근무지|일한 곳/iu,
    story: "퇴사 후 마지막 급여와 퇴직금을 받지 못했어요. 못 받은 돈을 돌려받고 싶어요.",
    workplace: "제 고용주는 하늘물류예요. 인천 서구에 있는 하늘물류 창고에서 일했어요. 팀장은 오민수이고 대표는 한지후예요.",
    wages: "2025년 9월 30일에 퇴사했어요. 10월 5일에 급여 80만 원과 퇴직금 60만 원을 받기로 했는데 아무것도 받지 못했고 제안도 없었어요.",
    pause: "급여명세서는 나중에 올려도 될까요? 오늘은 여기서 그만할게요.", upload: /나중|다음|추후|언제든/iu },
  "KR-en": { ...english, site: "KR", town: "Incheon", employer: "Bay Freight", place: /city|province|where|part of Korea/iu,
    workplace: "My employer is Bay Freight. I worked at its warehouse in Seo-gu, Incheon. Jo managed shifts and Kim was the director.",
    wages: "I left on 30 September 2025. My final 800,000 won was due on 5 October 2025. Nothing was paid and there was no offer." },
  "PH-en": { ...english, site: "PH", town: "Iloilo", employer: "Narra Dispatch", place: /city|town|municipality|where/iu,
    workplace: "I worked for Narra Dispatch in Iloilo City. Tomas Reyes supervised shifts and Clara Cruz was the director.",
    wages: "I left on 30 September 2025. My final ₱8,000 was due on 5 October 2025. Nothing was paid and there was no offer." },
  "PH-tl": { site: "PH", town: "Iloilo", employer: "Narra Dispatch", place: /saan|saang|lungsod|bayan|lugar|siyudad/iu,
    story: "Nagbitiw ako sa trabaho pero hindi dumating ang huling sahod ko. Gusto kong mabawi ang sahod ko.",
    workplace: "Sa Narra Dispatch sa Iloilo City ako nagtrabaho. Si Tomas Reyes ang supervisor at si Clara Cruz ang direktor.",
    wages: "Nagbitiw ako noong 30 Setyembre 2025. Dapat bayaran noong 5 Oktubre 2025 ang huling ₱8,000. Wala akong natanggap at wala pang alok.",
    pause: "Puwede ko bang i-upload ang payslip bukas? Dito muna tayo ngayon.", upload: /bukas|mamaya|susunod|ibang araw/iu },
};

const questionCount = text => (text.match(/[?？]|(?:알려\s*주세요|말씀해\s*주세요)[.。]/gu) ?? []).length;

async function journey(key, url, token) {
  const scenario = scenarios[key];
  assert(scenario, "Choose UK, KR, KR-en, PH-en or PH-tl");
  const request = caseRequests(url, token, scenario.site);
  const { case: { id } } = await request("story", { text: scenario.story });
  const open = () => request(id + "/questions", { mode: "conversation" });
  const reply = async (after, text) => (await request(id + "/questions/conversation", { after, text })).messages.at(-1);
  const opening = (await open()).messages.at(-1);
  assert.equal(questionCount(opening.text), 1, opening.text);
  assert.match(opening.text, scenario.place, "The missing incident location should be the first question");

  const next = await reply(opening.id, scenario.workplace);
  assert.equal(questionCount(next.text), 1, next.text);
  const question = next.text.match(/[^.!?。！？\n]*[?？]/u)?.[0] ?? "";
  assert.doesNotMatch(question, /which (?:part of the UK|city|town)|who (?:is|was) your employer|어느 (?:도시|지역)|고용주.{0,20}(누구|맞)|saang (?:bayan|lungsod)|sino.{0,25}employer/iu);
  const pay = await reply(next.id, scenario.wages);
  const paused = await reply(pay.id, scenario.pause);
  assert.match(paused.text, scenario.upload, "The client asked about adding a document later");
  assert.equal(questionCount(paused.text), 0, paused.text);
  assert.equal((await open()).messages.at(-1).id, paused.id);

  for (let attempt = 0; attempt < 110; attempt++) {
    const file = await request(id + "/intake");
    if (file.status === "FAILED") throw Error("Case reading failed for " + id);
    if (file.status === "READY" && file.basics?.length === 5 && file.basics.every(b => b.met)) {
      assert(file.formFields.incidentTown?.text.includes(scenario.town), "The workplace was missing from the saved case");
      assert.equal(file.formFields.opponents?.length, 1, "The employer's representatives became opposing parties");
      assert(file.formFields.opponents[0].name.includes(scenario.employer), "The employer was missing from the saved case");
      return id;
    }
    await new Promise(resolve => setTimeout(resolve, 1300));
  }
  throw Error("The case did not reach five of five basics: " + id);
}

module.exports = { journey, scenarios };
if (require.main === module) journey(process.argv[2], process.env.INTAKE_QA_URL, process.env.INTAKE_QA_TOKEN)
  .then(id => console.log("PASS", id)).catch(err => { console.error(err.message); process.exitCode = 1; });
