const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

test("榜单部门和项目各自多选、交叉筛选，并支持全选和重置", async () => {
  const docs = path.join(__dirname, "..", "docs");
  const html = fs.readFileSync(path.join(docs, "passed.html"), "utf8");
  const checks = ["奋斗者", "小蜜蜂", "分享达人"].map((value) => ({ value, checked: false }));
  const deptChecks = ["一部", "二部", "三部", ""].map((value) => ({ value, checked: false }));
  const elements = new Map();
  function element(selector) {
    assert.ok(html.includes(`id="${selector.slice(1)}"`), `页面缺少 ${selector}`);
    const options = selector === "#passedDepartmentFilter" ? deptChecks : checks;
    if (!elements.has(selector)) elements.set(selector, {
      value: "", classList: { toggle() {} }, setAttribute() {},
      addEventListener(type, handler) { this[type] = handler; },
      querySelectorAll(query) { return query === "input:checked" ? options.filter((check) => check.checked) : options; }
    });
    return elements.get(selector);
  }
  const active = [
    { id: "a", applicantName: "测试甲", department: "一部", cardType: "奋斗者", score: 5 },
    { id: "b", applicantName: "测试甲", department: "一部", cardType: "小蜜蜂", score: 10 },
    { id: "c", applicantName: "测试乙", department: "一部", cardType: "分享达人", score: 7 },
    { id: "d", applicantName: "测试丙", department: "二部", cardType: "小蜜蜂", score: 3 },
    { id: "f", applicantName: "测试丁", department: "三部", cardType: "分享达人", score: 3 },
    { id: "g", applicantName: "测试戊", department: "", cardType: "分享达人", score: 3 }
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
  assert.match(element("#passedDepartmentFilter").innerHTML, /value="">（未填写）/);
  assert.equal(records(), "a,b,c,d,f,g,e");

  checks[0].checked = checks[1].checked = true;
  element("#passedCardFilter").change();
  assert.equal(element("#passedCardSummary").textContent, "已选 2 项");
  assert.equal(records(), "a,b,c,d,f,g,e");
  apply();
  assert.equal(records(), "a,b,d,e");
  deptChecks[0].checked = deptChecks[1].checked = true;
  element("#passedDepartmentFilter").change();
  assert.equal(element("#passedDepartmentSummary").textContent, "已选 2 项");
  element("#passedValidityFilter").value = "active";
  apply();
  assert.equal(records(), "a,b,d");
  assert.equal(evaluate("filteredApplicantRows[0].score"), 15);
  checks[0].checked = false;
  apply();
  assert.equal(records(), "b,d");

  element("#passedDepartmentSelectAll").click();
  assert.ok(deptChecks.every((check) => check.checked));
  assert.equal(element("#passedDepartmentSelectAll").textContent, "取消全选");
  element("#passedCardSelectAll").click();
  assert.ok(checks.every((check) => check.checked));
  assert.equal(element("#passedCardSelectAll").textContent, "取消全选");
  apply();
  assert.equal(records(), "a,b,c,d,f,g");
  element("#passedCardSelectAll").click();
  element("#passedDepartmentSelectAll").click();
  assert.ok([...checks, ...deptChecks].every((check) => !check.checked));
  assert.equal(element("#passedDepartmentSummary").textContent, "全部部门");
  deptChecks[3].checked = true;
  apply();
  assert.equal(records(), "g");

  element("#passedCardSelectAll").click();
  element("#passedResetBtn").click();
  assert.ok([...checks, ...deptChecks].every((check) => !check.checked));
  assert.equal(element("#passedCardSummary").textContent, "全部项目");
  assert.equal(records(), "a,b,c,d,f,g,e");
});
