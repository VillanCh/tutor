const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeScript,
  schedule,
  scriptHash,
  approve,
  requireApproval,
} = require('../src/script.cjs');
const { captionCues, subtitles, displayGroups } = require('../src/captions.cjs');
const { DEFAULTS } = require('../src/config.cjs');
const { framePreview } = require('../src/frame-layout.cjs');
const { wav } = require('../src/media.cjs');
const { cachedVoice, voiceKey } = require('../src/narration.cjs');
const { Engine } = require('../src/engine.cjs');

const layout = { textWidth: 620, size: 25, lines: 2 };
const narration = '开始。请打开应用程序的设置面板。';
const script = (fields) =>
  normalizeScript(
    {
      title: '教程',
      chapters: ['准备'],
      scenes: [
        { id: 'a', chapter: 0, kind: 'title', subtitle: '过场副标题', narration, ...fields },
      ],
    },
    3,
  );
const timed = (fields) => schedule(script(fields), [3.2], DEFAULTS.style).scenes[0];
const times = (cues) => cues.map(({ start, end }) => [start, end]);

test('linked captions preserve legacy script hashes and custom captions participate in approval', () => {
  const original = script({});
  assert(!Object.hasOwn(original.scenes[0], 'caption_text'));
  assert.equal(scriptHash(original), scriptHash(script({ caption_text: ' \n ' })));
  const custom = script({ caption_text: '  开始\r\n打开 Settings  ' });
  assert.equal(custom.scenes[0].caption_text, '开始\n打开 Settings');
  assert.equal(custom.scenes[0].narration, narration);
  assert.equal(custom.scenes[0].subtitle, '过场副标题');
  assert.deepEqual(normalizeScript(custom, 3), custom);
  const p = { script: custom, revision: 2 };
  approve(p, scriptHash(custom));
  requireApproval(p);
  p.script.scenes[0].caption_text = '更正术语';
  assert.throws(() => requireApproval(p), /人工确认/);
  for (const value of [123, ['invalid'], 'x'.repeat(1001), 'zero\0byte'])
    assert.throws(() => script({ caption_text: value }), /字幕/);
});

test('replacing text keeps spoken timing, including split lines and transitions with a lead-in', () => {
  const baseline = timed({});
  const original = captionCues(baseline, layout);
  const scene = timed({ caption_text: '第一句显示很长且含有标点。保留在同一屏\n短' });
  const edited = captionCues(scene, layout);
  assert.deepEqual(times(edited), times(original));
  assert.equal(edited.length, 2);
  assert.equal(edited[0].start, scene.voice_lead);
  assert.equal(edited.at(-1).end, scene.voice_lead + scene.voice_duration);
  assert.equal(scene.duration, baseline.duration);
  assert.equal(scene.audio_start, baseline.audio_start);
  assert.equal(edited[0].text, '第一句显示很长且含有标点。保留在同一屏');
  assert.equal(edited[1].text, '短');
  const single = captionCues(timed({ caption_text: '整段重新表述' }), layout);
  assert.deepEqual(times(single), [[scene.voice_lead, scene.voice_lead + scene.voice_duration]]);
  const long = timed({ caption_text: '分屏字幕'.repeat(40) + '\n第二句' });
  const pages = captionCues(long, layout);
  assert(pages.length > 2);
  assert.equal(pages.at(-1).start, original[1].start);
  assert.equal(pages.map((p) => p.text).join(''), long.caption_text.replace('\n', ''));
  assert.deepEqual(pages[0].lines, displayGroups(long, layout)[0][0].lines);
  for (const [i, page] of pages.entries()) {
    assert(page.lines.length <= 2 && page.end > page.start);
    if (i) assert.equal(page.start, pages[i - 1].end);
  }
});

test('manual replacements for wrapped pages preserve their original slots across a mixed script', () => {
  const base = timed({ narration: '字幕要完整显示'.repeat(10) + '。另起一句。' });
  const original = captionCues(base, layout);
  assert(original.length > 2);
  const lines = original.map((_, i) => '第 ' + i + ' 屏');
  const replaced = captionCues({ ...base, caption_text: lines.join('\n') }, layout);
  assert.deepEqual(
    replaced.map((p) => p.text),
    lines,
  );
  assert.deepEqual(times(replaced), times(original));
});

