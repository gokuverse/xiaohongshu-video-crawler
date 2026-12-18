
# redbook博主视频抓取工具

基于 Node.js、Playwright 和 cURL 的小红书视频筛选与下载工具。

## 功能介绍

- 自动读取博主主页作品
- 根据点赞数量筛选视频
- 按笔记创建时间从新到旧排序
- 自动下载 MP4 视频
- 避免重复下载
- 生成 CSV 清单及 TXT 抓取报告
- 本地保存浏览器登录状态

## 运行环境

- Node.js
- npm
- Git
- cURL

目前以 macOS 为主要使用环境。

## 安装方法

### 1. 下载项目

```bash
git clone https://github.com/gokuverse/xiaohongshu-video-crawler.git
cd xiaohongshu-video-crawler
```

### 2. 安装依赖

```bash
npm_config_cache=work/npm-cache npm ci
```

### 3. 安装 Chromium 浏览器

```bash
PLAYWRIGHT_BROWSERS_PATH="$PWD/work/pw-browsers" npm_config_cache=work/npm-cache npx playwright install chromium --no-shell
```

## 使用方法

```bash
node crawler.js --profile 'redbook博主主页链接' --min-likes 1000 --limit 10
```

请将“redbook博主主页链接”替换为目标博主的完整主页 URL。

首次运行时，如果出现登录提示，请在弹出的浏览器中扫码登录小红书，然后返回终端按回车继续。

## 参数说明

| 参数 | 含义 | 默认值 |
|---|---|---|
| --profile | 博主主页链接 | 必填 |
| --min-likes | 最低点赞数量 | 3000 |
| --limit | 目标视频数量 | 20 |
| --max-scrolls | 最大滚动次数 | 100 |
| --output | 输出目录 | outputs/ |
| --headless | 无头浏览器模式 | 关闭 |
| --help | 查看帮助 | - |

## 输出文件

下载结果默认保存在 outputs/ 目录中，包括：

- MP4 视频文件
- 清单.csv
- 抓取报告.txt

## 注意事项

- 登录状态保存在本地 work/browser-profile/ 目录中，请勿分享该目录。
- 下载画质取决于网页播放器实际加载的视频资源。
- 受网站页面结构、网络环境及访问权限影响，部分视频可能无法下载。
- 请遵守平台规则及相关法律法规，仅下载和使用获得授权的内容。
