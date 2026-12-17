# 成就卡申请与评审系统

固定入口地址：

```text
https://sunlizhu521-alt.github.io/chengjiujka/
```

这个地址用于分享给同事。页面放在 `docs/` 目录，可通过 GitHub Pages 发布。

## 功能

- 员工申请页：选择成就卡、查看项目说明、填写基础信息、上传附件并提交。
- 评审工作台：查看提交记录、下载附件、填写评审状态、分值和评审意见。
- 后端接口：保存申请数据和附件。

## 重要说明

GitHub Pages 只能展示静态页面，不能保存表单数据和附件。

因此本项目采用：

```text
GitHub Pages 固定入口 + Node 后端接口
```

同事只需要访问固定入口地址；后端地址写在：

```text
docs/config.js
```

部署后端后，把里面的空字符串改成后端域名：

```js
window.CHENGJIUKA_API_BASE = "https://your-api.example.com";
```

## 启用 GitHub Pages

进入仓库设置：

```text
Settings -> Pages -> Build and deployment
```

选择：

```text
Source: Deploy from a branch
Branch: main
Folder: /docs
```

保存后，访问：

```text
https://sunlizhu521-alt.github.io/chengjiujka/
```

## 本地运行完整功能

```bash
npm install
npm start
```

打开：

```text
申请页：http://localhost:3000
评审页：http://localhost:3000/admin.html
```

默认评审口令：

```text
3.1415926
```

正式部署时请设置环境变量：

```bash
ADMIN_TOKEN=你的评审口令
ALLOWED_ORIGIN=https://sunlizhu521-alt.github.io
```

## 文件说明

```text
server.js              后端服务、提交接口、附件上传、评审接口
docs/index.html        员工申请页，GitHub Pages 发布入口
docs/admin.html        评审工作台
docs/config.js         GitHub Pages 前端使用的后端地址配置
docs/app.js            申请页交互逻辑
docs/admin.js          评审页交互逻辑
docs/styles.css        页面样式
```

## 本地文件库存储路径

默认情况下，提交记录和附件会保存到你的本地文件库：

```text
D:\BI文件\成就值卡\github-文件库\data\submissions.json
D:\BI文件\成就值卡\github-文件库\uploads\
```

如果以后要换位置，可以设置环境变量：

```bash
STORAGE_DIR=D:\BI文件\成就值卡\github-文件库
```

## 成就卡到期群

在服务器的 `STORAGE_DIR/data/expiry-dingtalk.json` 单独配置 `webhook`、`secret` 和 `members`（仅限服务账号读取，权限 600）。前两项为到期群自己的机器人地址和加签密钥，不能使用评审群地址。`members` 为已核对过的群成员数组，每项包含 `name`（花名册姓名）和 `userId`（企业内的钉钉用户 ID 字符串）。群成员或花名册有变化时同步更新。不要提交配置或把它放入公开目录。

腾讯云发布从 GitHub Actions Secrets 读取 `EXPIRY_DINGTALK_CONFIG`（包含 `webhook` 和 `secret` 的 JSON 对象）和 `EXPIRY_DINGTALK_MEMBERS`（上面的成员数组）。更新成员后重新运行部署。候选配置通过预检才替换正式配置。主机公钥变更时须先向腾讯云核实新指纹再更新工作流。

缺少配置不发送。用生产服务相同的 `STORAGE_DIR` 执行 `node server.js --expiry-check` 只检查配置、在职持卡人覆盖和当日人数，不发消息。每天北京时间 09:00 汇总在职人员已公示通过的卡（含公司颁发），每张卡仅在距榜单失效日期正好 15 天时提醒一次。无法唯一匹配的成员跳过。当天九点后重启会补查；发送记录在 `data/expiry-notices/`，仅保存日期、人数、状态和错误码。为避免重复 @，即使超时或失败也不自动重发，请核对群记录和回执。

## 附件规则

- 每次申请至少上传 1 个附件。
- 附件内容不限，可上传文件、图片、截图、文档、表格、PDF、压缩包等。
- 默认单个文件最大 50MB，每次最多 10 个附件。

## 后续建议

长期正式使用时，建议把数据和附件从本地文件升级到数据库和对象存储，并接入钉钉登录或账号权限。
