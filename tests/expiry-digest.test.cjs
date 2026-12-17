const assert = require("node:assert/strict");
const { test } = require("node:test");
const { buildExpiryDigest } = require("../expiry-digest.cjs");

const today = "2028-02-28";
const due = "2028-03-14";
const members = [{ name: "甲", userId: "user_1" }, { name: "乙", userId: "900719925474099301" }];
function card(applicantName, cardType, invalidDate, employmentStatus = "在职") {
  return { applicantName, cardType, invalidDate, employmentStatus };
}

test("同一张卡仅在距失效日正好15天时提醒一次，跨闰日不偏移", () => {
  const reminders = [];
  for (let left = 31; left >= -1; left--) {
    const date = new Date(Date.parse(due) - left * 86400000).toISOString().slice(0, 10);
    if (buildExpiryDigest([card("甲", "小蜜蜂", due)], members, date).payload) reminders.push(left);
  }
  assert.deepEqual(reminders, [15]);
});

test("失效前15天同人多卡仅@一次", () => {
  const { payload, count, unmatched } = buildExpiryDigest([
    card("甲", "小蜜蜂", due), card("甲", "奋斗者", due),
    card("乙", "分享达人", due),
    card("甲", "未到节点", "2028-03-01"), card("甲", "昨天失效", "2028-02-27"),
    card("丙", "不在职", due, "已离职"), card("丁", "无效日期", "2028-02-35")
  ], members, today);
  assert.equal(count, 2);
  assert.deepEqual(unmatched, []);
  assert.equal(payload.msgtype, "markdown");
  assert.deepEqual(payload.at, { atUserIds: members.map(m => m.userId), isAtAll: false });
  const text = payload.markdown.text;
  assert.deepEqual(text.match(/@\S+/g), ["@user_1", "@900719925474099301"]);
  assert.match(text, /小蜜蜂.*2028-03-14.*还有15天/);
  assert.match(text, /奋斗者.*还有15天/);
  assert.match(text, /分享达人.*还有15天/);
  assert.match(text, /成就卡申请入口/);
  assert.doesNotMatch(text, /未到节点|昨天失效|不在职|无效日期|admin|评审/);
});

test("先合并同人同款，已续发不提醒旧卡，重复记录只提醒一次", () => {
  const old = card("甲", "小蜜蜂", due);
  const current = card("甲", "小蜜蜂", "2028-08-28");
  for (const input of [[old, current], [current, old], []]) {
    assert.deepEqual(buildExpiryDigest(input, members, today), { payload: null, count: 0, unmatched: [] });
  }
  const { payload } = buildExpiryDigest([old, old], members, today);
  assert.equal(payload.markdown.text.match(/小蜜蜂/g).length, 1);
});

test("重名、账号冲突、缺少账号、群体提及与恶意ID均跳过，未匹配人员不出现在群内", () => {
  const users = [
    ...members, { name: " 甲 ", userId: "other" }, { name: "丙", userId: members[1].userId },
    { name: "丁", userId: "" }, { name: "戊", userId: "10" }, { name: "己", userId: "all" },
    { name: "庚", userId: "fake\n@10" }
  ];
  const names = [..."甲乙丙丁戊己庚辛"];
  const records = names.map(name => card(name, "奋斗者", due));
  records.push(card("辛", "小蜜蜂", due));
  assert.deepEqual(buildExpiryDigest(records, users, today), { payload: null, count: 0, unmatched: names });
  records.push(card("壬", "小蜜蜂\n@10 [链接](https://bad.test)", due));
  const { payload, unmatched } = buildExpiryDigest(records, [...users, { name: "壬", userId: "user-9" }], today);
  assert.deepEqual(unmatched, names);
  assert.deepEqual(payload.at.atUserIds, ["user-9"]);
  assert.doesNotMatch(payload.markdown.text, /@10|https:|bad\.test|[甲乙丙丁戊己庚辛]/);
});

test("拒绝异常当天日期，空卡名、缺失日期或在职状态不产生消息", () => {
  assert.throws(() => buildExpiryDigest([], members, "2027-02-29"), /提醒日期无效/);
  const input = [null, {}, card("甲", " ", due), card("甲", "奋斗者", ""), card("乙", "小蜜蜂", due, ""),
    card(["甲"], "小蜜蜂", due), card("乙", {}, due)];
  assert.equal(buildExpiryDigest(input, members, today).payload, null);
});
