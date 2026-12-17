const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const multer = require("multer");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const xlsx = require("xlsx");
const { buildExpiryDigest, indexExpiryMembers } = require("./expiry-digest.cjs");

const app = express();
const PORT = process.env.PORT || 3000;
const checkExpiryOnly = process.argv.includes("--expiry-check");
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "3.1415926";
const SESSION_SECRET = process.env.SESSION_SECRET || `${ADMIN_TOKEN}-chengjiuka-session`;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";

const rootDir = __dirname;
const publicDir = path.join(rootDir, "docs");
const storageRoot = process.env.STORAGE_DIR || "D:\\BI文件\\成就值卡\\github-文件库";
const dataDir = path.join(storageRoot, "data");
const uploadDir = path.join(storageRoot, "uploads");
const submissionsFile = path.join(dataDir, "submissions.json");
const usersFile = path.join(dataDir, "users.json");
const cardConfigFile = path.join(dataDir, "card-config.json");
const rosterFile = path.join(dataDir, "roster.json");
const coinRecordsFile = path.join(dataDir, "coin-records.json");
const coinIntroFile = path.join(dataDir, "coin-intro.json");
const deletedUsersFile = path.join(dataDir, "deleted-users.json");
const dingtalkConfigFile = path.join(dataDir, "dingtalk-config.json");
const expiryConfigFile = (checkExpiryOnly && process.env.EXPIRY_CHECK_FILE) || path.join(dataDir, "expiry-dingtalk.json");
const backupDir = path.join(dataDir, "backups");
const latestBackupFile = path.join(backupDir, "latest-backup.json");
const jsonFileCache = new Map();
const computedCache = {
  publicPassed: null
};

const adminName = "孙立柱";
const companyAwardSource = "company-award";
const reviewerNames = ["王斌", "惠李伟", "蒋炳兰", "任蒨"];
const reviewMemberNames = [adminName, ...reviewerNames];
const reviewStatuses = new Set(["通过", "不通过"]);
const userRoleName = "user";
const pagePermissions = [
  { key: "applicationPage", label: "申请页面" },
  { key: "progressQuery", label: "进度查询" },
  { key: "passed", label: "成就卡榜单" },
  { key: "reviewPage", label: "评审页面" },
  { key: "permissionManagement", label: "权限管理" },
  { key: "resultSummary", label: "结果汇总" },
  { key: "infoConfig", label: "信息配置" },
  { key: "fileMaintenance", label: "文件维护" },
  { key: "backupCenter", label: "备份中心" },
  { key: "coinManagement", label: "成就币管理" },
  { key: "coinIntro", label: "成就币介绍" }
];
const pagePermissionKeys = pagePermissions.map((item) => item.key);
const legacyPageKeyMap = {
  reviewDesk: "reviewPage",
  summary: "resultSummary",
  cardConfig: "infoConfig"
};
const defaultReviewerAccess = ["applicationPage", "reviewPage", "coinIntro"];
const defaultApplicantAccess = ["applicationPage", "progressQuery", "coinIntro", "passed"];

function loadDefaultCardDetails() {
  const raw = fs.readFileSync(path.join(publicDir, "card-data.js"), "utf8");
  const m = raw.match(/window\.CHENGJIUKA_CARD_DETAILS\s*=\s*(\{[\s\S]*\});?\s*$/);
  if (!m) return {};
  return new Function("return " + m[1])();
}

function normalizeRuleList(rules) {
  if (Array.isArray(rules)) {
    return rules.map((rule) => String(rule || "").trim()).filter(Boolean);
  }
  return String(rules || "")
    .split(/\r?\n/)
    .map((rule) => rule.trim())
    .filter(Boolean);
}

function normalizeScore(score) {
  if (score === "" || score === undefined || score === null) return "";
  const numericScore = Number(score);
  return Number.isFinite(numericScore) ? numericScore : "";
}

function normalizeCardDetails(details = {}) {
  return Object.fromEntries(
    Object.entries(details).map(([name, detail = {}]) => {
      const definition = String(detail.definition || "").trim();
      const hasExplicitOpenState = Object.prototype.hasOwnProperty.call(detail, "isOpen");
      return [
        name,
        {
          isOpen: hasExplicitOpenState ? Boolean(detail.isOpen) : Boolean(definition),
          definition,
          applicationRules: normalizeRuleList(detail.applicationRules),
          cycle: String(detail.cycle || "").trim(),
          score: normalizeScore(detail.score),
          reviewRules: normalizeRuleList(detail.reviewRules),
          sources: String(detail.sources || "").trim()
        }
      ];
    })
  );
}

function loadStoredCardDetails() {
  if (!fs.existsSync(cardConfigFile)) return null;
  return normalizeCardDetails(readJsonCached(cardConfigFile, {}));
}

function buildCardConfig(details) {
  return {
    scores: Object.fromEntries(Object.entries(details).filter(([, d]) => d.score).map(([k, d]) => [k, Number(d.score)])),
    cycles: Object.fromEntries(Object.entries(details).filter(([, d]) => d.cycle).map(([k, d]) => [k, d.cycle])),
    openTypes: new Set(Object.keys(details).filter((k) => details[k].isOpen))
  };
}
const fallbackCardTypes = new Set(["奋斗者", "分享达人", "业绩之王", "文化先锋", "最美工位"]);
const fallbackCardScores = { 奋斗者: 10, 分享达人: 10, 业绩之王: 10, 文化先锋: 10, 最美工位: 5 };
const fallbackCardCycles = { 奋斗者: "一年", 分享达人: "一年", 业绩之王: "一季度", 文化先锋: "一年", 最美工位: "一季度" };
const legacyCardScores = {
  超级新星: 5,
  创新达人: 5,
  服务之星: 5,
  沟通达人: 5,
  技术大牛: 7,
  教练员: 5,
  金主: 10,
  经营标杆: 7,
  卷王: 10,
  控费能手: 5,
  六边形战士: 7,
  魅力领袖: 7,
  目标达人: 5,
  数据精英: 5,
  文化达人: 5,
  问题终结者: 7,
  细节达人: 5,
  项目达人: 5,
  小蜜蜂: 5,
  效率达人: 5,
  协作达人: 5,
  学习先锋: 5,
  运动达人: 5,
  主人翁: 10,
  AI达人: 5,
  Balance大师: 5
};
const defaultCardDetails = normalizeCardDetails(loadDefaultCardDetails());
let activeCardDetails = loadStoredCardDetails() || defaultCardDetails;
let cardConfig = buildCardConfig(activeCardDetails);
let cardTypes = Object.keys(activeCardDetails).length ? cardConfig.openTypes : fallbackCardTypes;
let cardScores = Object.keys(cardConfig.scores).length ? cardConfig.scores : fallbackCardScores;
let cardCycles = Object.keys(cardConfig.cycles).length ? cardConfig.cycles : fallbackCardCycles;

function refreshCardRuntime(details) {
  activeCardDetails = normalizeCardDetails(details);
  cardConfig = buildCardConfig(activeCardDetails);
  cardTypes = Object.keys(activeCardDetails).length ? cardConfig.openTypes : fallbackCardTypes;
  cardScores = Object.keys(cardConfig.scores).length ? cardConfig.scores : fallbackCardScores;
  cardCycles = Object.keys(cardConfig.cycles).length ? cardConfig.cycles : fallbackCardCycles;
}

function writeCardDetails(details) {
  const normalized = normalizeCardDetails(details);
  writeJsonAtomic(cardConfigFile, normalized);
  refreshCardRuntime(normalized);
  return normalized;
}

const defaultCoinIntro = {
  title: "成就币介绍",
  content:
    "成就币是公司对员工成就行为的积分化记录。员工获得成就卡后，会按照成就卡分值发放对应成就币，1 分对应 1 个成就币。\n\n年假可兑换成就币，1 天年假可兑换 20 个成就币。\n\n成就币可用于兑换公司后续开放的奖励，具体兑换项目以公司发布的规则为准。"
};

function normalizeCoinIntro(intro = {}) {
  return {
    title: String(intro.title || defaultCoinIntro.title).trim() || defaultCoinIntro.title,
    content: String(intro.content || defaultCoinIntro.content).trim() || defaultCoinIntro.content,
    updatedAt: intro.updatedAt || "",
    updatedBy: String(intro.updatedBy || "").trim()
  };
}

function readCoinIntro() {
  if (!fs.existsSync(coinIntroFile)) return normalizeCoinIntro(defaultCoinIntro);
  try {
    return normalizeCoinIntro(readJsonCached(coinIntroFile, defaultCoinIntro));
  } catch {
    return normalizeCoinIntro(defaultCoinIntro);
  }
}

function writeCoinIntro(intro, actorName = "") {
  const normalized = normalizeCoinIntro({
    ...intro,
    updatedAt: new Date().toISOString(),
    updatedBy: actorName
  });
  writeJsonAtomic(coinIntroFile, normalized);
  return normalized;
}

if (!checkExpiryOnly) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  if (!fs.existsSync(submissionsFile)) fs.writeFileSync(submissionsFile, "[]", "utf8");
  if (!fs.existsSync(coinRecordsFile)) fs.writeFileSync(coinRecordsFile, "[]", "utf8");
}

app.use((req, res, next) => {
  const origin = req.get("origin");
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", ALLOWED_ORIGIN === "*" ? origin : ALLOWED_ORIGIN);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-admin-token, x-review-token");
  res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
  if (req.method === "OPTIONS") {
    return res.sendStatus(204);
  }
  next();
});

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: false
  })
);
app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 500, standardHeaders: true, legacyHeaders: false }));

app.use(express.json({ limit: "1mb" }));
app.use(express.static(publicDir));

function normalizeOriginalName(name) {
  const rawName = String(name || "");
  const decodedName = Buffer.from(rawName, "latin1").toString("utf8");
  const replacementCount = (decodedName.match(/\uFFFD/g) || []).length;
  const looksMojibake = /[\u0080-\u00FF]/.test(rawName);

  if (decodedName && replacementCount === 0 && looksMojibake) {
    return decodedName;
  }

  return rawName;
}

function readDingTalkRuntimeConfig() {
  const envWebhook = String(process.env.DINGTALK_WEBHOOK || "").trim();
  const envSecret = String(process.env.DINGTALK_SECRET || "").trim();
  if (envWebhook) {
    return { webhook: envWebhook, secret: envSecret };
  }

  try {
    const config = readJsonCached(dingtalkConfigFile, {});
    return {
      webhook: String(config.webhook || "").trim(),
      secret: String(config.secret || "").trim()
    };
  } catch {
    return { webhook: "", secret: "" };
  }
}

function dingtalkSignedUrl(webhook, secret) {
  if (!secret) return webhook;
  const timestamp = Date.now();
  const signSource = `${timestamp}\n${secret}`;
  const sign = crypto.createHmac("sha256", secret).update(signSource).digest("base64");
  const separator = webhook.includes("?") ? "&" : "?";
  return `${webhook}${separator}timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`;
}

function dingtalkActor(lines = []) {
  const actorLabels = ["操作人", "评审人", "申报人", "姓名"];
  for (const label of actorLabels) {
    const line = lines.find((item) => String(item || "").trim().startsWith(`${label}：`));
    if (line) return String(line).split("：").slice(1).join("：").trim();
  }
  return "系统";
}

function dingtalkActionText(action) {
  const actionTextMap = {
    新用户注册: "注册了账号",
    用户权限已调整: "调整了用户权限",
    用户登录密码已重置: "重置了用户登录密码",
    用户账号已删除: "删除了用户账号",
    批量删除用户账号: "批量删除了用户账号",
    提交成就卡申请: "提交了成就卡申请",
    新增成就币记录: "新增了成就币记录",
    删除成就币记录: "删除了成就币记录",
    提交评审意见: "提交了评审意见",
    上传评审组反馈文件: "上传了评审组反馈文件",
    驳回申请: "驳回了成就卡申请",
    重置查询秘钥: "重置了查询秘钥",
    保存最终展示: "保存了最终展示",
    确认展示评审结果: "确认展示了评审结果",
    取消展示评审结果: "取消展示了评审结果",
    批量删除申请记录: "批量删除了申请记录",
    删除申请记录: "删除了申请记录"
  };
  return actionTextMap[action] || action;
}

function dingtalkSummary(action, lines = []) {
  return `${dingtalkActor(lines)} ${dingtalkActionText(action)}`;
}

function dingtalkMarkdown(action, lines = []) {
  const safeLines = lines.map((line) => String(line || "").trim()).filter(Boolean);
  return [
    "### 成就卡系统提醒",
    "[打开成就卡评审台](http://129.211.9.242:4005/admin.html#reviewPanel)",
    `**${dingtalkSummary(action, safeLines)}**`,
    ...safeLines
  ].join("\n\n");
}

