#!/usr/bin/env node
// Download the newest video notes on a Xiaohongshu profile that meet a like threshold.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const readline = require('node:readline/promises');

process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(__dirname, 'work', 'pw-browsers');
const { chromium } = require('playwright');

function parseArgs(argv) {
  const opts = { minLikes: 3000, limit: 20, maxScrolls: 100, output: path.join(__dirname, 'outputs'), headless: false };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--help' || key === '-h') return { help: true };
    if (key === '--headless') { opts.headless = true; continue; }
    if (!['--profile', '--min-likes', '--limit', '--output', '--max-scrolls'].includes(key)) throw new Error(`未知参数：${key}`);
    if (!argv[i + 1]) throw new Error(`${key} 缺少值`);
    const value = argv[++i];
    if (key === '--profile') opts.profile = value.replace(/\\:/g, ':');
    if (key === '--output') opts.output = path.resolve(value);
    if (key === '--min-likes') opts.minLikes = Number(value);
    if (key === '--limit') opts.limit = Number(value);
    if (key === '--max-scrolls') opts.maxScrolls = Number(value);
  }
  if (!opts.profile) throw new Error('请传入 --profile 博主主页链接');
  const url = new URL(opts.profile);
  if (!['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname) || !/^\/user\/profile\/[a-zA-Z0-9]+/.test(url.pathname)) {
    throw new Error('请使用小红书博主主页链接，例如 https://www.xiaohongshu.com/user/profile/…');
  }
  opts.profile = url.href;
  for (const k of ['minLikes', 'limit', 'maxScrolls']) if (!Number.isSafeInteger(opts[k]) || opts[k] < (k === 'minLikes' ? 0 : 1)) throw new Error(`${k} 必须是有效整数`);
  return opts;
}

function likesNumber(s) {
  const m = String(s || '').trim().match(/^([\d.]+)\s*(万|千)?$/);
  return m ? Math.round(Number(m[1]) * (m[2] === '万' ? 10000 : m[2] === '千' ? 1000 : 1)) : NaN;
}

async function promptLogin(page, opts) {
  const gate = page.getByText(/登录即可查看|登录后推荐更懂你的笔记/).first();
  if (!opts.newSession && !(await gate.isVisible().catch(() => false))) return;
  if (opts.headless || !process.stdin.isTTY) throw new Error('需要登录。请去掉 --headless，在弹出的浏览器中登录。');
  console.log('请在弹出的浏览器中扫码登录小红书，完成后回到终端按回车。');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await rl.question('已登录？按回车继续 ');
  rl.close();
  await page.reload({ waitUntil: 'domcontentloaded' });
  if (await gate.isVisible().catch(() => false)) throw new Error('小红书仍显示登录提示，请完成登录后再运行。');
  fs.writeFileSync(opts.loginMarker, new Date().toISOString());
}

async function visibleCards(page) {
  return page.locator('section.note-item').evaluateAll(cards => cards.map(card => {
    const a = card.querySelector('a.title');
    const href = a?.getAttribute('href') || '';
    const id = href.match(/\/([a-f0-9]{24})(?:\?|$)/)?.[1];
    return { id, title: a?.textContent?.trim() || '', href, likesText: card.querySelector('.count')?.textContent?.trim() || '', video: !!card.querySelector('.play-icon') };
  }).filter(x => x.id));
}

async function collectCandidates(page, opts) {
  const seen = new Map();
  let stalled = 0;
  let stopReason = '达到最大滚动次数';
  for (let i = 0; i < opts.maxScrolls; i++) {
    for (const row of await visibleCards(page)) seen.set(row.id, row);
    const candidates = [...seen.values()].filter(x => x.video && likesNumber(x.likesText) >= opts.minLikes);
    if (candidates.length >= opts.limit + 20) { stopReason = '已扫描到目标数量之后至少 20 条候选视频'; break; }
    const before = seen.size;
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(450);
    for (const row of await visibleCards(page)) seen.set(row.id, row);
    stalled = seen.size === before ? stalled + 1 : 0;
    if (stalled >= 5) { stopReason = '主页滚动后不再出现新作品'; break; }
  }
  const candidates = [...seen.values()].filter(x => x.video && likesNumber(x.likesText) >= opts.minLikes)
    // The first eight hexadecimal digits of a note ID are its creation time.
    .sort((a, b) => b.id.slice(0, 8).localeCompare(a.id.slice(0, 8)));
  return { candidates, scanned: seen.size, stopReason };
}

function createdAt(id) { return new Date(parseInt(id.slice(0, 8), 16) * 1000).toISOString(); }

function validMp4(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 1000) return false;
  const header = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, 8, 0); } finally { fs.closeSync(fd); }
  return header.toString('ascii', 4, 8) === 'ftyp';
}

