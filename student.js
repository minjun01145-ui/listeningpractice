import { db, storage } from "./firebase.js";
import { collection, doc, getDoc, getDocs, query, where, serverTimestamp, runTransaction } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js";
import { ref, uploadBytes, getDownloadURL } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-storage.js";
import { getQuestionGroupLabel, getQuestionGroupRanges } from "./question-groups.js?v=20260914-1";

const $ = id => document.getElementById(id);
const audio = $("practiceAudio");
// 한 번의 듣기로 인정하려면 묶음 길이의 이 비율 이상을 실제로 들어야 한다.
const LISTEN_PASS_RATIO = 0.5;
const state = {
  student:null, grade:"", rounds:[], round:null, groupIndex:null, groupQuestions:[], progress:null, sessionIndex:null, progressMap:new Map(), resumeTarget:null,
  hideEnglish:false, hideKorean:false, activePlayedSec:0, lastPlayTick:0, listenedBuckets:new Set(), lastMediaTime:null, mediaTracked:false, seeking:false, lastResumeSave:0, audioProgressId:"",
  segmentEnded:false, completingListen:false, finishingPass:false, passCreditedAt:null, creditRetryAt:0, recording:null, pendingRecording:null,
  recordTimerId:null, testRecording:null, testTimerId:null, testAudioUrl:"", busy:false, startingRecorder:false
};

function fmtSec(sec=0){sec=Math.max(0,Math.round(Number(sec)||0));return `${Math.floor(sec/60)}분 ${sec%60}초`;}
function fmtClock(sec=0){sec=Math.max(0,Math.floor(Number(sec)||0));return `${String(Math.floor(sec/60)).padStart(2,"0")}:${String(sec%60).padStart(2,"0")}`;}
function escapeHtml(value=""){return String(value).replace(/[&<>'"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[c]));}
function uniqueId(){return crypto.randomUUID?.()||`${Date.now()}-${Math.random().toString(36).slice(2)}`;}
function safePathPart(value){return String(value).replace(/[^a-zA-Z0-9가-힣._-]/g,"_").slice(0,80)||"unknown";}
function isExamPrepRound(round){return round?.isExamPrep===true;}
function groupRanges(round){
  if(isExamPrepRound(round)&&Array.isArray(round.groups))return round.groups.map((group,index)=>({start:Number(group.startIndex)||0,end:Number(group.endIndex)||Number(group.startIndex)||index+1}));
  return getQuestionGroupRanges(round?.questions||[]);
}
function progressId(studentNo,roundId,groupIndex,sessionIndex=null){return `${studentNo}__${roundId}__g${groupIndex}${Number.isInteger(sessionIndex)?`__s${sessionIndex}`:""}`;}
function currentProgressId(round,index,sessionIndex=null){return progressId(state.student.studentNo,round.id,index,sessionIndex);}
function groupLabel(round,index){
  if(isExamPrepRound(round))return round?.groups?.[index]?.label||`시험대비 ${index+1}`;
  return getQuestionGroupLabel(round?.questions||[],index);
}
function requiredCounts(round=state.round,progress=null){return isExamPrepRound(round)||Number.isInteger(progress?.sessionIndex)?{listen:0,record:5,total:5}:{listen:3,record:3,total:6};}
function effectiveCounts(progress,round=state.round){const required=requiredCounts(round,progress);return {listen:Math.min(required.listen,Math.max(0,Number(progress?.listenCount)||0)),record:Math.min(required.record,Math.max(0,Number(progress?.recordCount)||0))};}
function currentReadNo(){const counts=effectiveCounts(state.progress),required=requiredCounts();return Math.min(required.total+1,counts.listen+counts.record+1);}
function mode(){const counts=effectiveCounts(state.progress),required=requiredCounts();if(counts.listen<required.listen)return "listen";if(counts.record<required.record)return "record";return "done";}
function isInteractionLocked(){return state.busy||state.completingListen||state.startingRecorder||Boolean(state.recording);}
function explainMicrophoneError(error){
  if(error?.name==="NotAllowedError"||error?.name==="SecurityError")return "마이크 권한이 거부되었습니다. 브라우저의 사이트 설정에서 마이크를 허용한 뒤 다시 시도해 주세요.";
  if(error?.name==="NotFoundError")return "사용할 수 있는 마이크를 찾지 못했습니다. 기기의 마이크 설정을 확인해 주세요.";
  if(error?.name==="NotReadableError")return "다른 앱이 마이크를 사용 중일 수 있습니다. 다른 앱을 닫고 다시 시도해 주세요.";
  return "마이크를 시작하지 못했습니다. 브라우저를 최신 버전으로 업데이트한 뒤 다시 시도해 주세요.";
}
function supportedMimeType(){
  const candidates=["audio/webm;codecs=opus","audio/mp4","audio/webm","audio/ogg;codecs=opus"];
  if(typeof MediaRecorder?.isTypeSupported!=="function")return "";
  return candidates.find(type=>MediaRecorder.isTypeSupported(type))||"";
}
async function createRecorderSession(){
  if(!navigator.mediaDevices?.getUserMedia||!window.MediaRecorder)throw Object.assign(new Error("unsupported"),{name:"UnsupportedError"});
  const stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true}});
  const mimeType=supportedMimeType();let recorder;
  try{recorder=mimeType?new MediaRecorder(stream,{mimeType}):new MediaRecorder(stream);}
  catch(error){
    try{if(!mimeType)throw error;recorder=new MediaRecorder(stream);}
    catch(fallbackError){stream.getTracks().forEach(track=>track.stop());throw fallbackError;}
  }
  return {stream,recorder,chunks:[],startedAtPerf:0,intentionalTrackStop:false,manualStop:false,failed:false};
}
function stopTracks(session){if(!session)return;session.intentionalTrackStop=true;session.stream?.getTracks().forEach(track=>track.stop());}
function setBusy(busy){
  state.busy=busy;document.body.classList.toggle("is-busy",busy);$("savingOverlay").classList.toggle("hidden",!busy);
  for(const id of ["gradeSelect","logoutBtn","recordBtn","retrySaveBtn","deviceTestBtn","resumePracticeBtn"])$(id).disabled=busy;
  document.querySelectorAll("[data-group],[data-round]").forEach(button=>{button.disabled=busy;});
}