async function sendDingTalkNotice(action, lines = []) {
  const { webhook, secret } = readDingTalkRuntimeConfig();
  if (!webhook) return;

  const title = `成就卡系统提醒：${dingtalkSummary(action, lines)}`;
  const text = dingtalkMarkdown(action, lines);
  const response = await fetch(dingtalkSignedUrl(webhook, secret), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      msgtype: "markdown",
      markdown: { title, text }
    })
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`钉钉通知发送失败：${response.status} ${body}`);
  }
}

function notifyDingTalk(action, lines = []) {
  sendDingTalkNotice(action, lines).catch((error) => {
    console.error("dingtalk notice failed:", error.message);
  });
}

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => {
    const originalName = normalizeOriginalName(file.originalname);
    const ext = path.extname(originalName);
    const safeBase = path
      .basename(originalName, ext)
      .replace(/[^\w\u4e00-\u9fa5-]+/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
    cb(null, `${unique}-${safeBase}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: 50 * 1024 * 1024,
    files: 10
  }
});

function base64Url(input) {
  return Buffer.from(input).toString("base64url");
}

function hmac(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function hashSecret(secret) {
  return crypto.createHash("sha256").update(String(secret || "")).digest("hex");
}

function createSession(user) {
  const payload = base64Url(
    JSON.stringify({
      name: user.name,
      role: user.role,
      exp: Date.now() + 1000 * 60 * 60 * 24 * 7
    })
  );
  return `${payload}.${hmac(payload)}`;
}

function createResubmitToken(record) {
  const requestedAt = String(record?.changeRequest?.requestedAt || "");
  const payload = base64Url(
    JSON.stringify({
      purpose: "resubmit",
      id: record.id,
      name: record.applicantName,
      requestedAt,
      exp: Date.now() + 1000 * 60 * 30
    })
  );
  return `${payload}.${hmac(payload)}`;
}

function verifyResubmitToken(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature || hmac(payload) !== signature) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data.purpose !== "resubmit" || !data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function createUserId() {
  return `u-${crypto.randomBytes(8).toString("hex")}`;
}

function isAdminUser(user) {
  return user && (user.name === adminName || user.role === "admin");
}

function normalizePageAccess(user) {
  if (isAdminUser(user)) return pagePermissionKeys;
  const source = Array.isArray(user.pageAccess)
    ? user.pageAccess
    : user.role === "reviewer"
      ? defaultReviewerAccess
      : defaultApplicantAccess;
  const normalized = source.map((key) => legacyPageKeyMap[key] || key);
  const withRoleDefaults = user.role === userRoleName ? [...defaultApplicantAccess, ...normalized] : normalized;
  return [...new Set(withRoleDefaults.filter((key) => pagePermissionKeys.includes(key)))];
}

function hasPageAccess(user, ...pages) {
  if (isAdminUser(user)) return true;
  const access = normalizePageAccess(user);
  return pages.some((page) => access.includes(page));
}

function verifySession(token) {
  const [payload, signature] = String(token || "").split(".");
  if (!payload || !signature || hmac(payload) !== signature) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Date.now()) return null;
    const users = readUsers();
    const user = users[data.name];
    if (!user || user.role !== data.role) return null;
    return {
      name: user.name,
      role: user.role,
      pageAccess: normalizePageAccess(user),
      canUploadFeedback: user.name === adminName
    };
  } catch {
    return null;
  }
}

function defaultUsers() {
  return {
    [adminName]: {
      id: "u-admin",
      name: adminName,
      role: "admin",
      pageAccess: pagePermissionKeys,
      secretHash: hashSecret(process.env.ADMIN_PASSWORD || "521sunlizhu"),
      mustChangeSecret: false
    },
    ...Object.fromEntries(
      reviewerNames.map((name, index) => [
        name,
        {
          name,
          id: `u-reviewer-${index + 1}`,
          role: "reviewer",
          pageAccess: defaultReviewerAccess,
          secretHash: "",
          mustChangeSecret: true
        }
      ])
    )
  };
}

function readDeletedUsers() {
  if (!fs.existsSync(deletedUsersFile)) return [];
  try {
    const names = readJsonCached(deletedUsersFile, []);
    return Array.isArray(names) ? names : [];
  } catch {
    return [];
  }
}

function writeDeletedUsers(names) {
  writeJsonAtomic(deletedUsersFile, [...new Set(names.map((name) => String(name || "").trim()).filter(Boolean))]);
}

function ensureSubmissionApplicantUser(record) {
  const name = String(record?.applicantName || "").trim();
  if (!name) return null;

  const users = readUsers();
  let user = users[name];
  let created = false;
  if (!user) {
    user = {
      id: createUserId(),
      name,
      role: userRoleName,
      pageAccess: defaultApplicantAccess,
      secretHash: "",
      mustChangeSecret: false,
      createdAt: record.submittedAt || new Date().toISOString(),
      source: "submission"
    };
    users[name] = user;
    created = true;
  }

  const deletedUsers = readDeletedUsers();
  const restored = deletedUsers.includes(name);
  if (restored) {
    writeDeletedUsers(deletedUsers.filter((deletedName) => deletedName !== name));
  }
  if (created) {
    writeUsers(users);
  }

  return { user, created, restored };
}

function addSubmissionApplicantsToUsers(users) {
  if (!fs.existsSync(submissionsFile)) return false;

  let changed = false;
  try {
    const records = readSubmissions();
    const deletedUsers = new Set(readDeletedUsers());
    records.forEach((record) => {
      if (record.source === companyAwardSource) return;
      const name = String(record.applicantName || "").trim();
      if (!name || users[name] || deletedUsers.has(name)) return;
      users[name] = {
        id: createUserId(),
        name,
        role: userRoleName,
        pageAccess: defaultApplicantAccess,
        secretHash: "",
        mustChangeSecret: false,
        createdAt: record.submittedAt || new Date().toISOString(),
        source: "submission"
      };
      changed = true;
    });
  } catch {
    return changed;
  }

  return changed;
}

function buildUserStats(submissions = readSubmissions()) {
  return submissions.reduce((stats, record) => {
    const name = String(record.applicantName || "").trim();
    if (!name) return stats;
    const current = stats.get(name) || { submitted: 0, passed: 0 };
    if (record.source !== companyAwardSource) current.submitted += 1;
    if (record.reviewStatus === "通过") current.passed += 1;
    stats.set(name, current);
    return stats;
  }, new Map());
}

function publicPermissionUsers(users, submissions = readSubmissions()) {
  const stats = buildUserStats(submissions);
  return Object.values(users).map((user) => ({
    id: user.id,
    name: user.name,
    role: user.role,
    pageAccess: normalizePageAccess(user),
    mustChangeSecret: Boolean(user.mustChangeSecret),
    createdAt: user.createdAt || "",
    updatedAt: user.updatedAt || "",
    stats: stats.get(user.name) || { submitted: 0, passed: 0 }
  }));
}

function readUsers() {
  let users = {};
  if (fs.existsSync(usersFile)) {
    users = readJsonCached(usersFile, {});
  }

  const defaults = defaultUsers();
  let changed = false;
  Object.entries(defaults).forEach(([name, user]) => {
    if (!users[name]) {
      users[name] = user;
      changed = true;
      return;
    }
    if (!users[name].name) users[name].name = name;
    if (!users[name].role) users[name].role = user.role;
    if (!users[name].id) {
      users[name].id = user.id || createUserId();
      changed = true;
    }
    const normalizedAccess = normalizePageAccess(users[name]);
    if (JSON.stringify(users[name].pageAccess || []) !== JSON.stringify(normalizedAccess)) {
      users[name].pageAccess = normalizedAccess;
      changed = true;
    }
    if (name === adminName && (users[name].secretHash !== user.secretHash || users[name].mustChangeSecret)) {
      users[name].secretHash = user.secretHash;
      users[name].mustChangeSecret = false;
      users[name].pageAccess = pagePermissionKeys;
      changed = true;
    }
  });

  if (addSubmissionApplicantsToUsers(users)) {
    changed = true;
  }

  Object.entries(users).forEach(([name, user]) => {
    if (!user.name) {
      user.name = name;
      changed = true;
    }
    if (!user.id) {
      user.id = createUserId();
      changed = true;
    }
    if (!user.role) {
      user.role = userRoleName;
      changed = true;
    }
    const normalizedAccess = normalizePageAccess(user);
    if (JSON.stringify(user.pageAccess || []) !== JSON.stringify(normalizedAccess)) {
      user.pageAccess = normalizedAccess;
      changed = true;
    }
  });

  if (changed || !fs.existsSync(usersFile)) {
    writeUsers(users);
  }

  return users;
}

function writeUsers(users) {
  writeJsonAtomic(usersFile, users);
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    pageAccess: normalizePageAccess(user),
    canUploadFeedback: user.name === adminName
  };
}

function readSubmissions() {
  return readJsonCached(submissionsFile, []);
}

function writeSubmissions(records) {
  writeJsonAtomic(submissionsFile, records);
}

function readCoinRecords() {
  return readJsonCached(coinRecordsFile, []);
}

function writeCoinRecords(records) {
  writeJsonAtomic(coinRecordsFile, records);
}

function writeJsonAtomic(file, value) {
  const tmp = file + ".tmp";
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), "r");
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  } catch {
    // Some platforms do not support fsync on directories.
  }
  updateJsonCache(file, value);
  invalidateComputedCaches();
}

function readJsonCached(file, fallbackValue) {
  if (!fs.existsSync(file)) return fallbackValue;
  const stat = fs.statSync(file);
  const cached = jsonFileCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.value;
  }

  const content = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const value = content ? JSON.parse(content) : fallbackValue;
  jsonFileCache.set(file, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    value
  });
  return value;
}

function updateJsonCache(file, value) {
  try {
    const stat = fs.statSync(file);
    jsonFileCache.set(file, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      value
    });
  } catch {
    jsonFileCache.delete(file);
  }
}

function invalidateComputedCaches() {
  computedCache.publicPassed = null;
}

function dataBackupSources() {
  return [
    submissionsFile,
    usersFile,
    cardConfigFile,
    rosterFile,
    coinRecordsFile,
    coinIntroFile,
    deletedUsersFile,
    dingtalkConfigFile
  ];
}

function createLatestBackup(options = {}) {
  fs.mkdirSync(backupDir, { recursive: true });
  const files = {};
  const fileStats = [];

  dataBackupSources().forEach((file) => {
    if (!fs.existsSync(file)) return;
    const name = path.basename(file);
    const stat = fs.statSync(file);
    const content = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    try {
      files[name] = content ? JSON.parse(content) : null;
    } catch {
      files[name] = content;
    }
    fileStats.push({
      name,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString()
    });
  });

  const snapshot = {
    version: 1,
    generatedAt: new Date().toISOString(),
    reason: options.reason || "scheduled",
    actorName: options.actorName || "",
    fileCount: fileStats.length,
    files,
    fileStats
  };
  writeJsonAtomic(latestBackupFile, snapshot);
  return readLatestBackupStatus();
}

function readLatestBackupStatus() {
  if (!fs.existsSync(latestBackupFile)) {
    return {
      exists: false,
      generatedAt: "",
      reason: "",
      actorName: "",
      fileCount: 0,
      size: 0,
      files: []
    };
  }

  const stat = fs.statSync(latestBackupFile);
  let backup = {};
  try {
    backup = readJsonCached(latestBackupFile, {});
  } catch {
    backup = {};
  }
  return {
    exists: true,
    generatedAt: backup.generatedAt || stat.mtime.toISOString(),
    reason: backup.reason || "",
    actorName: backup.actorName || "",
    fileCount: Number(backup.fileCount || 0),
    size: stat.size,
    files: Array.isArray(backup.fileStats) ? backup.fileStats : []
  };
}

function delayUntilNextChinaMidnight() {
  const dayMs = 24 * 60 * 60 * 1000;
  const chinaOffsetMs = 8 * 60 * 60 * 1000;
  const chinaNow = Date.now() + chinaOffsetMs;
  const nextMidnight = Math.floor(chinaNow / dayMs) * dayMs + dayMs;
  return Math.max(1000, nextMidnight - chinaNow);
}

function scheduleDailyLatestBackup() {
  setTimeout(() => {
    try {
      createLatestBackup({ reason: "scheduled" });
    } catch (err) {
      console.error("daily backup failed:", err.message);
    }
    scheduleDailyLatestBackup();
  }, delayUntilNextChinaMidnight());
}

function normalizeRosterText(value) {
  return String(value || "").trim();
}

function normalizeRosterRows(rows = []) {
  const employeesByName = new Map();

  rows.forEach((row) => {
    const name = normalizeRosterText(row["姓名"] || row.name || row["员工姓名"]);
    const department = normalizeRosterText(row["一级部门"] || row["所属部门"] || row["部门"] || row.department);
    const position = normalizeRosterText(row["二级部门"] || row["岗位"] || row.position);
    if (!name || !department) return;
    employeesByName.set(name, { name, department, position });
  });

  const employees = Array.from(employeesByName.values()).sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  const departments = [...new Set(employees.map((item) => item.department))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b, "zh-CN"));

  return {
    updatedAt: new Date().toISOString(),
    count: employees.length,
    departments,
    employees
  };
}

function parseRosterWorkbook(filePath) {
  const workbook = xlsx.readFile(filePath, { cellDates: true });
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error("花名册文件没有可读取的工作表。");
  }

  const rows = xlsx.utils.sheet_to_json(workbook.Sheets[firstSheetName], {
    defval: "",
    raw: false
  });
  return normalizeRosterRows(rows);
}

function readRoster() {
  if (!fs.existsSync(rosterFile)) {
    return { updatedAt: "", count: 0, departments: [], employees: [] };
  }

  const roster = readJsonCached(rosterFile, {});
  return {
    updatedAt: roster.updatedAt || "",
    count: Number(roster.count || 0),
    departments: Array.isArray(roster.departments) ? roster.departments : [],
    employees: Array.isArray(roster.employees)
      ? roster.employees.map((employee) => ({
          name: normalizeRosterText(employee.name),
          department: normalizeRosterText(employee.department),
          position: normalizeRosterText(employee.position)
        }))
      : []
  };
}

function findRosterEmployee(name) {
  const applicantName = normalizeRosterText(name);
  if (!applicantName) return null;
  return readRoster().employees.find((employee) => employee.name === applicantName) || null;
}

function writeRoster(roster) {
  const normalized = {
    updatedAt: roster.updatedAt || new Date().toISOString(),
    count: Number(roster.count || 0),
    departments: Array.isArray(roster.departments) ? roster.departments : [],
    employees: Array.isArray(roster.employees)
      ? roster.employees.map((employee) => ({
          name: normalizeRosterText(employee.name),
          department: normalizeRosterText(employee.department),
          position: normalizeRosterText(employee.position)
        }))
      : []
  };
  writeJsonAtomic(rosterFile, normalized);
  return normalized;
}

function normalizeImportText(value) {
  return String(value ?? "").trim();
}

function normalizeImportDate(value) {
  if (!value) return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }

  const raw = normalizeImportText(value).replace(/\./g, "/").replace(/-/g, "/");
  const match = raw.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})/);
  if (match) {
    const [, year, month, day] = match;
    return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? "" : parsed.toISOString().slice(0, 10);
}

function createImportId(prefix, parts) {
  const source = parts.map(normalizeImportText).join("|");
  return `${prefix}-${crypto.createHash("sha1").update(source).digest("hex").slice(0, 18)}`;
}

function compactChinaDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const valueByType = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${valueByType.year}${valueByType.month}${valueByType.day}`;
}

function createSubmissionId(records, date = new Date()) {
  const prefix = compactChinaDate(date);
  const maxSequence = records.reduce((max, record) => {
    const id = String(record.id || "");
    const match = id.match(new RegExp(`^${prefix}(\\d+)$`));
    if (!match) return max;
    return Math.max(max, Number(match[1] || 0));
  }, 0);
  return `${prefix}${String(maxSequence + 1).padStart(3, "0")}`;
}

function importReviewStatus(row = {}) {
  const status = normalizeImportText(row["通过情况"] || row["二次评审结果"] || row.reviewStatus);
  if (status.includes("不通过") || status.includes("驳回")) return "不通过";
  if (status.includes("补")) return "需补资料";
  if (status.includes("通过")) return "通过";
  return "待评审";
}

function buildImportDescription(row = {}) {
  const sections = [
    ["申请理由", row["申请理由"] || row.description],
    ["推荐人", row["推荐人"]],
    ["推荐理由", row["推荐理由"]],
    ["补充说明", row["补充说明"]],
    ["二次评审结果", row["二次评审结果"]]
  ];
  return sections
    .map(([label, value]) => {
      const content = normalizeImportText(value);
      return content ? `${label}：${content}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

function loadImportCardMeta(filePath) {
  const meta = new Map();
  if (!filePath || !fs.existsSync(filePath)) return meta;

  const workbook = xlsx.readFile(filePath, { cellDates: true });
  workbook.SheetNames.forEach((sheetName) => {
    const rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "", raw: false });
    rows.forEach((row) => {
      const cardName = normalizeImportText(row["成就卡名称"] || row.cardType);
      if (!cardName || meta.has(cardName)) return;
      meta.set(cardName, {
        category: normalizeImportText(row["成就卡类型"] || row.category),
        score: normalizeImportText(row["成就值"] || row["分值"] || row.score),
        validMonths: normalizeImportText(row["成就卡有效期（月）"] || row.validMonths)
      });
    });
  });
  return meta;
}

function normalizeImportedJsonRecord(record = {}) {
  const cardType = normalizeImportText(record.cardType || record["成就卡名称"]);
  const applicantName = normalizeImportText(record.applicantName || record["姓名"]);
  if (!cardType || !applicantName) return null;

  const reviewStatus = importReviewStatus(record);
  const applicationDate = normalizeImportDate(record.applicationDate || record["申请日期"]);
  return {
    ...record,
    id: record.id || createImportId("json", [applicantName, cardType, applicationDate, record.submittedAt]),
    cardType,
    applicantName,
    department: normalizeImportText(record.department || record["部门"]),
    position: normalizeImportText(record.position || record["岗位"]),
    contact: normalizeImportText(record.contact || record["联系方式"]),
    applicationDate,
    description: normalizeImportText(record.description) || buildImportDescription(record) || "历史数据导入",
    querySecretHash: record.querySecretHash || "",
    querySecretPlain: record.querySecretPlain || "",
    querySecretInherited: Boolean(record.querySecretInherited),
    commitment: record.commitment || "历史数据导入",
    submittedAt: record.submittedAt || (applicationDate ? `${applicationDate}T00:00:00.000Z` : new Date().toISOString()),
    reviewStatus,
    score: reviewStatus === "通过" ? scoreForCardType(cardType, record.score) : "",
    reviewComment: record.reviewComment || "",
    reviewer: record.reviewer || "历史数据导入",
    reviewDate: record.reviewDate || (reviewStatus === "待评审" ? "" : applicationDate),
    reviewVotes: record.reviewVotes || {},
    reviewSummary: record.reviewSummary || {},
    finalPublicComment: record.finalPublicComment || record.reviewComment || "历史数据导入",
    resultPublished: Boolean(record.resultPublished || reviewStatus === "通过"),
    resultPublishedAt: record.resultPublishedAt || (reviewStatus === "通过" ? new Date().toISOString() : ""),
    resultPublishedBy: record.resultPublishedBy || (reviewStatus === "通过" ? "历史数据导入" : ""),
    attachments: Array.isArray(record.attachments) ? record.attachments : [],
    feedbackFiles: Array.isArray(record.feedbackFiles) ? record.feedbackFiles : []
  };
}

function normalizeImportedExcelRecord(row = {}, rowNumber, cardMeta) {
  const applicantName = normalizeImportText(row["姓名"] || row.applicantName);
  const cardType = normalizeImportText(row["成就卡名称"] || row.cardType);
  if (!applicantName || !cardType) return null;

  const applicationDate = normalizeImportDate(row["申请日期"] || row.applicationDate);
  const reviewStatus = importReviewStatus(row);
  const meta = cardMeta.get(cardType) || {};
  const reviewComment = [row["补充说明"], row["二次评审结果"]].map(normalizeImportText).filter(Boolean).join("\n");
  const score = scoreForCardType(cardType, normalizeImportText(row["成就值"] || row["分值"] || meta.score));

  return {
    id: createImportId("excel", [rowNumber, applicantName, cardType, applicationDate, row["申请理由"]]),
    cardType,
    applicantName,
    department: normalizeImportText(row["部门"] || row.department),
    position: normalizeImportText(row["岗位"] || row.position),
    contact: normalizeImportText(row["联系方式"] || row.contact),
    applicationDate,
    description: buildImportDescription(row) || "历史数据导入",
    querySecretHash: "",
    querySecretPlain: "",
    querySecretInherited: false,
    commitment: "历史数据导入",
    submittedAt: applicationDate ? `${applicationDate}T00:00:00.000Z` : new Date().toISOString(),
    reviewStatus,
    score: reviewStatus === "通过" ? score : "",
    reviewComment,
    reviewer: "历史数据导入",
    reviewDate: reviewStatus === "待评审" ? "" : applicationDate,
    reviewVotes: {},
    reviewSummary: {},
    finalPublicComment: reviewComment || "历史数据导入",
    resultPublished: reviewStatus === "通过",
    resultPublishedAt: reviewStatus === "通过" ? new Date().toISOString() : "",
    resultPublishedBy: reviewStatus === "通过" ? "历史数据导入" : "",
    attachments: [],
    feedbackFiles: [],
    legacySource: {
      type: "excel-upload",
      rowNumber,
      cardCategory: normalizeImportText(row["成就卡类别"] || meta.category),
      validMonths: normalizeImportText(row["成就卡有效期（月）"] || meta.validMonths)
    }
  };
}

function parseHistoryImportFiles(historyFile, cardDimFile) {
  const ext = path.extname(historyFile.originalname || historyFile.filename).toLowerCase();
  if (ext === ".json") {
    const payload = JSON.parse(fs.readFileSync(historyFile.path, "utf8").replace(/^\uFEFF/, "") || "[]");
    const records = Array.isArray(payload) ? payload : Array.isArray(payload.records) ? payload.records : [];
    return records.map(normalizeImportedJsonRecord).filter(Boolean);
  }

  if (![".xlsx", ".xls", ".csv"].includes(ext)) {
    throw new Error("历史数据仅支持 .json、.xlsx、.xls、.csv 文件。");
  }

  const cardMeta = loadImportCardMeta(cardDimFile?.path);
  const workbook = xlsx.readFile(historyFile.path, { cellDates: true });
  const sheetName = workbook.SheetNames.find((name) => name.includes("申请")) || workbook.SheetNames[0];
  if (!sheetName) throw new Error("历史数据文件没有可读取的工作表。");
  const rows = xlsx.utils.sheet_to_json(workbook.Sheets[sheetName], { defval: "", raw: false });
  return rows.map((row, index) => normalizeImportedExcelRecord(row, index + 2, cardMeta)).filter(Boolean);
}

function mergeImportedSubmissions(importedRecords) {
  const records = readSubmissions();
  const existingIds = new Set(records.map((record) => record.id));
  const existingFingerprints = new Set(
    records.map((record) =>
      [record.applicantName, record.cardType, record.applicationDate, normalizeImportText(record.description)]
        .map(normalizeImportText)
        .join("|")
    )
  );
  let added = 0;
  let skipped = 0;

  importedRecords.forEach((record) => {
    const fingerprint = [record.applicantName, record.cardType, record.applicationDate, normalizeImportText(record.description)]
      .map(normalizeImportText)
      .join("|");
    if (existingIds.has(record.id) || existingFingerprints.has(fingerprint)) {
      skipped += 1;
      return;
    }
    records.push(record);
    existingIds.add(record.id);
    existingFingerprints.add(fingerprint);
    added += 1;
  });

  writeSubmissions(records);
  return { added, skipped, total: records.length };
}

function normalizeFileList(files = []) {
  return files.map((file) => ({
    ...file,
    originalName: normalizeOriginalName(file.originalName)
  }));
}

function normalizeAttachmentNames(record) {
  return {
    ...record,
    attachments: normalizeFileList(record.attachments || []),
    feedbackFiles: normalizeFileList(record.feedbackFiles || []),
    reviewVotes: record.reviewVotes || {}
  };
}

function publicSubmissionForReview(record) {
  const normalizedRecord = normalizeAttachmentNames(record);
  const querySecretSet = Boolean(normalizedRecord.querySecretHash);
  delete normalizedRecord.querySecretHash;
  return {
    ...normalizedRecord,
    querySecretPlain: normalizedRecord.querySecretPlain || "",
    querySecretSet
  };
}

function localDateString(date = new Date()) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function publicReviewResult(record) {
  const normalizedRecord = normalizeAttachmentNames(record);
  const isPublished = Boolean(normalizedRecord.resultPublished);
  const changesRequested = normalizedRecord.changeRequest?.status === "requested";
  const wasResubmitted = normalizedRecord.changeRequest?.status === "resubmitted";
  const hasReviewActivity =
    Object.values(normalizedRecord.reviewVotes || {}).some((vote) => Boolean(vote?.status)) ||
    (!wasResubmitted && (normalizedRecord.feedbackFiles || []).length > 0) ||
    normalizedRecord.reviewStatus === "通过" ||
    normalizedRecord.reviewStatus === "不通过";
  const publishedStatus = normalizedRecord.reviewStatus === "不通过" &&
    String(normalizedRecord.finalPublicComment ?? "").trim()
    ? "不通过"
    : "已完成";
  const isCompanyAward = normalizedRecord.source === companyAwardSource;
  const progressStatus = changesRequested ? "待修改" : isPublished ? (isCompanyAward ? "已颁发" : publishedStatus) : hasReviewActivity ? "评审中" : "待评审";

  if (changesRequested) {
    const changeFiles = normalizeFileList(normalizedRecord.changeRequest.files || []);
    return {
      id: normalizedRecord.id,
      cardType: normalizedRecord.cardType,
      applicantName: normalizedRecord.applicantName,
      applicationDate: normalizedRecord.applicationDate,
      progressStatus,
      resultPublished: false,
      reviewStatus: "",
      score: "",
      reviewComment: "",
      reviewDate: "",
      changeRequest: {
        reason: normalizedRecord.changeRequest.reason || "",
        requestedAt: normalizedRecord.changeRequest.requestedAt || "",
        files: changeFiles
      },
      editableApplication: {
        department: normalizedRecord.department || "",
        position: normalizedRecord.position || "",
        contact: normalizedRecord.contact || "",
        applicationDate: normalizedRecord.applicationDate || "",
        description: normalizedRecord.description || "",
        commitment: normalizedRecord.commitment || "",
        attachments: normalizedRecord.attachments || []
      },
      resubmitToken: createResubmitToken(normalizedRecord)
    };
  }

  if (!isPublished) {
    return {
      id: normalizedRecord.id,
      cardType: normalizedRecord.cardType,
      applicantName: normalizedRecord.applicantName,
      applicationDate: normalizedRecord.applicationDate,
      progressStatus,
      resultPublished: false,
      reviewStatus: "",
      score: "",
      reviewComment: "",
      reviewDate: ""
    };
  }

  return {
    id: normalizedRecord.id,
    cardType: normalizedRecord.cardType,
    applicantName: normalizedRecord.applicantName,
    applicationDate: normalizedRecord.applicationDate,
    progressStatus,
    resultPublished: true,
    reviewStatus: normalizedRecord.reviewStatus,
    score: normalizedRecord.score,
    reviewComment: normalizedRecord.finalPublicComment || "暂无最终评审意见。",
    reviewDate: normalizedRecord.reviewDate,
    ...(isCompanyAward ? { source: companyAwardSource } : {})
  };
}

function authenticateRequest(req) {
  const token = req.get("x-review-token") || req.query.reviewToken;
  const user = verifySession(token);
  if (user) return user;

  const legacyToken = req.get("x-admin-token") || req.query.token;
  if (legacyToken === ADMIN_TOKEN) {
    return { name: adminName, role: "admin", canUploadFeedback: true, legacy: true };
  }

  return null;
}

function requireReviewUser(req, res, next) {
  const user = authenticateRequest(req);
  if (!user) {
    return res.status(401).json({ message: "请先登录评审账号。" });
  }
  req.authUser = user;
  next();
}

function requireAdmin(req, res, next) {
  const user = authenticateRequest(req);
  if (!user || user.role !== "admin") {
    return res.status(403).json({ message: "只有管理员孙立柱可以操作。" });
  }
  req.authUser = user;
  next();
}

function requirePageAccess(...pages) {
  return (req, res, next) => {
    const user = req.authUser || authenticateRequest(req);
    if (!user) {
      return res.status(401).json({ message: "请先登录账号。" });
    }
    if (!hasPageAccess(user, ...pages)) {
      return res.status(403).json({ message: "账号暂无该页面权限，请联系管理员孙立柱授权。" });
    }
    req.authUser = user;
    next();
  };
}

function resolveUploadedFilePath(file) {
  if (!file || typeof file !== "object") return "";
  if (file.path) return file.path;
  if (!file.filename) return "";
  return path.join(uploadDir, path.basename(file.filename));
}

function removeUploadedFiles(files = []) {
  files.forEach((file) => {
    const filePath = resolveUploadedFilePath(file);
    if (!filePath) return;
    fs.rm(filePath, { force: true }, (err) => {
      if (err) console.error("remove uploaded file failed:", err.message);
    });
  });
}

function deleteSubmissionRecord(id) {
  const records = readSubmissions();
  const recordIndex = records.findIndex((item) => item.id === id);
  if (recordIndex === -1) return null;

  const [removedRecord] = records.splice(recordIndex, 1);
  writeSubmissions(records);
  removeUploadedFiles([...(removedRecord.attachments || []), ...(removedRecord.feedbackFiles || [])]);
  return removedRecord;
}

function canDeleteAnyStatusSubmission(user) {
  return user && user.name === adminName && user.role === "admin";
}

function uploadedFileInfo(file) {
  return {
    originalName: normalizeOriginalName(file.originalname),
    filename: file.filename,
    size: file.size,
    mimetype: file.mimetype,
    uploadedAt: new Date().toISOString()
  };
}

function applicationSnapshot(record) {
  return {
    cardType: record.cardType,
    applicantName: record.applicantName,
    department: record.department || "",
    position: record.position || "",
    contact: record.contact || "",
    applicationDate: record.applicationDate || "",
    description: record.description || "",
    commitment: record.commitment || "",
    attachments: normalizeFileList(record.attachments || []),
    submittedAt: record.submittedAt || ""
  };
}

function summarizeReviewComments(votes) {
  return reviewMemberNames
    .map((name) => {
      const vote = votes[name];
      if (!vote) return "";
      const comment = String(vote.comment || "").trim();
      return comment ? `${name}（${vote.status}）：${comment}` : `${name}：${vote.status}`;
    })
    .filter(Boolean)
    .join("\n");
}

function calculateFinalReview(votes, cardType) {
  const statuses = reviewMemberNames.map((name) => (votes[name] || {}).status).filter(Boolean);
  const passed = statuses.filter((status) => status === "通过").length;
  const rejected = statuses.filter((status) => status === "不通过").length;

  let reviewStatus = "待评审";
  if (passed >= 3) reviewStatus = "通过";
  else if (rejected >= 3) reviewStatus = "不通过";

  return {
    reviewStatus,
    score: reviewStatus === "通过" ? scoreForCardType(cardType) : "",
    passed,
    rejected,
    voted: statuses.length
  };
}

function hasSavedRejection(record) {
  const comment = String(record.finalPublicComment ?? "").trim();
  if (!comment || comment === "历史数据导入") return false;
  const voteStatus = calculateFinalReview(record.reviewVotes || {}, record.cardType).reviewStatus;
  if (voteStatus !== "待评审") return voteStatus === "不通过";
  const firstLine = comment.split(/\r?\n/u, 1)[0].trim();
  return /^不通过[。！!]?$/u.test(comment) ||
    /^(?:最终(?:展示)?(?:评审)?(?:结果|结论)|评审(?:结果|结论))\s*[：:]\s*不通过[。！!]?$/u.test(firstLine);
}

function finalizeRejection(record) {
  record.finalReviewStatus = "不通过";
  record.reviewStatus = "不通过";
  record.score = "";
}

function reconcileSavedRejections() {
  const records = readSubmissions();
  let changed = 0;
  for (const record of records) {
    if ((record.reviewStatus || "待评审") !== "待评审" ||
        record.changeRequest?.status === "requested" || !hasSavedRejection(record)) continue;
    finalizeRejection(record);
    changed++;
  }
  if (changed) writeSubmissions(records);
}

function parseDateOnly(value) {
  if (!value) return null;
  const date = new Date(`${String(value).slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function validMonthsForRecord(record) {
  const importedMonths = Number(record.legacySource?.validMonths);
  if (Number.isFinite(importedMonths) && importedMonths > 0) return importedMonths;

  // Xiaomifeng is always valid for six months, regardless of the generic
  // card-cycle configuration used by other cards.
  if (record.cardType === "小蜜蜂") return 6;

  const configuredCycle = cardCycles[record.cardType];
  if (configuredCycle === "一季度") return 3;
  if (configuredCycle === "一年") return 12;

  // The remaining legacy cards default to 12 months.
  return 12;
}

function addCalendarMonthsClamped(date, months) {
  const result = new Date(date.getTime());
  const originalDay = result.getDate();
  result.setDate(1);
  result.setMonth(result.getMonth() + Math.trunc(months));
  const lastDay = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
  result.setDate(Math.min(originalDay, lastDay));
  return result;
}

function chinaDateOnly(now = new Date()) {
  const compact = compactChinaDate(now);
  return parseDateOnly(`${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`);
}

function cardInvalidDate(record) {
  const baseDate = parseDateOnly(record.reviewDate) || parseDateOnly(record.applicationDate);
  if (!baseDate) return null;
  const invalidDate = addCalendarMonthsClamped(baseDate, validMonthsForRecord(record));
  invalidDate.setDate(invalidDate.getDate() + 1);
  return Number.isNaN(invalidDate.getTime()) ? null : invalidDate;
}

function isCardWithinValidity(record, now = new Date()) {
  const invalidDate = cardInvalidDate(record);
  return invalidDate !== null && chinaDateOnly(now) < invalidDate;
}

function scoreForCardType(cardType, explicitScore = "") {
  const recordScore = String(explicitScore ?? "").trim();
  if (recordScore) return recordScore;
  const configuredScore = cardScores[cardType];
  if (configuredScore !== undefined && configuredScore !== null && String(configuredScore).trim()) {
    return String(configuredScore).trim();
  }
  const legacyScore = legacyCardScores[cardType];
  return legacyScore !== undefined && legacyScore !== null ? String(legacyScore) : "";
}

const coinRecordTypes = new Set(["card_issue", "leave_exchange", "reward_redeem"]);
const coinRecordTypeLabels = {
  card_issue: "成就卡发放",
  leave_exchange: "年假兑换",
  reward_redeem: "奖励兑换"
};

function normalizePositiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function publicCoinRecord(record) {
  const amount = Number(record.amount || 0);
  return {
    id: record.id,
    type: record.type,
    typeLabel: coinRecordTypeLabels[record.type] || record.type,
    applicantName: record.applicantName || "",
    department: record.department || "",
    cardType: record.cardType || "",
    score: record.score || "",
    leaveDays: record.leaveDays || "",
    rewardName: record.rewardName || "",
    coinAmount: Math.abs(amount),
    amount,
    recordDate: record.recordDate || "",
    note: record.note || "",
    createdBy: record.createdBy || "",
    createdAt: record.createdAt || ""
  };
}

function buildCoinBalances(records) {
  const balances = new Map();

  records.forEach((record) => {
    const name = String(record.applicantName || "").trim();
    if (!name) return;
    const amount = Number(record.amount || 0);
    const item =
      balances.get(name) ||
      {
        applicantName: name,
        department: record.department || "",
        balance: 0,
        cardIssue: 0,
        leaveExchange: 0,
        rewardRedeem: 0,
        recordCount: 0
      };

    if (!item.department && record.department) item.department = record.department;
    item.balance += amount;
    item.recordCount += 1;
    if (record.type === "card_issue") item.cardIssue += amount;
    if (record.type === "leave_exchange") item.leaveExchange += amount;
    if (record.type === "reward_redeem") item.rewardRedeem += Math.abs(amount);
    balances.set(name, item);
  });

  return Array.from(balances.values()).sort((a, b) => b.balance - a.balance || a.applicantName.localeCompare(b.applicantName, "zh-CN"));
}

function publicPassedRecord(record, validity, rosterByName = new Map()) {
  const rosterEmployee = rosterByName.get(record.applicantName);
  const invalidDate = cardInvalidDate(record);
  return {
    applicantName: record.applicantName,
    department: rosterEmployee ? rosterEmployee.department : record.department,
    cardType: record.cardType,
    score: scoreForCardType(record.cardType, record.score),
    applicationDate: record.applicationDate || "",
    reviewDate: record.reviewDate || "",
    invalidDate: invalidDate ? localDateString(invalidDate) : "",
    validity,
    employmentStatus: rosterEmployee ? "在职" : "已离职"
  };
}

function groupPublicPassedRecords(records, now = new Date()) {
  const rosterByName = new Map(readRoster().employees.map((employee) => [employee.name, employee]));
  return records.reduce(
    (groups, record) => {
      if (!record.resultPublished || record.reviewStatus !== "通过") {
        return groups;
      }

      const targetGroup = isCardWithinValidity(record, now) ? "active" : "expired";
      groups[targetGroup].push(publicPassedRecord(record, targetGroup, rosterByName));
      return groups;
    },
    { active: [], expired: [] }
  );
}

function fileVersion(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "missing";
  }
}

function publicPassedCacheKey(now = new Date()) {
  return [
    fileVersion(submissionsFile),
    fileVersion(rosterFile),
    compactChinaDate(now),
    JSON.stringify(cardCycles)
  ].join("|");
}

function getPublicPassedGroups() {
  const now = new Date();
  const key = publicPassedCacheKey(now);
  if (computedCache.publicPassed?.key === key) {
    return computedCache.publicPassed.value;
  }

  const value = groupPublicPassedRecords(readSubmissions(), now);
  computedCache.publicPassed = { key, value };
  return value;
}

function expirySummary(now) {
  const today = localDateString(chinaDateOnly(now));
  const config = readJsonCached(expiryConfigFile, null);
  const { webhook, secret, members } = config || {};
  if (fs.existsSync(expiryConfigFile) && (typeof webhook !== "string" || typeof secret !== "string" ||
      !/^https:\/\/oapi\.dingtalk\.com\/robot\/send\?access_token=[a-zA-Z0-9_-]{32,128}$/.test(webhook) ||
      !/^SEC[a-zA-Z0-9]{32,100}$/.test(secret) || !Array.isArray(members) || !members.length ||
      webhook === readDingTalkRuntimeConfig().webhook)) {
    throw new Error("到期群须单独配置加签机器人和成员");
  }
  const { active, expired } = groupPublicPassedRecords(readSubmissions(), now);
  const records = active.concat(expired);
  const digest = buildExpiryDigest(records, members || [], today);
  return { today, config, active, ...digest };
}

async function sendExpiryReminder() {
  if (!fs.existsSync(expiryConfigFile)) return;
  const { today, config, payload, count, unmatched } = expirySummary(new Date());
  if (unmatched.length) console.warn(`到期提醒 ${today}：跳过 ${unmatched.length} 位未唯一匹配人员`);
  if (!payload) return;

  // 先独占当天发送权。超时或重启时投递结果可能未知，不自动重发。
  const dir = path.join(dataDir, "expiry-notices");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const receipt = path.join(dir, today + ".json");
  const log = { today, count, skipped: unmatched.length, status: "pending" };
  try {
    fs.writeFileSync(receipt, JSON.stringify(log), { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code === "EEXIST") return;
    throw err;
  }
  try {
    const response = await fetch(dingtalkSignedUrl(config.webhook, config.secret), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
    });
    const result = await response.json();
    log.status = response.ok && result?.errcode === 0 ? "accepted" : "failed";
    if (Number.isInteger(result?.errcode)) log.errcode = result.errcode;
  } catch {
    log.status = "unknown";
  }
  writeJsonAtomic(receipt, log);
  console.log(`到期提醒 ${today}：${count} 人，${log.status}`);
}

function scheduleExpiryReminder() {
  const morning = 9 * 3600000;
  const midnight = delayUntilNextChinaMidnight();
  const afterNine = midnight <= 86400000 - morning;
  // 九点后启动时补查当天，九点前启动则只排定当天九点。
  if (afterNine) sendExpiryReminder().catch(() => console.error("到期提醒检查失败，请核对配置和数据"));
  setTimeout(scheduleExpiryReminder, midnight + morning - (afterNine ? 0 : 86400000));
}

function findStoredFile(filename) {
  const safeName = path.basename(filename);
  const records = readSubmissions();
  return records
    .flatMap((record) => [...(record.attachments || []), ...(record.feedbackFiles || [])])
    .find((file) => file.filename === safeName);
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.post("/api/auth/login", (req, res) => {
  const name = String(req.body.name || "").trim();
  const secret = String(req.body.secret || "").trim();
  const users = readUsers();
  const user = users[name];

  if (!user) {
    return res.status(401).json({ message: "账号不存在，请选择正确的评审人。" });
  }

  if (user.mustChangeSecret || !user.secretHash) {
    return res.json({
      needsSetup: true,
      message: "首次登录请先设置自己的评审秘钥。"
    });
  }

  if (!secret || user.secretHash !== hashSecret(secret)) {
    return res.status(401).json({ message: "秘钥不正确。" });
  }

  if (!isAdminUser(user) && normalizePageAccess(user).length === 0) {
    return res.status(403).json({ message: "账号已注册，请等待管理员孙立柱授权页面后再登录。" });
  }

  const token = createSession(user);
  res.json({ token, user: publicUser(user) });
});

app.post("/api/auth/setup", (req, res) => {
  const name = String(req.body.name || "").trim();
  const secret = String(req.body.secret || "").trim();
  const users = readUsers();
  const user = users[name];

  if (!user || user.role === "admin") {
    return res.status(403).json({ message: "该账号不支持首次设置秘钥。" });
  }
  if (user.secretHash && !user.mustChangeSecret) {
    return res.status(409).json({ message: "该评审人已设置秘钥，请直接登录。" });
  }
  if (secret.length < 4) {
    return res.status(400).json({ message: "秘钥至少需要 4 位。" });
  }

  user.secretHash = hashSecret(secret);
  user.mustChangeSecret = false;
  user.updatedAt = new Date().toISOString();
  writeUsers(users);

  const token = createSession(user);
  res.json({ token, user: publicUser(user), message: "秘钥已设置。" });
});

app.get("/api/auth/me", requireReviewUser, (req, res) => {
  res.json({ user: publicUser(req.authUser) });
});

app.post("/api/auth/register", (req, res) => {
  const name = String(req.body.name || "").trim();
  const secret = String(req.body.secret || req.body.password || "").trim();
  if (!name || !secret) {
    return res.status(400).json({ message: "请输入姓名和秘钥。" });
  }
  if (secret.length < 4) {
    return res.status(400).json({ message: "秘钥至少需要 4 位。" });
  }

  const users = readUsers();
  let user = users[name];
  if (user && user.role !== userRoleName) {
    return res.status(409).json({ message: "该姓名已是系统账号，请使用登录页面设置或输入秘钥。" });
  }
  if (user?.secretHash) {
    return res.status(409).json({ message: "该姓名已注册，请直接登录或联系管理员。" });
  }
  if (!user) {
    user = {
      id: createUserId(),
      name,
      role: userRoleName,
      pageAccess: defaultApplicantAccess,
      createdAt: new Date().toISOString()
    };
  }
  user.secretHash = hashSecret(secret);
  user.mustChangeSecret = false;
  user.updatedAt = new Date().toISOString();
  user.source = "registration";
  users[name] = user;
  writeDeletedUsers(readDeletedUsers().filter((deletedName) => deletedName !== name));
  writeUsers(users);

  res.json({ user: publicUser(user), message: "注册成功，已开通申请页面、进度查询、成就币介绍和成就卡榜单。" });
});

app.get("/api/auth/users", requireAdmin, (req, res) => {
  const users = readUsers();
  res.json({
    pages: pagePermissions,
    users: publicPermissionUsers(users)
  });
});

app.post("/api/auth/users/:name/restore-from-submission", requireAdmin, (req, res) => {
  const targetName = String(req.params.name || "").trim();
  const record = readSubmissions().find((item) => String(item.applicantName || "").trim() === targetName);
  if (!record) {
    return res.status(404).json({ message: "未找到该用户的申请记录。" });
  }

  const result = ensureSubmissionApplicantUser(record);
  res.json({
    user: publicUser(result.user),
    message: result.created || result.restored ? "用户已恢复到权限管理。" : "用户已在权限管理中。"
  });
});

app.patch("/api/auth/users/:name/access", requireAdmin, (req, res) => {
  const targetName = String(req.params.name || "").trim();
  const users = readUsers();
  const user = users[targetName];
  if (!user) {
    return res.status(404).json({ message: "用户不存在。" });
  }

  const requestedAccess = Array.isArray(req.body.pageAccess)
    ? [...new Set(req.body.pageAccess.filter((key) => pagePermissionKeys.includes(key)))]
    : [];
  user.pageAccess = isAdminUser(user) ? pagePermissionKeys : requestedAccess;
  user.updatedAt = new Date().toISOString();
  writeUsers(users);

  res.json({ user: publicUser(user), message: "用户权限已保存。" });
});

app.post("/api/auth/users/:name/reset-secret", requireAdmin, (req, res) => {
  const targetName = String(req.params.name || "").trim();
  const newSecret = String(req.body.secret || "123456").trim();
  const users = readUsers();
  const user = users[targetName];
  if (!user) {
    return res.status(404).json({ message: "用户不存在。" });
  }
  if (isAdminUser(user)) {
    return res.status(400).json({ message: "不能重置孙立柱管理员秘钥。" });
  }
  if (newSecret.length < 4) {
    return res.status(400).json({ message: "秘钥至少需要 4 位。" });
  }

  user.secretHash = hashSecret(newSecret);
  user.mustChangeSecret = true;
  user.updatedAt = new Date().toISOString();
  writeUsers(users);

  res.json({ message: `秘钥已重置为 ${newSecret}，用户下次登录需重新设置。` });
});

app.delete("/api/auth/users/:name", requireAdmin, (req, res) => {
  if (req.authUser.name !== adminName) {
    return res.status(403).json({ message: "只有孙立柱管理员可以删除用户账号。" });
  }

  const targetName = String(req.params.name || "").trim();
  const users = readUsers();
  const user = users[targetName];
  if (!user) {
    return res.status(404).json({ message: "用户不存在。" });
  }
  if (targetName === adminName) {
    return res.status(400).json({ message: "不能删除孙立柱管理员账号。" });
  }

  delete users[targetName];
  writeDeletedUsers([...readDeletedUsers(), targetName]);
  writeUsers(users);

  res.json({
    message: "用户已删除。",
    users: publicPermissionUsers(users)
  });
});

app.post("/api/auth/users/bulk-delete", requireAdmin, (req, res) => {
  if (req.authUser.name !== adminName) {
    return res.status(403).json({ message: "只有孙立柱管理员可以批量删除用户账号。" });
  }

  const targetNames = Array.isArray(req.body.names)
    ? [...new Set(req.body.names.map((name) => String(name || "").trim()).filter(Boolean))]
    : [];
  if (targetNames.length === 0) {
    return res.status(400).json({ message: "请选择要删除的用户。" });
  }
  if (targetNames.includes(adminName)) {
    return res.status(400).json({ message: "不能删除孙立柱管理员账号。" });
  }

  const users = readUsers();
  const deletedNames = [];
  targetNames.forEach((name) => {
    if (!users[name]) return;
    delete users[name];
    deletedNames.push(name);
  });

  if (deletedNames.length === 0) {
    return res.status(404).json({ message: "未找到可删除的用户。" });
  }

  writeDeletedUsers([...readDeletedUsers(), ...deletedNames]);
  writeUsers(users);

  res.json({
    message: `已删除 ${deletedNames.length} 个用户。`,
    deletedNames,
    users: publicPermissionUsers(users)
  });
});

app.post("/api/submissions", upload.array("attachments", 10), (req, res) => {
  const {
    cardType,
    applicantName,
    department,
    position,
    contact,
    applicationDate,
    description,
    commitment
  } = req.body;

  const requiredMissing = [
    ["cardType", cardType],
    ["applicantName", applicantName],
    ["department", department],
    ["position", position],
    ["applicationDate", applicationDate],
    ["description", description],
    ["commitment", commitment]
  ].filter(([, value]) => !String(value || "").trim());

  if (requiredMissing.length > 0) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "请完整填写必填信息后再提交。" });
  }

  if (!cardTypes.has(cardType)) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "该成就卡暂未开放，暂不支持提交申请。" });
  }

  const records = readSubmissions();
  const normalizedApplicantName = applicantName.trim();
  const loggedInUser = authenticateRequest(req);
  if (loggedInUser && loggedInUser.name !== normalizedApplicantName) {
    removeUploadedFiles(req.files);
    return res.status(403).json({ message: "申报人姓名必须与当前登录账号一致。" });
  }
  const rosterEmployee = findRosterEmployee(normalizedApplicantName);
  if (!rosterEmployee) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "申报人姓名不在花名册内，不能提交申请。请确认姓名与花名册一致。" });
  }

  const applicantUser = readUsers()[normalizedApplicantName];
  const previousSecretRecord = records.find(
    (record) => record.applicantName === normalizedApplicantName && record.querySecretHash
  );
  const nowDate = new Date();
  const activeApprovedRecord = records.find((record) =>
    record.cardType === cardType &&
    record.applicantName === normalizedApplicantName &&
    record.reviewStatus === "通过" &&
    isCardWithinValidity(record, nowDate)
  );
  if (activeApprovedRecord) {
    removeUploadedFiles(req.files);
    return res.status(409).json({ message: `你已获得「${cardType}」成就卡且仍在有效期内，请在过期后再次申请。` });
  }

  const effectiveQuerySecretHash = applicantUser?.secretHash || previousSecretRecord?.querySecretHash || "";
  const effectiveQuerySecretPlain = previousSecretRecord?.querySecretPlain || "";

  const now = nowDate.toISOString();
  const record = {
    id: createSubmissionId(records, nowDate),
    cardType,
    applicantName: normalizedApplicantName,
    department: rosterEmployee.department || department.trim(),
    position: rosterEmployee.position || position.trim(),
    contact: String(contact || "").trim(),
    applicationDate,
    description: description.trim(),
    querySecretHash: effectiveQuerySecretHash,
    querySecretPlain: effectiveQuerySecretPlain,
    querySecretInherited: Boolean(effectiveQuerySecretHash),
    commitment,
    submittedAt: now,
    reviewStatus: "待评审",
    score: "",
    reviewComment: "",
    reviewer: "",
    reviewDate: "",
    reviewVotes: {},
    finalPublicComment: "",
    resultPublished: false,
    resultPublishedAt: "",
    resultPublishedBy: "",
    attachments: (req.files || []).map(uploadedFileInfo),
    feedbackFiles: []
  };

  records.unshift(record);
  writeSubmissions(records);
  ensureSubmissionApplicantUser(record);

  notifyDingTalk("提交成就卡申请", [
    `申报人：${record.applicantName}`,
    `部门：${record.department || ""}`,
    `成就卡：${record.cardType}`,
    `申请编号：${record.id}`
  ]);

  res.status(201).json({
    id: record.id,
    querySecretInherited: record.querySecretInherited,
    message: "提交成功，评审小组会统一评审。"
  });
});

