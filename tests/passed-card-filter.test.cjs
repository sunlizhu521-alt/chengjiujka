const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

test("榜单项目多选取并集，叠加其他筛选并可重置", async () => {
  const docs = path.join(__dirname, "..", "docs");
  const html = fs.readFileSync(path.join(docs, "passed.html"), "utf8");
  const checks = ["奋斗者", "小蜜蜂", "分享达人"].map((value) => ({ value, checked: false }));
  const elements = new Map();
  function element(selector) {
    assert.ok(html.includes(`id="${selector.slice(1)}"`), `页面缺少 ${selector}`);
    if (!elements.has(selector)) elements.set(selector, {
      value: "", classList: { toggle() {} }, setAttribute() {},
      addEventListener(type, handler) { this[type] = handler; },
      querySelectorAll() { return checks.filter((check) => check.checked); }
    });
    return elements.get(selector);
  }
  const active = [
    { id: "a", applicantName: "测试甲", department: "一部", cardType: "奋斗者", score: 5 },
    { id: "b", applicantName: "测试甲", department: "一部", cardType: "小蜜蜂", score: 10 },
    { id: "c", applicantName: "测试乙", department: "一部", cardType: "分享达人", score: 7 },
    { id: "d", applicantName: "测试丙", department: "二部", cardType: "小蜜蜂", score: 3 }
  ];
  const context = vm.createContext({
    document: { querySelector: element }, window: {},
    fetch: async () => ({ ok: true, json: async () => ({ active, expired: [{ ...active[0], id: "e" }] }) })
  });
  const evaluate = (source) => vm.runInContext(source, context);
  await evaluate(fs.readFileSync(path.join(docs, "passed.js"), "utf8"));
  const records = () => evaluate('filteredPassedRecords.map((item) => item.id).join(",")');
  const apply = () => element("#passedApplyBtn").click();
  assert.match(element("#passedCardFilter").innerHTML, /type="checkbox" value="奋斗者"/);
  assert.match(element("#passedCardFilter").innerHTML, /type="checkbox" value="小蜜蜂"/);
  assert.equal(records(), "a,b,c,d,e");

  checks[0].checked = checks[1].checked = true;
  element("#passedCardFilter").change();
  assert.equal(element("#passedCardSummary").textContent, "已选 2 项");
  assert.equal(records(), "a,b,c,d,e");
  apply();
  assert.equal(records(), "a,b,d,e");
  element("#passedDepartmentFilter").value = "一部";
  element("#passedValidityFilter").value = "active";
  apply();
  assert.equal(records(), "a,b");
  assert.equal(evaluate("filteredApplicantRows[0].score"), 15);
  checks[0].checked = false;
  apply();
  assert.equal(records(), "b");

  element("#passedResetBtn").click();
  assert.equal(checks.some((check) => check.checked), false);
  assert.equal(element("#passedCardSummary").textContent, "全部项目");
  assert.equal(records(), "a,b,c,d,e");
});
