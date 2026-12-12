const fs = require('node:fs/promises'),
  path = require('node:path'),
  crypto = require('node:crypto'),
  { EventEmitter } = require('node:events');
const { Provider } = require('./provider.cjs'),
  media = require('./media.cjs'),
  {
    normalizeScript,
    narrationText,
    revise,
    approve,
    requireApproval,
    scriptHash,
  } = require('./script.cjs'),
  prompts = require('./prompts.cjs'),
  { render } = require('./render.cjs');
const { projectSources, sourceManifest } = require('./sources.cjs');
const { managedConfig } = require('./managed-config.cjs');
const { parseReferences, saveReferences } = require('./references.cjs');
const { advancePercent } = require('./progress.mjs');
const { voiceKey, cachedVoice } = require('./narration.cjs');

// Model responses can omit optional fields. Only carry independent text across
// the same shot, never by array position when an edit reorders source clips.
function modelScript(input, sources, previous, audit = false) {
  const script = normalizeScript(input, sources);
  const prior = new Map(previous.scenes.map((s) => [s.id, s]));
  for (const scene of script.scenes) {
    const old = prior.get(scene.id);
    if (!old?.caption_text || old.kind !== scene.kind) continue;
    const sourceId =
      old.source_id ?? (old.kind !== 'title' && sources.length === 1 ? sources[0].id : null);
    if (sourceId === scene.source_id && (audit || !scene.caption_text))
      scene.caption_text = old.caption_text;
  }
  return script;
}

function withoutCaptions(script) {
  return JSON.stringify(script, (key, value) => (key === 'caption_text' ? undefined : value));
}

