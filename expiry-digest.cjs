function dayNumber(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value) ? ms / 86400000 : NaN;
}

function indexExpiryMembers(members) {
  const byName = new Map();
  const idCounts = new Map();
  for (const member of members) {
    const name = typeof member?.name === "string" ? member.name.trim() : "";
    const id = typeof member?.userId === "string" ? member.userId.trim() : "";
    idCounts.set(id, (idCounts.get(id) || 0) + 1);
    byName.set(name, byName.has(name) ? "" : id);
  }
  // 保留唯一对应的成员，拒绝钉钉的全员标识 @10。
  for (const [name, id] of byName) {
    if (!name || !id || idCounts.get(id) !== 1 || /^(10|all)$/i.test(id) || !/^[a-zA-Z0-9_.-]+$/.test(id)) {
      byName.delete(name);
    }
  }
  return byName;
}

function buildExpiryDigest(records, members, today) {
  const day = dayNumber(today);
  if (!Number.isFinite(day)) throw new Error("提醒日期无效");
  const byName = indexExpiryMembers(members);

  // 先取同人同卡的最晚失效日，再判断提醒节点，避免续卡后仍提醒旧卡。
  const latest = new Map();
  for (const record of records) {
    if (record?.employmentStatus !== "在职" || !Number.isFinite(dayNumber(record.invalidDate))) continue;
    const name = typeof record.applicantName === "string" ? record.applicantName.trim() : "";
    const card = typeof record.cardType === "string" ? record.cardType.trim() : "";
    if (!name || !card) continue;
    if (!latest.has(name)) latest.set(name, new Map());
    const cards = latest.get(name);
    if (record.invalidDate > (cards.get(card) || "")) cards.set(card, record.invalidDate);
  }

  const unmatched = [];
  const atUserIds = [];
  const title = "成就卡到期提醒";
  const sections = [`### ${title}`];
  for (const [name, cards] of latest) {
    const lines = [];
    for (const [card, date] of cards) {
      const left = dayNumber(date) - day;
      if (![0, 1, 7, 30].includes(left)) continue;
      const label = card.replace(/[^\p{L}\p{N} （）()·-]/gu, " ").trim() || "成就卡";
      const status = left ? `还有${left}天` : "今日已失效，可重新申请";
      lines.push(`- ${label}｜失效日 ${date}（${status}）`);
    }
    if (!lines.length) continue;
    const id = byName.get(name);
    if (!id) {
      unmatched.push(name);
      continue;
    }
    atUserIds.push(id);
    sections.push(`@${id}\n\n${lines.join("\n")}`);
  }
  sections.push("[成就卡申请入口](http://129.211.9.242:4005/)");
  const payload = atUserIds.length ? {
    msgtype: "markdown",
    markdown: { title, text: sections.join("\n\n") },
    at: { atUserIds, isAtAll: false }
  } : null;
  return { payload, unmatched, count: atUserIds.length };
}

module.exports = { buildExpiryDigest, indexExpiryMembers };