async function login(studentNo,name){
  const snap=await getDoc(doc(db,"students",studentNo));
  if(!snap.exists()||String(snap.data().name).trim()!==name.trim())throw new Error("학번 또는 이름이 등록 정보와 일치하지 않습니다.");
  state.student={studentNo,name:snap.data().name};sessionStorage.setItem("elisteningStudent",JSON.stringify(state.student));await enterApp();
}
async function enterApp(){
  $("loginView").classList.add("hidden");$("studentView").classList.remove("hidden");
  $("studentBadge").textContent=`${state.student.studentNo} ${state.student.name}`;await Promise.all([loadRounds(),loadStudentProgress()]);
  const grade=readLocal(`elistening:lastGrade:${state.student.studentNo}`);if(["중1","중2","중3","고1"].includes(grade))await selectGrade(grade);else{renderRoundOptions();await loadLatestProgress();}
}
async function loadRounds(){
  const snap=await getDocs(collection(db,"rounds"));
  state.rounds=snap.docs.map(item=>({id:item.id,...item.data()})).filter(round=>round.visible!==false).sort((a,b)=>(b.createdAt?.seconds||0)-(a.createdAt?.seconds||0));
}
async function loadStudentProgress(){const snap=await getDocs(query(collection(db,"progress"),where("studentNo","==",state.student.studentNo)));state.progressMap=new Map(snap.docs.map(item=>[item.id,{...item.data(),id:item.id}]));}
function roundItems(round){return isExamPrepRound(round)?Array.from({length:6},(_,sessionIndex)=>({groupIndex:sessionIndex%3,sessionIndex})):groupRanges(round).map((_,groupIndex)=>({groupIndex,sessionIndex:null}));}
function itemProgress(round,item){return state.progressMap.get(currentProgressId(round,item.groupIndex,item.sessionIndex));}
function progressStatus(progress,round){const counts=effectiveCounts(progress,round),required=requiredCounts(round,progress);return counts.listen===required.listen&&counts.record===required.record?"done":counts.listen+counts.record>0?"in-progress":"not-started";}
function groupButtonContent(round,index,sessionIndex,progress){
  const counts=effectiveCounts(progress,round),status=progressStatus(progress,round),text=isExamPrepRound(round)?`${sessionIndex+1}번 항목 · 녹음 ${counts.record}/5`:status==="done"?"완료":status==="not-started"?"시작 전":`듣기 ${counts.listen}/3 · 녹음 ${counts.record}/3`;
  return `<span>${escapeHtml(groupLabel(round,index))}</span><span class="student-choice-status">${text}</span>`;
}
function renderRoundOptions(){
  const rounds=state.rounds.filter(round=>round.grade===state.grade);
  $("roundButtons").innerHTML=rounds.length?rounds.map(round=>{const items=roundItems(round),done=items.filter(item=>progressStatus(itemProgress(round,item),round)==="done").length,started=items.some(item=>progressStatus(itemProgress(round,item),round)!=="not-started"),status=items.length&&done===items.length?"done":started?"in-progress":"not-started",text=status==="done"?"완료":started?`${done}/${items.length} 완료`:"시작 전";return `<button type="button" class="btn group-btn student-set-btn ${status}" data-round="${escapeHtml(round.id)}" aria-pressed="${state.round?.id===round.id}"><span>${isExamPrepRound(round)?'<span class="tag">시험대비</span>':""}${escapeHtml(round.title||"이름 없는 회차")}</span><span class="student-choice-status">${text}</span></button>`;}).join(""):`<div class="muted">${state.grade?"이 학년에 등록된 세트가 없습니다.":"학년을 먼저 선택하세요"}</div>`;
  $("roundButtons").querySelectorAll("[data-round]").forEach(button=>{button.disabled=state.busy;button.addEventListener("click",()=>selectRound(button.dataset.round));});
}
function resumableLocalProgress(round){
  if(isExamPrepRound(round))return [];const list=[];
  for(const item of roundItems(round)){const id=currentProgressId(round,item.groupIndex),progress=state.progressMap.get(id);if(effectiveCounts(progress,round).listen===3)continue;let saved;try{saved=JSON.parse(readLocal(`elistening:resume:${id}`));}catch{continue;}const age=Date.now()-saved?.savedAt;if(!Number.isFinite(saved?.position)||saved.position<=0||!validListenBuckets(saved?.buckets)||!Number.isFinite(age)||age<0||age>=14*86400000)continue;
    list.push({...progress,id,roundId:round.id,roundTitle:round.title,groupIndex:item.groupIndex,groupLabel:groupLabel(round,item.groupIndex),updatedAt:{seconds:saved.savedAt/1000}});
  }
  return list;
}
async function loadLatestProgress(){
  const rounds=state.rounds.filter(round=>!state.grade||round.grade===state.grade),roundIds=new Set(rounds.map(round=>round.id)),list=[...state.progressMap.values(),...rounds.flatMap(resumableLocalProgress)].filter(progress=>roundIds.has(progress.roundId)).sort((a,b)=>(b.updatedAt?.seconds||0)-(a.updatedAt?.seconds||0));
  state.resumeTarget=null;$("resumePracticeBtn").classList.add("hidden");if(!list.length){$("currentProgressCard").classList.add("hidden");return;}
  const progress=list[0],round=state.rounds.find(item=>item.id===progress.roundId),counts=effectiveCounts(progress,round),required=requiredCounts(round,progress),isExam=isExamPrepRound(round),items=roundItems(round),latest=items.find(item=>item.groupIndex===progress.groupIndex&&item.sessionIndex===(Number.isInteger(progress.sessionIndex)?progress.sessionIndex:null)),target=latest&&progressStatus(progress,round)!=="done"?latest:items.find(item=>progressStatus(itemProgress(round,item),round)!=="done");
  $("currentProgressCard").classList.remove("hidden");$("currentProgressStatus").textContent=!target?"회차 완료":isExam?`${Number(progress.sessionIndex)+1}/6번 항목`:counts.listen===required.listen&&counts.record===required.record?"완료":`${counts.listen+counts.record}/${required.total}`;
  $("currentProgressText").innerHTML=`<b>${escapeHtml(round.title||progress.roundTitle||"회차")}</b> · ${escapeHtml(progress.groupLabel||`묶음 ${Number(progress.groupIndex)+1}`)}${isExam?` · ${Number(progress.sessionIndex)+1}번 항목`:""}<br><span class="muted">${!target?"이 회차를 모두 마쳤습니다.":isExam?`녹음 ${counts.record}/5`:`듣기 ${counts.listen}/3 · 녹음 ${counts.record}/3`}</span>`;
  if(target){state.resumeTarget={grade:round.grade,roundId:round.id,...target};$("resumePracticeBtn").classList.remove("hidden");}
}
async function resumePractice(){
  if(isInteractionLocked())return alert("현재 녹음 또는 저장이 끝난 뒤 이어해 주세요.");if(state.pendingRecording)return alert("완료된 녹음의 ‘다시 저장’을 먼저 눌러 주세요.");const target=state.resumeTarget;if(!target)return;
  await selectGrade(target.grade);$("gradeSelect").value=state.grade;await selectRound(target.roundId);await openGroup(target.groupIndex,target.sessionIndex);
}
async function selectGrade(grade){
  if(isInteractionLocked()){$("gradeSelect").value=state.grade;return alert("현재 녹음 또는 저장이 끝난 뒤 학년을 변경해 주세요.");}if(state.pendingRecording){$("gradeSelect").value=state.grade;return alert("완료된 녹음의 ‘다시 저장’을 먼저 눌러 주세요.");}
  await stopAllMedia();state.grade=["중1","중2","중3","고1"].includes(grade)?grade:"";$("gradeSelect").value=state.grade;writeLocal(`elistening:lastGrade:${state.student.studentNo}`,state.grade||null);state.round=null;state.groupIndex=null;state.progress=null;state.sessionIndex=null;renderRoundOptions();$("roundSection").classList.toggle("hidden",!state.grade);$("groupSection").classList.add("hidden");$("practiceSection").classList.add("hidden");$("floatingAudio").classList.add("hidden");await loadLatestProgress();
}
function loadExamPrepProgress(round){const sessions=new Map();roundItems(round).forEach(item=>{const progress=itemProgress(round,item);if(progress)sessions.set(item.sessionIndex,progress);});return sessions;}
async function selectRound(roundId){
  if(isInteractionLocked())return alert("현재 녹음 또는 저장이 끝난 뒤 회차를 변경해 주세요.");
  if(state.pendingRecording)return alert("완료된 녹음의 ‘다시 저장’을 먼저 눌러 주세요. 다시 녹음할 필요는 없습니다.");
  await stopAllMedia();state.round=state.rounds.find(round=>round.id===roundId&&round.grade===state.grade)||null;state.groupIndex=null;state.progress=null;state.sessionIndex=null;renderRoundOptions();
  $("practiceSection").classList.add("hidden");$("floatingAudio").classList.add("hidden");if(!state.round){$("groupSection").classList.add("hidden");return;}
  const isExam=isExamPrepRound(state.round),sessions=isExam?loadExamPrepProgress(state.round):null;
  $("groupHeading").textContent=isExam?"항목":"묶음";$("groupScheduleNotice").classList.toggle("hidden",!isExam);if(isExam)$("groupScheduleNotice").textContent="1 → 2 → 3 → 1 → 2 → 3 순서입니다. 아무 항목이나 고르세요.";
  $("groupButtons").innerHTML=roundItems(state.round).map(item=>{const progress=isExam?sessions.get(item.sessionIndex):itemProgress(state.round,item);return `<button type="button" class="btn group-btn ${progressStatus(progress,state.round)}" data-group="${item.groupIndex}"${isExam?` data-session="${item.sessionIndex}"`:""}>${groupButtonContent(state.round,item.groupIndex,item.sessionIndex,progress)}</button>`;}).join("");$("groupSection").classList.remove("hidden");
  $("groupButtons").querySelectorAll("[data-group]").forEach(button=>button.addEventListener("click",()=>openGroup(Number(button.dataset.group),button.hasAttribute("data-session")?Number(button.dataset.session):null)));
}
async function openGroup(index,sessionIndex=null){
  if(isInteractionLocked())return alert("현재 녹음 또는 저장이 끝난 뒤 다른 묶음을 선택해 주세요.");
  if(state.pendingRecording)return alert("완료된 녹음의 ‘다시 저장’을 먼저 눌러 주세요. 다시 녹음할 필요는 없습니다.");
  const range=groupRanges(state.round)[index];if(!range)return;
  await stopAllMedia();state.groupIndex=index;state.sessionIndex=Number.isInteger(sessionIndex)?sessionIndex:null;state.groupQuestions=(state.round.questions||[]).slice(range.start,range.end);
  state.progress={...(state.progressMap.get(currentProgressId(state.round,index,state.sessionIndex))||{studentNo:state.student.studentNo,name:state.student.name,roundId:state.round.id,roundTitle:state.round.title,groupIndex:index,groupLabel:groupLabel(state.round,index),listenCount:0,recordCount:0,totalListenSec:0,totalRecordSec:0,...(Number.isInteger(state.sessionIndex)?{sessionIndex:state.sessionIndex}:{})})};
  $("practiceSection").classList.remove("hidden");$("practiceTitle").textContent=`${state.round.title} · ${groupLabel(state.round,index)}`;
  renderScript();renderProgress();configureAudio();setTimeout(()=>$("practiceSection").scrollIntoView({behavior:"smooth",block:"start"}),50);
}
function questionRows(question){if(Array.isArray(question?.rows)&&question.rows.length)return question.rows;return String(question?.text||"").split("\n").filter(Boolean).map(line=>({english:line,korean:""}));}
function renderScript(){
  $("scriptNumber").textContent=`${groupLabel(state.round,state.groupIndex)} 대본`;
  $("scriptText").innerHTML=`<div class="group-script-list">${state.groupQuestions.map(question=>{const displayNumber=isExamPrepRound(state.round)?question.displayNumber:question.number,title=displayNumber!==null&&displayNumber!==undefined?`<div class="question-script-title">${escapeHtml(displayNumber)}번</div>`:"";return `<section class="question-script">${title}<div class="bilingual-table" role="table" aria-label="${escapeHtml(groupLabel(state.round,state.groupIndex))} 영어와 한글 대본"><div class="bilingual-head english-col" role="columnheader">영어</div><div class="bilingual-head korean-col" role="columnheader">한글</div>${questionRows(question).map(row=>`<div class="bilingual-cell english-col ${state.hideEnglish?"masked":""}" role="cell"><span>${escapeHtml(row.english)}</span></div><div class="bilingual-cell korean-col ${state.hideKorean?"masked":""}" role="cell"><span>${escapeHtml(row.korean)}</span></div>`).join("")}</div></section>`;}).join("")}</div>`;
  $("toggleEnglish").textContent=state.hideEnglish?"영어 보이기":"영어 가리기";$("toggleEnglish").setAttribute("aria-pressed",String(state.hideEnglish));
  $("toggleKorean").textContent=state.hideKorean?"한글 보이기":"한글 가리기";$("toggleKorean").setAttribute("aria-pressed",String(state.hideKorean));
}
function renderProgress(){
  const counts=effectiveCounts(state.progress),required=requiredCounts(),readNo=currentReadNo(),currentMode=mode(),isExam=isExamPrepRound(state.round);
  const questionCount=state.groupQuestions.length;
  $("readSteps").style.setProperty("--read-step-count",String(required.total));
  $("readSteps").innerHTML=Array.from({length:required.total},(_,index)=>{const step=index+1,type=step<=required.listen?"listen":"record",done=step<=counts.listen||(step>required.listen&&step<=required.listen+counts.record);return `<div class="read-step ${type} ${done?"done":""} ${step===readNo?"active":""}">${type==="listen"?`듣기 ${step}`:`녹음 ${step-required.listen}`}</div>`;}).join("");
  if(currentMode==="done"){
    $("readStatus").textContent=isExam?"이 항목의 녹음 5회를 마쳤습니다.":"이 묶음의 듣기 3회와 녹음 3회를 마쳤습니다.";$("readModePill").textContent="완료";$("readModePill").className="status-pill success";
    $("listenInfo").classList.add("hidden");$("recordInfo").classList.add("hidden");$("floatingAudio").classList.add("hidden");
  }else if(currentMode==="listen"){
    $("readStatus").textContent=`듣기 ${readNo}회째 · 음원을 들으며 따라 읽으세요.`;$("readModePill").textContent=`듣기 ${counts.listen}/3`;$("readModePill").className="status-pill";
    $("listenInfo").classList.remove("hidden");$("recordInfo").classList.add("hidden");if(audio.src)$("floatingAudio").classList.remove("hidden");
  }else if(listenPassActive()){
    $("readStatus").textContent="듣기 3회를 모두 인정받았습니다. 재생이 끝나면 녹음이 시작됩니다.";$("readModePill").textContent="듣기 완료";$("readModePill").className="status-pill success";
    $("listenInfo").classList.remove("hidden");$("recordInfo").classList.add("hidden");$("floatingAudio").classList.toggle("hidden",!audio.src);
  }else{
    $("readStatus").textContent=isExam?`녹음 ${counts.record+1}회째 · 전체를 소리 내어 읽으세요.`:`녹음 ${counts.record+1}회째 · ${questionCount}문제를 처음부터 끝까지 읽으세요.`;$("readModePill").textContent=`녹음 ${counts.record}/${required.record}`;$("readModePill").className="status-pill warn";
    $("listenInfo").classList.add("hidden");$("recordInfo").classList.remove("hidden");$("floatingAudio").classList.add("hidden");
  }
  $("recordGuide").textContent=isExam?"녹음을 누르고 전체를 읽은 뒤 정지하세요. 5회 반복합니다.":"녹음을 누르고 처음부터 끝까지 읽은 뒤 정지하세요.";
}

