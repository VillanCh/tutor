// Real Electron/Chromium smoke test: disk-backed Files cross the production preload bridge.
// Models are stubbed; no credentials or paid APIs are used.
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { startServer } = require('../src/server.cjs');
const { FFMPEG, run, wav, frame } = require('../src/media.cjs');
const { TestAccount } = require('./helpers/account.cjs');

app.setName('Tutor Multi Video Test');
app.on('window-all-closed', () => {});
const root = path.resolve(__dirname, '..');
const artifacts = path.join(root, 'build/generated/multi-video-smoke');
const userData = path.join(artifacts, 'electron-data');
require('node:fs').mkdirSync(userData, { recursive: true });
app.setPath('userData', userData);
let studio, window, temp;
let stage = 'startup';
const checkpoint = (label) => {
  stage = label;
  console.log('Desktop smoke: ' + label);
};
const watchdog = setTimeout(() => {
  console.error('Desktop smoke timed out at ' + stage);
  app.exit(1);
}, 90000);
const evaluate = (code) => window.webContents.executeJavaScript(code);
async function capture(name) {
  // Chromium may not have submitted the frame immediately after a React update.
  await new Promise((resolve) => setTimeout(resolve, 180));
  await fs.writeFile(path.join(artifacts, name), (await window.webContents.capturePage()).toPNG());
}
async function waitFor(predicate, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw Error('Timed out: ' + label);
}
async function ui(predicate, label) {
  await waitFor(() => evaluate(predicate), label);
}
async function setField(selector, value) {
  await evaluate(
    `(() => { const field = document.querySelector(${JSON.stringify(selector)}); const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto, 'value').set.call(field, ${JSON.stringify(value)}); field.dispatchEvent(new Event('input', {bubbles:true})); })()`,
  );
}

