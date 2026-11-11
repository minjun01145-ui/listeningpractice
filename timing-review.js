import { parseTimingText, timingsText, formatTiming } from './audio-timing.js';

const escapeHtml = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Play range of one question: its start up to the next later start (shared
// passages such as 고1 16·17번 have the same start and play the same range).
export function questionRange(timings, number) {
  const current = timings.find(timing => timing.number === number);
  if (!current) return null;
  const next = timings.filter(timing => timing.start > current.start).sort((a, b) => a.start - b.start)[0];
  return { start: current.start, end: next ? next.start : null };
}

// Per-question check of the timing textarea: each row plays only that question
// and nudges its start by a second. The textarea stays the single source; edits
// here rewrite it and fire `input`, so save buttons and summaries see them.
export function mountTimingReview({ container, textarea, audio, questions }) {
  let playing = null, ownSeek = false;
  const known = () => new Map((questions() || []).map(question => [Number(question.number), question]));
  const timings = () => { const map = known(); return parseTimingText(textarea.value).filter(timing => map.has(timing.number)); };
  const stop = () => { playing = null; audio?.pause(); mark(); };
  function mark() {
    container.querySelectorAll('[data-review-row]').forEach(row => row.classList.toggle('playing', Number(row.dataset.reviewRow) === playing?.number));
    const status = container.querySelector('[data-review-status]');
    if (status) status.textContent = playing ? `${playing.number}번 재생 중 (${formatTiming(playing.start)}~${playing.end === null ? '끝' : formatTiming(playing.end)})` : '';
  }
  function play(number) {
    const range = audio && questionRange(timings(), number);
    if (!range) return;
    playing = { number, ...range };
    ownSeek = true; audio.currentTime = range.start;
    audio.play().catch(() => { playing = null; mark(); });
    mark();
  }
  function nudge(number, delta) {
    const list = parseTimingText(textarea.value), item = list.find(timing => timing.number === number);
    if (!item) return;
    item.start = Math.max(0, item.start + delta);
    textarea.value = timingsText(list.sort((a, b) => a.number - b.number));
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    play(number);
  }
  function render() {
    const map = known(), list = timings();
    if (!list.length) { container.innerHTML = ''; return; }
    const ready = Boolean(audio?.getAttribute('src'));
    container.innerHTML = `<div class="timing-review-head"><b>문항별 확인</b><span class="help" style="margin:0">${ready ? '다음 문항 직전까지 재생' : '전체 음원을 올려야 재생됩니다'}</span><button type="button" class="btn ghost small" data-review-stop>정지</button><span class="help" style="margin:0" data-review-status aria-live="polite"></span></div>
      <ol class="timing-review-list">${list.map(timing => {
        const range = questionRange(list, timing.number), first = map.get(timing.number)?.rows?.find(row => row.english?.trim())?.english || '';
        return `<li class="timing-review-row" data-review-row="${timing.number}"><b>${timing.number}번</b><span class="timing-review-time">${formatTiming(range.start)}${range.end === null ? '~' : `~${formatTiming(range.end)}`}</span><span class="timing-review-text" title="${escapeHtml(first)}">${escapeHtml(first)}</span><span class="timing-review-actions"><button type="button" class="btn small" data-review-play="${timing.number}" ${ready ? '' : 'disabled'}>재생</button><button type="button" class="btn ghost small" data-review-nudge="${timing.number}|-1" aria-label="${timing.number}번 1초 앞으로">−1초</button><button type="button" class="btn ghost small" data-review-nudge="${timing.number}|1" aria-label="${timing.number}번 1초 뒤로">+1초</button></span></li>`;
      }).join('')}</ol>`;
    container.querySelector('[data-review-stop]').addEventListener('click', stop);
    container.querySelectorAll('[data-review-play]').forEach(button => button.addEventListener('click', () => play(Number(button.dataset.reviewPlay))));
    container.querySelectorAll('[data-review-nudge]').forEach(button => button.addEventListener('click', () => { const [number, delta] = button.dataset.reviewNudge.split('|').map(Number); nudge(number, delta); }));
    if (playing && !list.some(timing => timing.number === playing.number)) playing = null;
    mark();
  }
  audio?.addEventListener('timeupdate', () => {
    if (playing && playing.end !== null && audio.currentTime >= playing.end - 0.05) stop();
  });
  // A seek the teacher makes on the player itself ends the question playback.
  audio?.addEventListener('seeking', () => { if (ownSeek) ownSeek = false; else if (playing) { playing = null; mark(); } });
  audio?.addEventListener('pause', () => { if (playing) { playing = null; mark(); } });
  audio?.addEventListener('loadedmetadata', render);
  textarea.addEventListener('input', render);
  render();
  return { render };
}