function hasSegmentValue(value){return value!==""&&value!==null&&value!==undefined&&Number.isFinite(Number(value));}
function getSegmentBounds(){
  const group=state.round?.groups?.[state.groupIndex]||{};
  if(group.audioUrl)return {start:0,end:null,source:"group"};
  if(hasSegmentValue(group.segmentStart)||hasSegmentValue(group.segmentEnd))return {start:hasSegmentValue(group.segmentStart)?Number(group.segmentStart):0,end:hasSegmentValue(group.segmentEnd)?Number(group.segmentEnd):null,source:"segment"};
  const timings=[...(state.round?.questionTimings||[])].filter(timing=>Number.isFinite(Number(timing.start))).sort((a,b)=>Number(a.start)-Number(b.start));
  const numbers=new Set(state.groupQuestions.map(question=>Number(question.number))),included=timings.filter(timing=>numbers.has(Number(timing.number)));
  if(included.length){const first=included[0],last=included[included.length-1],next=timings.find(timing=>Number(timing.start)>Number(last.start)),explicitEnd=hasSegmentValue(last.end)?Number(last.end):null;return {start:Number(first.start)||0,end:explicitEnd??(next?Number(next.start):null),source:"questionTimings"};}
  return {start:0,end:null,source:"whole"};
}
function readLocal(key){try{return localStorage.getItem(key);}catch{return null;}}
function writeLocal(key,value){try{if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);}catch{/* 저장소가 차단되어도 연습은 계속 */}}
function listenResumeKey(){return state.audioProgressId?`elistening:resume:${state.audioProgressId}`:"";}
function segmentLength(){const {start,end}=getSegmentBounds(),finish=end??audio.duration;return Number.isFinite(finish)&&finish>start?finish-start:null;}
function listenedMediaSec(){const length=segmentLength(),covered=state.listenedBuckets.size*.5,seconds=covered+(!Number.isFinite(audio.duration)&&!state.mediaTracked?state.activePlayedSec*audio.playbackRate:0);return length?Math.min(length,seconds):seconds;}
function validListenBuckets(buckets,length=null){return Array.isArray(buckets)&&buckets.every(bucket=>Number.isSafeInteger(bucket)&&bucket>=0&&(!length||bucket*.5<length));}
function passCredited(){return state.passCreditedAt!==null;}
function listenPassActive(){return passCredited()&&!state.segmentEnded&&mode()==="record";}
function listenPercentage(){const length=segmentLength();return length?Math.min(100,Math.floor(listenedMediaSec()/length*100)):100;}
function renderListenPercentage(){const length=segmentLength();$("listenPercentage").textContent=length?(passCredited()?"이번 듣기 인정 · 끝까지 들어도 됩니다":`이번 듣기 ${listenPercentage()}% · ${Math.round(LISTEN_PASS_RATIO*100)}%부터 인정`):"이번 듣기 —";}
function showListenStatus(text){$("listenStatus").textContent=text;$("listenStatus").classList.remove("hidden");}
function hideListenStatus(){$("listenStatus").classList.add("hidden");}

