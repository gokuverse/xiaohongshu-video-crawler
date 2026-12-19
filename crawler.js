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
    if (!['--profile', '--min-likes', '--limit', '--output', '--max-scrolls', '--from', '--to'].includes(key)) throw new Error(`未知参数：${key}`);
    if (!argv[i + 1]) throw new Error(`${key} 缺少值`);
    const value = argv[++i];
    if (key === '--profile') opts.profile = value.replace(/\\([:.?/&=])/g, '$1');
    if (key === '--output') opts.output = path.resolve(value);
    if (key === '--min-likes') opts.minLikes = Number(value);
    if (key === '--limit') opts.limit = Number(value);
    if (key === '--max-scrolls') opts.maxScrolls = Number(value);
    if (key === '--from') opts.from = value;
    if (key === '--to') opts.to = value;
  }
  if (!opts.profile) throw new Error('请传入 --profile 博主主页链接');
  let url;
  try { url = new URL(opts.profile); } catch { throw new Error('博主主页链接不是有效网址，请检查是否复制了完整链接'); }
  if (url.protocol !== 'https:' || !['www.xiaohongshu.com', 'xiaohongshu.com'].includes(url.hostname) || !/^\/user\/profile\/[a-f0-9]{24}\/?$/i.test(url.pathname)) {
    throw new Error('请使用小红书博主主页链接，例如 https://www.xiaohongshu.com/user/profile/…');
  }
  url.search = '';
  url.hash = '';
  opts.profile = url.href;
  for (const k of ['minLikes', 'limit', 'maxScrolls']) if (!Number.isSafeInteger(opts[k]) || opts[k] < (k === 'minLikes' ? 0 : 1)) throw new Error(`${k} 必须是有效整数`);
  for (const k of ['from', 'to']) if (opts[k] && !validDate(opts[k])) throw new Error(`--${k} 必须是有效日期 YYYY-MM-DD`);
  if (opts.from && opts.to && opts.from > opts.to) throw new Error('--from 不能晚于 --to');
  return opts;
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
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
    const before = seen.size;
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(600);
    for (const row of await visibleCards(page)) seen.set(row.id, row);
    stalled = seen.size === before ? stalled + 1 : 0;
    if (stalled >= 6) { stopReason = '主页滚动后不再出现新作品'; break; }
  }
  const candidates = [...seen.values()].filter(x => likesNumber(x.likesText) >= opts.minLikes && inDateRange(x.id, opts))
    // The first eight hexadecimal digits of a note ID are its creation time.
    .sort((a, b) => b.id.slice(0, 8).localeCompare(a.id.slice(0, 8)));
  return { candidates, scanned: seen.size, stopReason };
}

function createdAt(id) { return new Date(parseInt(id.slice(0, 8), 16) * 1000).toISOString(); }
function localDate(id) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(createdAt(id)));
  const get = key => parts.find(p => p.type === key).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function inDateRange(id, opts) {
  const date = localDate(id);
  return (!opts.from || date >= opts.from) && (!opts.to || date <= opts.to);
}
function pendingCandidates(candidates, knownIds) { return candidates.filter(note => !knownIds.has(note.id)); }

function validMp4(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size < 1000) return false;
  const header = Buffer.alloc(8);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, header, 0, 8, 0); } finally { fs.closeSync(fd); }
  return header.toString('ascii', 4, 8) === 'ftyp';
}

function historyFile(output, profileId) { return path.join(output, '.state', `${profileId}.json`); }
function saveHistory(output, history) {
  const file = historyFile(output, history.profileId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(history, null, 2) + '\n');
  fs.renameSync(temporary, file);
}
function fileForRecord(output, record) {
  if (!record?.file) return null;
  const root = path.resolve(output);
  const file = path.resolve(root, record.file);
  return file.startsWith(root + path.sep) ? file : null;
}
function loadHistory(output, profileId) {
  const file = historyFile(output, profileId);
  const history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, profileId, downloads: {} };
  if (history.profileId !== profileId || !history.downloads || typeof history.downloads !== 'object') throw new Error(`历史记录格式有误：${file}`);
  // Import files produced by older versions, without copying large videos.
  for (const entry of fs.readdirSync(output, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.state') continue;
    const dir = path.join(output, entry.name);
    const report = path.join(dir, '抓取报告.txt');
    const sameProfile = entry.name.includes(profileId) || (fs.existsSync(report) && fs.readFileSync(report, 'utf8').includes(`/user/profile/${profileId}`));
    if (!sameProfile) continue;
    for (const mediaDir of [dir, path.join(dir, 'videos')]) {
      if (!fs.existsSync(mediaDir)) continue;
      for (const name of fs.readdirSync(mediaDir)) {
        const id = name.match(/(?:^|_)([0-9a-f]{24})\.mp4$/)?.[1];
        if (!id || history.downloads[id]) continue;
        const media = path.join(mediaDir, name);
        if (validMp4(media)) history.downloads[id] = { file: path.relative(output, media), imported: true, publishedDate: localDate(id) };
      }
    }
  }
  saveHistory(output, history);
  return history;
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
  const fields = ['序号', '笔记ID', '发布日期(中国时间)', 'ID对应创建时间(UTC)', '文件', '标题', '点赞数', '笔记链接', '字节数', '画质显示'];
  fs.writeFileSync(file, [fields.map(csvCell).join(','), ...rows.map(r => fields.map(k => csvCell(r[k])).join(','))].join('\n') + '\n', 'utf8');
}

function isVideoUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'xhscdn.com' || url.hostname.endsWith('.xhscdn.com'))
      && (/\.mp4$/i.test(url.pathname) || url.pathname.includes('/stream/'));
  } catch { return false; }
}

async function pageVideoUrls(page) {
  const urls = await page.evaluate(() => [
    ...[...document.querySelectorAll('video, video source')].flatMap(element => [element.currentSrc, element.src]),
    ...performance.getEntriesByType('resource').map(entry => entry.name),
  ].filter(Boolean));
  return urls.filter(isVideoUrl);
}

async function withRetries(task, retries, onFailure = () => {}) {
  let lastError;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try { return await task(attempt); }
    catch (error) {
      lastError = error;
      onFailure(error, attempt, retries + 1);
    }
  }
  throw new Error(`初次尝试及重试 ${retries} 次均失败：${lastError.message}`);
}

async function getMediaOnce(page, row, attempt) {
  const videoUrls = [];
  const observe = response => { if (isVideoUrl(response.url())) videoUrls.push(response.url()); };
  page.on('response', observe);
  try {
    const noteUrl = attempt % 2 === 0
      ? `https://www.xiaohongshu.com/explore/${row.id}`
      : new URL(row.href, 'https://www.xiaohongshu.com').href;
    await page.goto(noteUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const hasDetail = await page.locator('#detail-title, video#video-track, .noteContainer video').first()
      .waitFor({ state: 'attached', timeout: 15000 }).then(() => true).catch(() => false);
    if (!hasDetail) throw new Error(`详情页未加载正文（页面标题：${await page.title()}）`);
    const player = page.locator('video#video-track, .noteContainer video').first();
    const hasPlayer = await player.waitFor({ state: 'attached', timeout: 8000 }).then(() => true).catch(() => false);
    if (!hasPlayer) throw new Error('详情页未找到视频播放器');
    await player.evaluate(video => video.play().catch(() => {}));
    let urls = [...videoUrls, ...await pageVideoUrls(page)].filter(isVideoUrl);
    for (let i = 0; i < 20 && !urls.length; i++) {
      await page.waitForTimeout(300);
      urls = [...videoUrls, ...await pageVideoUrls(page)].filter(isVideoUrl);
    }
    if (!urls.length) throw new Error('已找到视频播放器，但未取得可下载的视频文件地址');
    const body = await page.locator('body').innerText({ timeout: 3000 }).catch(() => '');
    return { url: urls[0], quality: body.match(/(?:4K|2K|1080P|720P|480P)/)?.[0] || '' };
  } finally { page.off('response', observe); }
}

async function getMedia(page, row) {
  return withRetries(attempt => getMediaOnce(page, row, attempt), 3, (error, attempt, total) => {
    if (attempt < total) console.warn(`  ${row.title}：第 ${attempt} 次失败，准备重试（${error.message}）`);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法：node crawler.js --profile 博主主页链接 [--min-likes 3000] [--limit 20] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--output 输出目录]');
    return;
  }
  fs.mkdirSync(path.join(__dirname, 'work'), { recursive: true });
  fs.mkdirSync(opts.output, { recursive: true });
  const browserProfile = path.join(__dirname, 'work', 'browser-profile');
  opts.loginMarker = path.join(browserProfile, '.login-confirmed');
  opts.newSession = !fs.existsSync(opts.loginMarker);
  const context = await chromium.launchPersistentContext(browserProfile, {
    headless: opts.headless, executablePath: chromium.executablePath(), viewport: { width: 1280, height: 900 }, locale: 'zh-CN',
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await withRetries(async attempt => {
      await page.goto(opts.profile, { waitUntil: attempt === 1 ? 'domcontentloaded' : 'commit', timeout: 30000 });
      await page.locator('section.note-item').first().waitFor({ timeout: 20000 });
    }, 3, (error, attempt, total) => {
      if (attempt < total) console.warn(`博主主页第 ${attempt} 次打开失败，准备重试（${error.message}）`);
    });
    await promptLogin(page, opts);
    await page.locator('section.note-item').first().waitFor({ timeout: 20000 });
    const name = (await page.locator('title').textContent().catch(() => '小红书博主')).replace(/\s*-\s*小红书.*$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 40);
    const profileId = new URL(opts.profile).pathname.split('/')[3];
    const dir = path.join(opts.output, `${name}_${profileId}`);
    fs.mkdirSync(dir, { recursive: true });
    const videoDir = path.join(dir, 'videos');
    fs.mkdirSync(videoDir, { recursive: true });
    const history = loadHistory(opts.output, profileId);
    const knownIds = new Set();
    for (const [id, record] of Object.entries(history.downloads)) {
      const file = fileForRecord(opts.output, record);
      if (file && validMp4(file)) knownIds.add(id);
      else delete history.downloads[id];
    }
    saveHistory(opts.output, history);
    console.log('正在读取作品列表…');
    const scan = await collectCandidates(page, opts);
    const { candidates } = scan;
    console.log(`已检查 ${scan.scanned} 条作品，找到 ${candidates.length} 条日期和点赞数符合条件的候选笔记，逐条核对视频。历史已下载 ${knownIds.size} 条。`);
    const pending = pendingCandidates(candidates, knownIds);
    const rows = []; const failures = [];
    const skipped = candidates.length - pending.length;
    for (const note of pending) {
      if (rows.length >= opts.limit) break;
      const filename = `${note.id}.mp4`;
      const file = path.join(videoDir, filename);
      try {
        const media = await getMedia(page, note);
        await download(media.url, file);
        if (!validMp4(file)) throw new Error('下载结果不是有效 MP4 文件');
        const bytes = fs.statSync(file);
        history.downloads[note.id] = { file: path.relative(opts.output, file), downloadedAt: new Date().toISOString(), publishedDate: localDate(note.id), title: note.title, likesAtDownload: note.likesText };
        saveHistory(opts.output, history);
        knownIds.add(note.id);
        rows.push({ 序号: rows.length + 1, 笔记ID: note.id, '发布日期(中国时间)': localDate(note.id), 'ID对应创建时间(UTC)': createdAt(note.id), 文件: path.relative(dir, file), 标题: note.title, 点赞数: note.likesText, 笔记链接: `https://www.xiaohongshu.com/explore/${note.id}`, 字节数: bytes.size, 画质显示: media.quality });
        console.log(`[${rows.length}/${opts.limit}] 新增 ${note.title} (${note.likesText}赞)`);
      } catch (error) {
        if (fs.existsSync(file) && !validMp4(file)) fs.unlinkSync(file);
        failures.push(`${note.title} [${note.id}]: ${error.message}`);
      }
    }
    const runTime = new Date().toISOString();
    const report = `抓取时间：${runTime}\n博主：${opts.profile}\n日期范围（中国时间，含端点）：${opts.from || '不限'} 至 ${opts.to || '不限'}\n点赞门槛：${opts.minLikes}\n目标新增数量：${opts.limit}\n已检查作品：${scan.scanned}\n符合条件的候选：${candidates.length}\n停止扫描原因：${scan.stopReason}\n已下载而跳过：${skipped}\n本次新增：${rows.length}\n历史累计：${Object.keys(history.downloads).length}\n\n未完成项目：\n${failures.join('\n') || '无'}\n`;
    const runDir = path.join(dir, 'runs');
    fs.mkdirSync(runDir, { recursive: true });
    const runId = runTime.replace(/[:.]/g, '-');
    writeCsv(rows, path.join(runDir, `${runId}.csv`));
    fs.writeFileSync(path.join(runDir, `${runId}.txt`), report);
    writeCsv(rows, path.join(dir, '本次清单.csv'));
    fs.writeFileSync(path.join(dir, '本次报告.txt'), report);
    console.log(`完成：新增 ${rows.length}/${opts.limit} 条，跳过已下载 ${skipped} 条。位置：${dir}`);
    if (scan.stopReason === '达到最大滚动次数') {
      console.warn('警告：达到 --max-scrolls 上限，可能尚未扫描到指定日期范围的全部作品；详情见本次报告.txt。');
      process.exitCode = 2;
    }
  } finally { await context.close(); }
}

module.exports = { parseArgs, likesNumber, createdAt, localDate, inDateRange, pendingCandidates, collectCandidates, loadHistory, validMp4, isVideoUrl, withRetries };
if (require.main === module) main().catch(error => { console.error('失败：' + error.message); process.exitCode = 1; });
