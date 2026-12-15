// Run against a test API with an authenticated, consenting test client.
// INTAKE_QA_URL=http://127.0.0.1:3012 INTAKE_QA_TOKEN=<test client token>
// node scripts/qa-intake-conversation.cjs PH-tl
const axios = require("axios");
const assert = require("node:assert/strict");
const { PDFParse } = require("pdf-parse");

const scenarios = {
  "PH-tl": {
    site: "PH", lang: "tl", town: "Cebu City", opponent: "Lino Ramos", speaker: "Ana Cruz",
    story: "Ako si Ana Cruz, ang nangungupahan. Nakatira ako ngayon sa Pasig. Sa Cebu City ang inuupahan kong unit kay Lino Ramos. Sabi ni Lino baka magreklamo siya dahil daw may sirang pinto. Wala pang reklamo. I want to prepare my response.",
    correction: "Correction: Lino Reyes ang pangalan ng landlord ko, hindi Lino Ramos. Puwede bang bukas na ako mag-upload ng litrato? Dito muna tayo.",
    openingAnchor: "pinto", anticipated: /baka|maaaring|wala pang|posibl/iu, uploadLater: /bukas/iu, newName: "Lino Reyes", languageCue: /(?:\bang\b|\bmo\b|\bsi\b|\bpuwede\b|\bmong\b)/iu, pdfLabel: "Buod ng kaso",
  },
  "PH-en": {
    site: "PH", lang: "en", town: "Bacolod", opponent: "Vale Supply", speaker: "Alex Santos",
    story: "I am Alex Santos. I paid Vale Supply ₱18,000 for equipment at its shop in Bacolod. Nothing was delivered. I am considering filing a complaint. Nothing has been filed. I want a draft to take to a lawyer.",
    correction: "I checked the invoice. The company is Vale Trading, not Vale Supply. Can I upload the invoice tomorrow? Let's stop here.",
    openingAnchor: "18,000", anticipated: /consider|no.{0,28}filed|potential|possible|hasn.t filed|may file/iu, uploadLater: /tomorrow/iu, newName: "Vale Trading", languageCue: /you|your|can|complaint/i, pdfLabel: "Case summary",
  },
  UK: {
    site: "UK", lang: "en", town: "Leeds", opponent: "Mr Whitfield", speaker: "Priya",
    story: "I'm Priya. My landlord, Mr Whitfield, is keeping £1,120 of my £1,450 deposit after I moved out of 14 Alder Court in Leeds. He claims £280 for cleaning, £640 for the carpet and £200 for painting. I want my deposit back.",
    correction: "I checked the tenancy agreement. My landlord is Mr Harcourt, not Mr Whitfield. Can I upload it tomorrow? Let's stop here.",
    openingAnchor: "1,120", uploadLater: /tomorrow/iu, newName: "Mr Harcourt", languageCue: /you|your|deposit/i, pdfLabel: "Case summary",
  },
  KR: {
    site: "KR", lang: "ko", town: "부산", opponent: "문해솔", speaker: "이지민",
    story: "저는 세입자 이지민입니다. 지금은 대전에 살지만 분쟁이 생긴 임대 주택은 부산에 있습니다. 집주인 문해솔이 수리비 45만 원을 청구할 수도 있다고 문자로 말했습니다. 아직 소송은 없습니다. 대응을 미리 준비하고 싶습니다.",
    correction: "계약서를 확인했습니다. 집주인 이름은 문해솔이 아니라 박지훈입니다. 계약서는 내일 올려도 될까요? 오늘은 여기까지 할게요.",
    openingAnchor: "수리비", anticipated: /수도|가능성|아직|대비|수 있/iu, uploadLater: /내일/iu, newName: "박지훈", languageCue: /[가-힣]/u, pdfLabel: "사건 요약",
  },
};