function clearListenResume(){const key=listenResumeKey();if(key)writeLocal(key,null);$("listenResumePanel").classList.add("hidden");}
function saveListenResume(){
  if(!state.audioProgressId||!state.progress||mode()!=="listen"||state.completingListen||state.segmentEnded||passCredited())return;
  const {start,end}=getSegmentBounds(),finish=end??audio.duration,position=audio.currentTime;if(!Number.isFinite(position)||position<=start||(Number.isFinite(finish)&&position>=finish))return;
  writeLocal(listenResumeKey(),JSON.stringify({position,buckets:[...state.listenedBuckets],savedAt:Date.now(),...(!Number.isFinite(audio.duration)&&!state.mediaTracked?{fallbackPlayedSec:state.activePlayedSec}:{})}));state.lastResumeSave=Date.now();
}
function restoreListenResume(){
  const key=listenResumeKey(),raw=key&&readLocal(key);if(!raw||mode()!=="listen")return;let saved;try{saved=JSON.parse(raw);}catch{clearListenResume();return;}
  const {start,end}=getSegmentBounds(),finish=end??audio.duration,age=Date.now()-saved?.savedAt,length=segmentLength();
  if(!Number.isFinite(saved?.position)||!validListenBuckets(saved?.buckets,length)||(saved.fallbackPlayedSec!==undefined&&(!Number.isFinite(saved.fallbackPlayedSec)||saved.fallbackPlayedSec<0))||!Number.isFinite(age)||age<0||age>=14*86400000||saved.position<=start||(Number.isFinite(finish)&&saved.position>=finish)){clearListenResume();return;}
  state.listenedBuckets=new Set(saved.buckets);state.mediaTracked=state.listenedBuckets.size>0;state.activePlayedSec=!Number.isFinite(audio.duration)?saved.fallbackPlayedSec||0:0;seekAudio(saved.position);$("listenResumeText").textContent=`이어서 듣기: ${fmtClock(saved.position)}부터`;$("listenResumePanel").classList.remove("hidden");renderListenPercentage();
}
function seekAudio(position){state.lastMediaTime=null;state.seeking=true;audio.currentTime=position;}
function restartListen(){
  clearListenResume();state.listenedBuckets.clear();state.mediaTracked=false;state.activePlayedSec=0;state.lastPlayTick=audio.paused?0:performance.now();state.segmentEnded=false;state.passCreditedAt=null;state.lastResumeSave=Date.now();seekAudio(getSegmentBounds().start);renderListenPercentage();hideListenStatus();
}
function trackListenedTime(){
  if(!state.audioProgressId||mode()!=="listen"||audio.paused||audio.seeking||state.seeking)return;
  const {start,end}=getSegmentBounds(),finish=end??audio.duration,current=Math.max(start,Number.isFinite(finish)?Math.min(finish,audio.currentTime):audio.currentTime),delta=state.lastMediaTime===null?0:current-state.lastMediaTime;
  if(delta>0&&delta<=Math.max(1.5,1.5*audio.playbackRate)){for(let bucket=Math.max(0,Math.floor((state.lastMediaTime-start)/.5)),last=Math.ceil((current-start)/.5);bucket<last;bucket+=1)state.listenedBuckets.add(bucket);state.mediaTracked=true;}
  state.lastMediaTime=current;renderListenPercentage();
}
function cacheCurrentProgress(){const id=currentProgressId(state.round,state.groupIndex,state.sessionIndex);state.progress.updatedAt={seconds:Date.now()/1000};state.progressMap.set(id,{...state.progress,id});renderRoundOptions();updateCurrentGroupButton();}
function configureAudio(){
  state.audioProgressId="";audio.onloadedmetadata=null;audio.pause();audio.removeAttribute("src");audio.load();state.activePlayedSec=0;state.lastPlayTick=0;state.listenedBuckets.clear();state.lastMediaTime=null;state.mediaTracked=false;state.seeking=false;state.segmentEnded=false;state.passCreditedAt=null;state.lastResumeSave=Date.now();$("listenMessage").textContent="";$("listenMessage").classList.add("hidden");$("listenResumePanel").classList.add("hidden");renderListenPercentage();hideListenStatus();
  if(isExamPrepRound(state.round)){$("noAudioNotice").classList.add("hidden");$("floatingAudio").classList.add("hidden");return;}
  const group=state.round?.groups?.[state.groupIndex]||{},url=group.audioUrl||state.round?.wholeAudioUrl;
  if(!url){$("noAudioNotice").classList.remove("hidden");$("floatingAudio").classList.add("hidden");return;}
  $("noAudioNotice").classList.add("hidden");audio.src=url;audio.playbackRate=Number($("speedSelect").value||1);state.audioProgressId=currentProgressId(state.round,state.groupIndex,state.sessionIndex);
  audio.onloadedmetadata=()=>{const {start,end}=getSegmentBounds();seekAudio(Math.min(start,Math.max(0,(audio.duration||start)-0.05)));restoreListenResume();renderListenPercentage();if(end&&end>audio.duration+0.25)console.warn("설정된 묶음 종료 시간이 음원 길이보다 깁니다.");};
  if(mode()==="listen")$("floatingAudio").classList.remove("hidden");
}
function updatePlayedTime(){if(state.lastPlayTick){const now=performance.now();state.activePlayedSec+=Math.max(0,(now-state.lastPlayTick)/1000);state.lastPlayTick=audio.paused?0:now;}}
async function toggleAudio(){
  if((mode()!=="listen"&&!listenPassActive())||!audio.src||state.finishingPass)return;const {start,end}=getSegmentBounds();
  if(audio.paused){state.creditRetryAt=0;if(state.segmentEnded||(end&&audio.currentTime>=end-.15)||(!end&&audio.ended))restartListen();$("listenMessage").classList.add("hidden");try{await audio.play();$("playPause").textContent="일시중지";}catch{$("playPause").textContent="재생";}}
  else{trackListenedTime();updatePlayedTime();audio.pause();saveListenResume();$("playPause").textContent="재생";}
}
function learningSnapshot(readNo){
  const range=groupRanges(state.round)[state.groupIndex];
  const first=state.groupQuestions[0]?.number??(range?.start??0)+1,last=state.groupQuestions[state.groupQuestions.length-1]?.number??range?.end??first;
  const required=requiredCounts(),isExam=isExamPrepRound(state.round);
  return {studentNo:state.student.studentNo,studentName:state.student.name,roundId:state.round.id,roundTitle:state.round.title,groupIndex:state.groupIndex,groupLabel:groupLabel(state.round,state.groupIndex),questionStart:Number(first),questionEnd:Number(last),questionRange:isExam?groupLabel(state.round,state.groupIndex):`${first}-${last}번`,readNo,requiredRecordCount:required.record,startedAtMs:Date.now(),...(isExam?{sessionIndex:state.sessionIndex}:{})};
}
async function creditListenPass(){
  if(mode()!=="listen"||passCredited()||state.completingListen||Date.now()<state.creditRetryAt)return;state.completingListen=true;state.creditRetryAt=0;state.passCreditedAt=Date.now();renderListenPercentage();showListenStatus(`이번 듣기는 ${Math.round(LISTEN_PASS_RATIO*100)}%를 넘겨 인정되었습니다. 재생은 멈추지 않고 끝까지 이어집니다.`);
  trackListenedTime();updatePlayedTime();clearListenResume();
  const duration=Math.max(0,state.activePlayedSec),snapshot=learningSnapshot(currentReadNo()),attemptId=`listen-${uniqueId()}`;
  try{
    const result=await runTransaction(db,async transaction=>{
      const progressRef=doc(db,"progress",progressId(snapshot.studentNo,snapshot.roundId,snapshot.groupIndex,snapshot.sessionIndex)),logRef=doc(db,"activityLogs",attemptId);
      const progressSnap=await transaction.get(progressRef),logSnap=await transaction.get(logRef);if(logSnap.exists())return null;
      const current=progressSnap.exists()?progressSnap.data():{},listenCount=Math.min(3,(Number(current.listenCount)||0)+1),totalListenSec=(Number(current.totalListenSec)||0)+Math.round(duration),recordCount=Number(current.recordCount)||0,totalRecordSec=Number(current.totalRecordSec)||0;
      transaction.set(progressRef,{studentNo:snapshot.studentNo,name:snapshot.studentName,roundId:snapshot.roundId,roundTitle:snapshot.roundTitle,groupIndex:snapshot.groupIndex,groupLabel:snapshot.groupLabel,listenCount,recordCount,totalListenSec,totalRecordSec,updatedAt:serverTimestamp()},{merge:true});
      transaction.set(logRef,{studentNo:snapshot.studentNo,name:snapshot.studentName,roundId:snapshot.roundId,roundTitle:snapshot.roundTitle,groupIndex:snapshot.groupIndex,groupLabel:snapshot.groupLabel,questionStart:snapshot.questionStart,questionEnd:snapshot.questionEnd,questionRange:snapshot.questionRange,type:"listen",durationSec:Math.round(duration),readNo:snapshot.readNo,activityId:attemptId,createdAt:serverTimestamp()});
      return {listenCount,totalListenSec,recordCount,totalRecordSec};
    });
    if(result){Object.assign(state.progress,result);cacheCurrentProgress();renderProgress();try{await loadLatestProgress();}catch(error){console.warn("듣기 저장 후 최신 진행 상황을 불러오지 못했습니다.",error);}}
  }catch(error){
    console.error("듣기 기록 저장 실패",error);state.passCreditedAt=null;state.creditRetryAt=Date.now()+10000;renderListenPercentage();hideListenStatus();
    $("listenMessage").textContent="듣기 인정을 저장하지 못했습니다. 인터넷 연결을 확인한 뒤 음원을 다시 재생해 주세요.";$("listenMessage").classList.remove("hidden");
  }finally{state.completingListen=false;}
}
function stopListenForRecord(){audio.pause();$("playPause").textContent="재생";state.lastPlayTick=0;state.segmentEnded=true;state.listenedBuckets.clear();state.mediaTracked=false;state.passCreditedAt=null;clearListenResume();$("floatingAudio").classList.add("hidden");renderListenPercentage();hideListenStatus();renderProgress();}
function handlePassBoundary(){
  if(state.segmentEnded||state.finishingPass)return;
  if(mode()==="listen")return completeListen();
  if(passCredited())stopListenForRecord();
}
async function completeListen(){
  if(mode()!=="listen"||state.finishingPass||state.segmentEnded)return;state.finishingPass=true;
  try{
    trackListenedTime();updatePlayedTime();
    const length=segmentLength(),listened=listenedMediaSec();
    if(length&&listened<length*LISTEN_PASS_RATIO){
      audio.pause();$("playPause").textContent="재생";restartListen();state.segmentEnded=true;
      $("listenMessage").textContent=`묶음의 절반 이상을 듣지 않아 이번 듣기는 횟수에 들어가지 않았습니다. (들은 부분 ${listenPercentage()}%)`;$("listenMessage").classList.remove("hidden");
      return;
    }
    if(!passCredited())await creditListenPass();
    if(mode()!=="listen"){stopListenForRecord();return;}
    restartListen();showListenStatus(`듣기 ${Number(state.progress?.listenCount)||0}/3회 인정. 재생을 누르면 다음 듣기가 시작됩니다.`);
  }finally{state.completingListen=false;state.finishingPass=false;}
}