app.post("/api/results/query", (req, res) => {
  const applicantName = String(req.body.applicantName || "").trim();
  const querySecret = String(req.body.querySecret || "").trim();

  if (!applicantName || !querySecret) {
    return res.status(400).json({ message: "请输入申报人姓名和查询秘钥。" });
  }

  const secretHash = hashSecret(querySecret);
  const applicantUser = readUsers()[applicantName];
  const registeredSecretMatches = Boolean(applicantUser?.secretHash && applicantUser.secretHash === secretHash);
  const allowLegacySecret = !applicantUser?.secretHash;
  const records = readSubmissions()
    .filter(
      (record) =>
        record.applicantName === applicantName &&
        (registeredSecretMatches || (allowLegacySecret && record.querySecretHash === secretHash))
    )
    .map(publicReviewResult);

  res.json({ records });
});

app.get("/api/public/passed", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=30");
  res.json(getPublicPassedGroups());
});

function writePassedExport(workbook) {
  // SheetJS 社区版不写 cell.s.border。只改本接口生成的单表文件，保留无边框的默认样式 0。
  const bytes = xlsx.write(workbook, { type: "buffer", bookType: "xlsx" });
  const zip = xlsx.CFB.read(bytes, { type: "buffer" });
  const styles = xlsx.CFB.find(zip, "/xl/styles.xml");
  const sheet = xlsx.CFB.find(zip, "/xl/worksheets/sheet1.xml");
  const sides = ["left", "right", "top", "bottom"]
    .map(side => `<${side} style="thin"><color rgb="FFD6DEE7"/></${side}>`).join("");
  styles.content = Buffer.from(styles.content.toString()
    .replace('<borders count="1">', '<borders count="2">')
    .replace("</borders>", `<border>${sides}<diagonal/></border></borders>`)
    .replace(/<cellXfs count="(\d+)">(<xf [^>]+\/>)(.*?)<\/cellXfs>/, (_, count, normal, rest) => {
      const bordered = (normal + rest).replaceAll('borderId="0"', 'borderId="1" applyBorder="1"');
      return `<cellXfs count="${Number(count) + 1}">${normal}${bordered}</cellXfs>`;
    }));
  // 原样式索引顺移一位，包括未显式指定样式的表头和空值。
  sheet.content = Buffer.from(sheet.content.toString().replace(/<c r="([A-Z]+\d+)"(?: s="(\d+)")?/g,
    (_, ref, index = 0) => `<c r="${ref}" s="${Number(index) + 1}"`));
  return xlsx.CFB.write(zip, { type: "buffer", fileType: "zip" });
}

