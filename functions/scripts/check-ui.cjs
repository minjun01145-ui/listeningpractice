// Optional browser integration check. Uses real downloaded EBS assets and isolated
// Firebase mocks; never writes to production. Set PLAYWRIGHT_MODULE_PATH if needed.
const { createServer } = require('node:http');
const { readFile } = require('node:fs/promises');
const { resolve } = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');

(async () => {
  const { prepareExam, publicPreview, downloadExamAudio } = await import('../import-service.js');
  const exam = await prepareExam({ year: 2025, grade: '중1', session: 1 });
  const preview = publicPreview(exam), audio = await downloadExamAudio(exam);
  const root = resolve(__dirname, '../..');
  const files = new Set(['teacher.html', 'teacher.js', 'index.html', 'student.js', 'styles.css', 'favicon.svg', 'auto-import.js', 'bulk-import.js', 'round-script.js', 'question-groups.js', 'audio-timing.js', 'timing-match.js', 'timing-review.js', 'speech-worker.js', 'speech-session.js', 'speech-download.js']);
  const server = createServer(async (req, res) => {
    const file = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!files.has(file)) { res.writeHead(404).end(); return; }
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    res.end(await readFile(resolve(root, file)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  // A real second origin catches Storage CORS and cached media response issues
  // that a fulfilled Playwright route on the UI origin cannot reproduce.
  let allowAudioCors = true;
  const audioRequests = [];
  const audioServer = createServer((req, res) => {
    audioRequests.push({ origin: req.headers.origin, cache: req.headers['cache-control'], range: req.headers.range });
    if (allowAudioCors && req.headers.origin === origin) res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', 'audio/mpeg');
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    if (!range) return res.end(audio);
    const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
    res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${audio.length}` }).end(audio.subarray(start, end + 1));
  });
  await new Promise(resolve => audioServer.listen(0, '127.0.0.1', resolve));
  const savedAudioUrl = `http://127.0.0.1:${audioServer.address().port}/saved-audio.mp3`;
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 950 } });
    const errors = []; page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    page.on('dialog', dialog => dialog.dismiss());
    await page.addInitScript(() => { window.__testFirebase = { docs: {}, progress: {}, activityLogs: {}, uploads: [], attempts: [], nextId: 0, failUpload: false, failWrite: false }; });
    await page.addInitScript(questions => {
      window.__speechCalls = 0;
      // Whisper stand-in: the n-th English chunk hears "n." and question n's opening.
      window.Worker = class {
        postMessage({ language }) {
          const q = language === 'en' ? questions[window.__speechCalls++] : null;
          const segments = q ? [{ text: `${q.number}.`, start: 1, end: 1.5 }, { text: q.rows.map(r => r.english.replace(/^[MW]:\s*/, '')).join(' ').split(/\s+/).slice(0, 20).join(' '), start: 3, end: 9 }] : [];
          setTimeout(() => this.onmessage?.({ data: { segments, duration: 30 } }), 20);
        }
        terminate() {}
      };
    }, preview.questions);
    await page.route('**/firebase.js', route => route.fulfill({ contentType: 'text/javascript', body: 'export const db={}; export const storage={};' }));
    await page.route('**/firebase-firestore.js', route => route.fulfill({ contentType: 'text/javascript', body: `
      export function collection(db,name){return {name};}
      export function query(ref,...constraints){return ref;}
      export function where(...args){return args;}
      export function doc(parent,...args){return args.length?{name:args[0],id:args[1]}:{name:parent.name,id:'test-'+(++window.__testFirebase.nextId)};}
      export async function getDocs(ref){const t=window.__testFirebase;return {docs:Object.entries(ref.name==='rounds'?t.docs:t[ref.name]||{}).map(([id,data])=>({id,data:()=>data}))};}
      export async function getDoc(ref){const t=window.__testFirebase,data=ref.name==='students'?{name:'검증 학생'}:(ref.name==='rounds'?t.docs:t[ref.name]||{})[ref.id];return {exists:()=>!!data,data:()=>data};}
      export function serverTimestamp(){return {seconds:12345,toDate:()=>new Date(12345000)};}
      export async function setDoc(ref,data){const t=window.__testFirebase;t.attempts.push(ref.id);if(t.failWrite){t.failWrite=false;throw new Error('test write failure');}t.docs[ref.id]=data;}
      export async function updateDoc(ref,data){Object.assign(window.__testFirebase.docs[ref.id],data);}
      export async function addDoc(ref,data){const d=doc(ref);await setDoc(d,data);return d;}
      export async function deleteDoc(ref){delete window.__testFirebase.docs[ref.id];}
      export async function runTransaction(db,callback){return callback({get:getDoc,set(ref,data){const t=window.__testFirebase,store=ref.name==='rounds'?t.docs:t[ref.name];store[ref.id]={...store[ref.id],...data};}});}
    ` }));
    await page.route('**/firebase-storage.js', route => route.fulfill({ contentType: 'text/javascript', body: `
      export function ref(storage,path){return {path};}
      export async function uploadBytes(ref,blob){const t=window.__testFirebase;if(t.failUpload){t.failUpload=false;throw new Error('test upload failure');}t.uploads.push({path:ref.path,size:blob.size});}
      export async function getDownloadURL(){return '${savedAudioUrl}';}
      export async function deleteObject(){}
    ` }));
    let failPartial = false;
    const aiTranslationCalls = [];
    let failAi = 0;
    await page.route('**/api/past-exam/**', async route => {
      const action = new URL(route.request().url()).pathname.split('/').at(-1);
      if (action === 'prepare') {
        const body = route.request().postDataJSON();
        if (body.grade === '고1') return route.fulfill({ status: 422, json: { error: '자료를 자동으로 찾지 못했습니다. 선택한 연도·학년·회차를 확인하고 수동 등록을 이용하세요.' } });
        return route.fulfill({ json: { ...preview, title: `${body.year}년 ${body.grade} 영어듣기평가 제${body.session}회` } });
      }
      if (action === 'ollama') return route.fulfill({ json: { connected: true, model: 'deepseek-v4.1-flash' } });
      if (failPartial) return route.fulfill({ status: 422, json: { error: '검증용 서비스 실패' } });
      if (action === 'translate-ai') {
        const input = route.request().postDataJSON(); aiTranslationCalls.push(input);
        assert.equal(input.apiKey, 'isolated-ui-test-key');
        assert.ok(Number.isInteger(input.number) && input.rows.every(row => typeof row === 'string'));
        if (failAi) { failAi--; return route.fulfill({ status: 422, json: { error: '검증용 AI 번역 실패' } }); }
        return route.fulfill({ json: { number: input.number, korean: input.rows.map(() => '[검증용 해석]'), missing: 0, model: 'deepseek-v4.1-flash' } });
      }
      if (action === 'audio') return route.fulfill({ contentType: 'audio/mpeg', body: audio });
      return route.fulfill({ json: { questions: preview.questions.map(q => ({ ...q, rows: q.rows.map(row => ({ ...row, korean: '[검증용 해석]' })) })), warnings: [] } });
    });
    await page.route('**/test-audio.mp3', route => {
      const range = route.request().headers().range?.match(/bytes=(\d+)-(\d*)/);
      if (!range) return route.fulfill({ contentType: 'audio/mpeg', headers: { 'Accept-Ranges': 'bytes' }, body: audio });
      const start = Number(range[1]), end = range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1;
      return route.fulfill({ status: 206, contentType: 'audio/mpeg', headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${audio.length}` }, body: audio.subarray(start, end + 1) });
    });
    await page.goto(`${origin}/teacher.html`);
    await page.locator('.tab-btn[data-tab="rounds"]').click();
    assert.equal(await page.locator('#timingSettings').evaluate(details => details.open), true, 'Settings open while no key is saved');
    await page.locator('#ollamaApiKey').fill('isolated-ui-test-key');
    await page.locator('#importExamBtn').click();
    await page.locator('#importStatus').filter({ hasText: '미리보기 준비 완료' }).waitFor();
    assert.equal(await page.locator('#importQuestions .preview-q').count(), 20);
    assert.equal(await page.locator('#importSources a').count(), 4);
    assert.ok((await page.locator('#importScript').inputValue()).includes('[검증용 해석]'));
    assert.deepEqual(aiTranslationCalls.map(call => call.number).sort((a, b) => a - b), preview.questions.map(q => q.number));
    assert.match(await page.locator('#importTranslationStatus').textContent(), /Ollama Cloud.*완료/);
    const teacherEdit = (await page.locator('#importScript').inputValue()).replace('[검증용 해석]', '교사의 기존 해석').replace(`${preview.questions[1].rows[0].english}\t[검증용 해석]`, `${preview.questions[1].rows[0].english}\t`);
    await page.locator('#importScript').fill(teacherEdit);
    failAi = 2; // fails the first try and the automatic retry
    await page.locator('#importRetryTranslation').click();
    await page.locator('#importStatus').filter({ hasText: '재시도 완료' }).waitFor();
    assert.match(await page.locator('#importWarnings').textContent(), /2번.*검증용 AI 번역 실패/);
    assert.equal(await page.locator('#importScript').inputValue(), teacherEdit);
    await page.locator('#importRetryTranslation').click();
    await page.locator('#importTranslationStatus').filter({ hasText: '완료' }).waitFor();
    assert.ok((await page.locator('#importScript').inputValue()).includes('교사의 기존 해석'));
    assert.equal(aiTranslationCalls.at(-1).number, 2);
    const callCount = aiTranslationCalls.length;
    await page.locator('#importAiRetranslate').click(); // Default dialog dismissal preserves edits.
    assert.equal(aiTranslationCalls.length, callCount);
    page.removeAllListeners('dialog'); page.on('dialog', dialog => dialog.accept());
    await page.locator('#importAiRetranslate').click();
    await page.locator('#importStatus').filter({ hasText: 'AI 번역 작업 완료' }).waitFor();
    assert.ok(!(await page.locator('#importScript').inputValue()).includes('교사의 기존 해석'));
    page.removeAllListeners('dialog'); page.on('dialog', dialog => dialog.dismiss());
    await page.waitForFunction(() => Number.isFinite(document.getElementById('importAudio').duration));
    const duration = await page.locator('#importAudio').evaluate(audio => audio.duration);
    assert.ok(duration > 600 && duration < 2400, `Unexpected full-exam MP3 duration: ${duration}`);
    assert.deepEqual(await page.evaluate(() => [Object.keys(window.__testFirebase.docs).length, window.__testFirebase.uploads.length]), [0, 0]);
    await page.locator('#ollamaApiKey').fill('isolated-ui-test-key');
    await page.locator('#ollamaConnectBtn').click();
    await page.locator('#ollamaStatus').filter({ hasText: '연결 확인 완료' }).waitFor();
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('isolated-ui-test-key')), false, 'Key is kept only after Save');
    await page.locator('#ollamaSaveBtn').click();
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('isolated-ui-test-key')), true);
    await page.locator('#ollamaForgetBtn').click();
    assert.equal(await page.locator('#ollamaApiKey').inputValue(), '');
    assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes('isolated-ui-test-key')), false);
    await page.locator('#importAnalyzeTiming').click();
    await page.locator('#importTimingReview [data-review-play]').first().waitFor({ timeout: 60000 });
    assert.equal(await page.locator('#importTimingReview [data-review-play]').count(), 20);
    assert.equal((await page.locator('#importTimings').inputValue()).split('\n').length, 20);
    assert.deepEqual(await page.evaluate(() => [Object.keys(window.__testFirebase.docs).length, window.__testFirebase.uploads.length]), [0, 0]);
    const edited = (await page.locator('#importScript').inputValue()).replace('[검증용 해석]', '교사가 수정한 해석');
    await page.locator('#importScript').fill(edited);
    await page.locator('#importTitle').fill('교사 확인 테스트');
    await page.evaluate(() => { window.__testFirebase.failUpload = true; });
    await page.locator('#importSaveBtn').click();
    await page.locator('#importStatus').filter({ hasText: 'Storage 업로드에 실패' }).waitFor();
    assert.equal(await page.locator('#importScript').inputValue(), edited);
    await page.evaluate(() => { window.__testFirebase.failWrite = true; });
    await page.locator('#importSaveBtn').click();
    await page.locator('#importStatus').filter({ hasText: 'Firestore 회차 저장에 실패' }).waitFor();
    await page.locator('#importSaveBtn').click();
    await page.locator('#importStatus').filter({ hasText: '회차를 생성했습니다' }).waitFor();
    const saved = await page.evaluate(() => window.__testFirebase);
    assert.equal(Object.keys(saved.docs).length, 1);
    assert.equal(saved.uploads.length, 1);
    assert.equal(new Set(saved.attempts).size, 1);
    const round = Object.values(saved.docs)[0];
    assert.equal(round.grade, '중1'); assert.equal(round.questions.length, 20); assert.equal(round.groups.length, 5);
    assert.equal(round.questions[0].rows[0].korean, '교사가 수정한 해석');
    assert.equal(round.visible, false); assert.ok(round.wholeAudioPath.startsWith('teacher-audio/'));
    assert.equal(round.questionTimings.length, 20);
    if (await page.locator('[data-round-chip]').getAttribute('aria-expanded') !== 'true') await page.locator('[data-round-chip]').click();
    await page.locator('[data-question-timings]').fill('1번 01:41\n2번 02:28');
    await page.locator('[data-save-question-timings]').click();
    assert.deepEqual(await page.evaluate(() => Object.values(window.__testFirebase.docs)[0].questionTimings), [{ number: 1, start: 101 }, { number: 2, start: 148 }]);
    // Per-question check: plays one question up to the next start, ±1 s rewrites the text.
    await page.locator('[data-question-timings]').fill('1번 01:41\n2번 01:43');
    await page.locator('[data-review-play="1"]').click();
    await page.waitForFunction(() => { const audio = document.querySelector('[data-timing-audio]'); return !audio.paused && audio.currentTime > 101; }, null, { timeout: 15000 });
    await page.waitForFunction(() => { const audio = document.querySelector('[data-timing-audio]'); return audio.paused && audio.currentTime > 102.5; }, null, { timeout: 15000 });
    assert.ok(await page.locator('[data-timing-audio]').evaluate(audio => audio.currentTime < 103.6), 'Question playback stops at the next question start');
    await page.locator('[data-review-nudge="2|1"]').click();
    assert.match(await page.locator('[data-question-timings]').inputValue(), /2번\t01:44/);
    await page.locator('[data-review-stop]').click();
    await page.evaluate(() => { window.__speechCalls = 0; });
    allowAudioCors = false;
    await page.locator('[data-analyze-timings]').click();
    await page.locator('[data-analysis-status]').filter({ hasText: '브라우저 접근 설정(CORS)' }).waitFor();
    assert.equal(await page.locator('[data-analyze-timings]').isEnabled(), true);
    assert.deepEqual(await page.evaluate(() => Object.values(window.__testFirebase.docs)[0].questionTimings), [{ number: 1, start: 101 }, { number: 2, start: 148 }]);
    allowAudioCors = true;
    await page.locator('[data-analyze-timings]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-timing-review] [data-review-play]').length === 20, null, { timeout: 60000 });
    assert.ok(audioRequests.some(req => req.origin === origin && /no-cache/.test(req.cache || '') && !req.range), 'Analysis must fetch fresh bytes with the page Origin after media playback');
    assert.deepEqual(await page.evaluate(() => Object.values(window.__testFirebase.docs)[0].questionTimings), [{ number: 1, start: 101 }, { number: 2, start: 148 }]);
    // Missing translation/audio still allows edited English to reach a preview.
    failPartial = true;
    await page.locator('#importExamBtn').click();
    await page.locator('#importStatus').filter({ hasText: '미리보기 준비 완료' }).waitFor();
    assert.equal(await page.locator('#importQuestions .preview-q').count(), 20);
    assert.equal(await page.locator('#importWarnings li').count(), 2);
    assert.equal(await page.locator('#importSaveBtn').isEnabled(), true);
    await page.setViewportSize({ width: 390, height: 844 });
    if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) console.log(await page.evaluate(() => [...document.querySelectorAll('*')].filter(el => el.getBoundingClientRect().right > window.innerWidth + 1).map(el => ({tag:el.tagName,id:el.id,cls:el.className,width:el.getBoundingClientRect().width,right:el.getBoundingClientRect().right})).slice(-15)));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    if (process.env.UI_SCREENSHOT) await page.screenshot({ path: process.env.UI_SCREENSHOT, fullPage: true });
    await page.locator('#importClearBtn').click();
    await page.locator('#importGrade').selectOption('고1');
    assert.equal(await page.locator('#importMonthField').isVisible(), true);
    assert.equal(await page.locator('#importSessionField').isVisible(), false);
    await page.locator('#importGrade').selectOption('중1');
    await page.locator('[data-toggle-round]').click();
    await page.waitForFunction(() => Object.values(window.__testFirebase.docs)[0]?.visible === true);
    const studentSeed = await page.evaluate(() => window.__testFirebase);
    await page.addInitScript(seed => { window.__testFirebase = seed; }, studentSeed);
    await page.goto(`${origin}/index.html`);
    await page.locator('#studentNo').fill('10101'); await page.locator('#studentName').fill('검증 학생');
    await page.locator('#loginForm button').click();
    await page.locator('#studentView').waitFor({ state: 'visible' });
    await page.locator('#gradeSelect').selectOption('중1');
    await page.locator('#roundButtons [data-round]').filter({ hasText: '교사 확인 테스트' }).click();
    await page.locator('[data-group="0"]').click();
    assert.equal(await page.locator('#groupButtons button').count(), 5);
    assert.equal(await page.locator('#scriptText .question-script').count(), 4);
    assert.ok((await page.locator('#scriptText').textContent()).includes('교사가 수정한 해석'));
    assert.equal(await page.locator('#readSteps .listen').count(), 3);
    assert.equal(await page.locator('#readSteps .record').count(), 3);
    try { await page.waitForFunction(() => Math.abs(document.getElementById('practiceAudio').currentTime - 101) < 1, null, { timeout: 5000 }); }
    catch (error) { console.log(await page.locator('#practiceAudio').evaluate(audio => ({ src: audio.src, duration: audio.duration, currentTime: audio.currentTime, readyState: audio.readyState, error: audio.error?.message, rounds: window.__testFirebase.docs }))); throw error; }
    await page.locator('#playPause').click();
    await page.waitForFunction(() => !document.getElementById('practiceAudio').paused);
    // A synthetic ended event must not count as listening to the whole segment.
    await page.locator('#practiceAudio').evaluate(audio => audio.dispatchEvent(new Event('ended')));
    await page.locator('#listenMessage').filter({ hasText: '횟수에 들어가지 않았습니다' }).waitFor();
    assert.equal(await page.evaluate(() => Object.keys(window.__testFirebase.activityLogs).length), 0);
    // Bulk import: whole pipeline per exam, skip saved rounds and missing months, stop.
    failPartial = false;
    await page.addInitScript(() => { window.__testFirebase = { docs: {}, progress: {}, activityLogs: {}, uploads: [], attempts: [], nextId: 100, failUpload: false, failWrite: false }; });
    await page.goto(`${origin}/teacher.html`);
    await page.locator('.tab-btn[data-tab="rounds"]').click();
    await page.locator('#ollamaApiKey').fill('isolated-ui-test-key');
    await page.locator('#bulkSelectNone').click();
    const choose = async labels => { for (const label of labels) await page.locator('#bulkChoices label').filter({ hasText: label }).first().locator('input').check(); };
    const row = (grade, text) => page.locator('#bulkChoices .bulk-row').filter({ hasText: grade }).locator('label').filter({ hasText: text }).locator('input');
    await row('중1', '1회').check(); await row('중1', '2회').check(); await row('고1', '3월').check();
    await page.locator('#bulkStartBtn').click();
    await page.locator('#bulkStatus').filter({ hasText: '전체 작업 완료' }).waitFor({ timeout: 120000 });
    assert.equal(await page.locator('#bulkPercent').textContent(), '100.0%');
    let bulk = await page.evaluate(() => Object.values(window.__testFirebase.docs));
    assert.deepEqual(bulk.map(round => round.title).sort(), ['2025년 중1 영어듣기평가 제1회', '2025년 중1 영어듣기평가 제2회']);
    assert.ok(bulk.every(round => round.questions.length === 20 && round.questionTimings.length === 20 && round.visible === false && round.wholeAudioPath && round.questions[0].rows[0].korean === '[검증용 해석]'));
    assert.match(await page.locator('#bulkResults').textContent(), /고1 모의고사.*건너뜀.*공식 자료 없음/);
    await page.locator('#bulkStartBtn').click();
    await page.locator('#bulkSummary').filter({ hasText: '건너뜀 3' }).waitFor({ timeout: 60000 });
    assert.equal(await page.evaluate(() => Object.keys(window.__testFirebase.docs).length), 2, 'Saved rounds are skipped on a second run');
    assert.match(await page.locator('#bulkSummary').textContent(), /건너뜀 3/);
    // A saved round is filled in, never imported again: 제1회 lacks timings, 제2회 audio and most timings.
    const keptTimings = await page.evaluate(() => {
      const docs = Object.values(window.__testFirebase.docs), first = docs.find(round => round.title.endsWith('제1회')), second = docs.find(round => round.title.endsWith('제2회'));
      first.questionTimings = []; second.wholeAudioUrl = ''; second.wholeAudioPath = ''; second.questionTimings = second.questionTimings.slice(0, 5);
      second.questions[0].rows[0].korean = '교사가 고친 해석';
      return second.questionTimings;
    });
    const uploadsBefore = await page.evaluate(() => window.__testFirebase.uploads.length);
    await page.locator('#refreshRounds').click();
    await page.locator('#bulkSelectNone').click(); await row('중1', '1회').check(); await row('중1', '2회').check();
    await page.locator('#bulkStartBtn').click();
    await page.locator('#bulkStatus').filter({ hasText: '전체 작업 완료' }).waitFor({ timeout: 120000 });
    bulk = await page.evaluate(() => Object.values(window.__testFirebase.docs));
    assert.equal(bulk.length, 2, 'Saved rounds are filled in, not duplicated');
    assert.ok(bulk.every(round => round.questionTimings.length === 20 && round.wholeAudioPath), JSON.stringify(bulk.map(round => [round.title, round.questionTimings.length, round.wholeAudioPath])));
    const second = bulk.find(round => round.title.endsWith('제2회'));
    assert.deepEqual(second.questionTimings.slice(0, 5), keptTimings.map(({ number, start }) => ({ number, start })), 'Saved starts are kept');
    assert.equal(second.questions[0].rows[0].korean, '교사가 고친 해석', 'Saved script is not replaced');
    assert.equal(await page.evaluate(() => window.__testFirebase.uploads.length), uploadsBefore + 1, 'Only the missing audio is uploaded');
    assert.match(await page.locator('#bulkResults').textContent(), /빠진 음원·문항 시간만/);
    // Per-round progress: started/completed students and the average share of required steps.
    const firstId = await page.evaluate(() => Object.entries(window.__testFirebase.docs).find(([, round]) => round.title.endsWith('제1회'))[0]);
    await page.evaluate(roundId => {
      const t = window.__testFirebase;
      t.students = { 10101: { name: '검증 학생' }, 10102: { name: '두번째 학생' } };
      t.progress = { a: { studentNo: '10101', name: '검증 학생', roundId, groupIndex: 0, listenCount: 3, recordCount: 3 }, b: { studentNo: '10101', name: '검증 학생', roundId, groupIndex: 1, listenCount: 1, recordCount: 0 } };
    }, firstId);
    await page.locator('.tab-btn[data-tab="progress"]').click();
    await page.locator('#showRoundProgress').click();
    const roundRow = page.locator('#progressTableBody tr').filter({ hasText: '제1회' });
    await roundRow.waitFor();
    assert.match(await roundRow.textContent(), /1명 \/ 2.*0명.*23%/);
    await roundRow.locator('[data-round-progress]').click();
    assert.match(await page.locator('.round-progress-detail').textContent(), /10101 검증 학생.*23%.*완료.*듣기 1\/3 · 녹음 0\/3.*시작 전/);
    await page.locator('.tab-btn[data-tab="rounds"]').click();
    await page.locator('#bulkSelectNone').click(); await row('중2', '1회').check();
    page.removeAllListeners('dialog'); page.on('dialog', dialog => dialog.accept());
    await page.locator('#bulkStartBtn').click();
    await page.locator('#bulkStep').filter({ hasText: '자동 타이밍' }).waitFor();
    await page.locator('#bulkStopBtn').click();
    await page.locator('#bulkStatus').filter({ hasText: '중지했습니다' }).waitFor({ timeout: 60000 });
    assert.equal(await page.evaluate(() => Object.keys(window.__testFirebase.docs).length), 2, 'A stopped exam is not saved');
    assert.match(await page.locator('#bulkResults').textContent(), /중지/);
    assert.deepEqual(errors, []);
    console.log(`Browser import passed: real 20-question PDF, ${duration.toFixed(1)}s MP3, mocked speech with real timing alignment, saved/forgotten API key, no writes before confirmation, upload/write retries without duplicates, saved/manual timings, per-question playback and ±1 s edits, bulk import with skip/fill-in/stop, per-round student progress, partial failures, mobile layout and student MP3 playback.`);
  } finally { await browser.close(); await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => audioServer.close(resolve))]); }
})().catch(error => { console.error(error); process.exitCode = 1; });