function minimumRecordingSec(){const length=isExamPrepRound(state.round)?null:segmentLength();return length?Math.min(60,Math.max(15,length*.5)):15;}
async function startRecording(){
  if(mode()!=="record"||state.busy||state.recording||state.startingRecorder)return;if(state.pendingRecording)return alert("완료된 녹음의 ‘다시 저장’을 눌러 주세요. 다시 녹음할 필요는 없습니다.");if(state.testRecording)return alert("휴대폰 녹음 테스트를 먼저 종료해 주세요.");
  state.startingRecorder=true;$("recordBtn").disabled=true;$("recordBtn").textContent="마이크 준비 중";
  let session;
  try{
    session=await createRecorderSession();session.snapshot=learningSnapshot(currentReadNo());session.snapshot.startedAtMs=Date.now();state.recording=session;
    session.recorder.ondataavailable=event=>{if(event.data?.size)session.chunks.push(event.data);};session.recorder.onerror=()=>failActiveRecording(session,"녹음 중 문제가 발생했습니다. 마이크 권한과 다른 앱의 마이크 사용 여부를 확인한 뒤 다시 시도해 주세요.");session.recorder.onstop=()=>finishRecording(session);
    session.stream.getAudioTracks().forEach(track=>track.addEventListener("ended",()=>{if(!session.intentionalTrackStop)failActiveRecording(session,"마이크 연결이 끊겨 녹음이 반영되지 않았습니다. 다시 녹음하세요.");}));
    session.startedAtPerf=performance.now();session.recorder.start(1000);$("recordBtn").textContent="정지";$("recordBtn").classList.add("recording");$("recordStatus").textContent="녹음 중";
    state.recordTimerId=setInterval(()=>$("recordTimer").textContent=fmtClock((performance.now()-session.startedAtPerf)/1000),250);
    if(document.hidden)failActiveRecording(session,"녹음 중 화면을 벗어나 반영되지 않았습니다. 다시 녹음하세요.");
  }catch(error){console.error("녹음 시작 실패",error);if(session)stopTracks(session);resetRecordUi("");alert(error?.name==="UnsupportedError"?"이 브라우저는 녹음을 지원하지 않습니다. 최신 Safari나 Chrome을 쓰세요.":explainMicrophoneError(error));}
  finally{state.startingRecorder=false;if(state.recording)$("recordBtn").disabled=false;}
}
function stopRecording(){const session=state.recording;if(!session||session.recorder.state==="inactive")return;session.manualStop=true;try{session.recorder.stop();}catch{failActiveRecording(session,"녹음을 끝내지 못해 반영되지 않았습니다. 다시 녹음하세요.");}}
function failActiveRecording(session,message){
  if(!session||session.failed)return;session.failed=true;clearInterval(state.recordTimerId);state.recordTimerId=null;$("recordStatus").textContent=message;
  if(session.recorder?.state!=="inactive"){try{session.recorder.stop();}catch{/* onstop 정리 */}}
  else{stopTracks(session);if(state.recording===session)state.recording=null;resetRecordUi(message);}
}
async function finishRecording(session){
  clearInterval(state.recordTimerId);state.recordTimerId=null;const duration=Math.max(0,(performance.now()-session.startedAtPerf)/1000);stopTracks(session);if(state.recording===session)state.recording=null;
  if(session.failed||!session.manualStop){resetRecordUi(session.failed?$("recordStatus").textContent:"녹음이 중간에 끊겨 반영되지 않았습니다. 다시 녹음하세요.");return;}
  const minimum=minimumRecordingSec();if(duration<minimum){resetRecordUi(`너무 짧습니다. ${session.snapshot.questionRange}을 모두 읽고 정지하세요. (최소 ${minimum}초)`);return;}
  const mimeType=session.recorder.mimeType||session.chunks[0]?.type||"audio/webm",blob=new Blob(session.chunks,{type:mimeType});if(!blob.size){resetRecordUi("녹음 파일이 비어 반영되지 않았습니다. 다시 녹음하세요.");return;}
  state.pendingRecording={blob,mimeType,duration,snapshot:session.snapshot,submissionId:`record-${uniqueId()}`};await uploadPendingRecording();
}
function recordingExtension(mimeType){return mimeType.includes("mp4")?"m4a":mimeType.includes("ogg")?"ogg":"webm";}
async function uploadPendingRecording(){
  const pending=state.pendingRecording;if(!pending||state.busy)return;setBusy(true);$("recordBtn").textContent="저장 중";$("recordStatus").textContent="저장 중";$("retrySavePanel").classList.add("hidden");
  const {snapshot}=pending,path=`recordings/${safePathPart(snapshot.studentNo)}/${safePathPart(snapshot.roundId)}/g${snapshot.groupIndex+1}/${safePathPart(pending.submissionId)}.${recordingExtension(pending.mimeType)}`;
  try{
    const storageRef=ref(storage,path);await uploadBytes(storageRef,pending.blob,{contentType:pending.mimeType});const recordingUrl=await getDownloadURL(storageRef);
    const result=await runTransaction(db,async transaction=>{
      const logRef=doc(db,"activityLogs",pending.submissionId),progressRef=doc(db,"progress",progressId(snapshot.studentNo,snapshot.roundId,snapshot.groupIndex,snapshot.sessionIndex));
      const logSnap=await transaction.get(logRef),progressSnap=await transaction.get(progressRef);if(logSnap.exists())return {duplicate:true,progress:progressSnap.data()||{}};
      const current=progressSnap.exists()?progressSnap.data():{},recordCount=Math.min(snapshot.requiredRecordCount||3,(Number(current.recordCount)||0)+1),totalRecordSec=(Number(current.totalRecordSec)||0)+Math.round(pending.duration),listenCount=Number(current.listenCount)||0,totalListenSec=Number(current.totalListenSec)||0;
      transaction.set(logRef,{studentNo:snapshot.studentNo,name:snapshot.studentName,roundId:snapshot.roundId,roundTitle:snapshot.roundTitle,groupIndex:snapshot.groupIndex,groupLabel:snapshot.groupLabel,questionStart:snapshot.questionStart,questionEnd:snapshot.questionEnd,questionRange:snapshot.questionRange,type:"record",durationSec:Math.round(pending.duration),readNo:snapshot.readNo,recordingUrl,recordingPath:path,mimeType:pending.mimeType,activityId:pending.submissionId,recordingStartedAtMs:snapshot.startedAtMs,...(Number.isInteger(snapshot.sessionIndex)?{sessionIndex:snapshot.sessionIndex}:{}),createdAt:serverTimestamp()});
      transaction.set(progressRef,{studentNo:snapshot.studentNo,name:snapshot.studentName,roundId:snapshot.roundId,roundTitle:snapshot.roundTitle,groupIndex:snapshot.groupIndex,groupLabel:snapshot.groupLabel,listenCount,recordCount,totalListenSec,totalRecordSec,...(Number.isInteger(snapshot.sessionIndex)?{sessionIndex:snapshot.sessionIndex}:{}),updatedAt:serverTimestamp()},{merge:true});
      return {duplicate:false,progress:{recordCount,totalRecordSec,listenCount,totalListenSec}};
    });
    if(state.round?.id===snapshot.roundId&&state.groupIndex===snapshot.groupIndex&&state.sessionIndex===(Number.isInteger(snapshot.sessionIndex)?snapshot.sessionIndex:null)){Object.assign(state.progress,result.progress);cacheCurrentProgress();renderProgress();}
    state.pendingRecording=null;resetRecordUi(result.duplicate?"이미 저장된 녹음입니다. 진도는 한 번만 반영되었습니다.":"녹음 저장이 완료되었습니다.");
    try{await loadLatestProgress();}catch(error){console.warn("녹음 저장 후 최신 진행 상황을 불러오지 못했습니다.",error);}
  }catch(error){console.error("녹음 저장 실패",error);$("recordStatus").textContent="녹음은 완료되었습니다. 다시 녹음하지 말고 ‘다시 저장’을 눌러 주세요.";$("retrySavePanel").classList.remove("hidden");$("recordBtn").textContent="녹음 완료";}
  finally{setBusy(false);if(state.pendingRecording)$("recordBtn").disabled=true;}
}
function updateCurrentGroupButton(){const selector=isExamPrepRound(state.round)?`[data-session="${state.sessionIndex}"]`:`[data-group="${state.groupIndex}"]`,button=$("groupButtons").querySelector(selector);if(!button)return;const status=progressStatus(state.progress,state.round);for(const name of ["not-started","in-progress","done"])button.classList.toggle(name,name===status);button.innerHTML=groupButtonContent(state.round,state.groupIndex,state.sessionIndex,state.progress);}
function resetRecordUi(message){$("recordBtn").disabled=false;$("recordBtn").textContent="녹음";$("recordBtn").classList.remove("recording");$("recordTimer").textContent="00:00";$("recordStatus").textContent=message;$("retrySavePanel").classList.add("hidden");}