app.post("/api/public/passed/export", (req, res) => {
  const records = Array.isArray(req.body.records) ? req.body.records : [];
  const isApplicantSummary = req.body.view === "summary";
  if (records.length === 0) {
    return res.status(400).json({ message: "当前筛选结果为空，无法导出。" });
  }
  if (records.length > 5000) {
    return res.status(400).json({ message: "单次最多导出 5000 条记录。" });
  }

  const excelText = (value, maxLength = 200) => {
    const text = String(value ?? "").trim().slice(0, maxLength);
    return /^[=+\-@]/.test(text) ? `'${text}` : text;
  };
  const rows = isApplicantSummary
    ? records.map((record, index) => ({
        序号: index + 1,
        申报人: excelText(record.applicantName),
        人员状态: excelText(record.employmentStatus),
        总成就卡数量: Number.isFinite(Number(record.count)) ? Number(record.count) : 0,
        总分值: Number.isFinite(Number(record.score)) ? Number(record.score) : 0
      }))
    : records.map((record, index) => ({
        序号: index + 1,
        申报人姓名: excelText(record.applicantName),
        人员状态: excelText(record.employmentStatus),
        所属部门: excelText(record.department),
        成就卡项目: excelText(record.cardType),
        分值: Number.isFinite(Number(record.score)) ? Number(record.score) : 0,
        有效状态: record.validity === "active" ? "有效期内" : "已过有效期",
        申报日期: excelText(record.applicationDate, 20),
        评审日期: excelText(record.reviewDate, 20),
        失效日期: parseDateOnly(record.invalidDate) || ""
      }));

  const worksheet = xlsx.utils.json_to_sheet(rows, { dateNF: "yyyy-mm-dd" });
  const numericColumns = isApplicantSummary ? ["D", "E"] : ["F"];
  for (let row = 2; row <= rows.length + 1; row++) {
    for (const col of numericColumns) worksheet[`${col}${row}`].z = "0.00";
  }
  worksheet["!cols"] = isApplicantSummary
    ? [{ wch: 8 }, { wch: 16 }, { wch: 12 }, { wch: 18 }, { wch: 12 }]
    : [
        { wch: 8 },
        { wch: 16 },
        { wch: 12 },
        { wch: 22 },
        { wch: 18 },
        { wch: 10 },
        { wch: 14 },
        { wch: 14 },
        { wch: 14 },
        { wch: 14 }
      ];
  const workbook = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(workbook, worksheet, isApplicantSummary ? "人员汇总" : "榜单明细");
  const buffer = writePassedExport(workbook);
  const timestamp = compactChinaDate(new Date()).replace(/-/g, "");
  const filename = `${isApplicantSummary ? "人员汇总" : "成就卡榜单"}筛选结果-${timestamp}.xlsx`;

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader("Cache-Control", "no-store");
  res.send(buffer);
});

