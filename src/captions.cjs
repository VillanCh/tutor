const { createCanvas } = require('@napi-rs/canvas');
const { font } = require('./fonts.cjs');

function wrapText(ctx, text, size, width) {
  ctx.font = font(size);
  const lines = [];
  let line = '';
  for (const token of (String(text).match(/[A-Za-z0-9./:_+-]+|./gu) || []).flatMap((t) =>
    ctx.measureText(t).width > width ? [...t] : [t],
  )) {
    if (line && ctx.measureText(line + token).width > width) {
      lines.push(line);
      line = token;
    } else line += token;
  }
  if (line) lines.push(line);
  return lines;
}

// Keep the measured lines so previews and burned-in captions never wrap a page twice.
function groups(text, { textWidth, size, lines = 2 }, manual = false) {
  const ctx = createCanvas(1, 1).getContext('2d');
  const sentences =
    manual && /[\r\n]/.test(text)
      ? text.split(/[\r\n]+/)
      : text.replace(/\s+/gu, ' ').split(/(?<=[。！？；])/u);
  return sentences
    .filter((s) => s.trim())
    .map((sentence) => {
      const rows = wrapText(ctx, sentence.replace(/\s+/gu, ' '), size, textWidth);
      const pages = [];
      for (let i = 0; i < rows.length; i += lines) {
        const part = rows.slice(i, i + lines);
        pages.push({ text: part.join(''), lines: part });
      }
      return pages;
    });
}

function captionChunks(text, textWidth, size = 27, lines = 2) {
  return groups(text, { textWidth, size, lines })
    .flat()
    .map((page) => page.text);
}

function displayGroups(scene, layout) {
  return groups(scene.caption_text || scene.narration || '', layout, !!scene.caption_text);
}

function weight(page) {
  return Math.max(1, page.text.replace(/[A-Za-z0-9./]+/g, 'aa').length);
}

function ranges(weights, start, end) {
  const total = weights.reduce((a, b) => a + b, 0);
  let previous = start,
    used = 0;
  return weights.map((value, i) => {
    used += value;
    const next = i === weights.length - 1 ? end : start + ((end - start) * used) / total;
    const range = { start: previous, end: next };
    previous = next;
    return range;
  });
}

// Times are scene-relative. A replacement sentence keeps the spoken sentence's
// window, even when it needs more screens. Explicit lines can also match the
// individual screens of a previously rendered long sentence.
function captionCues(scene, layout) {
  const display = displayGroups(scene, layout);
  if (!display.length) return [];
  const start = scene.voice_duration ? scene.voice_lead : 0;
  const end = scene.voice_duration ? start + scene.voice_duration : scene.duration;
  const spoken =
    scene.voice_duration && scene.caption_text ? groups(scene.narration, layout) : display;
  const original = spoken.flat();
  const slots = ranges(original.map(weight), start, end);
  const pageAligned = display.length === original.length;
  if (!pageAligned && display.length !== spoken.length) {
    // With no one-to-one mapping, fit all replacements into this voice window.
    const pages = display.flat();
    const times = original.length === pages.length ? slots : ranges(pages.map(weight), start, end);
    return pages.map((page, i) => ({ ...page, ...times[i] }));
  }
  let cursor = 0;
  return display.flatMap((pages, i) => {
    const first = cursor;
    cursor += pageAligned ? 1 : spoken[i].length;
    const times =
      pages.length === cursor - first
        ? slots.slice(first, cursor)
        : ranges(pages.map(weight), slots[first].start, slots[cursor - 1].end);
    return pages.map((page, j) => ({ ...page, ...times[j] }));
  });
}

function stamp(t) {
  const ms = Math.round(t * 1000);
  return (
    String(Math.floor(ms / 3600000)).padStart(2, '0') +
    ':' +
    String(Math.floor(ms / 60000) % 60).padStart(2, '0') +
    ':' +
    String(Math.floor(ms / 1000) % 60).padStart(2, '0') +
    ',' +
    String(ms % 1000).padStart(3, '0')
  );
}

function subtitles(plan) {
  const blocks = [];
  for (const scene of plan.scenes) {
    for (const cue of scene.captions) {
      const range = stamp(scene.offset + cue.start) + ' --> ' + stamp(scene.offset + cue.end);
      blocks.push([blocks.length + 1, range, cue.text, ''].join('\n'));
    }
  }
  return '\uFEFF' + blocks.join('\n');
}

module.exports = { wrapText, captionChunks, displayGroups, captionCues, stamp, subtitles };