async function toggleDeviceTest(){
  if(state.busy||state.recording)return;if(state.testRecording){state.testRecording.manualStop=true;try{state.testRecording.recorder.stop();}catch{failDeviceTest(state.testRecording,"테스트 녹음을 종료하지 못했습니다. 다시 시도해 주세요.");}return;}
  let session;
  try{
    session=await createRecorderSession();state.testRecording=session;session.recorder.ondataavailable=event=>{if(event.data?.size)session.chunks.push(event.data);};session.recorder.onerror=()=>failDeviceTest(session,"테스트 녹음 중 문제가 생겼습니다. 마이크 설정을 확인해 주세요.");session.recorder.onstop=()=>finishDeviceTest(session);
    session.stream.getAudioTracks().forEach(track=>track.addEventListener("ended",()=>{if(!session.intentionalTrackStop)failDeviceTest(session,"테스트 중 마이크 연결이 끊겼습니다. 기기 설정을 확인해 주세요.");}));session.startedAtPerf=performance.now();session.recorder.start(500);
    $("deviceTestBtn").textContent="테스트 녹음 정지";$("deviceTestStatus").textContent="짧게 말한 뒤 정지하세요.";state.testTimerId=setInterval(()=>$("deviceTestTimer").textContent=fmtClock((performance.now()-session.startedAtPerf)/1000),250);
  }catch(error){console.error("기기 테스트 시작 실패",error);if(session)stopTracks(session);$("deviceTestStatus").textContent=error?.name==="UnsupportedError"?"이 브라우저는 녹음 기능을 지원하지 않습니다. 최신 Safari 또는 Chrome에서 시도해 주세요.":explainMicrophoneError(error);}
}
function failDeviceTest(session,message){if(!session||session.failed)return;session.failed=true;$("deviceTestStatus").textContent=message;if(session.recorder?.state!=="inactive"){try{session.recorder.stop();}catch{/* finish에서 정리 */}}else finishDeviceTest(session);}
function finishDeviceTest(session){
  clearInterval(state.testTimerId);state.testTimerId=null;stopTracks(session);if(state.testRecording===session)state.testRecording=null;$("deviceTestBtn").textContent="테스트 녹음 시작";$("deviceTestTimer").textContent="00:00";
  if(session.failed||!session.manualStop){if(!session.failed)$("deviceTestStatus").textContent="테스트 녹음이 예상보다 일찍 끝났습니다. 다시 시도해 주세요.";return;}
  const mimeType=session.recorder.mimeType||session.chunks[0]?.type||"audio/webm",blob=new Blob(session.chunks,{type:mimeType});if(!blob.size){$("deviceTestStatus").textContent="녹음된 소리가 없습니다. 마이크 권한을 확인하고 다시 시도해 주세요.";return;}
  if(state.testAudioUrl)URL.revokeObjectURL(state.testAudioUrl);state.testAudioUrl=URL.createObjectURL(blob);$("deviceTestAudio").src=state.testAudioUrl;$("deviceTestAudio").classList.remove("hidden");$("deviceTestStatus").textContent="녹음됩니다. 재생해서 목소리를 확인하세요.";
}
async function stopAllMedia(){
  trackListenedTime();updatePlayedTime();saveListenResume();state.audioProgressId="";if(!audio.paused)audio.pause();$("playPause").textContent="재생";
  if(state.testRecording){const session=state.testRecording;session.failed=true;try{if(session.recorder.state!=="inactive")session.recorder.stop();}catch{stopTracks(session);}}
}