app.get("/api/applicants/secret-status", (req, res) => {
  const applicantName = String(req.query.applicantName || "").trim();
  if (!applicantName) {
    return res.json({ hasSecret: false });
  }

  const hasSecret = readSubmissions().some((record) => record.applicantName === applicantName && record.querySecretHash);
  res.json({ hasSecret });
});

app.get("/api/roster", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=60");
  res.json(readRoster());
});

app.get("/api/maintenance/status", requireAdmin, (req, res) => {
  const submissions = readSubmissions();
  const statusCounts = submissions.reduce((counts, record) => {
    const status = record.reviewStatus || "待评审";
    counts[status] = (counts[status] || 0) + 1;
    return counts;
  }, {});
  res.json({
    submissions: {
      total: submissions.length,
      statusCounts,
      publishedPassed: submissions.filter((record) => record.resultPublished && record.reviewStatus === "通过").length,
      lastSubmittedAt: submissions
        .map((record) => record.submittedAt || "")
        .filter(Boolean)
        .sort()
        .at(-1) || ""
    },
    roster: readRoster()
  });
});

app.get("/api/backups/status", requireAdmin, (req, res) => {
  res.json(readLatestBackupStatus());
});

app.post("/api/backups/run", requireAdmin, (req, res) => {
  try {
    const status = createLatestBackup({
      reason: "manual",
      actorName: req.authUser.name
    });

    res.json({ message: "备份已生成，会覆盖上一份最新备份。", status });
  } catch (error) {
    res.status(500).json({ message: error.message || "备份失败" });
  }
});

