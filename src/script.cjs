const crypto = require('node:crypto');
const { projectSources, sourceIdentities } = require('./sources.cjs');
const { brandingHash } = require('./branding.cjs');
const { exportHash } = require('./frame-layout.cjs');
function parseJson(text) {
  const clean = String(text)
    .trim()
    .replace(/^\x60{3}(?:json)?\s*/i, '')
    .replace(/\s*\x60{3}$/, '');
  try {
    return JSON.parse(clean);
  } catch {
    const start = clean.indexOf('{'),
      end = clean.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(clean.slice(start, end + 1));
    throw Error('模型没有返回有效 JSON');
  }
}
function narrationText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > 500) throw Error('单段旁白过长，请拆分');
  return text;
}
function normalizeScript(input, videoDuration) {
  const sources = Array.isArray(videoDuration) ? videoDuration : null;
  const d = structuredClone(input.script || input);
  if (typeof d.title !== 'string' || !d.title.trim()) throw Error('缺少教程标题');
  if (
    !Array.isArray(d.chapters) ||
    d.chapters.length < 1 ||
    d.chapters.length > 5 ||
    d.chapters.some((x) => typeof x !== 'string')
  )
    throw Error('章节必须为 1 到 5 个标题');
  if (!Array.isArray(d.scenes) || !d.scenes.length || d.scenes.length > 100)
    throw Error('场景数量无效');
  const ids = new Set();
  let chapter = -1;
  const time = (v, label, duration, allowEnd = true) => {
    if (!Number.isFinite(v) || v < 0 || (allowEnd ? v > duration : v >= duration))
      throw Error(label + ' 超出视频范围');
    return v;
  };
  d.scenes = d.scenes.map((s, i) => {
    if (!['title', 'action', 'observe'].includes(s.kind)) throw Error('场景类型无效');
    if (
      !Number.isInteger(s.chapter) ||
      s.chapter < chapter ||
      s.chapter >= d.chapters.length ||
      s.chapter < 0
    )
      throw Error('章节顺序无效');
    chapter = s.chapter;
    const id = s.id || 's' + String(i + 1).padStart(2, '0');
    if (ids.has(id)) throw Error('场景 ID 重复');
    ids.add(id);
    const mode =
      s.kind === 'title'
        ? 'static'
        : s.motion_mode || (s.source_start == null ? 'freeze' : 'normal');
    if (
      !['static', 'normal', 'compress', 'freeze'].includes(mode) ||
      (mode === 'static' && s.kind !== 'title')
    )
      throw Error('画面运动模式无效');
    let sourceId = null,
      duration = videoDuration;
    if (s.kind !== 'title' && sources) {
      sourceId = s.source_id ?? (sources.length === 1 ? sources[0].id : null);
      const source = sources.find((item) => item.id === sourceId);
      if (!source) throw Error('分镜必须指定有效的视频素材 source_id：' + id);
      duration = source.info.duration;
    }
    let start = null,
      end = null,
      freeze = null,
      hold = null;
    if (mode === 'freeze') freeze = time(s.freeze_at, '定格时间', duration, false);
    if (mode === 'normal' || mode === 'compress') {
      start = time(s.source_start, '片段开始', duration);
      end = time(s.source_end, '片段结束', duration);
      if (end <= start || end - start < 0.1) throw Error('片段结束必须晚于开始');
      hold =
        s.hold_at == null
          ? Math.max(start, end - 1 / 30)
          : time(s.hold_at, '讲解定格时间', duration);
      if (hold < start || hold > end) throw Error('讲解定格点必须位于本片段内');
      hold = Math.min(hold, end - 1 / 30);
    }
    const narration = narrationText(s.narration);
    if (s.caption_text != null && typeof s.caption_text !== 'string')
      throw Error('分镜字幕必须是文本：' + id);
    const caption = s.caption_text?.replace(/\r\n?/g, '\n').trim();
    if (caption && (caption.length > 1000 || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(caption)))
      throw Error('分镜字幕最多 1000 字，不能包含控制字符：' + id);
    const min =
        Number(s.min_view_seconds) > 0 ? Number(s.min_view_seconds) : s.kind === 'title' ? 2.5 : 2,
      tail = Number(s.silent_tail_seconds ?? 0.7);
    if (
      !Number.isFinite(min) ||
      min < 0.2 ||
      min > 120 ||
      !Number.isFinite(tail) ||
      tail < 0 ||
      tail > 20
    )
      throw Error('停留时间无效');
    return {
      id,
      kind: s.kind,
      chapter: s.chapter,
      heading: String(s.heading || d.chapters[s.chapter]),
      subtitle: String(s.subtitle || ''),
      narration,
      ...(sources ? { source_id: sourceId } : {}),
      source_start: start,
      source_end: end,
      freeze_at: freeze,
      hold_at: hold,
      motion_mode: mode,
      min_view_seconds: min,
      silent_tail_seconds: tail,
      transition: s.transition === 'fade' ? 'fade' : 'cut',
      evidence: String(s.evidence || ''),
      keep_reason: String(s.keep_reason || ''),
      uncertainty: String(s.uncertainty || ''),
      ...(caption ? { caption_text: caption } : {}),
    };
  });
  if (new Set(d.scenes.map((s) => s.chapter)).size !== d.chapters.length)
    throw Error('有章节没有对应场景');
  return {
    title: d.title.trim(),
    chapters: d.chapters,
    scenes: d.scenes,
    limitations: Array.isArray(d.limitations) ? d.limitations : [],
    review: d.review || null,
  };
}
function scriptHash(script) {
  return crypto.createHash('sha256').update(JSON.stringify(script)).digest('hex');
}
function approve(project, expectedHash) {
  if (!project.script || project.job) throw Error('当前无法确认剧本');
  const hash = scriptHash(project.script);
  if (expectedHash !== hash) throw Error('剧本已更新，请重新阅读后确认');
  const blocking =
    project.review?.issues?.filter(
      (issue) => issue.severity === 'blocking' && issue.resolved !== true,
    ) || [];
  if (blocking.length)
    throw Error(
      '剧本有待解决的阻断问题：\n' +
        blocking.map((issue) => [issue.scene, issue.message].filter(Boolean).join('：')).join('\n'),
    );
  project.approval = {
    scriptHash: hash,
    revision: project.revision,
    confirmedAt: new Date().toISOString(),
    source: 'human',
    sourceHash: project.sourceHash || null,
    sourceHashes: sourceIdentities(project),
    brandingHash: brandingHash(project.branding),
    exportHash: exportHash(project.exportOptions),
    knowledgeHash: crypto
      .createHash('sha256')
      .update(project.knowledge || '')
      .digest('hex'),
  };
  project.status = 'approved';
  return project.approval;
}
function requireApproval(project) {
  if (
    !project.approval ||
    project.approval.scriptHash !== scriptHash(project.script) ||
    project.approval.revision !== project.revision
  )
    throw Error('请先人工确认当前版本的剧本');
  if ((project.approval.brandingHash || brandingHash()) !== brandingHash(project.branding))
    throw Error('广告或水印已变更，请重新确认');
  if ((project.approval.exportHash || exportHash()) !== exportHash(project.exportOptions))
    throw Error('导出比例、清晰度或排版已变更，请重新确认');
  if (
    project.approval.knowledgeHash !==
    crypto
      .createHash('sha256')
      .update(project.knowledge || '')
      .digest('hex')
  )
    throw Error('知识资料已变更，请重新确认');
  if ((project.approval.sourceHash || null) !== (project.sourceHash || null))
    throw Error('视频素材已变更，请重新确认');
  if (
    project.approval.sourceHashes
      ? JSON.stringify(project.approval.sourceHashes) !== JSON.stringify(sourceIdentities(project))
      : projectSources(project).length > 1
  )
    throw Error('视频素材已变更，请重新确认');
}
function revise(project, script) {
  project.script = script;
  project.revision = (project.revision || 0) + 1;
  project.approval = null;
  project.status = 'review';
}
function schedule(script, durations, style) {
  const d = structuredClone(script);
  let cursor = 0;
  for (let i = 0; i < d.scenes.length; i++) {
    const s = d.scenes[i],
      voice = s.narration ? durations[i] : 0;
    if (s.narration && (!Number.isFinite(voice) || voice <= 0))
      throw Error('旁白音频缺失：' + s.id);
    const lead = voice ? (s.kind === 'title' ? style.titleLead : style.lead) : 0;
    const motion =
      s.motion_mode === 'compress'
        ? s.min_view_seconds
        : s.source_end == null
          ? 0
          : s.source_end - s.source_start;
    const body = Math.max(s.min_view_seconds, motion, lead + voice),
      tail = Math.max(s.silent_tail_seconds, voice ? style.gap : 0);
    const duration = Math.ceil((body + tail) * style.fps) / style.fps;
    Object.assign(s, {
      offset: cursor,
      duration,
      voice_duration: voice,
      voice_lead: lead,
      motion_duration: motion,
      hold_extra: s.motion_mode === 'normal' ? Math.max(0, body - motion) : 0,
      hold_before: s.motion_mode === 'normal' ? s.hold_at - s.source_start : 0,
      audio_start: voice ? cursor + lead : null,
      audio_end: voice ? cursor + lead + voice : null,
    });
    cursor += duration;
  }
  const spoken = d.scenes.filter((s) => s.voice_duration);
  for (let i = 1; i < spoken.length; i++)
    if (spoken[i].audio_start - spoken[i - 1].audio_end < style.gap - 0.01)
      throw Error('检测到配音时间冲突');
  d.total_duration = cursor;
  d.chapters_timed = d.chapters.map((title, chapter) => {
    const s = d.scenes.filter((s) => s.chapter === chapter);
    return { title, start: s[0].offset, end: s.at(-1).offset + s.at(-1).duration };
  });
  return d;
}
module.exports = {
  parseJson,
  narrationText,
  normalizeScript,
  scriptHash,
  approve,
  requireApproval,
  revise,
  schedule,
};
