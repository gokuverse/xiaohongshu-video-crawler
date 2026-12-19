const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseArgs, localDate, inDateRange, pendingCandidates, collectCandidates, loadHistory, isVideoUrl, withRetries } = require('../crawler');

const profileId = '0123456789abcdef01234567';
const profile = `https://www.xiaohongshu.com/user/profile/${profileId}`;
const noteId = '6b23f8ec0000000000000000';

test('date range uses China calendar days and includes both endpoints', () => {
  assert.equal(localDate(noteId), '2026-12-17');
  assert.equal(inDateRange(noteId, { from: '2026-12-17', to: '2026-12-17' }), true);
  assert.equal(inDateRange(noteId, { from: '2026-12-18' }), false);
  assert.equal(inDateRange(noteId, { to: '2026-12-16' }), false);
  assert.equal(parseArgs(['--profile', profile, '--from', '2026-12-01', '--to', '2026-12-31']).minLikes, 3000);
  assert.equal(parseArgs(['--profile', String.raw`https\://www\.xiaohongshu.com/user/profile/0123456789abcdef01234567?xsec_token=dummy`, '--min-likes', '1000', '--limit', '20', '--from', '2026-01-01', '--to', '2026-12-31']).profile, profile);
  assert.throws(() => parseArgs(['--profile', profile.replace('https:', 'http:')]), /博主主页链接/);
  assert.throws(() => parseArgs(['--profile', profile, '--from', '2026-02-30']), /有效日期/);
  assert.throws(() => parseArgs(['--profile', profile, '--from', '2026-12-18', '--to', '2026-12-17']), /不能晚于/);
});

test('imports a prior video once and keeps its persistent record', () => {
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'xhs-crawler-test-'));
  try {
    const legacy = path.join(output, '旧版_2026-12-18_赞3000');
    fs.mkdirSync(legacy);
    fs.writeFileSync(path.join(legacy, '抓取报告.txt'), `博主：${profile}\n`);
    const media = path.join(legacy, `01_${noteId}.mp4`);
    const bytes = Buffer.alloc(1100);
    bytes.write('ftyp', 4);
    fs.writeFileSync(media, bytes);
    const first = loadHistory(output, profileId);
    assert.equal(first.downloads[noteId].file, path.relative(output, media));
    const second = loadHistory(output, profileId);
    assert.equal(Object.keys(second.downloads).length, 1);
    assert.ok(fs.existsSync(path.join(output, '.state', `${profileId}.json`)));
  } finally { fs.rmSync(output, { recursive: true, force: true }); }
});

test('a repeated run excludes recorded IDs and continues to older unseen notes', () => {
  const notes = [
    { id: 'newest' }, { id: 'already-downloaded' }, { id: 'next-unseen' }, { id: 'older-unseen' },
  ];
  const pending = pendingCandidates(notes, new Set(['already-downloaded']));
  assert.deepEqual(pending.slice(0, 2).map(n => n.id), ['newest', 'next-unseen']);
});

test('accepts both MP4 and stream resource URLs from the video CDN', () => {
  assert.equal(isVideoUrl('https://sns-video-v4.xhscdn.com/stream/1/a.mp4?token=x'), true);
  assert.equal(isVideoUrl('https://sns-video-v4.xhscdn.com/stream/1/video?token=x'), true);
  assert.equal(isVideoUrl('https://example.com/stream/1/a.mp4'), false);
  assert.equal(isVideoUrl('blob:https://www.xiaohongshu.com/abc'), false);
});

test('retries a failed detail three times after the initial attempt', async () => {
  let attempts = 0;
  const result = await withRetries(async () => {
    attempts++;
    if (attempts < 4) throw new Error('not loaded');
    return 'video';
  }, 3);
  assert.equal(result, 'video');
  assert.equal(attempts, 4);
  await assert.rejects(withRetries(async () => { throw new Error('no media'); }, 3), /重试 3 次均失败/);
});

test('notes without a play badge still reach detail inspection', async () => {
  const makeCard = (id, play) => ({ querySelector(selector) {
    if (selector === 'a.title') return { getAttribute: () => `/user/profile/user/${id}?xsec_token=x`, textContent: id };
    if (selector === '.count') return { textContent: '1500' };
    if (selector === '.play-icon') return play ? {} : null;
    return null;
  } });
  const cards = [makeCard('6b23f8ec0000000000000000', true), makeCard('6b2243ce0000000000000000', false)];
  const page = { locator: () => ({ evaluateAll: fn => fn(cards) }), mouse: { wheel: async () => {} }, waitForTimeout: async () => {} };
  const scan = await collectCandidates(page, { minLikes: 1000, maxScrolls: 1 });
  assert.equal(scan.candidates.length, 2);
  assert.equal(scan.candidates.some(note => note.video === false), true);
});