test('silent captions do not create speech and SRT shifts only timestamps after branding', () => {
  const scene = timed({ narration: '', caption_text: '查看时间 00:00:02,000\n继续' });
  assert.equal(scene.audio_start, null);
  scene.offset = 1.25;
  scene.captions = captionCues(scene, layout);
  assert.equal(scene.captions[0].start, 0);
  assert.equal(scene.captions.at(-1).end, scene.duration);
  const srt = subtitles({ scenes: [scene] });
  assert(srt.startsWith('\uFEFF1\n00:00:01,250 --> '));
  assert.match(srt, /查看时间 00:00:02,000\n\n2\n/);
  assert.deepEqual(captionCues(timed({ narration: '' }), layout), []);
});

test('preview uses the same display text and first manual break, regardless of pronunciation', async () => {
  const preview = async (scene) => (await framePreview({ scene, style: DEFAULTS.style })).image;
  const actual = await preview({ narration, caption_text: 'Tutor 工作台\n下一条' });
  assert.equal(actual, await preview({ narration: 'Tutor 工作台' }));
  assert.notEqual(actual, await preview({ narration }));
});

test('cache loss can recover exact samples from the last output, with intro and voice checks', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tutor-voices-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const data = Buffer.alloc(32000, 40);
  const lead = Buffer.alloc(96000 * 1.25);
  const scene = { id: 'a', narration, audio_start: 1.25, voice_duration: data.length / 96000 };
  const { roles: models, speech } = DEFAULTS;
  const output = { dir, plan: { scenes: [scene], models, speech, content_start: 1 } };
  await fs.writeFile(path.join(dir, 'narration.wav'), wav(Buffer.concat([lead, data, lead])));
  const signal = new AbortController().signal;
  const key = voiceKey(narration, models.speech, speech);
  const cached = await cachedVoice(dir, key, output, { ...scene, caption_text: '改字幕' }, signal);
  assert.deepEqual(cached.pcm, data);
  assert.deepEqual((await cachedVoice(dir, key, null, scene, signal)).pcm, data);
  for (const wrong of [
    voiceKey(narration, models.speech, { ...speech, rate: 1.2 }),
    voiceKey('改读音', models.speech, speech),
  ])
    assert.equal(await cachedVoice(dir, wrong, output, scene, signal), null);
  await assert.rejects(cachedVoice(dir, key, null, scene, AbortSignal.abort()), /aborted/);
});

test('caption-only edits keep unresolved review findings until a human checks them', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tutor-caption-review-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sources = [{ id: 'v01', info: { duration: 3 } }];
  const project = {
    id: 'p',
    sources,
    script: normalizeScript(script({}), sources),
    revision: 1,
    history: [],
    review: { issues: [{ scene: 'a', message: '检查示范内容', severity: 'blocking' }] },
  };
  const engine = new Engine({
    get: () => project,
    dir: () => dir,
    save: async () => {},
    public: (p) => p,
  });
  await engine.saveScript(project.id, script({ caption_text: 'Tutor' }));
  assert.equal(project.revision, 2);
  assert.throws(() => approve(project, scriptHash(project.script)), /检查示范内容/);
  await engine.resolveIssue(project.id, 0, scriptHash(project.script));
  approve(project, scriptHash(project.script));
  requireApproval(project);
});

test('AI edits and audits do not silently drop independent captions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tutor-caption-edit-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = {
    id: 'p',
    sources: [{ id: 'v01', info: { duration: 3 }, name: '素材' }],
    script: script({ caption_text: 'Tutor' }),
    chat: [],
    history: [],
    knowledge: '',
    revision: 1,
  };
  const engine = new Engine({ get: () => project, dir: () => dir });
  engine.task = async (_id, _label, fn) => fn(project, DEFAULTS);
  engine.videoContent = async () => ({ type: 'text', text: 'test' });
  engine.publish = () => {};
  engine.provider = () => ({
    json: async (role) => ({
      value: { script: script(role === 'editor' ? {} : { caption_text: '自动改写' }) },
    }),
  });
  await engine.edit(project.id, '只改标题');
  assert.equal(project.script.scenes[0].caption_text, 'Tutor');
  assert.equal(project.script.scenes[0].narration, narration);
});
