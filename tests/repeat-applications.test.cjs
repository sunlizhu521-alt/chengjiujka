const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { test } = require("node:test");
const xlsx = require("xlsx");

const repoDir = path.resolve(__dirname, "..");
const cardType = "重复申请测试卡";
const awardRecipient = "公司颁发测试人";
const batchRecipient = "批量颁发测试人";
const querySecret = "repeat-application-test-only";
const secretHash = crypto.createHash("sha256").update(querySecret).digest("hex");
const histories = [
  ["待评审", "待评审", false, "2026-09-13"],
  ["已通过", "通过", true, "2026-09-13"],
  ["未通过", "不通过", true, "2026-09-13"],
  ["待修改", "待评审", false, "2026-09-13"],
  ["已过期", "通过", true, "2020-01-01"],
  ["通过未公示", "通过", false, "2026-09-13"]
].map(([label, reviewStatus, resultPublished, applicationDate], index) => ({
  id: `history-${index}`,
  cardType,
  applicantName: `回归测试${label}`,
  department: "测试部门",
  position: "测试岗位",
  applicationDate,
  description: `原有${label}申请`,
  commitment: "我确认",
  submittedAt: `${applicationDate}T00:00:00.000Z`,
  reviewStatus,
  score: 0,
  reviewVotes: { 测试评审人: { status: "通过", comment: "保留原评审" } },
  reviewComment: "原评审意见",
  reviewDate: applicationDate,
  resultPublished,
  querySecretHash: secretHash,
  querySecretPlain: "",
  ...(label === "待修改" ? { changeRequest: { status: "requested", reason: "原修改要求" } } : {}),
  attachments: [{ filename: `history-${index}.txt`, originalName: "历史附件.txt", size: 0 }],
  feedbackFiles: [{ filename: `feedback-${index}.txt`, originalName: "评审附件.txt", size: 0 }]
}));

// 冻结测试服务时间，覆盖准确到期日、月末顺延及北京时间边界。
const validitySpecs = [
  ["一年到期日仍有效", "2025-09-14", {}, true],
  ["一年到期次日已过期", "2025-09-13", {}, false],
  ["未满十三个完整月但已过准确到期日", "2025-08-15", {}, false],
  ["季度到期日仍有效", "2026-06-14", { cardType: "季度测试卡" }, true],
  ["季度到期次日已过期", "2026-06-13", { cardType: "季度测试卡" }, false],
  ["历史六个月到期日仍有效", "2026-03-14", { legacySource: { validMonths: 6 } }, true],
  ["历史六个月到期次日已过期", "2026-03-13", { legacySource: { validMonths: 6 } }, false],
  ["历史有效期优先", "2026-03-14", { cardType: "季度测试卡", legacySource: { validMonths: 6 } }, true],
  ["小蜜蜂月末半年到期前仍有效", "2026-03-31", { cardType: "小蜜蜂" }, true],
  ["零月数回退一年", "2025-09-14", { legacySource: { validMonths: 0 } }, true],
  ["空月数回退一年", "2025-09-14", { legacySource: { validMonths: null } }, true],
  ["异常月数回退一年", "2025-09-14", { legacySource: { validMonths: "invalid" } }, true],
  ["无评审日期回退申请日", "2026-09-13", { reviewDate: "" }, true],
  ["异常评审日期回退申请日", "2026-09-13", { reviewDate: "invalid" }, true],
  ["评审日期优先仍有效", "2020-01-01", { reviewDate: "2026-09-13" }, true],
  ["评审日期优先已过期", "2026-09-13", { reviewDate: "2020-01-01" }, false],
  ["无日期沿用榜单过期口径", "", { reviewDate: null }, false],
  ["两日期异常沿用过期口径", "invalid", { reviewDate: "invalid" }, false]
];
const boundaryHistories = validitySpecs.map(([label, date, overrides], index) => ({
  ...histories[1], id: `validity-${index}`, applicantName: `回归测试${label}`,
  applicationDate: date, reviewDate: date, ...overrides,
  attachments: [{ filename: `validity-${index}.txt`, originalName: "历史附件.txt", size: 0 }],
  feedbackFiles: []
}));
const blockedIds = new Set(["history-1", "history-5", ...validitySpecs.flatMap((spec, index) => spec[3] ? [`validity-${index}`] : [])]);
const mixedHistories = [
  { ...histories[2], id: "mixed-rejected", applicantName: "混合历史测试人" },
  { ...histories[4], id: "mixed-expired", applicantName: "混合历史测试人" },
  { ...histories[1], id: "mixed-active", applicantName: "混合历史测试人" }
];
const [savedRejection, unclearOpinion] = [
  ["历史明确结论", "最终评审结论：不通过\n材料不符合要求。"],
  ["历史暂未结论", "暂不通过，补充材料后复审。"]
].map(([label, finalPublicComment], index) => ({
  ...histories[0], id: `saved-result-${index}`, applicantName: label,
  finalPublicComment, attachments: [], feedbackFiles: []
}));
const quietRejection = {
  ...histories[0], id: "quiet-rejection", applicantName: "静默修正测试人",
  finalPublicComment: "申报材料未达到本次评审标准。", resultPublished: true,
  resultPublishedAt: "2026-09-13T08:00:00.000Z", resultPublishedBy: "原发布人"
};
const confirmedRejection = {
  ...histories[0], id: "confirmed-rejection", applicantName: "已确认结论测试人",
  finalReviewStatus: "不通过", attachments: [], feedbackFiles: []
};
const seededHistories = [...histories, ...boundaryHistories, ...mixedHistories,
  savedRejection, unclearOpinion, quietRejection, confirmedRejection];

function writeJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

async function freePort() {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function readBorderedExport(bytes, range) {
  const book = xlsx.read(bytes, { cellDates: true, cellNF: true, cellStyles: true, bookFiles: true });
  const styles = book.files["xl/styles.xml"].content.toString();
  const borders = [...styles.matchAll(/<border>(.*?)<\/border>/g)];
  const sheet = book.files["xl/worksheets/sheet1.xml"].content.toString();
  const cells = [...sheet.matchAll(/<c r="([A-Z]+\d+)"([^>]*)>/g)];
  const { e } = xlsx.utils.decode_range(range);
  assert.equal(book.Sheets[book.SheetNames[0]]["!ref"], range);
  assert.equal(cells.length, (e.r + 1) * (e.c + 1));
  assert.equal(book.Styles.CellXf[0].borderId, 0);
  for (const [, ref, attrs] of cells) {
    const index = Number(attrs.match(/\bs="(\d+)"/)?.[1] || 0);
    const border = borders[book.Styles.CellXf[index].borderId][1];
    for (const side of ["left", "right", "top", "bottom"]) {
      assert.ok(border.includes(`<${side} style="thin"`), `${ref} 缺少 ${side} 实线`);
    }
  }
  return book;
}

test("仅通过且有效的同一卡项禁止重复申请，历史、权限及持久化不变", async (t) => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), "chengjiujka-repeat-test-"));
  let child;
  t.after(async () => { await stop(); fs.rmSync(storageDir, { recursive: true, force: true }); });
  const dataDir = path.join(storageDir, "data");
  const uploadDir = path.join(storageDir, "uploads");
  fs.mkdirSync(dataDir);
  fs.mkdirSync(uploadDir);
  const names = [...new Set(seededHistories.map((record) => record.applicantName)), "首次测试人", "并发测试人"];
  const rosterNames = [...names, awardRecipient, batchRecipient];
  writeJson(path.join(dataDir, "roster.json"), {
    employees: rosterNames.map((name) => ({ name, department: "测试部门", position: "测试岗位" })),
    departments: ["测试部门"], count: rosterNames.length
  });
  writeJson(path.join(dataDir, "users.json"), Object.fromEntries([
    ...names.map((name) => [name, {
      id: `test-${name}`, name, role: "user", secretHash,
      pageAccess: ["applicationPage", "progressQuery"], mustChangeSecret: false
    }]),
    ["其他管理员", { name: "其他管理员", role: "admin", secretHash }]
  ]));
  writeJson(path.join(dataDir, "submissions.json"), seededHistories);
  writeJson(path.join(dataDir, "card-config.json"), {
    [cardType]: { isOpen: true, definition: "重复申请回归测试", score: 10, cycle: "一年" },
    季度测试卡: { isOpen: true, definition: "季度回归测试", score: 10, cycle: "一季度" },
    小蜜蜂: { isOpen: true, definition: "小蜜蜂固定半年回归测试", score: 10, cycle: "一年" },
    未开放测试卡: { isOpen: false, definition: "未开放", score: 5, cycle: "一季度" }
  });
  for (const record of seededHistories) {
    for (const file of [...record.attachments, ...record.feedbackFiles]) {
      fs.writeFileSync(path.join(uploadDir, file.filename), "");
    }
  }
  const clockFile = path.join(storageDir, "test-clock.cjs");
  fs.writeFileSync(clockFile, `const OriginalDate = Date; const fixed = OriginalDate.parse("2026-09-13T16:30:00Z"); global.Date = class extends OriginalDate { constructor(...args) { super(...(args.length ? args : [fixed])); } static now() { return fixed; } };`);
  const noticeFile = path.join(storageDir, "notices.jsonl");
  const noticeSpy = path.join(storageDir, "notice-spy.cjs");
  fs.writeFileSync(noticeSpy, `const fetchOriginal = global.fetch;
    global.fetch = (url, options) => {
      if (url !== process.env.DINGTALK_WEBHOOK) return fetchOriginal(url, options);
      require("node:fs").appendFileSync(${JSON.stringify(noticeFile)}, options.body + "\\n");
      return Promise.resolve({ ok: true });
    };`);
  const readNotices = () => fs.existsSync(noticeFile)
    ? fs.readFileSync(noticeFile, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const noticeCount = () => readNotices().length;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const jsonPost = (url, body, headers = {}) => fetch(`${base}${url}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
  async function loginAs(name, secret) {
    const response = await jsonPost("/api/auth/login", { name, secret });
    const { token } = await response.json();
    assert.ok(token, `无法取得测试账号 ${name} 的会话`);
    return { "x-review-token": token };
  }
  let output = "";
  async function start() {
    child = spawn(process.execPath, ["--require", clockFile, "--require", noticeSpy, path.join(repoDir, "server.js")], {
      cwd: repoDir,
      env: { ...process.env, PORT: String(port), STORAGE_DIR: storageDir,
        ADMIN_TOKEN: "isolated-test-admin", ADMIN_PASSWORD: "isolated-test-password",
        SESSION_SECRET: "isolated-test-session", DINGTALK_WEBHOOK: "https://example.invalid/test-notice", DINGTALK_SECRET: "" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { output += data; });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (child.exitCode !== null) throw new Error(`测试服务退出：${output}`);
      try {
        if ((await fetch(`${base}/api/health`)).ok) return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`测试服务启动超时：${output}`);
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  }
  const stored = () => JSON.parse(fs.readFileSync(path.join(dataDir, "submissions.json"), "utf8"));
  const uploaded = () => fs.readdirSync(uploadDir).sort();
  async function waitForUploads(expected) {
    // 被拒绝的上传文件异步删除，等待文件系统完成以保持验收确定性。
    for (let attempt = 0; attempt < 100 && JSON.stringify(uploaded()) !== JSON.stringify(expected); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(uploaded(), expected);
  }
  async function submit(name, overrides = {}, headers = {}) {
    const data = new FormData();
    const fields = { cardType, applicantName: name, department: "测试部门", position: "测试岗位",
      applicationDate: "2026-09-13", description: "再次申请的独立材料", commitment: "我确认", ...overrides };
    for (const [key, value] of Object.entries(fields)) {
      if (value !== null && value !== undefined) data.set(key, String(value));
    }
    data.append("attachments", new Blob(["本次附件"]), "evidence.txt");
    const response = await fetch(`${base}/api/submissions`, { method: "POST", headers, body: data });
    return { status: response.status, body: await response.json() };
  }
  async function query(name, secret = querySecret) {
    const response = await fetch(`${base}/api/results/query`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ applicantName: name, querySecret: secret }) });
    assert.equal(response.status, 200);
    return (await response.json()).records;
  }
  await start();

  for (const history of [...histories, ...boundaryHistories]) {
    if (blockedIds.has(history.id)) {
      await t.test(`${history.applicantName}禁止重复申请，拒绝附件清理`, async () => {
        const before = stored();
        const filesBefore = uploaded();
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await submit(` ${history.applicantName} `, { cardType: history.cardType });
          assert.equal(response.status, 409);
          assert.match(response.body.message, /仍在有效期内/);
        }
        assert.deepEqual(stored(), before);
        await waitForUploads(filesBefore);
        if (history.resultPublished) {
          const groups = await (await fetch(`${base}/api/public/passed`)).json();
          assert.ok(groups.active.some((record) => record.applicantName === history.applicantName));
        }
      });
      continue;
    }
    await t.test(`${history.applicantName}可重复申请，历史与零分保留`, async () => {
      const first = await submit(` ${history.applicantName} `, { cardType: history.cardType });
      const second = await submit(history.applicantName, { cardType: history.cardType });
      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      assert.notEqual(first.body.id, second.body.id);
      const records = stored();
      assert.deepEqual(records.find((record) => record.id === history.id), history);
      const fresh = records.filter((record) => record.applicantName === history.applicantName && record.id !== history.id);
      assert.equal(fresh.length, 2);
      for (const record of fresh) {
        assert.equal(record.reviewStatus, "待评审");
        assert.deepEqual(record.reviewVotes, {});
        assert.equal(record.resultPublished, false);
        assert.equal(record.score, "");
        assert.equal(record.querySecretHash, secretHash);
        assert.equal(record.attachments.length, 1);
        assert.equal(fs.readFileSync(path.join(uploadDir, record.attachments[0].filename), "utf8"), "本次附件");
      }
      assert.notEqual(fresh[0].attachments[0].filename, fresh[1].attachments[0].filename);
      for (const file of [...history.attachments, ...history.feedbackFiles]) {
        assert.equal(fs.statSync(path.join(uploadDir, file.filename)).size, 0);
      }
      assert.equal((await query(history.applicantName)).length, 3);
      assert.deepEqual(await query(history.applicantName, "错误秘钥"), []);
      if (history.reviewStatus === "通过" && history.resultPublished) {
        const groups = await (await fetch(`${base}/api/public/passed`)).json();
        assert.ok(groups.expired.some((record) => record.applicantName === history.applicantName));
      }
    });
  }

  await t.test("有驳回/过期历史但同时有有效通过卡仍拦截，并发也不能绕过", async () => {
    const before = stored();
    const filesBefore = uploaded();
    const responses = await Promise.all(Array.from({ length: 4 }, () => submit("混合历史测试人")));
    assert.ok(responses.every((response) => response.status === 409));
    assert.deepEqual(stored(), before);
    await waitForUploads(filesBefore);
  });

  await t.test("持有有效卡不影响申请其他卡项或其他人员申请", async () => {
    assert.equal((await submit(histories[1].applicantName, { cardType: "季度测试卡" })).status, 201);
    assert.equal((await submit("并发测试人")).status, 201);
  });

  await t.test("首次与跨期申请均生成新编号，并发重复申请不覆盖", async () => {
    assert.equal((await submit("首次测试人")).status, 201);
    assert.equal((await submit("首次测试人", { applicationDate: "2027-01-01" })).status, 201);
    const responses = await Promise.all(Array.from({ length: 4 }, () => submit("并发测试人")));
    assert.ok(responses.every((response) => response.status === 201));
    assert.equal(new Set(responses.map((response) => response.body.id)).size, 4);
    assert.equal(stored().filter((record) => record.applicantName === "并发测试人").length, 5);
  });

  await t.test("必填项空值、未开放卡与花名册限制仍生效，拒绝附件清理", async () => {
    const before = stored();
    const filesBefore = uploaded();
    for (const value of [null, "", "   "]) {
      const response = await submit("首次测试人", { commitment: value });
      assert.equal(response.status, 400);
    }
    for (const invalidCard of ["未开放测试卡", "已删除测试卡"]) {
      assert.equal((await submit("首次测试人", { cardType: invalidCard })).status, 400);
    }
    assert.equal((await submit("非花名册人员")).status, 400);
    assert.deepEqual(stored(), before);
    await waitForUploads(filesBefore);
  });

  await t.test("可选联系方式空值与零值按原规则保存", async () => {
    for (const contact of [null, "", 0]) {
      const response = await submit("首次测试人", { contact });
      assert.equal(response.status, 201);
      assert.equal(stored().find((record) => record.id === response.body.id).contact, contact === 0 ? "0" : "");
    }
  });

  await t.test("登录姓名校验未放宽，合法登录者可重复申请", async () => {
    const login = await fetch(`${base}/api/auth/login`, { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "首次测试人", secret: querySecret }) });
    const { token } = await login.json();
    assert.ok(token);
    const headers = { "x-review-token": token };
    const before = stored();
    const filesBefore = uploaded();
    assert.equal((await submit("并发测试人", {}, headers)).status, 403);
    assert.deepEqual(stored(), before);
    await waitForUploads(filesBefore);
    assert.equal((await submit("首次测试人", {}, headers)).status, 201);
  });

  await t.test("重启后所有独立申请、编号与附件仍存在", async () => {
    const before = stored();
    const filesBefore = uploaded();
    await stop();
    await start();
    assert.deepEqual(stored(), before);
    assert.deepEqual(uploaded(), filesBefore);
    assert.equal(new Set(before.map((record) => record.id)).size, before.length);
    assert.equal((await query(histories[2].applicantName)).length, 3);
    assert.equal((await submit(histories[1].applicantName)).status, 409);
    assert.equal((await submit(histories[2].applicantName)).status, 201);
    assert.equal(stored().length, before.length + 1);
  });

  await t.test("评审不通过且最终意见确认展示后，员工进度显示不通过", async () => {
    const rejected = histories[2];
    const approved = histories[1];
    const getProgress = async (history) =>
      (await query(history.applicantName)).find((item) => item.id === history.id);
    const saveFinalComment = (history, resultPublished) =>
      fetch(`${base}/api/submissions/${history.id}/public-result`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-admin-token": "isolated-test-admin" },
        body: JSON.stringify({ finalPublicComment: "最终评审意见", resultPublished })
      });

    assert.equal((await getProgress(rejected)).progressStatus, "已完成");
    const notificationsBeforeRejection = noticeCount();
    assert.equal((await saveFinalComment(rejected, false)).status, 200);
    const draft = await getProgress(rejected);
    assert.equal(draft.progressStatus, "评审中");
    assert.equal(draft.resultPublished, false);
    assert.equal(draft.reviewComment, "");
    assert.equal(draft.reviewStatus, "");

    assert.equal((await saveFinalComment(rejected, true)).status, 200);
    const published = await getProgress(rejected);
    assert.equal(published.progressStatus, "不通过");
    assert.equal(published.resultPublished, true);
    assert.equal(published.reviewStatus, "不通过");
    assert.equal(published.reviewComment, "最终评审意见");
    assert.equal(noticeCount(), notificationsBeforeRejection);
    assert.equal(stored().find((item) => item.id === rejected.id).finalReviewStatus, "不通过");

    assert.equal((await saveFinalComment(approved, true)).status, 200);
    assert.equal(noticeCount(), notificationsBeforeRejection + 1);
    assert.equal((await getProgress(approved)).progressStatus, "已完成");
    assert.equal((await getProgress(histories[3])).progressStatus, "待修改");
  });

  await t.test("保存明确的不通过结论后移出待评审、保留原投票并防止被覆盖", async () => {
    const record = histories[0];
    const headers = { "content-type": "application/json", "x-admin-token": "isolated-test-admin" };
    const save = (history, body) => fetch(`${base}/api/submissions/${history.id}/public-result`, {
      method: "PATCH", headers, body: JSON.stringify(body)
    });
    const saved = stored();
    assert.deepEqual(saved.find((item) => item.id === savedRejection.id), {
      ...savedRejection, finalReviewStatus: "不通过", reviewStatus: "不通过", score: ""
    });
    assert.deepEqual(saved.find((item) => item.id === unclearOpinion.id), unclearOpinion);
    const saveDraft = await save(unclearOpinion, { finalPublicComment: unclearOpinion.finalPublicComment });
    assert.equal(saveDraft.status, 200);
    assert.equal((await saveDraft.json()).reviewStatus, "待评审");
    const notificationsBeforeRejection = noticeCount();
    const savedByOpinion = await save(unclearOpinion, {
      finalPublicComment: "最终评审结论：不通过\n请补全本次申报材料。", resultPublished: true
    });
    assert.equal(savedByOpinion.status, 200);
    assert.equal((await savedByOpinion.json()).reviewStatus, "不通过");
    const savedByConclusion = await save(confirmedRejection, { finalPublicComment: "请留意申报期限。" });
    assert.equal(savedByConclusion.status, 200);
    assert.equal((await savedByConclusion.json()).reviewStatus, "不通过");
    assert.equal(noticeCount(), notificationsBeforeRejection);

    assert.equal((await save(record, { confirmRejected: true })).status, 400);
    const comment = "最终意见：材料未达到评审标准。";
    const saveResult = await save(record, { confirmRejected: true, finalPublicComment: comment });
    assert.equal(saveResult.status, 200);
    assert.equal((await saveResult.json()).reviewStatus, "不通过");
    const list = await fetch(`${base}/api/submissions`, { headers });
    assert.equal(list.status, 200);
    assert.equal((await list.json()).find((item) => item.id === record.id).reviewStatus, "不通过");
    const privateResult = (await query(record.applicantName)).find((item) => item.id === record.id);
    assert.equal(privateResult.resultPublished, false);
    assert.equal(privateResult.reviewComment, "");

    const vote = await fetch(`${base}/api/submissions/${record.id}/review`, {
      method: "PATCH", headers, body: JSON.stringify({ reviewStatus: "通过" })
    });
    assert.equal(vote.status, 409);
    assert.equal((await save(histories[1], { confirmRejected: true, finalPublicComment: comment })).status, 409);
    const final = stored().find((item) => item.id === record.id);
    assert.deepEqual(final.reviewVotes, record.reviewVotes);
    assert.deepEqual(final.attachments, record.attachments);

    await stop();
    await start();
    assert.deepEqual(stored().find((item) => item.id === record.id), final);
    assert.equal((await save(record, { finalPublicComment: comment, resultPublished: true })).status, 200);
    assert.equal((await query(record.applicantName)).find((item) => item.id === record.id).progressStatus, "不通过");
    assert.equal(noticeCount(), notificationsBeforeRejection);
  });

  await t.test("仅标记不通过：保留最终意见和展示信息，不通知钉钉", async () => {
    const headers = { "content-type": "application/json", "x-admin-token": "isolated-test-admin" };
    const mark = (record, auth = headers) =>
      fetch(`${base}/api/submissions/${record.id}/final-rejection`, { method: "PATCH", headers: auth });
    const before = stored();
    const notices = noticeCount();
    assert.ok(notices > 0, "普通保存可触发测试通知");
    assert.ok([401, 403].includes((await mark(quietRejection, {})).status));
    assert.equal((await mark(histories[1])).status, 409);
    assert.equal((await mark(histories[3])).status, 409);
    assert.equal((await mark(boundaryHistories[0])).status, 409);
    assert.equal((await mark({id: "nonexistent"})).status, 404);
    const withoutOpinion = before.find((record) => record.reviewStatus === "待评审" && !record.finalPublicComment && !record.changeRequest);
    assert.ok(withoutOpinion);
    assert.equal((await mark(withoutOpinion)).status, 400);
    assert.deepEqual(stored(), before);

    const outcome = await mark(quietRejection);
    assert.equal(outcome.status, 200);
    assert.equal((await outcome.json()).reviewStatus, "不通过");
    assert.equal((await mark(quietRejection)).status, 409);
    const after = stored();
    assert.deepEqual(after, before.map((record) => record.id === quietRejection.id ? {
      ...record, reviewStatus: "不通过", finalReviewStatus: "不通过", score: "",
      updatedAt: "2026-09-13T16:30:00.000Z"
    } : record));
    assert.equal(noticeCount(), notices);
    assert.equal((await query(quietRejection.applicantName))[0].progressStatus, "不通过");
    await stop();
    await start();
    assert.deepEqual(stored(), after);
    assert.equal(noticeCount(), notices);
  });

  await t.test("榜单和明细导出显示首个失效日，缺少日期时留空", async () => {
    const { active, expired } = await (await fetch(`${base}/api/public/passed`)).json();
    const entry = (group, label) => group.find((item) => item.applicantName === `回归测试${label}`);
    assert.equal(entry(active, "一年到期日仍有效").invalidDate, "2026-09-15");
    assert.equal(entry(expired, "一年到期次日已过期").invalidDate, "2026-09-14");
    assert.equal(entry(active, "评审日期优先仍有效").invalidDate, "2027-09-14");
    assert.equal(entry(active, "无评审日期回退申请日").invalidDate, "2027-09-14");
    const smallBee = entry(active, "小蜜蜂月末半年到期前仍有效");
    assert.equal(smallBee.invalidDate, "2026-10-01");
    const missing = entry(expired, "无日期沿用榜单过期口径");
    assert.equal(missing.invalidDate, "");

    const exported = await fetch(`${base}/api/public/passed/export`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ records: [{ ...smallBee, score: 12.345 }, missing] })
    });
    assert.equal(exported.status, 200);
    const workbook = readBorderedExport(Buffer.from(await exported.arrayBuffer()), "A1:J3");
    const detail = workbook.Sheets["榜单明细"];
    assert.equal(detail.J1.v, "失效日期");
    assert.equal(detail.J2.t, "d");
    assert.equal(detail.J2.w, "2026-10-01");
    assert.equal(detail.J3?.v || "", "");
    assert.equal(detail.F2.t, "n");
    assert.equal(detail.F2.v, 12.345);
    assert.equal(detail.F2.z, "0.00");
  });

  await t.test("人员汇总导出的表头、零值和空白格均带四边实线，数值保留精度", async () => {
    const response = await jsonPost("/api/public/passed/export", {
      view: "summary", records: [{ applicantName: "00123", count: 0, score: 12.345 }]
    });
    assert.equal(response.status, 200);
    const summary = readBorderedExport(Buffer.from(await response.arrayBuffer()), "A1:E2").Sheets["人员汇总"];
    assert.equal(summary.B2.v, "00123");
    assert.equal(summary.C2.v, "");
    assert.equal(summary.D2.v, 0);
    assert.equal(summary.D2.z, "0.00");
    assert.equal(summary.E2.v, 12.345);
    assert.equal(summary.E2.z, "0.00");
  });

  await t.test("北京时间跨过有效期边界后即可申请，原记录不被覆盖", async () => {
    const history = boundaryHistories[0];
    const smallBeeHistory = boundaryHistories.find((record) => record.cardType === "小蜜蜂");
    assert.equal((await submit(history.applicantName)).status, 409);
    await stop();
    fs.writeFileSync(clockFile, `const OriginalDate = Date; const fixed = OriginalDate.parse("2026-09-30T16:30:00Z"); global.Date = class extends OriginalDate { constructor(...args) { super(...(args.length ? args : [fixed])); } static now() { return fixed; } };`);
    await start();
    const groups = await (await fetch(`${base}/api/public/passed`)).json();
    assert.ok(groups.expired.some((record) => record.applicantName === history.applicantName));
    assert.equal(groups.expired.find((record) => record.applicantName === smallBeeHistory.applicantName).invalidDate, "2026-10-01");
    const response = await submit(history.applicantName);
    assert.equal(response.status, 201);
    assert.equal((await submit(smallBeeHistory.applicantName, { cardType: "小蜜蜂" })).status, 201);
    assert.deepEqual(stored().find((record) => record.id === history.id), history);
    assert.notEqual(response.body.id, history.id);
  });

  await t.test("仅孙立柱账号能直接颁发，按有效期入榜，不创建员工账号或成就币记录", async () => {
    const admin = await loginAs("孙立柱", "isolated-test-password");
    const otherAdmin = await loginAs("其他管理员", querySecret);
    const employee = await loginAs("首次测试人", querySecret);
    const award = (changes = {}, auth = admin) => jsonPost("/api/admin/company-awards", {
      applicantName: awardRecipient, cardType, reason: " 公司表彰测试 ", ...changes
    }, auth);
    const before = stored();
    const notices = noticeCount();
    const coinsFile = path.join(dataDir, "coin-records.json");
    const coinsBefore = fs.readFileSync(coinsFile, "utf8");
    for (const auth of [{}, otherAdmin, employee, { "x-admin-token": "isolated-test-admin" }]) {
      assert.equal((await award({}, auth)).status, 403);
    }
    for (const invalid of [{ applicantName: "不在花名册" }, { cardType: "未配置卡" }, { reason: " " }, { reason: [] }, { reason: "长".repeat(501) }]) {
      assert.equal((await award(invalid)).status, 400);
    }
    for (const blocked of [histories[1].applicantName, histories[3].applicantName, "首次测试人"]) {
      assert.equal((await award({ applicantName: blocked })).status, 409);
    }
    assert.deepEqual(stored(), before);

    const requests = await Promise.all([award({ score: 99999, awardedBy: "其他管理员" }), award()]);
    assert.deepEqual(requests.map((response) => response.status).sort(), [201, 409]);
    const issued = await requests.find((response) => response.status === 201).json();
    assert.equal(issued.source, "company-award");
    assert.equal(issued.awardedBy, "孙立柱");
    assert.equal(issued.reviewDate, "2026-10-01");
    assert.equal(issued.reviewStatus, "通过");
    assert.equal(String(issued.score), "10");
    assert.equal(issued.resultPublished, true);
    assert.equal(issued.department, "测试部门");
    assert.equal(issued.description, "公司表彰测试");
    assert.deepEqual(issued.reviewVotes, {});
    assert.equal(issued.querySecretHash, undefined);

    const closedAward = await award({ cardType: "未开放测试卡" });
    assert.equal(closedAward.status, 201);
    assert.equal((await closedAward.json()).score, "5");
    const { active } = await (await fetch(`${base}/api/public/passed`)).json();
    const newCards = active.filter((record) => record.applicantName === awardRecipient);
    assert.equal(newCards.length, 2);
    assert.equal(newCards.find((record) => record.cardType === cardType).invalidDate, "2027-10-02");
    assert.equal(newCards.find((record) => record.cardType === "未开放测试卡").invalidDate, "2027-01-02");
    for (const [action, payload] of [["review", { reviewStatus: "不通过" }], ["public-result", { finalPublicComment: "改动", resultPublished: false }]]) {
      const response = await fetch(`${base}/api/submissions/${issued.id}/${action}`, {
        method: "PATCH", headers: { "content-type": "application/json", ...admin }, body: JSON.stringify(payload)
      });
      assert.equal(response.status, 409);
    }
    assert.equal((await submit(awardRecipient)).status, 409);
    assert.equal((await query(awardRecipient)).length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "users.json"), "utf8"))[awardRecipient], undefined);
    assert.equal((await jsonPost("/api/auth/register", { name: awardRecipient, secret: querySecret })).status, 200);
    const progress = await query(awardRecipient);
    assert.equal(progress.length, 2);
    assert.ok(progress.every((record) => record.progressStatus === "已颁发" && record.source === "company-award"));
    assert.equal(progress.find((record) => record.id === issued.id).reviewComment, "公司表彰测试");
    // Preserve pre-existing submissions and do not add an application or coin notification.
    assert.deepEqual(stored().slice(2), before);
    assert.equal(fs.readFileSync(coinsFile, "utf8"), coinsBefore);
    assert.equal(noticeCount(), notices);
    await stop();
    await start();
    assert.equal((await query(awardRecipient)).length, 2);
  });

  await t.test("公司颁发可选多人，每人一条、逐个校验，任一冲突不部分颁发", async () => {
    const admin = await loginAs("孙立柱", "isolated-test-password");
    const otherAdmin = await loginAs("其他管理员", querySecret);
    const batch = (applicantNames, card = cardType, auth = admin) => jsonPost("/api/admin/company-awards", {
      applicantNames, cardType: card, reason: "同一张卡的批量颁发测试"
    }, auth);
    const before = stored();
    const notices = noticeCount();
    const coinsFile = path.join(dataDir, "coin-records.json");
    const coinsBefore = fs.readFileSync(coinsFile, "utf8");
    assert.equal((await batch([batchRecipient], cardType, otherAdmin)).status, 403);
    for (const invalid of [[], "不是数组", null, [" "], [batchRecipient, 1], Array(201).fill(batchRecipient)]) {
      assert.equal((await batch(invalid)).status, 400);
    }
    const blocked = await batch([batchRecipient, awardRecipient, "首次测试人", "未入花名册测试人"]);
    assert.equal(blocked.status, 400);
    const { conflicts } = await blocked.json();
    assert.deepEqual(conflicts.map((item) => item.applicantName), [awardRecipient, "首次测试人", "未入花名册测试人"]);
    assert.match(conflicts[0].message, /有效期内/);
    assert.match(conflicts[1].message, /待处理申请/);
    assert.match(conflicts[2].message, /不在最新花名册/);
    assert.deepEqual(stored(), before);

    const card = "季度测试卡";
    const recipients = [batchRecipient, "并发测试人"];
    const results = await Promise.all([
      batch([...recipients, ` ${batchRecipient} `], card),
      batch([...recipients, batchRecipient], card)
    ]);
    assert.deepEqual(results.map((result) => result.status).sort(), [201, 409]);
    const issued = await results.find((result) => result.status === 201).json();
    const rejected = await results.find((result) => result.status === 409).json();
    assert.deepEqual(rejected.conflicts.map((item) => item.applicantName), recipients);
    assert.equal(issued.count, recipients.length);
    assert.deepEqual(issued.records.map((record) => record.applicantName), recipients);
    assert.equal(new Set(issued.records.map((record) => record.id)).size, recipients.length);
    assert.ok(issued.records.every((record) => record.cardType === card && record.awardedBy === "孙立柱" && record.source === "company-award" && record.reviewStatus === "通过" && record.resultPublished));
    const after = stored();
    assert.equal(new Set(after.map((record) => record.id)).size, after.length);
    assert.deepEqual(after.slice(2), before);
    assert.ok(after.slice(0, 2).every((record) => record.description === "同一张卡的批量颁发测试"));
    const { active } = await (await fetch(`${base}/api/public/passed`)).json();
    assert.equal(active.filter((record) => recipients.includes(record.applicantName) && record.cardType === card).length, 2);
    assert.equal(fs.readFileSync(coinsFile, "utf8"), coinsBefore);
    assert.equal(noticeCount(), notices);
    await stop();
    await start();
    assert.deepEqual(stored(), after);
  });

  await t.test("发出的所有钉钉群通知均带不含登录凭证的评审台链接", () => {
    const notices = readNotices();
    assert.ok(notices.some((item) => item.markdown.title.includes("提交了成就卡申请")));
    assert.ok(notices.some((item) => item.markdown.title.includes("保存了最终展示")));
    const expectedLink = "[打开成就卡评审台](http://129.211.9.242:4005/admin.html#reviewPanel)";
    for (const item of notices) {
      assert.equal(item.msgtype, "markdown");
      assert.equal(item.markdown.text.split("\n\n")[1], expectedLink);
    }
  });
});