app.get("/api/backups/latest", requireAdmin, (req, res) => {
  if (!fs.existsSync(latestBackupFile)) {
    return res.status(404).json({ message: "暂无备份文件" });
  }
  res.download(latestBackupFile, "chengjiujka-latest-backup.json");
});

app.post("/api/roster/import", requireAdmin, upload.single("rosterFile"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ message: "请选择要导入的花名册 Excel 文件。" });
  }

  try {
    const roster = parseRosterWorkbook(req.file.path);
    if (!roster.count) {
      return res.status(400).json({ message: "未读取到有效员工数据，请确认表头包含“姓名”和“一级部门”。" });
    }

    const savedRoster = writeRoster(roster);
    res.json({
      message: `花名册已导入，共 ${savedRoster.count} 人、${savedRoster.departments.length} 个部门。`,
      roster: savedRoster
    });
  } catch (error) {
    res.status(400).json({ message: error.message || "花名册导入失败。" });
  } finally {
    fs.rm(req.file.path, { force: true }, () => {});
  }
});

app.post(
  "/api/history/import",
  requireAdmin,
  upload.fields([
    { name: "historyFile", maxCount: 1 },
    { name: "cardDimFile", maxCount: 1 }
  ]),
  (req, res) => {
    const historyFile = req.files?.historyFile?.[0];
    const cardDimFile = req.files?.cardDimFile?.[0];

    if (!historyFile) {
      return res.status(400).json({ message: "请选择历史申请数据文件。" });
    }

    try {
      const importedRecords = parseHistoryImportFiles(historyFile, cardDimFile);
      if (!importedRecords.length) {
        return res.status(400).json({ message: "未读取到可导入的历史申请记录。" });
      }

      const result = mergeImportedSubmissions(importedRecords);
      res.json({
        message: `历史数据导入完成，新增 ${result.added} 条，跳过重复 ${result.skipped} 条，当前共 ${result.total} 条。`,
        ...result
      });
    } catch (error) {
      res.status(400).json({ message: error.message || "历史数据导入失败。" });
    } finally {
      [historyFile, cardDimFile].filter(Boolean).forEach((file) => fs.rm(file.path, { force: true }, () => {}));
    }
  }
);

app.get("/api/card-config", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=60");
  res.json({ cards: activeCardDetails });
});

app.patch("/api/card-config", requireAdmin, (req, res) => {
  const cards = req.body.cards;
  if (!cards || typeof cards !== "object" || Array.isArray(cards)) {
    return res.status(400).json({ message: "成就卡配置格式不正确。" });
  }

  if (Object.keys(cards).length === 0) {
    return res.status(400).json({ message: "至少需要保留一张成就卡。" });
  }

  const normalized = writeCardDetails(cards);
  res.json({
    message: "成就卡配置已保存。",
    cards: normalized
  });
});

app.get("/api/coin-intro", (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=60");
  res.json(readCoinIntro());
});

app.patch("/api/coin-intro", requireAdmin, (req, res) => {
  const title = String(req.body.title || "").trim();
  const content = String(req.body.content || "").trim();
  if (!title || !content) {
    return res.status(400).json({ message: "标题和介绍内容不能为空。" });
  }

  const saved = writeCoinIntro({ title, content }, req.authUser.name);

  res.json({ message: "成就币介绍已保存。", intro: saved });
});

app.get("/api/coins", requireAdmin, (req, res) => {
  const records = readCoinRecords().map(publicCoinRecord);
  const totals = records.reduce(
    (sum, record) => {
      sum.balance += Number(record.amount || 0);
      if (record.type === "card_issue") sum.cardIssue += Number(record.amount || 0);
      if (record.type === "leave_exchange") sum.leaveExchange += Number(record.amount || 0);
      if (record.type === "reward_redeem") sum.rewardRedeem += Math.abs(Number(record.amount || 0));
      return sum;
    },
    { balance: 0, cardIssue: 0, leaveExchange: 0, rewardRedeem: 0 }
  );

  res.json({
    records,
    balances: buildCoinBalances(records),
    totals: {
      ...totals,
      people: buildCoinBalances(records).length,
      records: records.length
    }
  });
});

