const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { startServer } = require('../src/server.cjs');
const { normalizeScript, approve, scriptHash, requireApproval } = require('../src/script.cjs');
const { wav } = require('../src/media.cjs');
const { TestAccount, confirmModels } = require('./helpers/account.cjs');

async function fixture(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tutor-listen-'));
  const account = new TestAccount();
  const studio = await startServer({ dataDir, account });
  t.after(async () => {
    studio.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const p = {
    id: '11111111-1111-1111-1111-111111111111',
    revision: 2,
    status: 'review',
    info: { duration: 5 },
    script: normalizeScript(
      {
        title: '测试',
        chapters: ['开头'],
        scenes: [
          {
            id: 's1',
            kind: 'title',
            chapter: 0,
            narration: '已保存的解说词',
            caption_text: '独立字幕',
          },
        ],
      },
      5,
    ),
    usage: [],
    progress: { stage: '待确认' },
    history: [],
    job: null,
  };
  studio.store.projects.set(p.id, p);
  await studio.store.save(p);
  const url = studio.url + '/api/projects/' + p.id + '/narration-preview';
  const post = (data, token = studio.token) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tutor-Token': token },
      body: JSON.stringify({ sceneId: 's1', narration: '  草稿中的新读音  ', ...data }),
    });
  return { studio, p, post, url, account };
}

test('draft preview is isolated, playable with byte ranges and shared with production audio', async (t) => {
  const { studio, p, post, url, account } = await fixture(t);
  await confirmModels(studio.store);
  approve(p, scriptHash(p.script));
  const before = structuredClone(p);
  const calls = [];
  const sample = wav(Buffer.alloc(48000, 12));
  studio.engine.provider = () => ({
    speech: async (text) => {
      calls.push(text);
      return sample;
    },
  });
  const response = await post({ caption_text: '不能读字幕' });
  assert.equal(response.status, 200);
  const clip = await response.json();
  assert.equal(clip.reused, false);
  assert.equal(clip.duration, 0.5);
  assert.match(clip.key, /^[a-f0-9]{64}$/);
  const media = url + '/' + clip.key;
  const audio = await fetch(media);
  assert.equal(audio.headers.get('content-type'), 'audio/wav');
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), sample);
  const range = await fetch(media, { headers: { Range: 'bytes=44-100' } });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), sample.subarray(44, 101));
  assert.equal((await (await post({})).json()).reused, true);
  const { audio: production, reused } = await studio.engine.narrationClip(
    p,
    studio.store.config,
    { id: 's1', narration: '草稿中的新读音' },
    new AbortController().signal,
  );
  assert(reused);
  assert.deepEqual(production.pcm, sample.subarray(44));
  assert.deepEqual(calls, ['草稿中的新读音']);
  assert.deepEqual(p, before);
  requireApproval(p);
  studio.store.config.speech.rate = 1.1;
  assert.notEqual((await (await post({})).json()).key, clip.key);
  studio.store.config.speech.voice = 'xuyanchu_v3.1';
  assert.equal((await (await post({})).json()).reused, false);
  assert.equal(calls.length, 3);
  await account.logout();
  assert.equal((await fetch(media)).status, 401);
  assert.equal((await post({})).status, 401);
});

test('invalid and blocked previews never reach the provider or approve a project', async (t) => {
  const { studio, p, post, url } = await fixture(t);
  let calls = 0;
  studio.engine.provider = () => {
    calls++;
    throw Error('unexpected');
  };
  assert.equal((await post({})).status, 409);
  await confirmModels(studio.store);
  for (const data of [
    { sceneId: 'missing' },
    { narration: 42 },
    { narration: '  ' },
    { narration: '字'.repeat(501) },
  ])
    assert.equal((await post(data)).status, 400);
  assert.equal((await post({}, 'wrong')).status, 400);
  assert.equal((await fetch(url + '/project.json')).status, 400);
  p.job = { label: '制作中' };
  assert.equal((await post({})).status, 400);
  assert.equal(calls, 0);
  assert.throws(() => requireApproval(p), /人工确认/);
});

test('stop, failure and logout release the audition without touching the rendering workflow', async (t) => {
  const { studio, p, post, account } = await fixture(t);
  await confirmModels(studio.store);
  const before = structuredClone(p);
  const { engine } = studio;
  const input = { sceneId: 's1', narration: '试听' };
  for (const action of ['cancel', 'error', 'logout']) {
    const started = Promise.withResolvers();
    engine.provider = () => ({
      speech: async (_, __, signal) => {
        started.resolve();
        if (action === 'error') throw Error('试听暂时不可用');
        await new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    });
    const request = new AbortController();
    const attempt = engine.previewNarration(p.id, input, request.signal);
    const rejected = assert.rejects(attempt, action === 'error' ? /试听暂时不可用/ : /aborted/);
    await started.promise;
    if (action === 'cancel') {
      assert.equal((await post({})).status, 409);
      request.abort();
    }
    if (action === 'logout') await account.logout();
    await rejected;
    assert.equal(engine.controllers.size, 0);
    assert.deepEqual(p, before);
  }
});
