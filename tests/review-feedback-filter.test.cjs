const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

test("评审台按反馈文件筛选，可叠加状态且上传后立即更新", () => {
  const docs = path.join(__dirname, "..", "docs");
  const html = fs.readFileSync(path.join(docs, "admin.html"), "utf8");
  const elements = new Map();
  const element = (selector) => {
    assert.ok(html.includes(`id="${selector.slice(1)}"`), `页面缺少 ${selector}`);
    if (!elements.has(selector)) {
      elements.set(selector, {
        value: "", innerHTML: "", disabled: false,
        addEventListener(type, handler) { this[type] = handler; }
      });
    }
    return elements.get(selector);
  };
  const context = vm.createContext({
    document: { querySelector: element },
    window: { location: { hostname: "localhost" }, addEventListener() {} },
    localStorage: { getItem: () => "" },
    URLSearchParams
  });
  const evaluate = (source) => vm.runInContext(source, context);
  evaluate(fs.readFileSync(path.join(docs, "admin.js"), "utf8"));
  evaluate(`
    currentUser = { name: "测试评审人", role: "reviewer" };
    const demoFeedback = [{ filename: "feedback.txt", originalName: "反馈.txt" }];
    allRecords = [
      { id: "a", applicantName: "测试甲", cardType: "奋斗者", reviewStatus: "待评审", feedbackFiles: demoFeedback },
      { id: "b", applicantName: "测试乙", cardType: "奋斗者", reviewStatus: "待评审", feedbackFiles: [], attachments: demoFeedback },
      { id: "c", applicantName: "测试乙", cardType: "其他卡", reviewStatus: "待评审" },
      { id: "d", applicantName: "测试丙", cardType: "奋斗者", reviewStatus: "通过", feedbackFiles: demoFeedback },
      { id: "e", applicantName: "测试丁", cardType: "奋斗者", reviewStatus: "通过", source: "company-award" }
    ];
  `);
  const records = () => evaluate('filteredRecords().map((item) => item.id).join(",")');
  const setFilter = (selector, value) => {
    const input = element(selector);
    input.value = value;
    input.input();
  };

  assert.equal(records(), "a,b,c,d,e");
  evaluate("currentRecordIndex = 3;");
  setFilter("#feedbackFilter", "uploaded");
  assert.equal(records(), "a,d");
  assert.equal(evaluate("currentRecordIndex"), 0);
  assert.match(element("#records").innerHTML, /已上传 1 个/);
  setFilter("#feedbackFilter", "missing");
  assert.equal(records(), "b,c");
  setFilter("#statusFilter", "待评审");
  setFilter("#cardFilter", "奋斗者");
  setFilter("#searchInput", "乙");
  assert.equal(records(), "b");
  assert.match(element("#records").innerHTML, /未上传/);
  evaluate('replaceRecord({ ...allRecords.find((item) => item.id === "b"), feedbackFiles: demoFeedback });');
  assert.match(element("#records").innerHTML, /暂无符合条件的记录/);
  assert.equal(element("#nextRecordBtn").disabled, true);
  setFilter("#feedbackFilter", "uploaded");
  assert.equal(records(), "b");
  assert.match(element("#records").innerHTML, /已上传 1 个/);
});