app.post("/api/coins", requireAdmin, (req, res) => {
  if (req.authUser.name !== adminName) {
    return res.status(403).json({ message: "只有管理员孙立柱可以登记成就币记录。" });
  }

  const type = String(req.body.type || "").trim();
  const applicantName = String(req.body.applicantName || "").trim();
  const department = String(req.body.department || "").trim();
  const cardType = String(req.body.cardType || "").trim();
  const rewardName = String(req.body.rewardName || "").trim();
  const note = String(req.body.note || "").trim();
  const recordDate = String(req.body.recordDate || localDateString()).trim();

  if (!coinRecordTypes.has(type)) {
    return res.status(400).json({ message: "请选择正确的成就币记录类型。" });
  }
  if (!applicantName) {
    return res.status(400).json({ message: "请输入申报人姓名。" });
  }

  let amount = 0;
  let score = "";
  let leaveDays = "";

  if (type === "card_issue") {
    if (!cardType) return res.status(400).json({ message: "请选择成就卡项目。" });
    score = normalizePositiveNumber(req.body.score) || normalizePositiveNumber(scoreForCardType(cardType));
    if (!score) return res.status(400).json({ message: "请填写有效分值。" });
    amount = score;
  }

  if (type === "leave_exchange") {
    leaveDays = normalizePositiveNumber(req.body.leaveDays);
    if (!leaveDays) return res.status(400).json({ message: "请填写有效年假天数。" });
    amount = leaveDays * 20;
  }

  if (type === "reward_redeem") {
    const coinAmount = normalizePositiveNumber(req.body.coinAmount);
    if (!rewardName) return res.status(400).json({ message: "请填写兑换奖励名称。" });
    if (!coinAmount) return res.status(400).json({ message: "请填写有效兑换成就币数量。" });
    amount = -coinAmount;
  }

  const records = readCoinRecords();
  const record = {
    id: crypto.randomUUID(),
    type,
    applicantName,
    department,
    cardType: type === "card_issue" ? cardType : "",
    score: type === "card_issue" ? String(score) : "",
    leaveDays: type === "leave_exchange" ? String(leaveDays) : "",
    rewardName: type === "reward_redeem" ? rewardName : "",
    amount,
    recordDate,
    note,
    createdBy: req.authUser.name,
    createdAt: new Date().toISOString()
  };
  records.unshift(record);
  writeCoinRecords(records);


  res.json({
    message: "成就币记录已保存。",
    record: publicCoinRecord(record)
  });
});

app.delete("/api/coins/:id", requireAdmin, (req, res) => {
  if (req.authUser.name !== adminName) {
    return res.status(403).json({ message: "只有管理员孙立柱可以删除成就币记录。" });
  }

  const records = readCoinRecords();
  const index = records.findIndex((item) => item.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ message: "未找到成就币记录。" });
  }

  const [removedRecord] = records.splice(index, 1);
  writeCoinRecords(records);

  res.json({ message: "成就币记录已删除。", id: req.params.id });
});

function publicSubmissionsPayload() {
  return readSubmissions().map(publicSubmissionForReview);
}

function setNoStore(res) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
}

app.get("/api/submissions", requireReviewUser, requirePageAccess("reviewPage", "resultSummary"), (req, res) => {
  setNoStore(res);
  res.json(publicSubmissionsPayload());
});

app.post("/api/admin/company-awards", (req, res) => {
  const issuer = verifySession(req.get("x-review-token"));
  if (!issuer || issuer.name !== adminName || issuer.role !== "admin") {
    return res.status(403).json({ message: "请使用孙立柱管理员账号登录后颁发成就卡。" });
  }
  const body = req.body || {};
  const isBatch = Object.hasOwn(body, "applicantNames");
  const names = isBatch ? body.applicantNames : [body.applicantName];
  if (!Array.isArray(names) || names.length < 1 || names.length > 200 ||
      names.some((name) => typeof name !== "string" || !name.trim())) {
    return res.status(400).json({ message: "请选择 1–200 位花名册中的员工。" });
  }
  const applicantNames = [...new Set(names.map((name) => name.trim()))];
  const cardType = typeof body.cardType === "string" ? body.cardType.trim() : "";
  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (!cardType || !reason || reason.length > 500) {
    return res.status(400).json({ message: "请选择成就卡，并填写 1–500 字的颁发说明。" });
  }
  const cardIsConfigured = Object.keys(activeCardDetails).length
    ? Object.hasOwn(activeCardDetails, cardType)
    : cardTypes.has(cardType);
  if (!cardIsConfigured) return res.status(400).json({ message: "请从系统已配置的成就卡中选择。" });

  const employees = new Map(readRoster().employees.map((employee) => [employee.name, employee]));
  const records = readSubmissions();
  const now = new Date();
  const matchingCardRecords = records.filter((record) => record.cardType === cardType);
  const conflicts = [];
  let invalidRecipient = false;
  for (const applicantName of applicantNames) {
    let message;
    if (!employees.has(applicantName)) {
      invalidRecipient = true;
      message = "所选员工不在最新花名册内。";
    } else {
      const sameCard = matchingCardRecords.filter((record) => record.applicantName === applicantName);
      if (sameCard.some((record) => record.reviewStatus === "通过" && isCardWithinValidity(record, now))) {
        message = "该员工已有同款卡且仍在有效期内，不能重复颁发。";
      } else if (sameCard.some((record) => (record.reviewStatus || "待评审") === "待评审" || record.changeRequest?.status === "requested")) {
        message = "该员工有同款卡的待处理申请，请先处理原申请。";
      }
    }
    if (message) conflicts.push({ applicantName, message });
  }
  if (conflicts.length) {
    return res.status(invalidRecipient ? 400 : 409).json({
      message: isBatch ? "有员工不符合颁发条件，本次未颁发。" : conflicts[0].message,
      conflicts
    });
  }

  const issuedAt = now.toISOString();
  const issueDate = localDateString(chinaDateOnly(now));
  const firstId = createSubmissionId(records, now);
  const datePrefix = firstId.slice(0, 8);
  const firstSequence = Number(firstId.slice(8));
  const score = scoreForCardType(cardType, activeCardDetails[cardType]?.score);
  const awardedRecords = applicantNames.map((applicantName, index) => ({
    id: `${datePrefix}${String(firstSequence + index).padStart(3, "0")}`, source: companyAwardSource,
    applicantName, cardType, department: employees.get(applicantName).department, position: employees.get(applicantName).position,
    description: reason, applicationDate: issueDate, submittedAt: issuedAt, score,
    awardedBy: issuer.name, awardedAt: issuedAt,
    reviewStatus: "通过", reviewDate: issueDate, reviewVotes: {},
    resultPublished: true, resultPublishedAt: issuedAt, resultPublishedBy: issuer.name,
    finalPublicComment: reason,
    querySecretHash: records.find((item) => item.applicantName === applicantName && item.querySecretHash)?.querySecretHash || "",
    attachments: [], feedbackFiles: []
  }));
  writeSubmissions([...awardedRecords, ...records]);
  const issuedRecords = awardedRecords.map(publicSubmissionForReview);
  res.status(201).json(isBatch ? { records: issuedRecords, count: issuedRecords.length } : issuedRecords[0]);
});

app.patch("/api/submissions/:id/review", requireReviewUser, requirePageAccess("reviewPage"), (req, res) => {
  const reviewStatus = String(req.body.reviewStatus || "").trim();
  const reviewComment = String(req.body.reviewComment || "").trim();

  if (!reviewMemberNames.includes(req.authUser.name)) {
    return res.status(403).json({ message: "当前账号不是固定评审成员，不能提交投票。" });
  }

  if (!reviewStatuses.has(reviewStatus)) {
    return res.status(400).json({ message: "评审结果必填，请选择通过或不通过。" });
  }

  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) {
    return res.status(404).json({ message: "未找到提交记录。" });
  }
  if (record.source === companyAwardSource) {
    return res.status(409).json({ message: "公司颁发的成就卡无需评审。" });
  }
  if (record.changeRequest?.status === "requested") {
    return res.status(409).json({ message: "该申请已驳回等待申报人修改，暂不能评审。" });
  }
  if (record.finalReviewStatus === "不通过") {
    return res.status(409).json({ message: "该申请已保存最终不通过结论，不能继续投票。" });
  }
  if (!Array.isArray(record.feedbackFiles) || record.feedbackFiles.length === 0) {
    return res.status(400).json({ message: "请先上传评审组收集反馈文件，再进行评审。" });
  }

  record.reviewVotes = record.reviewVotes || {};
  if (record.reviewVotes[req.authUser.name]) {
    return res.status(409).json({ message: "你已提交过本条申请的评审，不能重复提交或修改。" });
  }

  record.reviewVotes[req.authUser.name] = {
    status: reviewStatus,
    comment: reviewComment,
    date: localDateString(),
    updatedAt: new Date().toISOString()
  };

  const finalReview = calculateFinalReview(record.reviewVotes, record.cardType);
  record.reviewStatus = finalReview.reviewStatus;
  record.score = finalReview.score;
  record.reviewComment = summarizeReviewComments(record.reviewVotes);
  record.reviewer = Object.keys(record.reviewVotes).join("、");
  record.reviewDate = localDateString();
  record.reviewSummary = finalReview;
  record.updatedAt = new Date().toISOString();
  writeSubmissions(records);


  res.json(publicSubmissionForReview(record));
});

app.post("/api/submissions/:id/feedback-files", requireAdmin, upload.array("feedbackFiles", 10), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ message: "请选择要上传的评审组反馈文件。" });
  }

  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) {
    removeUploadedFiles(req.files);
    return res.status(404).json({ message: "未找到提交记录。" });
  }

  if (record.source === companyAwardSource) {
    removeUploadedFiles(req.files);
    return res.status(409).json({ message: "公司颁发的成就卡无需上传评审反馈。" });
  }
  const uploadedFiles = req.files.map(uploadedFileInfo);
  record.feedbackFiles = [...(record.feedbackFiles || []), ...uploadedFiles];
  if (record.changeRequest?.status === "requested") {
    record.changeRequest.files = [...(record.changeRequest.files || []), ...uploadedFiles];
  }
  record.feedbackUpdatedAt = new Date().toISOString();
  writeSubmissions(records);

  notifyDingTalk("上传评审组反馈文件", [
    `操作人：${req.authUser.name}`,
    `申报人：${record.applicantName}`,
    `成就卡：${record.cardType}`,
    `申请编号：${record.id}`,
    `上传文件：${uploadedFiles.length} 个`,
    `文件名称：${uploadedFiles.map((file) => file.originalName).join("、")}`
  ]);

  res.json(publicSubmissionForReview(record));
});

app.post("/api/submissions/:id/change-request", requireAdmin, upload.array("feedbackFiles", 10), (req, res) => {
  const reason = String(req.body.reason || "").trim();
  if (!reason) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "请填写驳回原因。" });
  }

  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) {
    removeUploadedFiles(req.files);
    return res.status(404).json({ message: "未找到提交记录。" });
  }
  if (record.resultPublished) {
    removeUploadedFiles(req.files);
    return res.status(409).json({ message: "已发布最终结果的申请不能驳回修改。" });
  }
  if (record.changeRequest?.status === "requested") {
    removeUploadedFiles(req.files);
    return res.status(409).json({ message: "该申请已处于待修改状态，请等待申报人重新提交。" });
  }

  const now = new Date().toISOString();
  const changeFiles = (req.files || []).map(uploadedFileInfo);
  record.revisionHistory = Array.isArray(record.revisionHistory) ? record.revisionHistory : [];
  record.revisionHistory.push({
    type: "change_requested",
    actor: req.authUser.name,
    at: now,
    reason,
    files: changeFiles,
    reviewSnapshot: {
      reviewStatus: record.reviewStatus || "待评审",
      reviewVotes: record.reviewVotes || {},
      reviewComment: record.reviewComment || "",
      reviewer: record.reviewer || "",
      reviewDate: record.reviewDate || "",
      finalReviewStatus: record.finalReviewStatus || "",
      finalPublicComment: record.finalPublicComment || ""
    }
  });
  record.feedbackFiles = [...(record.feedbackFiles || []), ...changeFiles];
  record.changeRequest = {
    status: "requested",
    reason,
    files: changeFiles,
    requestedBy: req.authUser.name,
    requestedAt: now
  };
  record.reviewStatus = "待评审";
  record.score = "";
  record.reviewVotes = {};
  record.reviewComment = "";
  record.reviewer = "";
  record.reviewDate = "";
  record.reviewSummary = null;
  delete record.finalReviewStatus;
  record.finalPublicComment = "";
  record.resultPublished = false;
  record.resultPublishedAt = "";
  record.resultPublishedBy = "";
  record.updatedAt = now;
  writeSubmissions(records);

  notifyDingTalk("驳回申请", [
    `操作人：${req.authUser.name}`,
    `申报人：${record.applicantName}`,
    `成就卡：${record.cardType}`,
    `申请编号：${record.id}`,
    `驳回原因：${reason}`,
    `反馈文件：${changeFiles.length} 个`
  ]);

  res.json({
    message: "申请已驳回，等待申报人修改后重新提交。",
    record: publicSubmissionForReview(record)
  });
});