app.whenReady().then(async () => {
  try {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tutor-electron-multi-'));
    const inputs = [];
    for (const [name, size, color] of [
      ['横屏 素材.mp4', '320x180', 'red'],
      ['竖屏 素材.mp4', '180x320', 'blue'],
    ]) {
      const file = path.join(temp, name);
      await run(FFMPEG, [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        `color=c=${color}:s=${size}:r=30:d=2`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        file,
      ]);
      inputs.push(file);
    }
    const account = new TestAccount(false);
    studio = await startServer({ dataDir: path.join(temp, 'projects'), account });
    checkpoint('local server started');
    const notes = path.join(temp, '说明.txt'),
      broken = path.join(temp, '损坏视频.mp4');
    await fs.writeFile(notes, '不是视频');
    await fs.writeFile(broken, 'broken video');
    const makeScene = (id, source_id, kind = 'action') => ({
      id,
      kind,
      source_id,
      chapter: 0,
      heading: id === 'red' ? '横屏操作' : '竖屏操作',
      source_start: 0,
      source_end: 1,
      hold_at: 0.5,
      freeze_at: 0.5,
      motion_mode: kind === 'observe' ? 'freeze' : 'normal',
      narration: '',
      min_view_seconds: 1,
      silent_tail_seconds: 0.7,
    });
    const combined = {
      title: '多素材联合教程',
      chapters: ['操作与结果'],
      scenes: [
        { id: 'title', kind: 'title', chapter: 0, heading: '操作与结果', narration: '' },
        makeScene('blue', 'v02'),
        makeScene('red', 'v01'),
        makeScene('freeze', 'v02', 'observe'),
      ],
    };
    let speechCalls = 0,
      previewCalls = 0,
      holdAnalysis = false;
    const stubProvider = () => ({
      json: async (role, label, _messages, signal) => {
        if (holdAnalysis)
          return new Promise((_resolve, reject) => {
            if (signal.aborted) reject(Error('任务已取消'));
            else
              signal.addEventListener('abort', () => reject(Error('任务已取消')), { once: true });
          });
        if (role === 'editor') return { value: structuredClone(combined) };
        const id = label.split(' · ').at(-1);
        if (label.startsWith('视频分析'))
          return { value: { title: '素材初稿', chapters: ['操作'], scenes: [makeScene(id, id)] } };
        return {
          value: {
            script: { ...combined, scenes: combined.scenes.filter((s) => s.source_id === id) },
            issues:
              id === 'v01'
                ? [
                    {
                      scene: 'red',
                      severity: 'blocking',
                      message: '请人工核对横屏素材中的操作结果。',
                      source_id: 'v01',
                    },
                  ]
                : [],
            summary: '通过',
          },
        };
      },
      speech: async (text, stage) => {
        if (stage.startsWith('试听')) {
          previewCalls++;
          assert.equal(text, '试听尚未提交的稿件。');
        } else if (++speechCalls === 1) throw Error('语音服务暂时不可用，请重试');
        const pcm = Buffer.alloc(96000);
        for (let i = 0; i < 48000; i++)
          pcm.writeInt16LE(Math.round(Math.sin((i * Math.PI * 440) / 48000) * 3000), i * 2);
        return wav(pcm);
      },
    });
    studio.engine.provider = stubProvider;
    ipcMain.handle('pick-video', () => inputs);
    ipcMain.handle('yakcool-login', () => {
      account.signIn();
      return { opened: true };
    });
    window = new BrowserWindow({
      show: false,
      width: 1520,
      height: 1080,
      backgroundColor: '#14161c',
      webPreferences: {
        preload: path.join(root, 'src/preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        offscreen: true,
      },
    });
    const exceptions = [];
    checkpoint('loading app');
    await window.loadURL(studio.url + '/');
    checkpoint('app loaded');
    window.webContents.debugger.attach('1.3');
    window.webContents.debugger.on('message', (_event, method, params) => {
      if (method === 'Runtime.exceptionThrown') exceptions.push(params.exceptionDetails);
    });
    await window.webContents.debugger.sendCommand('Runtime.enable');
    checkpoint('debugger ready');
    await ui(
      "!!document.querySelector('.feature-guide')",
      'first launch shows the feature Bento before login',
    );
    assert.deepEqual(
      await evaluate(
        "[...document.querySelectorAll('.guide-bento-card [data-guide-feature]')].map(button => button.dataset.guideFeature)",
      ),
      require('../src/guide-content.mjs').GUIDE_FEATURES.map((feature) => feature.id),
    );
    await capture('feature-guide-first.png');
    await evaluate("document.querySelector('.guide-start').click()");
    await ui("!!document.querySelector('.yakcool-login-screen')", 'YAKCOOL login gate');
    assert.equal(await evaluate("!!document.querySelector('.new-project-button')"), false);
    await capture('yakcool-login.png');
    assert.equal((await fetch(studio.url + '/api/projects')).status, 401);
    await evaluate("document.querySelector('.yakcool-login-card button').click()");
    await ui(
      "!!document.querySelector('.model-update-notice')",
      'one-time model update confirmation',
    );
    assert.equal(
      await evaluate("!!document.querySelector('.model-dialog [data-slot=dialog-close]')"),
      false,
    );
    assert.equal(
      await evaluate("document.querySelector('input[role=combobox]').value"),
      'deepseek-v4.1-flash',
    );
    assert.equal(
      await evaluate("document.querySelectorAll('.fixed-model-field input[readonly]').length"),
      2,
    );
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
    await ui(
      "!!document.querySelector('.model-update-notice')",
      'required model update cannot be dismissed',
    );
    await capture('model-update.png');
    await evaluate("document.querySelector('.settings-footer-actions button:last-child').click()");
    await ui("!document.querySelector('.model-dialog')", 'model update confirmed');
    assert.equal(studio.store.config.roles.editor.model, 'deepseek-v4.1-flash');
    await evaluate('document.querySelector(\'button[aria-label="模型与制作设置"]\').click()');
    await ui("!!document.querySelector('input[role=combobox]')", 'model autocomplete');
    await evaluate("document.querySelector('input[role=combobox]').focus()");
    await setField('input[role=combobox]', 'qwen3.8-max');
    assert.equal(
      await evaluate("document.querySelectorAll('.model-picker [role=option]').length"),
      0,
    );
    await evaluate(
      "document.querySelector('input[role=combobox]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))",
    );
    assert.equal(studio.store.config.roles.editor.model, 'deepseek-v4.1-flash');
    await setField('input[role=combobox]', 'qwen3.8-f');
    await ui(
      "document.querySelectorAll('.model-picker [role=option]').length === 1",
      'model autocomplete filtering',
    );
    await evaluate(
      "document.querySelector('input[role=combobox]').dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true})); document.querySelector('input[role=combobox]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))",
    );
    await ui(
      "document.querySelector('input[role=combobox]').value === 'qwen3.8-flash'",
      'keyboard selects a catalogue model',
    );
    await evaluate("document.querySelector('.settings-footer-actions button:last-child').click()");
    await ui("!document.querySelector('.model-dialog')", 'save chosen model');
    assert.equal(studio.store.config.roles.editor.model, 'qwen3.8-flash');
    await evaluate('document.querySelector(\'button[aria-label="模型与制作设置"]\').click()');
    await ui("!!document.querySelector('input[role=combobox]')", 'choose recommended model');
    await evaluate("document.querySelector('input[role=combobox]').focus()");
    await setField('input[role=combobox]', 'deepseek-v4.1');
    await evaluate(
      "document.querySelector('input[role=combobox]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))",
    );
    await evaluate("document.querySelector('.settings-footer-actions button:last-child').click()");
    await ui("!document.querySelector('.model-dialog')", 'restore recommended editor');
    assert.equal(studio.store.config.roles.editor.model, 'deepseek-v4.1-flash');
    await ui(
      "!!document.querySelector('.video-dropzone') && !!window.tutorDesktop",
      'import screen',
    );
    checkpoint('import screen ready');
    account.balance = 8.25;
    await evaluate('document.querySelector(\'button[aria-label="刷新账户余额"]\').click()');
    await ui(
      "document.querySelector('.yakcool-balance-value').textContent === '¥8.25'",
      'account balance refresh',
    );
    assert.equal(account.refreshCalls, 1);
    account.balance = 12.5;
    await evaluate('document.querySelector(\'button[aria-label="刷新账户余额"]\').click()');

    await evaluate("document.querySelector('.video-dropzone').click()");
    await ui(
      "document.querySelectorAll('.video-import-list li').length === 2",
      'multiple native picker results',
    );
    checkpoint('native multi-selection passed');
    await evaluate(
      'document.querySelector(\'.video-import-list li:first-child button[aria-label^="下移"]\').click()',
    );
    await ui(
      "document.querySelector('.video-import-name').textContent.includes('竖屏')",
      'move down',
    );
    await evaluate(
      'document.querySelector(\'.video-import-list li:nth-child(2) button[aria-label^="上移"]\').click()',
    );
    await ui(
      "document.querySelector('.video-import-name').textContent.includes('横屏')",
      'move up',
    );
    await evaluate(
      'document.querySelector(\'.video-import-list li:nth-child(2) button[aria-label^="移除"]\').click()',
    );
    await ui("document.querySelectorAll('.video-import-list li').length === 1", 'remove a source');

    await evaluate(
      "(() => { const input = document.createElement('input'); input.type = 'file'; input.multiple = true; input.id = 'smoke-files'; input.hidden = true; document.body.append(input); })()",
    );
    const { root: dom } = await window.webContents.debugger.sendCommand('DOM.getDocument');
    const { nodeId } = await window.webContents.debugger.sendCommand('DOM.querySelector', {
      nodeId: dom.nodeId,
      selector: '#smoke-files',
    });
    await window.webContents.debugger.sendCommand('DOM.setFileInputFiles', {
      nodeId,
      files: inputs,
    });
    const drop =
      "(() => { const dataTransfer = new DataTransfer(); for (const file of document.querySelector('#smoke-files').files) dataTransfer.items.add(file); const zone = document.querySelector('.video-dropzone'); zone.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer })); zone.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer })); })()";
    await evaluate(drop);
    await ui(
      "document.querySelectorAll('.video-import-list li').length === 2",
      'drop real disk-backed files through preload',
    );
    assert.deepEqual(
      await evaluate(
        "document.querySelector('textarea[aria-label=\"视频文件路径，每行一个\"]').value.split('\\n')",
      ),
      inputs,
    );
    await evaluate(drop);
    await ui("!document.querySelector('.video-dropzone').disabled", 'drop completion');
    assert.equal(await evaluate("document.querySelectorAll('.video-import-list li').length"), 2);
    const setDropFiles = async (files) => {
      await window.webContents.debugger.sendCommand('DOM.setFileInputFiles', { nodeId, files });
      await evaluate(drop);
    };
    await setDropFiles([inputs[0], notes]);
    assert.equal(await evaluate("document.querySelectorAll('.video-import-list li').length"), 2);
    await setDropFiles([broken]);
    await ui(
      "document.querySelector('.import-summary').textContent.includes('重新选择') && document.querySelector('.start-button').disabled",
      'corrupt source is visible before importing',
    );
    await evaluate(
      'document.querySelector(\'.video-import-list li:nth-child(3) button[aria-label^="移除"]\').click()',
    );
    studio.store.config.limits.maxDuration = 3;
    await evaluate(
      'document.querySelector(\'.video-import-list li:first-child button[aria-label^="下移"]\').click()',
    );
    await ui(
      "document.querySelector('.import-summary').textContent.includes('超出限制') && document.querySelector('.start-button').disabled",
      'aggregate duration preflight',
    );
    studio.store.config.limits.maxDuration = 600;
    await evaluate(
      'document.querySelector(\'.video-import-list li:nth-child(2) button[aria-label^="上移"]\').click()',
    );
    await ui(
      "!document.querySelector('.start-button').disabled && document.querySelectorAll('.video-import-detail small').length === 2",
      'valid source metadata and total duration',
    );
    assert.equal(await evaluate("document.querySelector('.path-field').open"), false);
    await window.webContents.reload();
    await ui(
      "document.querySelectorAll('.video-import-list li').length === 2 && !document.querySelector('.start-button').disabled",
      'import draft survives reload',
    );
    await capture('import.png');
    window.setSize(1080, 720);
    await evaluate(
      "document.querySelector('.import-panel').scrollTop = document.querySelector('.import-panel').scrollHeight",
    );
    await ui(
      "document.documentElement.scrollWidth <= innerWidth && document.querySelector('.start-button').getBoundingClientRect().bottom <= innerHeight",
      'small-window import action remains reachable',
    );
    await capture('import-small-window.png');
    window.setSize(1520, 1080);
    checkpoint('multi-file drag, deduplication and ordering passed');

    await evaluate("document.querySelector('.start-button').click()");
    await waitFor(() => studio.store.projects.size === 1, 'import after YAKCOOL login');
    let project = [...studio.store.projects.values()][0];
    await waitFor(
      () => [...studio.store.projects.values()].some((p) => p.script && !p.job),
      'joint script generation',
    );
    checkpoint('joint script generated');
    project = [...studio.store.projects.values()][0];
    assert.equal(project.sources.length, 2);
    assert.equal(project.status, 'review');
    await ui(
      "!!document.querySelector('.review-notice.needs-review') && document.querySelector('.next-action button').disabled",
      'blocking review explains why production is unavailable',
    );
    await evaluate(
      "[...document.querySelectorAll('.review-issue button')].find(button => button.textContent.includes('查看该分镜')).click()",
    );
    await ui(
      "document.querySelector('.filmstrip button[aria-current=true]')?.textContent.includes('横屏操作')",
      'jump to flagged scene',
    );
    await evaluate(
      "[...document.querySelectorAll('.review-issue button')].find(button => button.textContent.includes('标记解决')).click()",
    );
    await ui(
      "!document.querySelector('.review-notice.needs-review')",
      'human resolution removes the blocker',
    );
    assert.equal(project.approval, null);
    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find((button) => button.textContent === '剧本').click()",
    );
    await evaluate("document.querySelectorAll('.filmstrip button')[1].click()");
    await ui(
      "document.querySelector('.scene-media video')?.videoWidth === 180",
      'selected portrait source preview',
    );
    assert.match(await evaluate("document.querySelector('.scene-media video').src"), /source=v02/);
    await ui(
      "[...document.querySelectorAll('.filmstrip img')].every((image) => image.naturalWidth > 0)",
      'all source thumbnails',
    );
    await evaluate("document.querySelectorAll('.filmstrip button')[2].click()");
    await ui(
      "document.querySelector('.scene-media video')?.videoWidth === 320",
      'switch to landscape source',
    );
    assert.match(await evaluate("document.querySelector('.scene-media video').src"), /source=v01/);
    await evaluate(
      "[...document.querySelectorAll('.text-control')].find((button) => button.textContent.includes('时序')).click()",
    );
    await ui(
      "document.querySelector('.scene-source-select')?.options.length === 2",
      'scene source editor',
    );
    await capture('storyboard.png');
    window.setSize(1080, 720);
    await ui(
      "document.documentElement.scrollWidth <= innerWidth && document.querySelector('.next-action button').getBoundingClientRect().right <= innerWidth",
      'small-window editor does not overflow',
    );
    await capture('storyboard-small-window.png');
    window.setSize(1520, 1080);

    checkpoint('previewing an unsaved narration draft');
    assert(await evaluate("document.querySelector('.listen-button').disabled"));
    await setField('.scene-editor > textarea', '试听尚未提交的稿件。');
    await evaluate(
      "document.querySelector('.narration-preview audio').muted=true;document.querySelector('.listen-button').click()",
    );
    await ui(
      "document.querySelector('.narration-preview audio').currentTime > .1",
      'draft voice plays',
    );
    await evaluate("document.querySelector('.listen-button').click()");
    await ui(
      "document.querySelector('.listen-button').textContent.includes('继续')",
      'pause preview',
    );
    await setField('.listen-bar input', '0.65');
    await ui(
      "Math.abs(document.querySelector('.narration-preview audio').currentTime - .65) < .02",
      'seek preview',
    );
    await evaluate("document.querySelector('.listen-button').click()");
    await ui(
      "document.querySelector('.listen-button').textContent.includes('重播')",
      'resume until end',
    );
    await evaluate("document.querySelector('.listen-button').click()");
    await ui("!document.querySelector('.narration-preview audio').paused", 'replay narration');
    assert.equal(previewCalls, 1);
    assert.equal(project.script.scenes[2].narration, '');
    assert.equal(project.approval, null);
    await evaluate(
      "window.testOldAudio = document.querySelector('.narration-preview audio');document.querySelectorAll('.filmstrip button')[1].click()",
    );
    await ui(
      "window.testOldAudio.paused && !window.testOldAudio.hasAttribute('src') && !document.querySelector('.listen-bar')",
      'switching shots stops the old voice',
    );
    await evaluate("document.querySelectorAll('.filmstrip button')[2].click()");
    await evaluate(
      "document.querySelector('.narration-preview audio').muted=true; document.querySelector('.listen-button').click()",
    );
    await ui(
      "document.querySelector('.listen-bar')?.textContent.includes('复用配音')",
      'reuse cached preview',
    );
    const draftNarration = '这是在本机保留、稍后保存的操作解说。';
    await setField('textarea[aria-label="当前分镜解说词"]', draftNarration);
    await ui("!document.querySelector('.listen-bar')", 'editing narration invalidates the player');
    const draftCaption = 'Tutor 工作台\n第二屏';
    await evaluate("document.querySelector('.caption-editor button').click()");
    await ui('!!document.querySelector(".caption-editor textarea")', 'unlink captions');
    assert.equal(
      await evaluate('document.querySelector(".caption-editor textarea").value'),
      draftNarration,
    );
    await setField('.caption-editor textarea', draftCaption);
    await ui(
      "document.querySelector('.next-action button').textContent.includes('保存修改')",
      'primary action saves the draft',
    );
    await waitFor(
      async () =>
        (await studio.store.readDraft(project.id))?.script.scenes[2].caption_text === draftCaption,
      'project draft is saved to disk',
    );
    assert.equal(project.revision, 1);
    await evaluate("document.querySelector('.new-project-button').click()");
    await ui("!!document.querySelector('.video-dropzone')", 'navigate away from draft');
    await evaluate("document.querySelector('.project-list button').click()");
    await ui("!!document.querySelector('.filmstrip')", 'return to project');
    await evaluate("document.querySelectorAll('.filmstrip button')[2].click()");
    await ui(
      `document.querySelector('textarea[aria-label="当前分镜解说词"]').value === ${JSON.stringify(draftNarration)}`,
      'draft survives project navigation',
    );
    const oldId = project.id;
    await Promise.all(studio.store.draftWrites.values());
    studio.close();
    studio = await startServer({ dataDir: path.join(temp, 'projects'), account });
    studio.engine.provider = stubProvider;
    await window.loadURL(studio.url + '/');
    project = studio.store.get(oldId);
    await ui(
      "!!document.querySelector('.filmstrip')",
      'project restored on a different local port',
    );
    assert.equal(
      await evaluate("!!document.querySelector('.feature-guide')"),
      false,
      'guide dismissal persists on a new local port',
    );
    assert.equal(await evaluate("!!document.querySelector('.model-update-notice')"), false);
    await evaluate("document.querySelectorAll('.filmstrip button')[2].click()");
    await ui(
      `document.querySelector('textarea[aria-label="当前分镜解说词"]').value === ${JSON.stringify(draftNarration)}`,
      'draft survives app/server restart',
    );
    assert.equal(
      await evaluate('document.querySelector(".caption-editor textarea").value'),
      draftCaption,
    );
    await evaluate("document.querySelector('.caption-editor button').click()");
    await ui('!document.querySelector(".caption-editor textarea")', 'restore linked captions');
    await evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))",
    );
    await waitFor(() => project.revision === 2, 'keyboard save persists the script');
    await ui(
      "document.querySelector('.revision-label')?.textContent.includes('v2') && !document.querySelector('.next-action button').textContent.includes('保存修改')",
      'saved revision reaches the UI',
    );
    await ui(
      "document.querySelector('.filmstrip button[aria-current=true]')?.textContent.includes('横屏操作')",
      'save keeps the selected scene',
    );
    assert.equal(project.script.scenes[2].narration, draftNarration);
    assert(!Object.hasOwn(project.script.scenes[2], 'caption_text'));
    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find(button => button.textContent === 'JSON').click()",
    );
    await setField('.json-editor', '{invalid json');
    await evaluate('document.querySelector(\'button[aria-label="功能导览"]\').click()');
    await ui("!!document.querySelector('.feature-guide')", 'feature guide reopens during editing');
    await evaluate("document.querySelector('[data-guide-feature=chat]').click()");
    await ui(
      "!!document.querySelector('[data-guide-detail=chat]')",
      'feature cards contain concrete usage steps',
    );
    assert.equal(await evaluate("document.querySelectorAll('.guide-detail-steps li').length"), 3);
    await evaluate("document.querySelector('.guide-dismiss').click()");
    await ui("!document.querySelector('.feature-guide')", 'return from guide');
    assert.equal(
      await evaluate("document.querySelector('.json-editor').value"),
      '{invalid json',
      'guide preserves unsaved editor content',
    );
    await ui(
      "document.querySelector('.next-action button')?.textContent.includes('保存修改')",
      'invalid JSON is retained as a local draft',
    );
    await evaluate(
      "window.dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))",
    );
    await ui(
      "document.body.innerText.includes('JSON 格式不正确')",
      'invalid JSON is explained without losing the draft',
    );
    assert.equal(project.revision, 2);
    await setField('.json-editor', JSON.stringify(project.script, null, 2));

    await evaluate('document.querySelector(\'button[aria-label="功能导览"]\').click()');
    await ui("!!document.querySelector('[data-guide-feature=chat]')", 'reopen feature list');
    await evaluate("document.querySelector('[data-guide-feature=chat]').click()");
    await ui("!!document.querySelector('.guide-detail-examples button')", 'chat usage examples');
    await evaluate("document.querySelector('.guide-detail-examples button').click()");
    await ui(
      "!document.querySelector('.feature-guide') && document.querySelector('textarea[aria-label=\"修改剧本要求\"]').value.includes('解说再简短一些')",
      'usage example opens a chat draft',
    );
    assert.equal(project.revision, 2, 'guide examples do not submit an edit');
    assert.equal(project.job, null, 'guide examples do not start a model task');

    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find((button) => button.textContent === '视频').click()",
    );
    await ui(
      "document.querySelector('.large-video video')?.videoWidth === 320",
      'video panel initial source',
    );
    await evaluate(
      "(() => { const select = document.querySelector('select[aria-label=\"预览视频素材\"]'); select.value = 'v02'; select.dispatchEvent(new Event('change', { bubbles: true })); })()",
    );
    await ui(
      "document.querySelector('.large-video video')?.videoWidth === 180",
      'video panel source selection',
    );
    assert.match(await evaluate("document.querySelector('.large-video video').src"), /source=v02/);
    await evaluate("document.querySelector('.next-action button').click()");
    await ui("!!document.querySelector('.approval-dialog')", 'human approval is still required');
    await evaluate(
      "[...document.querySelectorAll('.approval-dialog button')].find(button => button.textContent.includes('我确认')).click()",
    );
    await ui(
      "!!document.querySelector('.failure-panel') && document.body.innerText.includes('语音服务暂时不可用')",
      'speech failure has an actionable retry',
    );
    assert.equal(project.approval.revision, 2);
    await evaluate(
      "[...document.querySelectorAll('.failure-panel button')].find(el=>el.textContent.includes('重试这一步')).click()",
    );
    await waitFor(
      () => project.status === 'done' && !project.job,
      'retry completes real video export',
    );
    assert.equal(speechCalls, 2);
    assert.equal(project.output.verification.passed, true);
    await fs.copyFile(project.output.path, path.join(artifacts, 'tutorial.mp4'));
    await frame(
      project.output.path,
      project.output.plan.scenes[2].offset + 0.5,
      path.join(artifacts, 'rendered-frame.png'),
    );
    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find(button => button.textContent === '视频').click()",
    );
    await ui("!!document.querySelector('.export-area')", 'successful output offers export files');
    await evaluate(
      "(() => { const video = document.querySelector('.large-video video'); video.muted = true; video.currentTime = 0; return video.play(); })()",
    );
    await ui(
      "document.querySelector('.large-video video').currentTime > 0.2 && document.querySelector('.large-video video').readyState >= 2",
      'exported video actually plays in Chromium',
    );
    await evaluate("document.querySelector('.large-video video').pause()");
    await capture('export.png');
    checkpoint('editing and exporting the full-length watermark');
    const previousOutput = project.output;
    await evaluate(
      "document.querySelector('.branding-project-bar [aria-label=框架与品牌]').click()",
    );
    await ui("!!document.querySelector('.branding-dialog')", 'advertising input opens');
    await evaluate(
      "document.querySelector('.branding-dialog [data-branding-section=ads]').click()",
    );
    await evaluate(
      "document.querySelector('.branding-dialog .branding-card:last-child .branding-toggle input').click()",
    );
    await setField('.branding-dialog input[placeholder^="例如：YAKCOOL"]', 'YAKCOOL · 教程水印');
    await ui(
      "!!document.querySelector('.watermark-preview-screen img') && document.querySelector('.watermark-preview-panel').getAttribute('aria-busy')==='false'",
      'shared renderer generates the watermarked preview',
    );
    const previewAspect = await evaluate(
      'document.querySelector(".watermark-preview-screen img").naturalWidth / document.querySelector(".watermark-preview-screen img").naturalHeight',
    );
    assert(
      Math.abs(
        previewAspect -
          previousOutput.verification.canvas.width / previousOutput.verification.canvas.height,
      ) < 0.01,
      'mixed-orientation preview uses the export canvas rather than the selected source orientation',
    );
    await capture('watermark-settings.png');
    await evaluate(
      "document.querySelector('.branding-dialog .dialog-footer button:last-child').click()",
    );
    await ui(
      "!document.querySelector('.branding-dialog') && document.querySelector('.revision-label').textContent.includes('v3')",
      'watermark settings save as a new revision',
    );
    assert.equal(project.approval, null);
    assert.equal(project.output.path, previousOutput.path);
    await evaluate("document.querySelector('.next-action button').click()");
    await ui(
      "document.querySelector('.approval-branding')?.textContent.includes('全屏平铺文字水印')",
      'approval includes advertising settings',
    );
    await evaluate(
      "[...document.querySelectorAll('.approval-dialog button')].find(button => button.textContent.includes('我确认')).click()",
    );
    await waitFor(
      () => project.status === 'done' && !project.job && project.output.revision === 3,
      'watermark-only export completes',
    );
    assert.equal(project.output.verification.branding.watermark, true);
    assert.equal(project.output.plan.branding.watermark.layout, 'tiled');
    assert.equal(project.output.plan.branding.watermark.opacity, 8);
    assert.equal(project.output.plan.branding.watermark.width, 14);
    assert.equal(project.output.plan.content_start, 0);
    assert.equal(project.output.plan.total_duration, previousOutput.plan.total_duration);
    assert.equal(speechCalls, 2, 'advertising changes reuse the narration cache');
    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find(button => button.textContent === '视频').click()",
    );
    await ui(
      "document.querySelector('.large-video video')?.readyState >= 2",
      'updated output loads',
    );
    assert.match(await evaluate("document.querySelector('.large-video video').src"), /[?]v=/);
    await evaluate(
      "(() => { const video=document.querySelector('.large-video video');video.muted=true;video.currentTime=0;return video.play(); })()",
    );
    await ui(
      "document.querySelector('.large-video video').currentTime > 0.2",
      'watermarked export plays in Chromium',
    );
    await evaluate("document.querySelector('.large-video video').pause()");
    await fs.copyFile(project.output.path, path.join(artifacts, 'tutorial-watermark.mp4'));
    await capture('watermark-export.png');

    checkpoint('editing subtitles at the playback position without changing the voice');
    const beforeCaption = project.output;
    const spoken = beforeCaption.plan.scenes[2];
    await evaluate(
      'document.querySelector(".large-video video").currentTime = ' + (spoken.audio_start + 0.2),
    );
    await ui(
      'document.querySelector(".playback-caption")?.textContent.includes(' +
        JSON.stringify(draftNarration) +
        ')',
      'caption track follows playback',
    );
    await evaluate('document.querySelector(".playback-caption button").click()');
    await ui('!!document.querySelector(".caption-editor textarea")', 'opens the speaking shot');
    assert.equal(
      await evaluate('document.querySelector(".scene-editor > textarea").value'),
      draftNarration,
    );
    const displayed = '屏幕上显示 Tutor 2.0，保留原来的配音。';
    await evaluate(
      "document.querySelector('.narration-preview audio').muted=true;document.querySelector('.listen-button').click()",
    );
    await ui(
      "document.querySelector('.listen-bar')?.textContent.includes('复用配音')",
      'preview existing production voice',
    );
    await setField('.caption-editor textarea', displayed);
    assert(await evaluate("!!document.querySelector('.listen-bar')"));
    assert.equal(previewCalls, 1, 'caption edits keep the same audio');
    await ui(
      "document.querySelector('.next-action button').textContent.includes('保存修改')",
      'caption is editable',
    );
    await capture('caption-editor.png');
    await evaluate("document.querySelector('.next-action button').click()");
    await waitFor(() => project.revision === 4, 'caption revision saved');
    assert.equal(project.approval, null);
    assert.equal(project.output.path, beforeCaption.path);
    assert.equal(project.script.scenes[2].caption_text, displayed);
    assert.equal(project.script.scenes[2].narration, draftNarration);
    await ui(
      "document.querySelector('.next-action button').textContent.includes('审核并制作')",
      'caption change requires review',
    );
    await evaluate("document.querySelector('.next-action button').click()");
    await ui('!!document.querySelector(".approval-captions")', 'review compares both versions');
    await evaluate('document.querySelector(".approval-captions summary").click()');
    await ui(
      'document.querySelector(".approval-captions").innerText.includes(' +
        JSON.stringify(displayed) +
        ')',
      'review shows actual captions',
    );
    await capture('caption-review.png');
    await evaluate(
      "[...document.querySelectorAll('.approval-dialog button')].find(button => button.textContent.includes('我确认')).click()",
    );
    await waitFor(
      () => project.status === 'done' && !project.job && project.output.revision === 4,
      'independent subtitle export completes',
    );
    assert.equal(speechCalls, 2, 'changing subtitles makes no speech requests');
    assert.deepEqual(
      await fs.readFile(path.join(project.output.dir, 'narration.wav')),
      await fs.readFile(path.join(beforeCaption.dir, 'narration.wav')),
    );
    const encodedAudio = async (file) =>
      (
        await run(FFMPEG, [
          '-v',
          'error',
          '-i',
          file,
          '-map',
          '0:a:0',
          '-c:a',
          'copy',
          '-f',
          'adts',
          '-',
        ])
      ).stdout;
    const previousAudio = await encodedAudio(beforeCaption.path);
    assert(previousAudio.length > 0);
    assert.deepEqual(await encodedAudio(project.output.path), previousAudio);
    const captionSrt = await fs.readFile(path.join(project.output.dir, 'subtitles.srt'), 'utf8');
    assert(captionSrt.includes(displayed) && !captionSrt.includes(draftNarration));
    assert.equal(project.output.plan.total_duration, beforeCaption.plan.total_duration);
    await fs.copyFile(project.output.path, path.join(artifacts, 'tutorial-captions.mp4'));
    await fs.writeFile(path.join(artifacts, 'subtitles.srt'), captionSrt);
    await frame(
      project.output.path,
      spoken.audio_start + 0.2,
      path.join(artifacts, 'caption-frame.png'),
    );
    await evaluate(
      "[...document.querySelectorAll('[role=tab]')].find(button => button.textContent === '剧本').click()",
    );
    await evaluate("document.querySelectorAll('.filmstrip button')[1].click()");
    await evaluate("document.querySelector('.caption-editor button').click()");
    await ui('!!document.querySelector(".caption-editor textarea")', 'edit a silent scene');
    await setField('.caption-editor textarea', '  ');
    await evaluate("document.querySelector('.next-action button').click()");
    await ui(
      "!document.querySelector('.caption-editor textarea') && !document.querySelector('.next-action button').textContent.includes('保存修改')",
      'saving a blank caption restores follow mode even when the script hash is unchanged',
    );
    assert(!Object.hasOwn(project.script.scenes[1], 'caption_text'));
    await evaluate("document.querySelector('.new-project-button').click()");
    await ui("!!document.querySelector('.video-dropzone')", 'prepare another project');
    await evaluate("document.querySelector('.video-dropzone').click()");
    await ui("!document.querySelector('.start-button').disabled", 'second import preflight');
    holdAnalysis = true;
    await evaluate("document.querySelector('.start-button').click()");
    await ui(
      "document.querySelector('.next-action button')?.textContent.includes('停止任务')",
      'running preparation can be stopped',
    );
    await evaluate("document.querySelector('.next-action button').click()");
    await ui(
      "document.querySelector('.failure-panel')?.textContent.includes('任务已取消')",
      'cancelled task can continue',
    );
    holdAnalysis = false;
    await evaluate(
      "[...document.querySelectorAll('.failure-panel button')].find(el=>el.textContent.includes('继续任务')).click()",
    );
    await waitFor(
      () => [...studio.store.projects.values()].filter((p) => p.script && !p.job).length === 2,
      'resume cancelled preparation',
    );
    await ui("!!document.querySelector('.yakcool-account-card')", 'account balance is visible');
    const pageText = await evaluate('document.body.innerText');
    assert(pageText.includes('¥12.50'));
    assert(!/Token|成本记录|估算 ¥|API Key/.test(pageText));
    await evaluate('document.querySelector(\'button[aria-label="模型与制作设置"]\').click()');
    await ui("!!document.querySelector('.managed-settings')", 'managed model settings');
    assert.equal(await evaluate("document.querySelectorAll('input[type=password]').length"), 0);
    assert(
      !(await evaluate("document.querySelector('.model-dialog').innerText.includes('API Key')")),
    );
    await capture('yakcool-settings.png');
    await evaluate("document.querySelector('.model-dialog [data-slot=dialog-close]').click()");
    await evaluate('document.querySelector(\'button[aria-label="退出 YAKCOOL 账户"]\').click()');
    await ui("!!document.querySelector('.yakcool-login-screen')", 'logout returns to login gate');
    assert.equal((await fetch(studio.url + '/api/projects')).status, 401);
    assert.deepEqual(exceptions, []);
    const report = {
      passed: true,
      platform: process.platform,
      checks: [
        'multi-select',
        'disk-backed multi-file drop',
        'deduplication',
        'reorder/remove',
        'joint script',
        'source-specific thumbnails',
        'scene preview',
        'video source picker',
        'corrupt files and mixed drops',
        'duration preflight',
        'YAKCOOL login required before use',
        'one-time model policy confirmation',
        'searchable model selection with keyboard autocomplete',
        'blocked model cannot be selected',
        'model confirmation persists across restarts',
        'human review resolution',
        'project draft recovery across local ports',
        'keyboard save',
        'invalid JSON recovery',
        'failed speech retry',
        'preview draft narration, pause, scrub, resume, replay and stop on scene or text change',
        'caption changes retain the exact production voice in the player',
        'real video export',
        'cancel and resume',
        'small-window import and editing',
        'export playback in Chromium',
        'advertising settings revoke approval and preserve the previous output',
        'watermark-only export reuses speech and plays in Chromium',
        'edit the playing caption, compare voice and subtitle, preserve exact narration samples',
        'first-launch feature Bento persists across restarts and preserves editor drafts',
        'balance without spending telemetry',
        'manual balance refresh',
        'no manual or downloadable keys',
        'logout blocks protected APIs',
      ],
      projectSources: project.sources.length,
      screenshots: artifacts,
      exportedDuration: project.output.verification.duration,
    };
    await fs.writeFile(path.join(artifacts, 'report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.stack);
    if (window && !window.isDestroyed()) {
      console.error(await evaluate('document.body.innerText.slice(-3000)'));
      await fs.writeFile(
        path.join(artifacts, 'failure.png'),
        (await window.webContents.capturePage()).toPNG(),
      );
    }
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
    window?.destroy();
    studio?.close();
    try {
      if (temp && path.dirname(path.resolve(temp)) === path.resolve(os.tmpdir()))
        await fs.rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      console.error('Temporary fixture cleanup: ' + error.code);
    } finally {
      app.exit(process.exitCode || 0);
    }
  }
});
