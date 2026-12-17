const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

// 仅在隔离子进程内冻结时钟、拦截全部出站请求；服务只监听本机随机端口。
function boot() {
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  const http = require("node:http");
  const fixed = Date.parse(process.env.CLOCK || "2026-10-01T09:01:00+08:00");
  global.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [fixed])); }
    static now() { return fixed; }
  };
  const loopbackFetch = global.fetch;
  global.fetch = async (url, options) => {
    const notice = { url: String(url), method: options.method, body: JSON.parse(options.body) };
    fs.appendFileSync(process.env.STORAGE_DIR + "/calls.jsonl", JSON.stringify(notice) + "\n");
    if (process.env.BOT_REPLY === "timeout") throw new Error("timeout");
    return { ok: true, json: async () => ({ errcode: Number(process.env.BOT_REPLY || 0) }) };
  };
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (port, ready) {
    return listen.call(this, 0, "127.0.0.1", async () => {
      await ready();
      for (const route of ["/api/roster", "/api/public/passed"]) {
        const response = await loopbackFetch("http://127.0.0.1:" + this.address().port + route, { redirect: "error" });
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.match(text, /测试甲/);
        assert.doesNotMatch(text, /botUser|userId|webhook|access_token|SECb{64}|a{64}/i);
      }
      process.exit(0);
    });
  };
  require("./server.js");
}

test("北京时间9:01启动仅向加签到期群提醒在职有效对象，重启不重发，公开接口无凭据", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chengjiujka-expiry-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "data"));
  const write = (file, data) => fs.writeFileSync(path.join(root, "data", file), JSON.stringify(data));
  const webhook = "https://oapi.dingtalk.com/robot/send?access_token=" + "a".repeat(64);
  const secret = "SEC" + "b".repeat(64);
  const names = ["测试甲", "测试乙", "未发布", "不通过", "离职"];
  const members = names.map((name, i) => ({ name, userId: "botUser" + i }));
  write("expiry-dingtalk.json", { webhook, secret, members });
  write("roster.json", { employees: names.slice(0, 4).map(name => ({ name, department: "测试部" })) });
  write("submissions.json", names.map((applicantName, i) => ({
    id: "test-" + i, applicantName, cardType: "小蜜蜂", reviewDate: "2026-04-15",
    reviewStatus: i === 3 ? "不通过" : "通过", resultPublished: i !== 2,
    ...(i === 1 ? { source: "company-award", cardType: "公司测试卡", reviewDate: "2025-10-15" } : {})
  })));
  const run = (extra = {}) => {
    const child = spawnSync(process.execPath, ["-e", `(${boot.toString()})()`], {
      cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000,
      env: { STORAGE_DIR: root, TZ: "UTC", DINGTALK_WEBHOOK: "https://example.invalid/review", ...extra }
    });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
  };
  run({ CLOCK: "2026-10-01T08:59:59+08:00" });
  run({ DINGTALK_WEBHOOK: webhook });
  assert.equal(fs.existsSync(path.join(root, "calls.jsonl")), false);
  for (let i = 0; i < 2; i++) {
    run();
    const receipt = JSON.parse(fs.readFileSync(path.join(root, "data", "expiry-notices", "2026-10-01.json"), "utf8"));
    assert.equal(receipt.status, "accepted");
    assert.equal(receipt.count, 2);
    const calls = fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").trim().split("\n");
    assert.equal(calls.length, 1);
    const { url, method, body } = JSON.parse(calls[0]);
    const timestamp = Date.parse("2026-10-01T09:01:00+08:00");
    const sign = crypto.createHmac("sha256", secret).update(`${timestamp}\n${secret}`).digest("base64");
    assert.equal(url, `${webhook}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`);
    assert.equal(method, "POST");
    assert.deepEqual(body.at.atUserIds.sort(), ["botUser0", "botUser1"]);
    assert.equal(body.at.isAtAll, false);
    assert.match(body.markdown.text, /@botUser0[\s\S]*小蜜蜂.*2026-10-16.*还有15天/);
    assert.match(body.markdown.text, /@botUser1[\s\S]*公司测试卡.*2026-10-16.*还有15天/);
  }
  write("submissions.json", ["2026-04-21", "2026-04-22"].map((reviewDate, i) => ({
    id: "error-" + i, applicantName: names[i], cardType: "小蜜蜂", reviewDate,
    reviewStatus: "通过", resultPublished: true
  })));
  for (const [day, status, reply] of [["2026-10-07", "failed", "310000"], ["2026-10-08", "unknown", "timeout"]]) {
    run({ CLOCK: day + "T09:00:00+08:00", BOT_REPLY: reply });
    const file = path.join(root, "data", "expiry-notices", day + ".json");
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).status, status);
  }
  run({ CLOCK: "2026-10-08T09:05:00+08:00" });
  assert.equal(fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").trim().split("\n").length, 3);
});

test("发布预检只检查候选配置，拦截缺失、重复、评审群及坏文件，输出不含敏感值", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "expiry-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, "data");
  const staged = path.join(root, ".expiry-test");
  fs.mkdirSync(data);
  const webhook = "https://oapi.dingtalk.com/robot/send?access_token=" + "c".repeat(64);
  const member = { name: "测试一", userId: "user_one" };
  const config = { webhook, secret: "SEC" + "d".repeat(64), members: [member] };
  const names = ["测试一", "测试二"];
  fs.writeFileSync(path.join(data, "roster.json"), JSON.stringify({ employees: names.map(name => ({ name })) }));
  fs.writeFileSync(path.join(data, "submissions.json"), JSON.stringify(names.map(applicantName => ({
    applicantName, cardType: "小蜜蜂", reviewStatus: "通过", resultPublished: true, reviewDate: new Date().toISOString().slice(0, 10)
  }))));
  function check(ok, review = "") {
    const result = spawnSync(process.execPath, ["server.js", "--expiry-check"], {
      cwd: path.resolve(__dirname, ".."), encoding: "utf8", timeout: 10000,
      env: { STORAGE_DIR: root, EXPIRY_CHECK_FILE: staged, DINGTALK_WEBHOOK: review }
    });
    assert.equal(result.status, ok ? 0 : 1);
    assert.doesNotMatch(result.stdout + result.stderr, /access_token|SECd|user_one|测试一/);
    return ok && JSON.parse(result.stdout);
  }
  check(false);
  fs.writeFileSync(staged, JSON.stringify(config));
  check(false, webhook);
  const stats = check(true);
  assert.equal(stats.configured, true);
  assert.equal(stats.holdersMatched, 1);
  assert.equal(stats.holdersUnmatched, 1);
  fs.writeFileSync(staged, JSON.stringify({ ...config, members: [member, member] }));
  check(false);
  fs.writeFileSync(staged, "{bad:SECd");
  check(false);
  assert.deepEqual(fs.readdirSync(data).sort(), ["roster.json", "submissions.json"]);
});