app.patch("/api/submissions/:id/resubmit", upload.array("attachments", 10), (req, res) => {
  const tokenData = verifyResubmitToken(req.body.resubmitToken);
  if (!tokenData || tokenData.id !== req.params.id) {
    removeUploadedFiles(req.files);
    return res.status(401).json({ message: "修改凭证无效或已过期，请返回进度查询重新验证。" });
  }

  const {
    cardType,
    applicantName,
    department,
    position,
    contact,
    applicationDate,
    description,
    commitment
  } = req.body;
  const requiredMissing = [
    ["cardType", cardType],
    ["applicantName", applicantName],
    ["department", department],
    ["position", position],
    ["applicationDate", applicationDate],
    ["description", description],
    ["commitment", commitment]
  ].filter(([, value]) => !String(value || "").trim());
  if (requiredMissing.length > 0) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "请完整填写必填信息后再重新提交。" });
  }

  const records = readSubmissions();
  const recordIndex = records.findIndex((item) => item.id === req.params.id);
  const record = records[recordIndex];
  if (!record) {
    removeUploadedFiles(req.files);
    return res.status(404).json({ message: "未找到提交记录。" });
  }
  if (
    record.changeRequest?.status !== "requested" ||
    tokenData.name !== record.applicantName ||
    tokenData.requestedAt !== record.changeRequest.requestedAt
  ) {
    removeUploadedFiles(req.files);
    return res.status(409).json({ message: "该申请已不是待修改状态，请重新查询进度。" });
  }
  if (String(applicantName).trim() !== record.applicantName || cardType !== record.cardType) {
    removeUploadedFiles(req.files);
    return res.status(403).json({ message: "重新提交时不能更改申报人或成就卡项目。" });
  }

  const rosterEmployee = findRosterEmployee(record.applicantName);
  if (!rosterEmployee) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "申报人姓名不在花名册内，不能重新提交。" });
  }

  let retainedNames = [];
  try {
    retainedNames = JSON.parse(String(req.body.retainedAttachmentNames || "[]"));
  } catch {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "原附件信息格式不正确，请重新打开修改页面。" });
  }
  if (!Array.isArray(retainedNames)) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "原附件信息格式不正确。" });
  }

  const existingByName = new Map((record.attachments || []).map((file) => [file.filename, file]));
  const uniqueRetainedNames = [...new Set(retainedNames.map((name) => String(name || "")))];
  if (uniqueRetainedNames.some((name) => !existingByName.has(name))) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "原附件已发生变化，请返回进度查询重新进入修改。" });
  }
  const retainedAttachments = uniqueRetainedNames.map((name) => existingByName.get(name));
  const newAttachments = (req.files || []).map(uploadedFileInfo);
  if (retainedAttachments.length + newAttachments.length > 10) {
    removeUploadedFiles(req.files);
    return res.status(400).json({ message: "材料总数最多 10 个，请移除部分材料后重试。" });
  }

  const now = new Date().toISOString();
  const previousApplication = applicationSnapshot(record);
  record.revisionHistory = Array.isArray(record.revisionHistory) ? record.revisionHistory : [];
  record.revisionHistory.push({
    type: "resubmitted",
    actor: record.applicantName,
    at: now,
    revision: Number(record.revisionNumber || 0) + 1,
    previousApplication
  });
  record.originalSubmittedAt = record.originalSubmittedAt || record.submittedAt;
  record.department = rosterEmployee.department || String(department).trim();
  record.position = rosterEmployee.position || String(position).trim();
  record.contact = String(contact || "").trim();
  record.applicationDate = applicationDate;
  record.description = String(description).trim();
  record.commitment = commitment;
  record.attachments = [...retainedAttachments, ...newAttachments];
  record.submittedAt = now;
  record.resubmittedAt = now;
  record.revisionNumber = Number(record.revisionNumber || 0) + 1;
  record.changeRequest = {
    ...record.changeRequest,
    status: "resubmitted",
    resubmittedAt: now
  };
  record.reviewStatus = "待评审";
  record.score = "";
  record.reviewVotes = {};
  record.reviewComment = "";
  record.reviewer = "";
  record.reviewDate = "";
  record.reviewSummary = null;
  delete record.finalReviewStatus;
  record.finalPublicComment = "";
  record.resultPublished = false;
  record.resultPublishedAt = "";
  record.resultPublishedBy = "";
  record.updatedAt = now;

  records.splice(recordIndex, 1);
  records.unshift(record);
  writeSubmissions(records);

  res.json({
    id: record.id,
    message: "修改已提交，申请已重新进入评审流程。"
  });
});

app.patch("/api/submissions/:id/query-secret", requireAdmin, (req, res) => {
  const querySecret = String(req.body.querySecret || "").trim();
  if (querySecret.length < 4) {
    return res.status(400).json({ message: "查询秘钥至少需要 4 位。" });
  }

  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) {
    return res.status(404).json({ message: "未找到提交记录。" });
  }

  record.querySecretHash = hashSecret(querySecret);
  record.querySecretPlain = querySecret;
  record.querySecretResetAt = new Date().toISOString();
  record.updatedAt = new Date().toISOString();
  writeSubmissions(records);

  res.json({ message: "查询秘钥已重置。", record: publicSubmissionForReview(record) });
});

app.patch("/api/submissions/:id/final-rejection", requireAdmin, (req, res) => {
  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) return res.status(404).json({ message: "未找到提交记录。" });
  if ((record.reviewStatus || "待评审") !== "待评审" || record.changeRequest?.status === "requested") {
    return res.status(409).json({ message: "只能标记仍在待评审的申请。" });
  }
  const savedOpinion = String(record.finalPublicComment ?? "").trim();
  if (!savedOpinion || savedOpinion === "历史数据导入") {
    return res.status(400).json({ message: "请先保存最终展示评审意见。" });
  }
  finalizeRejection(record);
  record.updatedAt = new Date().toISOString();
  writeSubmissions(records);
  res.json(publicSubmissionForReview(record));
});

app.patch("/api/submissions/:id/public-result", requireAdmin, (req, res) => {
  const finalPublicComment = String(req.body.finalPublicComment || "").trim();
  const resultPublished = Boolean(req.body.resultPublished);
  const confirmRejected = req.body.confirmRejected === true;

  if ((resultPublished || confirmRejected) && !finalPublicComment) {
    return res.status(400).json({ message: "请先填写最终展示评审意见。" });
  }

  const records = readSubmissions();
  const record = records.find((item) => item.id === req.params.id);
  if (!record) {
    return res.status(404).json({ message: "未找到提交记录。" });
  }
  if (record.source === companyAwardSource) {
    return res.status(409).json({ message: "公司颁发的成就卡不适用评审结果编辑。" });
  }
  if (record.changeRequest?.status === "requested") {
    return res.status(409).json({ message: "该申请正在等待申报人修改，暂不能发布最终结果。" });
  }
  const reviewStatus = record.reviewStatus || "待评审";
  const confirmedRejection = record.finalReviewStatus === "不通过";
  if (confirmRejected && reviewStatus === "通过") {
    return res.status(409).json({ message: "该申请已评审通过，不能在此改为不通过。" });
  }
  if (confirmedRejection && !finalPublicComment) {
    return res.status(400).json({ message: "最终不通过的申请必须保留最终展示评审意见。" });
  }

  record.finalPublicComment = finalPublicComment;
  const pendingRejection = reviewStatus === "待评审" &&
    (confirmedRejection || confirmRejected || hasSavedRejection(record));
  if (finalPublicComment && (reviewStatus === "不通过" || pendingRejection)) {
    finalizeRejection(record);
  }
  record.resultPublished = resultPublished;
  record.resultPublishedAt = resultPublished ? new Date().toISOString() : "";
  record.resultPublishedBy = resultPublished ? req.authUser.name : "";
  record.updatedAt = new Date().toISOString();
  writeSubmissions(records);

  if (record.reviewStatus !== "不通过") {
    notifyDingTalk("保存最终展示", [
      `操作人：${req.authUser.name}`,
      `申报人：${record.applicantName}`,
      `成就卡：${record.cardType}`,
      `申请编号：${record.id}`,
      `最终结果：${record.reviewStatus || "待评审"}`,
      `展示状态：${resultPublished ? "已发布" : "暂未发布"}`,
      `最终展示意见：${finalPublicComment || "未填写"}`
    ]);
  }

  res.json(publicSubmissionForReview(record));
});

app.post("/api/submissions/bulk-delete", requireAdmin, (req, res) => {
  setNoStore(res);
  if (!canDeleteAnyStatusSubmission(req.authUser)) {
    return res.status(403).json({ message: "只有管理员孙立柱可以批量删除申请记录。" });
  }

  const ids = Array.isArray(req.body.ids)
    ? [...new Set(req.body.ids.map((id) => String(id || "").trim()).filter(Boolean))]
    : [];
  if (ids.length === 0) {
    return res.status(400).json({ message: "请选择要删除的申请记录。" });
  }

  const idSet = new Set(ids);
  const records = readSubmissions();
  const removedRecords = records.filter((record) => idSet.has(record.id));
  if (removedRecords.length === 0) {
    return res.status(404).json({ message: "未找到可删除的申请记录。" });
  }

  const keptRecords = records.filter((record) => !idSet.has(record.id));
  writeSubmissions(keptRecords);
  removeUploadedFiles(removedRecords.flatMap((record) => [...(record.attachments || []), ...(record.feedbackFiles || [])]));


  res.json({
    message: `已删除 ${removedRecords.length} 条申请记录。`,
    deletedIds: removedRecords.map((record) => record.id),
    records: publicSubmissionsPayload()
  });
});

function handleDeleteSubmissionRequest(req, res) {
  setNoStore(res);
  if (!canDeleteAnyStatusSubmission(req.authUser)) {
    return res.status(403).json({ message: "只有管理员孙立柱可以删除申请记录。" });
  }

  const removedRecord = deleteSubmissionRecord(req.params.id);
  if (!removedRecord) {
    return res.status(404).json({ message: "未找到提交记录。" });
  }

  res.json({ message: "申请记录已删除。", id: req.params.id, records: publicSubmissionsPayload() });
}

app.post("/api/submissions/:id/delete", requireAdmin, handleDeleteSubmissionRequest);
app.delete("/api/submissions/:id", requireAdmin, handleDeleteSubmissionRequest);

app.get("/api/files/:filename", requireReviewUser, requirePageAccess("reviewPage", "resultSummary"), (req, res) => {
  const safeName = path.basename(req.params.filename);
  const filePath = path.join(uploadDir, safeName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send("文件不存在");
  }

  const attachment = findStoredFile(safeName);
  const displayName = attachment ? normalizeOriginalName(attachment.originalName) : safeName;

  if (req.query.download === "1") {
    return res.download(filePath, displayName);
  }

  res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(displayName)}`);
  res.sendFile(filePath);
});

app.use((err, req, res, next) => {
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ message: "请求数据格式不正确。" });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ message: "附件上传失败，请检查文件数量和大小。" });
  }
  console.error(err);
  res.status(500).json({ message: "服务器异常，请稍后再试。" });
});

if (checkExpiryOnly) {
  try {
    const { today, config, active, count, unmatched } = expirySummary(new Date());
    if (process.env.EXPIRY_CHECK_FILE && !config) throw new Error("缺少到期提醒配置");
    const members = config?.members || [];
    const index = indexExpiryMembers(members);
    if (index.size !== members.length) throw new Error("群成员配置重复或无效");
    const holders = new Set(active.filter(r => r.employmentStatus === "在职").map(r => r.applicantName.trim()));
    const holdersMatched = [...holders].filter(name => index.has(name)).length;
    console.log(JSON.stringify({ today, configured: !!config, members: members.length,
      holdersMatched, holdersUnmatched: holders.size - holdersMatched,
      dueMatched: count, dueUnmatched: unmatched.length }));
  } catch {
    console.error("到期提醒预检失败，请核对配置和数据");
    process.exitCode = 1;
  }
} else {
  reconcileSavedRejections();
  scheduleDailyLatestBackup();
  app.listen(PORT, () => {
    readUsers();
    scheduleExpiryReminder();
    console.log(`成就卡系统已启动：http://localhost:${PORT}`);
  });
}