function caseRequests(url, token, site) {
  const base = new URL(url);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) throw Error("Use a local test API");
  assert(token, "Set INTAKE_QA_TOKEN for the fixture client");
  return async function request(path, body, binary = false) {
    const r = await axios.request({
      url: new URL("/api/client/cases/" + path, base).href,
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "x-client-app": "user", "x-client-tenant": site },
      data: body, proxy: false, timeout: 180000, validateStatus: () => true,
      responseType: binary ? "arraybuffer" : "json",
    });
    if (r.status < 200 || r.status >= 300) throw Error(path + " HTTP " + r.status + " " + (r.data?.code ?? r.data?.message ?? ""));
    return r.data;
  };
}

async function journey(key, url, token) {
  const s = scenarios[key];
  assert(s, "Choose UK, KR, PH-en or PH-tl");
  const request = caseRequests(url, token, s.site);
  const created = await request("story", { text: s.story });
  const id = created.case.id;
  const open = () => request(id + "/questions", { mode: "conversation" });
  const first = await open();
  const opening = first.messages.at(-1);
  console.log(key, id, "opening", opening.text);
  const next = await request(id + "/questions/conversation", { after: opening.id, text: s.correction });
  const reply = next.messages.at(-1).text;
  console.log(key, "correction", reply);
  let file;
  for (let n = 0; n < 120; n++) {
    file = await request(id + "/intake");
    if (file.status === "READY") break;
    if (file.status === "FAILED") throw Error("Intake extraction failed for " + id);
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  assert.equal(file.status, "READY");
  const reopened = await open();
  assert.deepEqual(reopened.messages.map(m => m.id), next.messages.map(m => m.id));
  const data = await request(id + "/export?lang=" + (s.site === "PH" ? "story" : s.lang), undefined, true);
  const pdf = new PDFParse({data});
  let document;
  try { document = (await pdf.getText()).text; } finally { await pdf.destroy(); }
  const normalize = value => value.toLowerCase().replace(/[\s.]/gu, "");
  const includes = (text, value) => normalize(text).includes(normalize(value));
  const names = file.formFields.opponents.map(p => p.name);
  console.log(key, "opponents", names, "place", file.formFields.incidentTown?.text, "summary", file.summary);
  assert(s.languageCue.test(opening.text), "Opening language");
  assert([s.town, s.opponent, s.opponent.split(" ").at(-1), s.openingAnchor].some(x => includes(opening.text, x)), "Opening should recognise a supplied fact");
  assert(!/(which (part|town|city)|what (town|city)|saang (lugar|lungsod)|어느 (지역|도시))/.test(opening.text.toLowerCase()), "Repeated the supplied location");
  if (s.site === "PH" && s.lang === "tl") assert(!/nangungupahan (?:ng unit )?sa Pasig|unit (?:na )?(?:inuupahan )?sa Pasig/iu.test(opening.text), "Attached a tenancy to the home address");
  assert(!/[?？]/u.test(reply), "Asked another question after the client paused");
  assert(s.uploadLater.test(reply), "Did not answer the document question");
  if (s.anticipated) assert(s.anticipated.test(file.summary) && s.anticipated.test(document), "Lost the anticipated status of the case");
  assert(includes(reply, s.newName), "Did not acknowledge corrected name");
  assert.equal(names.length, 1);
  assert(includes(names[0], s.newName), "Current opponent");
  assert(!file.people.some(p => includes(p.name, s.opponent)), "Superseded spelling remains in the people list");
  assert(includes(file.formFields.incidentTown?.text ?? "", s.town), "Missing incident town");
  assert(includes(document, s.pdfLabel) && includes(document, s.newName) && includes(document, s.town), "Export labels, place and corrected participant");
  return id;
}
module.exports = { caseRequests, journey, scenarios };
if (require.main === module) journey(process.argv[2], process.env.INTAKE_QA_URL, process.env.INTAKE_QA_TOKEN)
  .then(id => console.log("PASS", id)).catch(err => { console.error(err.message); process.exitCode = 1; });