function download(url, target) {
  return new Promise((resolve, reject) => {
    const child = spawn('curl', ['-fL', '--retry', '2', '--max-time', '180', '-sS', '-o', target, url], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', chunk => { err += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`curl ${code}: ${err.trim()}`)));
  });
}

function csvCell(s) { return `"${String(s ?? '').replaceAll('"', '""')}"`; }
function writeCsv(rows, file) {
  const fields = ['序号', '笔记ID', 'ID对应创建时间(UTC)', '文件', '状态', '标题', '点赞数', '笔记链接', '字节数', '画质显示'];
  fs.writeFileSync(file, [fields.map(csvCell).join(','), ...rows.map(r => fields.map(k => csvCell(r[k])).join(','))].join('\n') + '\n', 'utf8');
}

async function getMedia(page, row) {
  const videoUrls = [];
  const observe = response => {
    const u = response.url();
    if (/\.mp4(?:\?|$)/i.test(u) && /xhscdn\.com/.test(new URL(u).hostname)) videoUrls.push(u);
  };
  page.on('response', observe);
  try {
    await page.goto(new URL(row.href, 'https://www.xiaohongshu.com').href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.locator('#detail-title').waitFor({ timeout: 15000 });
    if (!(await page.locator('video#video-track').waitFor({ state: 'attached', timeout: 8000 }).then(() => true).catch(() => false))) return null;
    await page.locator('video#video-track').evaluate(v => v.play().catch(() => {}));
    for (let i = 0; i < 20 && !videoUrls.length; i++) await page.waitForTimeout(300);
    const quality = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    return { url: videoUrls[0], quality: quality.match(/(?:4K|2K|1080P|720P|480P)/)?.[0] || '' };
  } finally { page.off('response', observe); }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node crawler.js --profile 博主主页链接 [--min-likes 3000] [--limit 20] [--output 输出目录]');
    return;
  }
  fs.mkdirSync(path.join(__dirname, 'work'), { recursive: true });
  fs.mkdirSync(opts.output, { recursive: true });
  const browserProfile = path.join(__dirname, 'work', 'browser-profile');
  opts.loginMarker = path.join(browserProfile, '.login-confirmed');
  opts.newSession = !fs.existsSync(opts.loginMarker);
  const context = await chromium.launchPersistentContext(browserProfile, {
    headless: opts.headless, viewport: { width: 1280, height: 900 }, locale: 'zh-CN', channel: undefined,
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(opts.profile, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.locator('section.note-item').first().waitFor({ timeout: 20000 });
    await promptLogin(page, opts);
    await page.locator('section.note-item').first().waitFor({ timeout: 20000 });
    const name = (await page.locator('title').textContent().catch(() => '小红书博主')).replace(/\s*-\s*小红书.*$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    const profileId = new URL(opts.profile).pathname.split('/')[3];
    const dir = path.join(opts.output, `${name}_${profileId}_赞${opts.minLikes}`);
    fs.mkdirSync(dir, { recursive: true });
    console.log('正在读取作品列表…');
    const scan = await collectCandidates(page, opts);
    const { candidates } = scan;
    console.log(`已检查 ${scan.scanned} 条作品，找到 ${candidates.length} 条可能符合条件的视频。`);
    const rows = []; const failures = [];
    let downloaded = 0, reused = 0;
    for (const note of candidates) {
      if (rows.length >= opts.limit) break;
      const filename = `${note.id}.mp4`;
      const file = path.join(dir, filename);
      try {
        let status = '复用已有文件', quality = '';
        if (!validMp4(file)) {
          const media = await getMedia(page, note);
          if (!media?.url) { failures.push(`${note.title}: 未取得视频地址或实际为图文`); continue; }
          await download(media.url, file);
          if (!validMp4(file)) throw new Error('下载结果不是有效 MP4 文件');
          status = '本次新增'; quality = media.quality; downloaded++;
        } else reused++;
        const bytes = fs.statSync(file);
        rows.push({ 序号: rows.length + 1, 笔记ID: note.id, 'ID对应创建时间(UTC)': createdAt(note.id), 文件: filename, 状态: status, 标题: note.title, 点赞数: note.likesText, 笔记链接: `https://www.xiaohongshu.com/explore/${note.id}`, 字节数: bytes.size, 画质显示: quality });
        writeCsv(rows, path.join(dir, '清单.csv'));
        console.log(`[${rows.length}/${opts.limit}] ${status} ${note.title} (${note.likesText}赞)`);
      } catch (error) {
        if (fs.existsSync(file) && !validMp4(file)) fs.unlinkSync(file);
        failures.push(`${note.title}: ${error.message}`);
      }
    }
    const report = `抓取时间：${new Date().toISOString()}\n博主：${opts.profile}\n点赞门槛：${opts.minLikes}\n目标数量：${opts.limit}\n已检查作品：${scan.scanned}\n符合条件的候选：${candidates.length}\n停止扫描原因：${scan.stopReason}\n本次新增：${downloaded}\n复用已有：${reused}\n最新清单数量：${rows.length}\n最新一条ID时间：${rows[0]?.['ID对应创建时间(UTC)'] || '无'}\n第${opts.limit}条ID时间：${rows.at(-1)?.['ID对应创建时间(UTC)'] || '无'}\n\n未完成项目：\n${failures.join('\n') || '无'}\n`;
    fs.writeFileSync(path.join(dir, '抓取报告.txt'), report);
    console.log(`完成：最新清单 ${rows.length}/${opts.limit} 条，本次新增 ${downloaded}，复用已有 ${reused}。位置：${dir}`);
    if (rows.length < opts.limit) process.exitCode = 2;
  } finally { await context.close(); }
}

main().catch(error => { console.error('失败：' + error.message); process.exitCode = 1; });