$("loginForm").addEventListener("submit",async event=>{event.preventDefault();$("loginError").classList.add("hidden");try{await login($("studentNo").value.trim(),$("studentName").value.trim());}catch(error){$("loginError").textContent=error.message;$("loginError").classList.remove("hidden");}});
$("logoutBtn").addEventListener("click",async()=>{if(isInteractionLocked())return alert("녹음을 저장하고 있습니다. 저장이 끝난 뒤 나가 주세요.");if(state.pendingRecording)return alert("완료된 녹음의 ‘다시 저장’을 먼저 눌러 주세요.");await stopAllMedia();sessionStorage.removeItem("elisteningStudent");location.reload();});
$("gradeSelect").addEventListener("change",event=>selectGrade(event.target.value));
$("resumePracticeBtn").addEventListener("click",resumePractice);$("restartListenBtn").addEventListener("click",()=>{if(isInteractionLocked()||state.pendingRecording||mode()!=="listen")return;restartListen();});
$("toggleEnglish").addEventListener("click",()=>{state.hideEnglish=!state.hideEnglish;renderScript();});$("toggleKorean").addEventListener("click",()=>{state.hideKorean=!state.hideKorean;renderScript();});
$("playPause").addEventListener("click",toggleAudio);$("back3").addEventListener("click",()=>{if(isInteractionLocked()||mode()!=="listen")return;const {start}=getSegmentBounds(),position=Math.max(start,audio.currentTime-3);if(position===start)restartListen();else seekAudio(position);});
$("forward3").addEventListener("click",()=>{if(isInteractionLocked()||mode()!=="listen")return;const {end}=getSegmentBounds(),maximum=end??(Number.isFinite(audio.duration)?audio.duration:audio.currentTime+3);seekAudio(Math.max(0,Math.min(maximum,audio.currentTime+3)));});
$("speedSelect").addEventListener("change",event=>{audio.playbackRate=Number(event.target.value);});$("recordBtn").addEventListener("click",()=>state.recording?stopRecording():startRecording());$("retrySaveBtn").addEventListener("click",uploadPendingRecording);$("deviceTestBtn").addEventListener("click",toggleDeviceTest);
audio.addEventListener("play",()=>{state.lastPlayTick=performance.now();state.lastMediaTime=audio.currentTime;});audio.addEventListener("pause",()=>{updatePlayedTime();state.lastPlayTick=0;saveListenResume();});
audio.addEventListener("seeking",()=>{state.seeking=true;state.lastMediaTime=null;});audio.addEventListener("seeked",()=>{state.seeking=false;state.lastMediaTime=audio.currentTime;renderListenPercentage();});
audio.addEventListener("timeupdate",()=>{trackListenedTime();updatePlayedTime();if(!audio.paused&&Date.now()-state.lastResumeSave>=5000)saveListenResume();const {end}=getSegmentBounds();if(end&&audio.currentTime>=end-.08)handlePassBoundary();const length=segmentLength();if(length&&mode()==="listen"&&!state.segmentEnded&&!state.finishingPass&&!passCredited()&&listenedMediaSec()>=length*LISTEN_PASS_RATIO)creditListenPass();});audio.addEventListener("ended",handlePassBoundary);
function leavePracticePage(){trackListenedTime();updatePlayedTime();saveListenResume();if(!audio.paused)audio.pause();$("playPause").textContent="재생";if(listenPassActive())stopListenForRecord();const session=state.recording;if(session&&!session.manualStop&&session.recorder?.state==="recording")failActiveRecording(session,"녹음 중 화면을 벗어나 반영되지 않았습니다. 다시 녹음하세요.");}
document.addEventListener("visibilitychange",()=>{if(document.hidden)leavePracticePage();});window.addEventListener("pagehide",leavePracticePage);
window.addEventListener("beforeunload",event=>{if(state.busy||state.pendingRecording||state.recording){event.preventDefault();event.returnValue="";}});
window.addEventListener("unload",()=>{stopTracks(state.recording);stopTracks(state.testRecording);if(state.testAudioUrl)URL.revokeObjectURL(state.testAudioUrl);});

const cached=sessionStorage.getItem("elisteningStudent");if(cached){try{state.student=JSON.parse(cached);enterApp().catch(()=>sessionStorage.removeItem("elisteningStudent"));}catch{sessionStorage.removeItem("elisteningStudent");}}