class Engine extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.controllers = new Map();
  }
  publish(p, patch = {}) {
    const percent = advancePercent(patch.percent, p.progress?.percent);
    p.progress = { ...p.progress, ...patch, percent };
    p.stateVersion = (p.stateVersion || 0) + 1;
    this.emit('project', this.store.public(p));
  }
  async record(p, r) {
    p.usage.push(r);
    await this.store.save(p);
    this.publish(p);
  }
  provider(p, config) {
    return new Provider(
      config,
      this.store.account.credentials(),
      (r) => this.record(p, r),
      (patch) => this.publish(p, patch),
    );
  }
  async task(id, label, fn) {
    await this.store.account.requireLogin({ fresh: true });
    this.store.requireModelConfirmation();
    const p = this.store.get(id);
    if (p.job) throw Error('该项目已有任务在运行');
    this.cancel(id); // Stop a pending preview before a project job takes over.
    const controller = new AbortController(),
      config = managedConfig(this.store.config, this.store.account.gateway),
      startedAt = new Date().toISOString();
    const taskId = crypto.randomUUID();
    p.job = { id: taskId, label, startedAt };
    p.status = 'working';
    p.error = null;
    p.failedTask = null;
    p.failure = null;
    p.progress = { taskId, stage: label, percent: 0, streamText: '', streamEstimate: 0 };
    if (label === '生成并校对剧本' || label === '按要求修改剧本') p.approval = null;
    this.controllers.set(id, controller);
    this.publish(p);
    try {
      await this.store.save(p);
      await fn(p, config, controller.signal);
      p.job = null;
      this.publish(p);
      await this.store.save(p);
    } catch (error) {
      p.failure = {
        task: label,
        stage: p.progress.stage,
        startedAt,
        at: new Date().toISOString(),
        cancelled: controller.signal.aborted,
        details: error.details ? JSON.parse(this.redact(JSON.stringify(error.details))) : null,
      };
      p.job = null;
      p.error = this.redact(error.message);
      p.failedTask = {
        action:
          label === '生成旁白与视频' ? 'render' : label === '按要求修改剧本' ? 'edit' : 'prepare',
        message:
          label === '按要求修改剧本'
            ? p.chat.findLast((message) => message.role === 'user')?.text
            : undefined,
        cancelled: controller.signal.aborted,
      };
      p.status = p.script ? 'review' : 'draft';
      if (label === '生成旁白与视频') {
        try {
          requireApproval(p);
          p.status = 'approved';
        } catch {}
      }
      p.progress.stage = controller.signal.aborted ? '已取消' : '任务失败';
      this.publish(p);
      await this.store.save(p);
      throw Error(p.error);
    } finally {
      this.controllers.delete(id);
    }
    return p;
  }
  redact(text) {
    return this.store.account.redact(text);
  }
  cancel(id) {
    this.controllers.get(id)?.abort();
  }
  async videoContent(p, signal, source = projectSources(p)[0], index = 0, count = 1) {
    const dir = this.store.dir(p.id),
      file = path.join(dir, 'analysis-' + source.id + '-' + source.hash + '.mp4');
    let bytes;
    try {
      bytes = await fs.readFile(file);
    } catch {
      const temporary = file + '.tmp.mp4';
      try {
        bytes = await media.analysisVideo(source.path, temporary, signal, (r) =>
          this.publish(p, {
            percent: ((index + r * 0.3) / count) * 43,
            stage: '压缩分析视频 ' + source.name,
          }),
        );
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    }
    if (bytes.length > this.store.config.limits.maxAnalysisBytes)
      throw Error('分析视频过大，请缩短素材后重试：' + source.name);
    return {
      type: 'video_url',
      video_url: { url: 'data:video/mp4;base64,' + bytes.toString('base64'), fps: 2 },
    };
  }
  async keepVersion(p, stage, value) {
    const file = stage + '-' + Date.now() + '.json';
    await fs.writeFile(path.join(this.store.dir(p.id), file), JSON.stringify(value, null, 2));
    p.history.push({ stage, file, at: new Date().toISOString(), script: value.script || value });
  }
  async audit(p, provider, script, signal, images = []) {
    const sources = projectSources(p);
    const issues = [],
      corrections = [],
      summaries = [];
    let corrected = script;
    for (const [index, source] of sources.entries()) {
      const scenes = corrected.scenes.filter((s) => s.source_id === source.id);
      if (sources.length > 1 && !scenes.length) continue;
      const video = await this.videoContent(p, signal, source);
      this.publish(p, {
        percent: 72 + (index / sources.length) * 26,
        stage: 'Omni 校对 ' + source.name,
        streamText: '',
        streamEstimate: 0,
      });
      const partial = sources.length > 1 ? { ...corrected, scenes } : corrected;
      const result = await provider.json(
        'vision',
        '剧本视觉校对 · ' + source.id,
        [
          { role: 'system', content: prompts.RULES || '只根据可验证的画面和知识修订剧本。' },
          {
            role: 'user',
            content: [
              video,
              {
                type: 'text',
                text: prompts.reviewPrompt(
                  partial,
                  sourceManifest(p),
                  p.knowledge,
                  source.id,
                  sources.length > 1,
                ),
              },
              ...images.map((image) => ({ type: 'image_url', image_url: { url: image.dataUrl } })),
              ...(images.length
                ? [
                    {
                      type: 'text',
                      text: '附图是用户的修改参考。原片操作与时间范围仍以录像为准，不要根据附图虚构原片中没有发生的操作。',
                    },
                  ]
                : []),
            ],
          },
        ],
        signal,
      );
      if (sources.length === 1) corrected = modelScript(result.value, sources, corrected, true);
      else {
        const reviewed = (result.value.script || result.value).scenes;
        const expected = new Set(scenes.map((s) => s.id));
        if (
          !Array.isArray(reviewed) ||
          reviewed.length !== expected.size ||
          new Set(reviewed.map((s) => s.id)).size !== expected.size ||
          reviewed.some((s) => !expected.has(s.id) || s.source_id !== source.id)
        )
          throw Error('视频校对必须保留当前素材的分镜 ID 和 source_id');
        const replacements = new Map(reviewed.map((s) => [s.id, s]));
        corrected = modelScript(
          { ...corrected, scenes: corrected.scenes.map((s) => replacements.get(s.id) || s) },
          sources,
          corrected,
          true,
        );
      }
      issues.push(
        ...(Array.isArray(result.value.issues)
          ? result.value.issues.map((issue) => ({
              scene: String(issue?.scene || ''),
              severity: issue?.severity === 'blocking' ? 'blocking' : 'warning',
              message: String(issue?.message || ''),
              source_id: source.id,
            }))
          : []),
      );
      summaries.push(source.name + '：' + String(result.value.summary || '完成视觉校对'));
      if (Array.isArray(result.value.corrections))
        corrections.push(
          ...result.value.corrections.map((item) => ({ ...item, source_id: source.id })),
        );
    }
    p.review = {
      issues,
      corrections,
      summary: summaries.join('\n'),
      at: new Date().toISOString(),
    };
    await this.keepVersion(p, 'audit', { script: corrected, ...p.review });
    return corrected;
  }
  async prepare(id) {
    return this.task(id, '生成并校对剧本', async (p, config, signal) => {
      p.approval = null;
      const provider = this.provider(p, config),
        sources = projectSources(p),
        drafts = [];
      for (const [index, source] of sources.entries()) {
        const video = await this.videoContent(p, signal, source, index, sources.length);
        this.publish(p, {
          percent: ((index + 0.3) / sources.length) * 43,
          stage: 'Omni 分析素材 ' + (index + 1) + ' / ' + sources.length + ' · ' + source.name,
          streamText: '',
          streamEstimate: 0,
        });
        const draft = await provider.json(
          'vision',
          '视频分析与初稿 · ' + source.id,
          [
            {
              role: 'user',
              content: [
                video,
                {
                  type: 'text',
                  text: prompts.draftPrompt(
                    sourceManifest(p).filter((s) => s.source_id === source.id),
                    p.knowledge,
                  ),
                },
              ],
            },
          ],
          signal,
        );
        drafts.push({ source_id: source.id, script: normalizeScript(draft.value, [source]) });
      }
      const initial = sources.length === 1 ? drafts[0].script : { drafts };
      await this.keepVersion(p, 'initial', initial);
      this.publish(p, {
        percent: 43,
        stage: sources.length > 1 ? '剧本模型联合编排多视频剪辑脚本' : '剧本模型修订表达与知识问题',
        streamText: '',
        streamEstimate: 0,
      });
      const edited = await provider.json(
        'editor',
        '剧本模型修订',
        [
          {
            role: 'user',
            content: prompts.editPrompt(
              initial,
              p.knowledge,
              '综合所有素材初稿，纠正知识和表达，组织为一份连贯的教程剪辑脚本。可跨素材选择、重排片段并删除重复步骤，保留各片段的 source_id 和片内时间，不要求用完每段素材。',
              sourceManifest(p),
            ),
          },
        ],
        signal,
      );
      const revised = normalizeScript(edited.value, sources);
      await this.keepVersion(p, 'max', revised);
      const final = await this.audit(p, provider, revised, signal);
      revise(p, final);
      p.title = final.title;
      p.chat.push({
        role: 'assistant',
        text: '初稿、剧本模型修订和 Omni 视频校对已完成。请检查右侧剧本，确认后再生成视频。',
        at: new Date().toISOString(),
      });
      await fs.writeFile(
        path.join(this.store.dir(p.id), 'script.json'),
        JSON.stringify(final, null, 2),
      );
      this.publish(p, { percent: 100, stage: '等待人工确认', streamText: '', streamEstimate: 0 });
    });
  }
  async edit(id, request, input = []) {
    const p = this.store.get(id);
    if (!p.script) throw Error('请先生成剧本');
    const images = parseReferences(input);
    request = String(request || '').trim();
    if (!request && !images.length) throw Error('请输入修改要求或添加参考图片');
    request ||= '请参考附图检查并修改当前剧本，保持实际操作与时间范围准确。';
    return this.task(id, '按要求修改剧本', async (p, config, signal) => {
      p.approval = null;
      const attachments = await saveReferences(this.store.dir(p.id), images);
      p.chat.push({ role: 'user', text: request, attachments, at: new Date().toISOString() });
      const provider = this.provider(p, config);
      let instruction = request;
      if (images.length) {
        this.publish(p, {
          percent: 12,
          stage: 'Omni 理解修改参考图',
          streamText: '',
          streamEstimate: 0,
        });
        const reference = await provider.json(
          'vision',
          '参考图片理解',
          [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text:
                    '用户修改要求：' +
                    request +
                    '\n请理解附图中的修改参考，以 JSON 返回 summary（图片内容摘要）和 changes（与修改要求相关的建议数组）。不要虚构视频中没有发生的操作。',
                },
                ...images.map((image) => ({
                  type: 'image_url',
                  image_url: { url: image.dataUrl },
                })),
              ],
            },
          ],
          signal,
        );
        instruction += '\nOmni 对参考图片的理解：\n' + JSON.stringify(reference.value);
      }
      this.publish(p, {
        percent: 20,
        stage: '改稿模型按你的要求改写',
        streamText: '',
        streamEstimate: 0,
      });
      const edited = await provider.json(
        'editor',
        '对话修改剧本',
        [
          {
            role: 'user',
            content: prompts.editPrompt(p.script, p.knowledge, instruction, sourceManifest(p)),
          },
        ],
        signal,
      );
      const revised = modelScript(edited.value, projectSources(p), p.script);
      await this.keepVersion(p, 'max-edit', revised);
      const final = await this.audit(p, provider, revised, signal, images);
      revise(p, final);
      p.title = final.title;
      p.chat.push({
        role: 'assistant',
        text: '已按要求更新，Omni 已对照视频复核。现在是第 ' + p.revision + ' 版，需要重新确认。',
        at: new Date().toISOString(),
      });
      await fs.writeFile(
        path.join(this.store.dir(p.id), 'script.json'),
        JSON.stringify(final, null, 2),
      );
      this.publish(p, { percent: 100, stage: '等待人工确认', streamText: '', streamEstimate: 0 });
    });
  }
  async saveScript(id, input) {
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束');
    const script = normalizeScript(input, projectSources(p));
    // A display-only correction cannot resolve an existing visual review finding.
    const keepReview = p.review && withoutCaptions(p.script) === withoutCaptions(script);
    await this.keepVersion(p, 'manual', script);
    revise(p, script);
    p.title = script.title;
    if (!keepReview) {
      p.review = {
        issues: [],
        summary: '人工直接编辑，内容需人工确认。',
        at: new Date().toISOString(),
      };
    }
    await fs.writeFile(
      path.join(this.store.dir(p.id), 'script.json'),
      JSON.stringify(script, null, 2),
    );
    await this.store.save(p);
    this.publish(p, { stage: '人工编辑已保存，请重新确认' });
    return p;
  }
  async saveBranding(id, value, revision) {
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束后修改框架与品牌设置');
    const before = p.revision;
    if (revision != null && revision !== before)
      throw Error('项目已更新，请重新打开框架与品牌设置');
    const branding = await require('./branding.cjs').importBranding(value, this.store.dir(id));
    const nextOptions = require('./header-options.mjs').applyHeaderVisibility(
      p.exportOptions,
      value?.header,
    );
    const style = await require('./header-brand.cjs').prepareHeaderStyle(
      this.store.config.style,
      branding.header,
      branding.frame?.surfaces,
    );
    require('./frame-layout.cjs').frameLayout(p.info, style, nextOptions);
    if (p.job || p.revision !== before) throw Error('项目已更新，请重新打开框架与品牌设置');
    p.branding = branding;
    if (nextOptions) p.exportOptions = nextOptions;
    p.revision += 1;
    p.approval = null;
    p.status = p.script ? 'review' : 'draft';
    await this.store.save(p);
    this.publish(p, { stage: '框架与品牌设置已保存，请重新审核制作' });
    return p;
  }
  async saveExportOptions(id, value, revision) {
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束后调整导出比例');
    if (revision !== p.revision) throw Error('项目已更新，请重新打开导出比例设置');
    const next = require('./export-options.mjs').normalizeExportOptions(value);
    const { exportHash, frameLayout } = require('./frame-layout.cjs');
    const style = await require('./header-brand.cjs').prepareHeaderStyle(
      this.store.config.style,
      p.branding?.header,
      p.branding?.frame?.surfaces,
    );
    frameLayout(p.info, style, next);
    if (p.job || revision !== p.revision) throw Error('项目已更新，请重新打开导出比例设置');
    if (exportHash(next) === exportHash(p.exportOptions)) return p;
    p.exportOptions = next;
    p.revision += 1;
    p.approval = null;
    p.status = p.script ? 'review' : 'draft';
    await this.store.save(p);
    this.publish(p, { stage: '导出画布已保存，请重新审核制作' });
    return p;
  }
  async saveCover(id, value, revision, coverRevision) {
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束后修改封面');
    if (revision !== p.revision || coverRevision !== (p.coverRevision || 0))
      throw Error('项目或封面已更新，请重新打开封面设置');
    const previousProgress = { ...p.progress },
      controller = new AbortController();
    this.cancel(id);
    let dir;
    p.job = { id: crypto.randomUUID(), label: '更新视频封面', startedAt: new Date().toISOString() };
    this.controllers.set(id, controller);
    this.publish(p, { stage: '生成并写入视频封面' });
    try {
      const tools = require('./cover.cjs');
      const cover = await tools.importCover(value, this.store.dir(id));
      let output = p.output;
      if (output) {
        dir = path.join(this.store.dir(id), 'output-cover-' + crypto.randomUUID());
        await fs.mkdir(dir);
        for (const file of [
          'subtitles.srt',
          'script.json',
          'edit-plan.json',
          'verification.json',
          'approval.json',
          'narration.wav',
          'config.json',
        ]) {
          try {
            await fs.copyFile(path.join(output.dir, file), path.join(dir, file));
          } catch (e) {
            if (e.code !== 'ENOENT') throw e;
          }
        }
        const context = await tools.coverContext(p, this.store.config);
        const summary = await tools.writeCover({
          source: output.path,
          target: path.join(dir, 'tutorial.mp4'),
          dir,
          value: cover,
          signal: controller.signal,
          ...context,
        });
        const verification = { ...output.verification, cover: summary };
        await fs.writeFile(
          path.join(dir, 'verification.json'),
          JSON.stringify(verification, null, 2),
        );
        output = {
          ...output,
          dir,
          path: path.join(dir, 'tutorial.mp4'),
          cover: summary,
          coverContext: context,
          verification,
          coverUpdatedAt: new Date().toISOString(),
        };
      }
      if (controller.signal.aborted) throw Error('封面更新已取消');
      const previous = { cover: p.cover, coverRevision: p.coverRevision, output: p.output };
      Object.assign(p, { cover, coverRevision: (p.coverRevision || 0) + 1, output });
      try {
        await this.store.save({ ...p, job: null });
      } catch (e) {
        Object.assign(p, previous);
        throw e;
      }
      dir = null;
      this.publish(p, {
        ...previousProgress,
        stage: output ? '封面已更新，视频时长与字幕保持一致' : '封面设置已保存，制作时自动应用',
      });
      return p;
    } catch (error) {
      this.publish(p, previousProgress);
      throw error;
    } finally {
      p.job = null;
      this.controllers.delete(id);
      if (dir) await fs.rm(dir, { recursive: true, force: true });
      this.publish(p);
    }
  }
  async confirm(id, hash, revision, expectedBrandingHash, expectedExportHash) {
    const p = this.store.get(id);
    if (revision != null && revision !== p.revision) throw Error('项目已更新，请重新审核当前版本');
    const { brandingHash } = require('./branding.cjs');
    const currentBrandingHash = brandingHash(p.branding);
    if (
      expectedBrandingHash !== currentBrandingHash &&
      (expectedBrandingHash != null || currentBrandingHash !== brandingHash())
    )
      throw Error('框架、广告或水印已更新，请重新打开审核窗口核对');
    const { exportHash } = require('./frame-layout.cjs');
    const currentExportHash = exportHash(p.exportOptions);
    if (
      expectedExportHash !== currentExportHash &&
      (expectedExportHash != null || currentExportHash !== exportHash())
    )
      throw Error('导出画布已更新，请重新打开审核窗口核对');
    approve(p, hash);
    await this.store.save(p);
    this.publish(p, { stage: '脚本已人工确认' });
    return p;
  }
  async resolveIssue(id, index, expectedHash) {
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束');
    if (!p.script || scriptHash(p.script) !== expectedHash)
      throw Error('剧本已更新，请重新核对当前版本');
    if (!Number.isInteger(index) || !p.review?.issues?.[index]) throw Error('复核问题不存在');
    Object.assign(p.review.issues[index], {
      resolved: true,
      resolvedAt: new Date().toISOString(),
      resolvedBy: 'human',
    });
    p.approval = null;
    p.status = 'review';
    await this.store.save(p);
    this.publish(p, { stage: '问题已由你核对，确认剧本后即可制作' });
    return p;
  }
  // Both auditioning and rendering consume the same normalized audio. Only a
  // deliberate request for a single shot may use text from an unsaved draft.
  async narrationClip(p, config, scene, signal, { preview = false, onLookup } = {}) {
    const dir = path.join(this.store.dir(p.id), 'voices');
    const key = voiceKey(scene.narration, config.roles.speech, config.speech);
    await fs.mkdir(dir, { recursive: true });
    const cached = await cachedVoice(dir, key, p.output, scene, signal);
    signal.throwIfAborted();
    onLookup?.(!!cached);
    if (cached) return { key, reused: true, audio: cached };
    if (preview) await this.store.account.requireLogin({ fresh: true });
    signal.throwIfAborted();
    const stage = (preview ? '试听 ' : '旁白 ') + scene.id;
    const bytes = await this.provider(p, config).speech(scene.narration, stage, signal);
    signal.throwIfAborted();
    const audio = await media.normalizedAudio(bytes, dir, key, signal);
    return { key, reused: false, audio };
  }
  async previewNarration(id, { sceneId, narration }, requestSignal) {
    await this.store.account.requireLogin();
    this.store.requireModelConfirmation();
    const p = this.store.get(id);
    if (p.job) throw Error('请等待当前任务结束后试听');
    if (!p.script?.scenes.some((scene) => scene.id === sceneId))
      throw Error('分镜不存在，请重新选择');
    const text = narrationText(narration);
    if (!text) throw Error('请先填写本段解说词');
    const config = managedConfig(this.store.config, this.store.account.gateway);
    const controller = new AbortController();
    const signal = requestSignal
      ? AbortSignal.any([controller.signal, requestSignal])
      : controller.signal;
    signal.throwIfAborted();
    if (this.controllers.has(id))
      throw Object.assign(Error('正在生成试听，请稍后再试'), { status: 409 });
    this.controllers.set(id, controller);
    try {
      const { key, reused, audio } = await this.narrationClip(
        p,
        config,
        { id: sceneId, narration: text },
        signal,
        { preview: true },
      );
      signal.throwIfAborted();
      return { key, reused, duration: audio.duration };
    } finally {
      if (this.controllers.get(id) === controller) this.controllers.delete(id);
    }
  }
  async generate(id) {
    requireApproval(this.store.get(id));
    return this.task(id, '生成旁白与视频', async (p, config, signal) => {
      requireApproval(p);
      const sources = projectSources(p);
      normalizeScript(p.script, sources);
      for (const source of sources)
        if (source.hash && (await require('./store.cjs').hashFile(source.path)) !== source.hash) {
          p.approval = null;
          throw Error('原始素材已变更，请重新导入和确认：' + source.name);
        }
      await require('./branding.cjs').verifyBranding(p.branding);
      await require('./cover.cjs').verifyCover(p.cover);
      const dir = path.join(this.store.dir(id), 'output-r' + p.revision);
      await fs.mkdir(dir, { recursive: true });
      const audio = [];
      const voice =
        { 'longanlang_v3.1': '沉稳男声', 'xuyanchu_v3.1': '解说女声' }[config.speech.voice] ||
        config.speech.voice;
      const count = p.script.scenes.filter((s) => s.narration).length;
      let done = 0;
      for (let i = 0; i < p.script.scenes.length; i++) {
        const s = p.script.scenes[i];
        if (!s.narration) {
          audio.push(null);
          continue;
        }
        const clip = await this.narrationClip(p, config, s, signal, {
          onLookup: (reused) =>
            this.publish(p, {
              percent: (done / count) * 32,
              stage: (reused ? '复用原配音 ' : voice + '配音 ') + (done + 1) + ' / ' + count,
              streamText: '',
              streamEstimate: 0,
            }),
        });
        audio.push(clip.audio);
        done++;
      }
      await fs.writeFile(path.join(dir, 'script.json'), JSON.stringify(p.script, null, 2));
      await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
      await fs.writeFile(path.join(dir, 'approval.json'), JSON.stringify(p.approval, null, 2));
      const result = await render({
        source: p.source,
        sources,
        info: p.info,
        script: p.script,
        audio,
        branding: p.branding,
        cover: p.cover,
        exportOptions: p.exportOptions,
        config,
        dir,
        signal,
        progress: (r, stage) => this.publish(p, { percent: 32 + r * 68, stage }),
      });
      p.output = {
        dir,
        path: result.output,
        revision: p.revision,
        verification: result.verification,
        plan: result.plan,
        completedAt: new Date().toISOString(),
        cover: result.cover,
        coverContext: {
          script: { title: p.script.title, chapters: p.script.chapters },
          info: p.info,
          style: config.style,
          branding: p.branding,
          exportOptions: p.exportOptions,
          canvas: result.verification.canvas,
        },
      };
      p.status = 'done';
      this.publish(p, { percent: 100, stage: '视频和文件已保存' });
    });
  }
}
module.exports = { Engine };
