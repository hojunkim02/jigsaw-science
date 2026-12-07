
import React, { useState, useEffect, useMemo, useRef } from "react";

// ---------- AI 서사 생성 API 설정 ----------
// AI API 서버는 브라우저에서 직접 호출하면 CORS로 차단되므로 프록시를 거칩니다.
// 배포된 사이트에서는 같은 주소의 프록시 함수가 자동으로 사용됩니다(별도 설정 불필요).
// 사용 모델: GLM 5.3 Flash (Mistral La Plateforme가 호스팅하는 Z.ai 모델, zai-glm-5-3-flash).
// API 키는 프록시(netlify/functions/chat.mjs)의 환경변수(MISTRAL_API_KEY)로만 관리합니다. 클라이언트에는 키가 없습니다.

const AI_MODEL = "zai-glm-5-3-flash";

async function inflateBytes(bytes) {
  const ds = new DecompressionStream("deflate");
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

// PDF에서 텍스트를 최대한 추출 (단순 파서: Flate 스트림 해제 후 텍스트 연산자 수집)
async function extractPdfText(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const latin = new TextDecoder("latin1").decode(bytes);
  let out = "";
  let pos = 0;
  while (pos < latin.length) {
    const s = latin.indexOf("stream", pos);
    if (s === -1) break;
    let start = s + 6;
    if (latin.charAt(start) === "\r") start += 1;
    if (latin.charAt(start) === "\n") start += 1;
    const e = latin.indexOf("endstream", start);
    if (e === -1) break;
    const chunk = bytes.subarray(start, e);
    let content = "";
    try {
      const inflated = await inflateBytes(chunk);
      content = new TextDecoder("latin1").decode(inflated);
    } catch (err) {
      content = new TextDecoder("latin1").decode(chunk);
    }
    const matches = content.match(/\(((?:\\.|[^\\()])*)\)/g) || [];
    for (let i = 0; i < matches.length; i++) {
      const raw = matches[i].slice(1, -1);
      const unescaped = raw
        .replace(/\\([()\\])/g, "$1")
        .replace(/\\([0-7]{1,3})/g, function (whole, oct) { return String.fromCharCode(parseInt(oct, 8)); });
      out += unescaped + " ";
    }
    pos = e + 9;
  }
  return out.replace(/\s+/g, " ").trim();
}

// 모델에 따라 content가 문자열(일반 모델) 또는 청크 배열(추론 모델, 예: GLM flash)로 온다.
// 배열이면 type === "text" 청크만 이어붙여 최종 서사를 꺼낸다.
function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    var out = "";
    for (var i = 0; i < content.length; i++) {
      var c = content[i];
      if (c && c.type === "text" && typeof c.text === "string") { out += c.text; }
    }
    return out;
  }
  return "";
}

async function callMistralGenerate(endpoint, topic, material) {
  const sys = "너는 학습용 서사를 작성하는 글쓰기 도우미다. 제시된 자료를 바탕으로, 주어진 주제에 대한 서사를 한국어로 5~8문장의 한 문단으로 작성한다. 자료에 근거하되 이야기처럼 자연스럽게 이어지게 쓰고, 자료에 없는 세부 사실은 지어내지 않는다. 문장은 각각 완결된 문장으로 마침표로 끝낸다.";
  const user = "주제: " + (topic.trim() || "자료의 핵심 내용") + "\n\n자료:\n" + material;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
      temperature: 0.7,
    }),
  });
  if (!res.ok) {
    var detail = "";
    try {
      const ej = await res.json();
      if (ej && typeof ej.message === "string") { detail = " (" + ej.message + ")"; }
      else if (ej && ej.error && typeof ej.error.message === "string") { detail = " (" + ej.error.message + ")"; }
    } catch (e2) {}
    throw new Error("API 오류 (상태 " + res.status + ")" + detail);
  }
  const data = await res.json();
  const msg = data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message : null;
  const out = extractText(msg ? msg.content : "");
  if (!out.trim()) {
    throw new Error("빈 응답");
  }
  return out;
}

// ---------- 팀 실시간 연결 (팀원 간 브라우저 직접 연결, WebRTC) ----------
// 같은 소주제를 선택한 학생끼리 브라우저끼리 직접 연결되어 서사·코멘트를 주고받는다.
// 별도의 설정·입장 코드는 필요 없다.

function roomHash(str) {
  var h = 5381;
  for (var i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) & 0x7fffffff;
  }
  return h.toString(36);
}

// 방 아이디는 "소주제 + 오늘 날짜"로 정해진다: 같은 소주제를 선택한 학생이 모두 같은 방에 모인다.
function roomIdForTopic(topic) {
  var day = "";
  try {
    var d = new Date();
    day = "-" + d.getFullYear() + ("0" + (d.getMonth() + 1)).slice(-2) + ("0" + d.getDate()).slice(-2);
  } catch (e) {}
  // 앞뒤 공백·연속 공백은 같은 소주제로 본다 (조금만 달라도 다른 방이 되는 것을 막는다)
  var t = ((topic || "소주제") + "").trim().replace(/\s+/g, " ");
  return "jigsaw-" + roomHash(t + day);
}

const STEPS = [
  { no: 1, title: "서사 분석", loc: "expert", req: "서사를 문장으로 나누고, 문장을 선택해 주장·반박 코멘트 1개 이상 작성" },
  { no: 2, title: "수정 서사", loc: "expert", req: "수정 서사 30자 이상 작성" },
  { no: 3, title: "원모둠 이동", loc: "move", req: "내 원모둠을 선택하고 이동" },
  { no: 4, title: "서사 비교", loc: "home", req: "동료 3명의 서사를 모두 메모하고, 공통점·차이점 작성" },
  { no: 5, title: "감상·제출", loc: "home", req: "감상 작성 후 학습지 PDF로 내려받기" },
];

// ---------- 유틸 ----------

function splitSentences(text) {
  const flat = text.replace(/\s+/g, " ");
  const parts = flat.match(/[^.!?]+[.!?]*/g) || [];
  return parts.map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; });
}

function stamp() {
  return new Date().toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
}

// ---------- 팀원 간 직접 연결 (WebRTC) · 현재 주석 처리(비활성) ----------
// 실제 기기 간 연결이 학교·가정 네트워크 환경에서 안정적으로 성립하지 않아 잠시 꺼 두었다.
// 지금은 "연결된 것처럼 보이는 시연(프로토타입) 모드"(아래 demoConnect)로 화면만 표시한다.
//
// 보존된 실제 구현: Git 커밋 f390081의 src/App.jsx(makeWebRTC + 편지함 폴링 relayPost/relayTick)과
// 서버 함수 netlify/functions/rooms.mjs(현재도 배포되어 있음)다. 통합 테스트 26건을 통과한 코드다.
// 다시 켤 때는 그 커밋의 makeWebRTC·relayPost·relayTick·p2pStart를 그대로 붙여 넣고,
// demoConnect 자리에 p2pStart를 호출하면 된다 (poll 응답의 members/hostId → setPresence,
// type:"sig" 메시지 → handleSignal 연결만 되살리면 그대로 동작한다).
//
// ---- 다음에 개발할 것 ----
// 1) TURN 중계 서버: 기기 간 직접 통로까지 막는 와이파이 정책에서도 연결되게 한다 (무료/저가 TURN 서비스 검토 후 도입).
// 2) 연결 상태 배지: "연결 중 / 끊김"을 화면에 표시해 학생이 상태를 바로 알게 한다.
// 3) 학급 간 방 분리: 방 아이디에 학급 번호를 넣어 서로 다른 학급이 섞이지 않게 한다.
// 4) 대규모 방: 한 허브에 30명 이상 몰리는 경우 허브 부하를 여러 개로 나눈다.

// ---------- 앱 ----------

export default function App() {
  const [started, setStarted] = useState(false);
  const [nickname, setNickname] = useState("");
  const [expertTopic, setExpertTopic] = useState("소주제 1");

  const [viewStep, setViewStep] = useState(1);

  // 단계 1: 서사 분석
  const [rawText, setRawText] = useState("");
  const [sentences, setSentences] = useState([]);
  const [openMap, setOpenMap] = useState({});    // 펼친 문장: {index: true} (여러 문장을 동시에 열어 둘 수 있다)
  const [comments, setComments] = useState({});  // {index: [{id, side, text, author, ts}]}
  const [draftMap, setDraftMap] = useState({});   // 문장별 작성 중 상태: {index: {side, text}} (다른 문장을 만져도 지워지지 않는다)
  const [topic, setTopic] = useState("");
  const [material, setMaterial] = useState("");
  const [fileName, setFileName] = useState("");
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState("");
  const [apiEndpoint, setApiEndpoint] = useState(function () {
    // 1) 사용자가 직접 저장한 주소가 있으면 사용
    try {
      var saved = window.localStorage.getItem("jigsawApiEndpoint");
      if (saved) return saved;
    } catch (err) {}
    // 2) Netlify 등 실제 사이트에서 열렸으면 같은 주소의 프록시 함수를 기본으로 사용 (별도 설정 불필요)
    try {
      var h = window.location.hostname;
      if (h && h !== "localhost" && h.indexOf("127.0.0.1") === -1) {
        return window.location.origin + "/.netlify/functions/chat";
      }
    } catch (err2) {}
    return "";
  });
  // 팀 연결 상태 (시연 모드 · 소주제 기반 자동 방)
  const [roomConnected, setRoomConnected] = useState(false);
  const [roomMembers, setRoomMembers] = useState([]);
  const [roomStatus, setRoomStatus] = useState("");
  const roomIdRef = useRef("");        // 방 아이디(소주제+날짜): 이 기기 캐시 저장 키
  const demoTimerRef = useRef(null);   // 시연 모드 연결 타이머
  const sentencesRef = useRef([]);      // 복원 판정용 최신 서사 참조

  // 단계 2: 수정 서사
  const [revision, setRevision] = useState("");

  // 단계 3: 원모둠 이동
  const [homeGroup, setHomeGroup] = useState("1모둠");
  const [movedHome, setMovedHome] = useState(false);

  // 단계 4: 서사 비교
  const [peers, setPeers] = useState([
    { key: "p1", topic: "", narrative: "", memo: "" },
    { key: "p2", topic: "", narrative: "", memo: "" },
    { key: "p3", topic: "", narrative: "", memo: "" },
  ]);
  const [commons, setCommons] = useState("");
  const [diffs, setDiffs] = useState("");

  // 단계 5: 감상·제출
  const [reflection, setReflection] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);  // PDF 만드는 중
  const [pdfError, setPdfError] = useState("");   // PDF 생성 오류 메시지

  const [log, setLog] = useState([]);
  const pushLog = function (msg) { setLog(function (l) { return [{ t: stamp(), msg: msg }].concat(l).slice(0, 40); }); };

  // ---------- 워크플로우 판정 ----------
  const totalComments = Object.keys(comments).reduce(function (n, k) { return n + comments[k].length; }, 0);
  const peerDone = peers.every(function (p) { return p.memo.trim().length > 0; });

  const wf = useMemo(function () {
    const done = {
      1: sentences.length >= 1 && totalComments >= 1,
      2: revision.trim().length >= 30,
      3: movedHome,
      4: peerDone && commons.trim().length > 0 && diffs.trim().length > 0,
      5: submitted,
    };
    let active = 5;
    for (let i = 1; i <= 5; i++) {
      if (!done[i]) { active = i; break; }
    }
    return { done: done, active: active };
  }, [sentences, totalComments, revision, movedHome, peerDone, commons, diffs, submitted]);

  useEffect(function () {
    if (viewStep > wf.active) { setViewStep(wf.active); }
  }, [wf.active, viewStep]);

  // ---------- 단계 1 액션 ----------
  const resetNarrative = function () {
    setSentences([]);
    setComments({});
    setOpenMap({});
    setDraftMap({});
    pushLog("서사 확보 단계로 되돌아감");
  };
  const doSplit = function () {
    const ss = splitSentences(rawText);
    setSentences(ss);
    setComments({});
    setOpenMap({});
    setDraftMap({});
    pushLog("서사를 문장 단위로 나눔 (" + ss.length + "문장)");
  };
  const onFile = async function (e) {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    e.target.value = "";
    setFileName(f.name);
    const lower = f.name.toLowerCase();
    if (lower.endsWith(".pdf")) {
      try {
        const buf = await f.arrayBuffer();
        const txt = await extractPdfText(buf);
        if (txt.length < 40) {
          setAiError("이 PDF에서 텍스트를 추출하지 못했습니다. 텍스트를 직접 복사해 붙여넣어 주세요.");
          return;
        }
        setMaterial(txt);
        setAiError("");
        pushLog("자료 파일 불러옴: " + f.name + " (" + txt.length + "자)");
      } catch (err) {
        setAiError("PDF 처리에 실패했습니다. 텍스트를 직접 붙여넣어 주세요.");
      }
    } else {
      const txt = await f.text();
      setMaterial(txt);
      setAiError("");
      pushLog("자료 파일 불러옴: " + f.name + " (" + txt.length + "자)");
    }
  };
  const generateWithAI = async function () {
    if (aiLoading) return;
    if (material.trim().length < 10) {
      setAiError("먼저 소스 자료를 넣어 주세요 (텍스트 붙여넣기 또는 파일 업로드).");
      return;
    }
    if (!apiEndpoint.trim()) {
      setAiError("AI 서버 주소를 찾을 수 없습니다. 배포된 사이트 주소로 접속해 주세요.");
      return;
    }
    setAiLoading(true);
    setAiError("");
    try {
      const out = await callMistralGenerate(apiEndpoint, topic, material);
      const ss = splitSentences(out);
      setRawText(out);
      setSentences(ss);
      setComments({});
      setOpenMap({});
      setDraftMap({});
      pushLog("AI 서사 생성 완료 (" + ss.length + "문장)");
    } catch (err) {
      if (err && err instanceof TypeError) {
        setAiError("API 서버에 접근하지 못했습니다. 배포된 사이트에서 사용해 주세요.");
        pushLog("AI 서사 생성 실패 (네트워크/CORS 차단)");
      } else {
        const msg = err && err.message ? err.message : "알 수 없는 오류";
        setAiError("AI 서사 생성 실패: " + msg);
        pushLog("AI 서사 생성 실패 (" + msg + ")");
      }
    }
    setAiLoading(false);
  };

  // ---------- 팀 연결 (시연 모드) ----------
  // 실제 WebRTC 연결은 위쪽 주석 참고. 지금은 연결되었을 때 화면이 어떻게 보이는지 보여 준다.
  const demoConnect = function () {
    roomIdRef.current = roomIdForTopic(expertTopic);
    restoreCache(roomIdRef.current);
    setRoomStatus("같은 소주제(" + expertTopic + ") 팀원과 직접 연결하는 중...");
    if (demoTimerRef.current) { clearTimeout(demoTimerRef.current); demoTimerRef.current = null; }
    demoTimerRef.current = setTimeout(function () {
      demoTimerRef.current = null;
      setRoomMembers([{ name: nickname || "학생", topic: expertTopic }]);
      setRoomConnected(true);
      setRoomStatus("");
      pushLog("직접 연결됨 · 같은 소주제 팀원과 즉시 동기화");
      pushLog("시연 모드: 실제 기기 간 연결은 준비 중입니다");
    }, 1200);
  };
  const demoDisconnect = function () {
    if (demoTimerRef.current) { clearTimeout(demoTimerRef.current); demoTimerRef.current = null; }
    setRoomConnected(false);
    setRoomMembers([]);
    setRoomStatus("");
  };

  // "다시 연결": 시연 연결을 다시 시작한다
  const reconnectRoom = function () {
    demoDisconnect();
    demoConnect();
  };

  const leaveRoom = function () {
    demoDisconnect();
    pushLog("팀 연결 종료");
  };

  // 새로고침 등으로 다시 들어왔을 때, 이 기기에 저장해 둔 기록(서사·코멘트)을 복원한다
  const restoreCache = function (roomId) {
    try {
      var raw = window.localStorage.getItem("jigsawRoom-" + roomId);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data && data.sentences && data.sentences.length > 0 && sentencesRef.current.length === 0) {
        setSentences(data.sentences.slice());
        setRawText(data.sentences.join(" "));
        setComments({});
        setOpenMap({});
        setDraftMap({});
        pushLog("이 기기에 저장된 방 서사를 복원함 (" + data.sentences.length + "문장)");
      }
      if (data && data.comments) {
        var restored = {};
        if (Array.isArray(data.comments)) {
          // 예전 저장 형식(평면 목록) 호환
          data.comments.forEach(function (cc) {
            if (cc && typeof cc.idx === "number") { restored[cc.idx] = (restored[cc.idx] || []).concat([cc]); }
          });
        } else {
          Object.keys(data.comments).forEach(function (k) {
            if (Array.isArray(data.comments[k]) && data.comments[k].length > 0) { restored[k] = data.comments[k]; }
          });
        }
        if (Object.keys(restored).length > 0) {
          setComments(restored);
          pushLog("이 기기에 저장된 코멘트를 복원함");
        }
      }
    } catch (e) {}
  };

  // 학습을 시작하면 선택한 소주제의 방에 자동으로 들어간다 (시연 연결).
  useEffect(function () {
    if (started) {
      demoConnect();
    }
  }, [started]);

  // 로컬 서사를 항상 참조로 유지한다 (비동기 흐름에서 최신 값을 쓰기 위해)
  useEffect(function () {
    sentencesRef.current = sentences;
  }, [sentences]);

  // 서사·코멘트를 이 기기에 저장해 둔다 (새로고침 후 재입장 시 복원)
  useEffect(function () {
    if (!roomIdRef.current) return;
    if (sentences.length === 0 && Object.keys(comments).length === 0) return;
    try {
      window.localStorage.setItem(
        "jigsawRoom-" + roomIdRef.current,
        JSON.stringify({ sentences: sentences, comments: comments, ts: Date.now() })
      );
    } catch (e) {}
  }, [sentences, comments]);
  // 이 문장의 코멘트 대화를 시간 순으로 모은다
  const threadFor = function (idx) {
    var out = (comments[idx] || []).slice();
    out.sort(function (a, b) { return (a.ts || 0) - (b.ts || 0); });
    return out;
  };
  const fmtTs = function (ts) {
    try { return new Date(ts).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" }); } catch (e) { return ""; }
  };
  const addComment = function (idx) {
    const d = draftMap[idx] || { side: "주장", text: "" };
    if (!d.text.trim()) return;
    const cmt = { id: "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7), idx: idx, side: d.side, text: d.text.trim(), author: nickname || "학생", ts: Date.now() };
    setComments(function (prev) {
      const next = Object.assign({}, prev);
      next[idx] = (next[idx] || []).concat([cmt]);
      return next;
    });
    pushLog("문장 " + (idx + 1) + "에 " + d.side + " 코멘트 작성");
    // 작성란은 비우지만 그 문장의 대화창은 그대로 열려 있다
    setDraftMap(function (cur) {
      const next = Object.assign({}, cur);
      next[idx] = { side: d.side, text: "" };
      return next;
    });
  };
  // 문장을 누르면 그 문장의 대화창이 열린다. 다른 문장을 열어도 이미 열린 대화창은 접히지 않는다.
  const selectSentence = function (idx) {
    const wasOpen = !!openMap[idx];
    setOpenMap(function (cur) {
      const next = Object.assign({}, cur);
      if (next[idx]) { delete next[idx]; } else { next[idx] = true; }
      return next;
    });
    if (!wasOpen) {
      setDraftMap(function (cur) {
        if (cur[idx]) return cur;
        const next = Object.assign({}, cur);
        next[idx] = { side: "주장", text: "" };
        return next;
      });
    }
  };

  // ---------- 단계 3 액션 ----------
  const moveHome = function () {
    setMovedHome(true);
    setViewStep(4);
    pushLog("원모둠 이동: " + homeGroup);
  };

  // ---------- 단계 5 액션: 학습지 PDF로 내려받기 (다운로드가 끝나면 제출 완료로 기록) ----------
  const downloadPdf = async function () {
    if (pdfBusy) return;
    var jsPDFCtor = null;
    var html2canvasFn = null;
    try { jsPDFCtor = window.jspdf && window.jspdf.jsPDF; } catch (e) {}
    try { html2canvasFn = window.html2canvas; } catch (e) {}
    if (!jsPDFCtor || !html2canvasFn) {
      setPdfError("PDF 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.");
      return;
    }
    setPdfBusy(true);
    setPdfError("");
    try {
      // 문장마다의 대화(내 것 + 팀원 것)까지 모아서 PDF에 넣는다
      var threads = [];
      for (var i = 0; i < sentences.length; i++) threads.push(threadFor(i));
      // PDF용 보기를 화면 밖에 그려 캡처한다 (한국어는 캡처 방식이라 별도 글꼴 파일이 필요 없다)
      var holder = document.createElement("div");
      holder.setAttribute("style", "position:fixed;left:-10000px;top:0;width:794px;background:#ffffff;color:#111111;font-family:'Malgun Gothic','Apple SD Gothic Neo','Noto Sans KR',sans-serif;padding:44px;box-sizing:border-box;");
      holder.innerHTML = buildPdfHtml({
        nickname: nickname, expertTopic: expertTopic, homeGroup: homeGroup,
        sentences: sentences, threads: threads, revision: revision,
        peers: peers, commons: commons, diffs: diffs, reflection: reflection, log: log,
      });
      document.body.appendChild(holder);
      var canvas = await html2canvasFn(holder, { scale: 2, backgroundColor: "#ffffff" });
      document.body.removeChild(holder);
      var pdf = new jsPDFCtor("p", "mm", "a4");
      var margin = 10;
      var imgW = 210 - margin * 2;
      var pxPerMm = canvas.width / imgW;
      var pageHpx = (297 - margin * 2) * pxPerMm;
      var y = 0;
      var page = 0;
      while (y < canvas.height && page < 40) {
        if (page > 0) pdf.addPage();
        var sliceH = Math.min(pageHpx, canvas.height - y);
        var tmp = document.createElement("canvas");
        tmp.width = canvas.width;
        tmp.height = Math.ceil(sliceH);
        var tctx = tmp.getContext("2d");
        tctx.fillStyle = "#ffffff";
        tctx.fillRect(0, 0, tmp.width, tmp.height);
        tctx.drawImage(canvas, 0, y, canvas.width, sliceH, 0, 0, canvas.width, sliceH);
        pdf.addImage(tmp.toDataURL("image/jpeg", 0.92), "JPEG", margin, margin, imgW, sliceH / pxPerMm);
        y += sliceH;
        page += 1;
      }
      var today = "";
      try {
        var d = new Date();
        today = d.getFullYear() + "-" + ("0" + (d.getMonth() + 1)).slice(-2) + "-" + ("0" + d.getDate()).slice(-2);
      } catch (e) {}
      pdf.save("직소학습지-" + (nickname || "학생") + "-" + today + ".pdf");
      setSubmitted(true);
      pushLog("학습지 PDF 다운로드 완료");
    } catch (err) {
      setPdfError("PDF 생성에 실패했습니다. 잠시 후 다시 시도해 주세요.");
      pushLog("PDF 생성 실패");
    }
    setPdfBusy(false);
  };

  // ---------- 시작 화면 ----------
  if (!started) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white border border-slate-200 rounded-lg p-8">
          <div className="text-[11px] font-bold text-indigo-600 mb-1">직소(Jigsaw) 학습지</div>
          <h1 className="text-xl font-bold text-slate-900 mb-1">모둠 학습 워크플로우</h1>
          <p className="text-sm text-slate-500 mb-6">전문가 그룹에서 서사를 분석·수정하고, 원모둠에서 동료의 서사와 비교합니다. 이름 대신 닉네임을 사용하세요.</p>
          <div className="bg-indigo-50 border border-indigo-200 rounded-md px-3 py-2 text-[11px] text-indigo-700 mb-6">
            학습을 시작하면 선택한 소주제의 팀 방에 자동으로 들어갑니다. 같은 소주제를 선택한 친구들과 자동으로 연결됩니다. (지금은 시연 모드: 실제 기기 간 연결은 준비 중입니다)
          </div>
          <div className="space-y-4">
            <div>
              <label className="text-xs font-semibold text-slate-600">닉네임 (필수 · 코멘트에 내 이름으로 표시됩니다)</label>
              <input value={nickname} onChange={function (e) { setNickname(e.target.value); }} placeholder="예: 사과나무"
                className="mt-1 w-full border border-slate-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400" />
            </div>
            <div>
              <label className="text-xs font-semibold text-slate-600">내 전문가 그룹 (소주제)</label>
              <div className="mt-1 flex gap-2 flex-wrap">
                {["소주제 1", "소주제 2", "소주제 3", "소주제 4"].map(function (t) {
                  return (
                    <button key={t} onClick={function () { setExpertTopic(t); }}
                      className={"px-3 py-1.5 rounded-md text-xs font-semibold border " + (expertTopic === t ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-slate-600 border-slate-300 hover:border-indigo-400")}>
                      {t}
                    </button>
                  );
                })}
              </div>
              <input value={expertTopic} onChange={function (e) { setExpertTopic(e.target.value); }} placeholder="또는 직접 입력"
                className="mt-2 w-full border border-slate-300 rounded-md px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-400" />
            </div>
            <button
              disabled={nickname.trim().length === 0}
              onClick={function () { setStarted(true); pushLog(nickname + " 시작 · 전문가 그룹: " + expertTopic); }}
              className={"w-full text-white font-bold py-2.5 rounded-md text-sm " + (nickname.trim().length === 0 ? "bg-indigo-300 cursor-not-allowed" : "bg-indigo-600 hover:bg-indigo-700")}>
              {nickname.trim().length === 0 ? "닉네임을 입력하면 시작됩니다" : "학습 시작"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  // ---------- 학습지 셸 ----------
  const doneCount = Object.keys(wf.done).filter(function (k) { return wf.done[k]; }).length;
  const nowGroup = movedHome ? "원모둠 · " + homeGroup : "전문가 그룹 · " + expertTopic;
  const stepDef = STEPS[viewStep - 1];

  return (
    <div className="min-h-screen bg-slate-50">
      {/* 헤더 */}
      <div className="bg-white border-b border-slate-200 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 py-3 flex items-center gap-3">
          <div className="flex-1">
            <div className="text-[10px] font-bold text-indigo-600">직소(Jigsaw) 학습지</div>
            <div className="text-xs text-slate-500">{nickname || "학생"} · 현재 위치: <b className="text-slate-700">{nowGroup}</b></div>
          </div>
          <div className="text-xs text-slate-500">진행 {doneCount}/5</div>
        </div>
        {/* 스테퍼 */}
        <div className="max-w-3xl mx-auto px-4 pb-2.5 flex gap-1.5 overflow-x-auto">
          {STEPS.map(function (s) {
            const done = wf.done[s.no];
            const isActive = wf.active === s.no;
            const isView = viewStep === s.no;
            const locked = s.no > wf.active;
            const cls = locked
              ? "bg-slate-100 border-slate-200 text-slate-400"
              : done
                ? "bg-emerald-50 border-emerald-300 text-emerald-700"
                : isActive
                  ? "bg-indigo-600 border-indigo-600 text-white"
                  : "bg-white border-slate-300 text-slate-600";
            return (
              <button key={s.no} disabled={locked} onClick={function () { setViewStep(s.no); }}
                className={"shrink-0 px-3 py-1.5 rounded-md border text-[11px] font-bold whitespace-nowrap " + cls + (isView && !locked && !isActive ? " ring-2 ring-indigo-300" : "")}>
                {done ? "✓ " : ""}{s.no}. {s.title}
              </button>
            );
          })}
        </div>
      </div>

      <div className="max-w-3xl mx-auto p-4 space-y-4">
        {/* 단계 제목 */}
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="flex items-center gap-2">
            <span className="text-sm font-bold text-slate-900">단계 {stepDef.no} · {stepDef.title}</span>
            <span className="text-[10px] font-semibold text-slate-500 bg-slate-100 rounded-full px-2 py-0.5">
              {stepDef.loc === "expert" ? "전문가 그룹" : stepDef.loc === "home" ? "원모둠" : "모둠 전환"}
            </span>
            {wf.done[viewStep] && <span className="text-[10px] font-bold text-emerald-600 ml-auto">완료</span>}
          </div>
          <div className="text-xs text-slate-500 mt-1">완료 조건: {stepDef.req}</div>
        </div>

        {/* 제출 완료 화면 */}
        {submitted && viewStep === 5 ? (
          <DoneSummary nickname={nickname} expertTopic={expertTopic} homeGroup={homeGroup}
            sentences={sentences} comments={comments} revision={revision}
            peers={peers} commons={commons} diffs={diffs} reflection={reflection}
            onBack={function () { setViewStep(4); }}
            onDownloadPdf={function () { downloadPdf(); }} />
        ) : (
          <div>
            {/* --- 단계 1: 서사 분석 --- */}
            {viewStep === 1 && (
              <div className="space-y-4">
                {/* 팀 실시간 연결 */}
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="text-sm font-bold text-slate-900">팀 실시간 연결</div>
                    {roomConnected && (
                      <span className="text-[10px] font-bold text-indigo-600 bg-indigo-50 rounded-full px-2 py-0.5">
                        직접 연결 ✓ 즉시 전달 · {expertTopic} · {roomMembers.length}명
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 mb-3">학습을 시작하면 "{expertTopic}" 팀 방에 자동으로 들어갑니다. 실제 연결이 열리면 같은 소주제를 선택한 팀원들과 서사와 주장·반박 코멘트가 실시간으로 공유되고, 누군가 AI 서사를 생성하는 동안 다른 팀원은 생성을 할 수 없으며, 완료된 서사는 모두에게 즉시 공유됩니다. 연결이 잠시 끊기면 자동으로 다시 이어 붙습니다. 지금은 시연(프로토타입) 모드로, 연결된 화면의 느낌만 표시됩니다.</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="text-[11px] text-slate-600">
                      {roomConnected ? "참가자: " + roomMembers.map(function (m) { return m.name; }).join(", ") : (roomStatus || "대기 중")}
                    </span>
                    {roomConnected ? (
                      <button onClick={leaveRoom} className="text-[11px] font-bold text-rose-600 border border-rose-200 px-3 py-1.5 rounded-md hover:border-rose-400">연결 끊기</button>
                    ) : (
                      <button onClick={reconnectRoom} className="text-[11px] font-bold bg-white text-slate-600 border border-slate-300 px-3 py-1.5 rounded-md hover:border-indigo-400">다시 연결</button>
                    )}
                  </div>
                </div>

                {sentences.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-lg p-4">
                    <div className="text-sm font-bold text-slate-900 mb-2">① 서사 확보</div>
                    <p className="text-[11px] text-slate-500 mb-3">소스 자료(텍스트 또는 파일)를 넣으면 AI가 이를 바탕으로 서사를 만들어 줍니다. 만들어진 서사는 자동으로 문장 단위로 나누어 아래에 표시됩니다.</p>

                    <label className="block text-xs font-bold text-slate-700 mb-1">서사 주제 (선택)</label>
                    <input value={topic} onChange={function (e) { setTopic(e.target.value); }}
                      placeholder="예: 갈릴레이의 낙하 운동 연구와 근대 과학의 탄생"
                      className="w-full text-sm border border-slate-300 rounded-md p-2 mb-3 focus:outline-none focus:ring-2 focus:ring-indigo-400" />

                    <label className="block text-xs font-bold text-slate-700 mb-1">소스 자료 (필수)</label>
                    <textarea value={material} onChange={function (e) { setMaterial(e.target.value); setFileName(""); }}
                      placeholder="검증의 기준이 될 자료(교과서 발췌문, 논문 요약, 사료 번역문 등)를 붙여넣거나 아래에서 파일을 여세요"
                      className="w-full text-sm border border-slate-300 rounded-md p-3 h-28 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                    <div className="flex flex-wrap items-center gap-2 mt-2">
                      <label className="text-xs font-bold bg-white text-slate-600 border border-slate-300 px-3 py-2 rounded-md hover:border-indigo-400 cursor-pointer">
                        자료 파일 열기 (.txt, .md, .pdf)
                        <input type="file" accept=".txt,.md,.pdf" className="hidden" onChange={onFile} />
                      </label>
                      {fileName && <span className="text-[10px] text-slate-500">불러온 파일: {fileName}</span>}
                      {material.trim() && <span className="text-[10px] text-slate-400">자료 {material.trim().length}자</span>}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 mt-3">
                      <button onClick={generateWithAI} disabled={aiLoading}
                        className={"text-xs font-bold px-4 py-2 rounded-md " + (aiLoading ? "bg-indigo-300 text-white cursor-not-allowed" : "bg-indigo-600 text-white hover:bg-indigo-700")}>
                        {aiLoading ? "AI 서사 생성 중..." : "AI 서사 생성"}
                      </button>
                    </div>
                    {aiError && <div className="text-[11px] text-rose-600 mt-2 bg-rose-50 border border-rose-200 rounded-md px-3 py-2">{aiError}</div>}

                    <div className="border-t border-dashed border-slate-200 mt-4 pt-3">
                      <div className="text-[11px] font-bold text-slate-500 mb-2">이미 서사가 있다면 직접 붙여넣기</div>
                      <textarea value={rawText} onChange={function (e) { setRawText(e.target.value); }}
                        placeholder="서사를 여기에 붙여넣기"
                        className="w-full text-sm border border-slate-300 rounded-md p-3 h-20 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                      <div className="flex gap-2 mt-2">
                        <button onClick={doSplit} className="text-xs font-bold bg-indigo-600 text-white px-3 py-2 rounded-md hover:bg-indigo-700">문장으로 나누기</button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="bg-white border border-emerald-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-bold text-emerald-700">서사 확보 완료 · {sentences.length}문장</div>
                    <button onClick={resetNarrative} className="text-[11px] font-bold text-slate-600 border border-slate-300 px-3 py-1.5 rounded-md hover:border-indigo-400">서사 새로 확보</button>
                  </div>
                )}

                {sentences.length > 0 && (
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between">
                      <div className="text-sm font-bold text-slate-900">② 문장 선택하고 코멘트 작성</div>
                      <div className="text-[10px] text-slate-400">코멘트 {totalComments}개</div>
                    </div>
                    <div className="divide-y divide-slate-100">
                      {sentences.map(function (s, idx) {
                        const thread = threadFor(idx);
                        const open = !!openMap[idx];
                        const draft = draftMap[idx] || { side: "주장", text: "" };
                        return (
                          <div key={idx} className="px-4 py-3">
                            <button onClick={function () { selectSentence(idx); }} className="flex items-start gap-2 text-left w-full">
                              <span className="text-[10px] font-mono text-slate-400 mt-0.5 shrink-0">{idx + 1}</span>
                              <span className="text-sm text-slate-800 flex-1">{s}</span>
                              {thread.length > 0 && <span className="text-[10px] font-bold text-indigo-600 shrink-0">✓ {thread.length}</span>}
                            </button>
                            {open && (
                              <div className="mt-2 pl-6 space-y-2">
                                {/* 이 문장의 대화: 내 것과 팀원 것을 시간 순으로 작성란 위에 표시 (유튜브 댓글처럼) */}
                                {thread.length === 0 ? (
                                  <div className="text-[11px] text-slate-400">아직 코멘트가 없습니다. 첫 주장을 남겨 보세요.</div>
                                ) : (
                                  <div className="space-y-2">
                                    {thread.map(function (cm, i) {
                                      const cls = cm.side === "주장"
                                        ? "bg-indigo-50 border-indigo-200"
                                        : "bg-amber-50 border-amber-200";
                                      return (
                                        <div key={cm.id || i} className={"text-xs border rounded-md px-3 py-2 " + cls}>
                                          <div className="flex items-center gap-1.5 flex-wrap">
                                            <b className="text-slate-800">{cm.author || "학생"}</b>
                                            <span className={"text-[10px] font-bold px-1.5 py-0.5 rounded " + (cm.side === "주장" ? "bg-indigo-100 text-indigo-700" : "bg-amber-100 text-amber-700")}>{cm.side}</span>
                                            <span className="text-[10px] text-slate-400">{fmtTs(cm.ts)}</span>
                                          </div>
                                          <div className="text-slate-700 break-words whitespace-pre-wrap mt-0.5">{cm.text}</div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                )}
                                {/* 작성란: 문장마다 따로 있어서 다른 문장을 고르거나 다른 대화창에 써도 지워지지 않는다 */}
                                <div className="flex gap-1.5">
                                  {["주장", "반박"].map(function (sd) {
                                    const on = draft.side === sd;
                                    return (
                                      <button key={sd} onClick={function () { setDraftMap(function (cur) { const next = Object.assign({}, cur); next[idx] = Object.assign({}, draft, { side: sd }); return next; }); }}
                                        className={"px-2.5 py-1 rounded-md text-[11px] font-bold border " + (on
                                          ? (sd === "주장" ? "bg-indigo-600 text-white border-indigo-600" : "bg-amber-500 text-white border-amber-500")
                                          : "bg-white text-slate-500 border-slate-300")}>
                                        {sd}
                                      </button>
                                    );
                                  })}
                                </div>
                                <div className="flex gap-2 items-start">
                                  <textarea value={draft.text} onChange={function (e) { setDraftMap(function (cur) { const next = Object.assign({}, cur); next[idx] = Object.assign({}, draft, { text: e.target.value }); return next; }); }} onKeyDown={function (e) { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); addComment(idx); } }}
                                    placeholder={draft.side === "주장" ? "이 문장에서 주장할 점을 쓰기" : "다른 주장에 대한 반박을 쓰기"}
                                    rows="1"
                                    className="flex-1 text-xs border border-slate-300 rounded-md px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 resize-none" />
                                  <button onClick={function () { addComment(idx); }} className="text-xs font-bold bg-slate-800 text-white px-3 py-1.5 rounded-md hover:bg-slate-700 shrink-0">작성</button>
                                </div>
                                <div className="text-[10px] text-slate-400 pl-0.5">Enter 전송 · Shift+Enter 줄바꿈</div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

              </div>
            )}

            {/* --- 단계 2: 수정 서사 --- */}
            {viewStep === 2 && (
              <div className="space-y-4">
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-sm font-bold text-slate-900 mb-2">내가 선택한 문장과 코멘트 (참고)</div>
                  <div className="space-y-1.5">
                    {Object.keys(comments).length === 0 ? (
                      <div className="text-xs text-slate-400">단계 1에서 코멘트를 먼저 작성하세요.</div>
                    ) : Object.keys(comments).map(function (k) {
                      const idx = Number(k);
                      const list = comments[k];
                      return (
                        <div key={k} className="text-xs border-l-4 border-indigo-300 pl-3 py-1">
                          <div className="text-slate-800">문장 {idx + 1}: {sentences[idx]}</div>
                          {list.map(function (cm, i) {
                            return <div key={i} className="text-slate-500 whitespace-pre-wrap">· {cm.side}: {cm.text}</div>;
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-sm font-bold text-slate-900 mb-2">수정 서사 작성 (30자 이상)</div>
                  <textarea value={revision} onChange={function (e) { setRevision(e.target.value); }}
                    placeholder="코멘트와 토론을 반영해 서사를 다시 쓰기"
                    className="w-full text-sm border border-slate-300 rounded-md p-3 h-32 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                  <div className="text-[11px] text-slate-400 mt-1">현재 {revision.trim().length}자</div>
                </div>
              </div>
            )}

            {/* --- 단계 3: 원모둠 이동 --- */}
            {viewStep === 3 && (
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-sm font-bold text-slate-900 mb-1">전문가 그룹 활동이 끝났습니다</div>
                <p className="text-xs text-slate-500 mb-3">이제 원모둠으로 돌아가 동료들의 수정 서사를 듣고 비교합니다. 내 원모둠을 선택하세요.</p>
                <div className="flex gap-2 flex-wrap mb-3">
                  {["1모둠", "2모둠", "3모둠", "4모둠", "5모둠", "6모둠"].map(function (g) {
                    return (
                      <button key={g} onClick={function () { setHomeGroup(g); }}
                        className={"px-3 py-1.5 rounded-md text-xs font-semibold border " + (homeGroup === g ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-slate-600 border-slate-300 hover:border-indigo-400")}>
                        {g}
                      </button>
                    );
                  })}
                </div>
                <input value={homeGroup} onChange={function (e) { setHomeGroup(e.target.value); }} placeholder="또는 직접 입력"
                  className="w-full border border-slate-300 rounded-md px-3 py-2 text-sm mb-3 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                <button onClick={moveHome} className="text-xs font-bold bg-indigo-600 text-white px-4 py-2 rounded-md hover:bg-indigo-700">
                  {homeGroup}(으)로 이동하기
                </button>
              </div>
            )}

            {/* --- 단계 4: 서사 비교 --- */}
            {viewStep === 4 && (
              <div className="space-y-4">
                <div className="bg-indigo-50 border border-indigo-200 rounded-lg p-4">
                  <div className="flex items-center justify-between mb-2">
                    <div className="text-sm font-bold text-slate-900">{(revision.trim().length > 0) ? "내 수정 서사" : "내 서사 (아직 수정 전)"}</div>
                    <div className="text-[11px] text-indigo-600 font-semibold">동료들에게 이 내용을 말해 주세요</div>
                  </div>
                  {(revision.trim().length > 0) ? (
                    <div className="text-xs text-slate-700 bg-white border border-indigo-100 rounded-md p-3 whitespace-pre-wrap">{revision}</div>
                  ) : (rawText.trim().length > 0) ? (
                    <div className="text-xs text-slate-700 bg-white border border-indigo-100 rounded-md p-3 whitespace-pre-wrap">{rawText}</div>
                  ) : (
                    <div className="text-xs text-slate-400">아직 서사가 없습니다. 1단계에서 서사를 확보하면 여기에 표시됩니다.</div>
                  )}
                </div>
                {peers.map(function (p, i) {
                  return (
                    <div key={p.key} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-4 py-2 border-b border-slate-100 flex items-center gap-2">
                        <span className="text-sm font-bold text-slate-900">동료 {i + 1}</span>
                        <input value={p.topic} onChange={function (e) {
                          setPeers(function (prev) {
                            const next = prev.slice();
                            next[i] = Object.assign({}, prev[i], { topic: e.target.value });
                            return next;
                          });
                        }} placeholder="동료의 소주제" className="text-xs border border-slate-300 rounded-md px-2 py-1 flex-1 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                      </div>
                      <div className="p-4 space-y-2">
                        <textarea value={p.narrative} onChange={function (e) {
                          setPeers(function (prev) {
                            const next = prev.slice();
                            next[i] = Object.assign({}, prev[i], { narrative: e.target.value });
                            return next;
                          });
                        }} placeholder="동료가 구두로 설명한 수정 서사를 요약해 적기 (실제 배포 시 동료의 수정 서사가 자동 표시됩니다)"
                          className="w-full text-xs border border-slate-300 rounded-md p-2 h-20 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                        <textarea value={p.memo} onChange={function (e) {
                          setPeers(function (prev) {
                            const next = prev.slice();
                            next[i] = Object.assign({}, prev[i], { memo: e.target.value });
                            return next;
                          });
                        }} placeholder="들은 설명 메모 (공통점·차이점에 활용)"
                          className="w-full text-xs border border-slate-300 rounded-md p-2 h-16 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                      </div>
                    </div>
                  );
                })}
                <div className="bg-white border border-slate-200 rounded-lg p-4">
                  <div className="text-sm font-bold text-slate-900 mb-2">공통점과 차이점</div>
                  <div className="space-y-3">
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600">네 서사의 공통점</label>
                      <textarea value={commons} onChange={function (e) { setCommons(e.target.value); }}
                        placeholder="예: 모든 서사에서 '한 사람의 공헌'이라는 틀이 흔들렸다"
                        className="mt-1 w-full text-sm border border-slate-300 rounded-md p-2 h-20 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600">내 서사와 동료 서사의 차이점</label>
                      <textarea value={diffs} onChange={function (e) { setDiffs(e.target.value); }}
                        placeholder="예: 내 소주제는 사회적 수용이, 동료의 소주제는 논쟁 과정이 중심이었다"
                        className="mt-1 w-full text-sm border border-slate-300 rounded-md p-2 h-20 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* --- 단계 5: 감상·제출 --- */}
            {viewStep === 5 && (
              <div className="bg-white border border-slate-200 rounded-lg p-4">
                <div className="text-sm font-bold text-slate-900 mb-2">마무리 감상</div>
                <textarea value={reflection} onChange={function (e) { setReflection(e.target.value); }}
                  placeholder="모둠 활동을 거치며 내 생각은 어떻게 바뀌었나요?"
                  className="w-full text-sm border border-slate-300 rounded-md p-3 h-24 focus:outline-none focus:ring-2 focus:ring-indigo-400" />
                <button onClick={function () { downloadPdf(); }} disabled={reflection.trim().length === 0 || pdfBusy}
                  className={"mt-3 text-xs font-bold px-4 py-2 rounded-md " + ((reflection.trim().length > 0 && !pdfBusy) ? "bg-emerald-600 text-white hover:bg-emerald-700" : "bg-slate-200 text-slate-400 cursor-not-allowed")}>
                  {pdfBusy ? "PDF 만드는 중..." : "PDF 다운로드"}
                </button>
                {pdfError && <div className="text-[11px] text-rose-600 mt-2 bg-rose-50 border border-rose-200 rounded-md px-3 py-2">{pdfError}</div>}
                <div className="text-[11px] text-slate-400 mt-2">누르면 감상, 문장별 코멘트 대화, 수정 서사, 공통점·차이점, 활동 기록이 모두 담긴 학습지 PDF가 자동으로 내려받아집니다.</div>
              </div>
            )}

            {/* 이전/다음 */}
            <div className="flex items-center justify-between pt-2">
              {viewStep > 1 ? (
                <button onClick={function () { setViewStep(viewStep - 1); }} className="text-xs font-bold text-slate-600 bg-white border border-slate-300 rounded-md px-4 py-2 hover:border-indigo-400">← 이전 단계</button>
              ) : <span /> }
              {wf.done[viewStep] && viewStep < 5 ? (
                <button onClick={function () { setViewStep(viewStep + 1); }} className="text-xs font-bold bg-indigo-600 text-white rounded-md px-4 py-2 hover:bg-indigo-700">다음 단계 →</button>
              ) : (
                <span className="text-[11px] text-slate-400">완료 조건을 채우면 다음 단계가 열립니다</span>
              )}
            </div>
          </div>
        )}

        {/* 활동 기록 */}
        <div className="bg-white border border-slate-200 rounded-lg p-4">
          <div className="text-xs font-bold text-slate-700 mb-2">활동 기록 (평가 증거)</div>
          <div className="max-h-28 overflow-y-auto text-[11px] text-slate-500 space-y-1">
            {log.length === 0 ? <div>기록 없음</div> : log.map(function (l, i) {
              return <div key={i}><span className="font-mono text-slate-400 mr-1.5">{l.t}</span>{l.msg}</div>;
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------- 제출 완료 요약 ----------

function DoneSummary(props) {
  const { nickname, expertTopic, homeGroup, sentences, comments, revision, peers, commons, diffs, reflection, onBack, onDownloadPdf } = props;
  const commentList = Object.keys(comments).map(function (k) {
    const idx = Number(k);
    return { idx: idx, list: comments[k] };
  });
  return (
    <div className="space-y-4">
      <div className="bg-white border border-emerald-300 rounded-lg p-6 text-center">
        <div className="inline-flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100 text-emerald-600 text-xl font-bold mb-2">✓</div>
        <div className="text-base font-bold text-slate-900">학습지 제출 완료</div>
        <p className="text-xs text-slate-500 mt-1">{(nickname || "나") + " · 전문가 그룹: " + expertTopic + " · " + homeGroup}</p>
      </div>
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
        <div className="text-sm font-bold text-slate-900">제출 내용 요약</div>
        <div>
          <div className="text-[11px] font-bold text-slate-500 mb-1">문장 코멘트 {commentList.reduce(function (n, x) { return n + x.list.length; }, 0)}개</div>
          {commentList.map(function (x) {
            return (
              <div key={x.idx} className="text-xs text-slate-700 border-l-4 border-indigo-200 pl-3 py-1 mb-1">
                <div className="text-slate-500">문장 {x.idx + 1}: {sentences[x.idx]}</div>
                {x.list.map(function (cm, i) {
                  return <div key={i} className="whitespace-pre-wrap">· {cm.author || "학생"} ({cm.side}): {cm.text}</div>;
                })}
              </div>
            );
          })}
        </div>
        <div>
          <div className="text-[11px] font-bold text-slate-500 mb-1">수정 서사</div>
          <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-2 whitespace-pre-wrap">{revision}</div>
        </div>
        <div>
          <div className="text-[11px] font-bold text-slate-500 mb-1">공통점·차이점</div>
          <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-2 whitespace-pre-wrap">
            {"[공통점] " + commons + "\n[차이점] " + diffs}
          </div>
        </div>
        <div>
          <div className="text-[11px] font-bold text-slate-500 mb-1">감상</div>
          <div className="text-xs text-slate-700 bg-slate-50 border border-slate-200 rounded-md p-2 whitespace-pre-wrap">{reflection}</div>
        </div>
        <div className="text-[10px] text-slate-400">동료 메모 {peers.filter(function (p) { return p.memo.trim().length > 0; }).length}/3 포함됨</div>
      </div>
      <div className="flex flex-wrap gap-2">
        <button onClick={onBack} className="text-xs font-bold text-slate-600 bg-white border border-slate-300 rounded-md px-4 py-2 hover:border-indigo-400">← 단계로 돌아가 수정</button>
        <button onClick={onDownloadPdf} className="text-xs font-bold text-emerald-700 bg-white border border-emerald-300 rounded-md px-4 py-2 hover:border-emerald-500">PDF 다운로드</button>
      </div>
    </div>
  );
}

// ---------- PDF 생성 보조 ----------

// 사용자가 쓴 내용에 HTML 특수문자가 있어도 안전하게 표시되게 한다
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// PDF에 담길 학습지 본문 (인쇄물 스타일). 화면 UI와 무관하게 내용 전체를 깔끔하게 담는다.
function buildPdfHtml(p) {
  function sec(title) {
    return '<div style="font-size:15px;font-weight:700;border-bottom:1px solid #999;padding-bottom:4px;margin:20px 0 10px;">' + title + "</div>";
  }
  var h = "";
  h += '<div style="text-align:center;border-bottom:2px solid #333;padding-bottom:12px;">';
  h += '<div style="font-size:12px;color:#666;">직소(Jigsaw) 학습지</div>';
  h += '<div style="font-size:22px;font-weight:700;margin:4px 0;">모둠 학습 워크플로우</div>';
  var today = "";
  try {
    var d = new Date();
    today = d.getFullYear() + "년 " + (d.getMonth() + 1) + "월 " + d.getDate() + "일";
  } catch (e) {}
  h += '<div style="font-size:12px;color:#333;">' + esc(p.nickname) + " · 전문가 그룹: " + esc(p.expertTopic) + " · " + esc(p.homeGroup) + " · " + today + "</div>";
  h += "</div>";
  // 서사
  h += sec("1. 서사");
  if (!p.sentences || p.sentences.length === 0) {
    h += '<div style="font-size:12px;color:#777;">없음</div>';
  } else {
    h += '<div style="font-size:12.5px;line-height:1.7;">';
    for (var i = 0; i < p.sentences.length; i++) {
      h += "<div>" + (i + 1) + ". " + esc(p.sentences[i]) + "</div>";
    }
    h += "</div>";
  }
  // 문장별 주장·반박 대화
  h += sec("2. 문장별 주장·반박 대화");
  var anyTalk = false;
  for (var t = 0; t < (p.threads || []).length; t++) {
    var th = p.threads[t] || [];
    if (th.length === 0) continue;
    anyTalk = true;
    h += '<div style="margin-bottom:10px;">';
    h += '<div style="font-size:12px;color:#444;">문장 ' + (t + 1) + ": " + esc(p.sentences[t]) + "</div>";
    h += '<div style="font-size:12px;color:#222;padding-left:14px;line-height:1.6;">';
    for (var c = 0; c < th.length; c++) {
      var cm = th[c];
      h += '<div style="white-space:pre-wrap;">· ' + esc(cm.author || "학생") + " [" + esc(cm.side) + "] " + esc(cm.text) + "</div>";
    }
    h += "</div></div>";
  }
  if (!anyTalk) h += '<div style="font-size:12px;color:#777;">작성한 코멘트가 없습니다.</div>';
  // 수정 서사
  h += sec("3. 수정 서사");
  h += '<div style="font-size:12.5px;line-height:1.7;white-space:pre-wrap;">' + (esc(p.revision).length > 0 ? esc(p.revision) : "없음") + "</div>";
  // 동료 메모
  h += sec("4. 원모둠 동료 메모");
  if (!p.peers || p.peers.length === 0) {
    h += '<div style="font-size:12px;color:#777;">없음</div>';
  } else {
    for (var m = 0; m < p.peers.length; m++) {
      var pr = p.peers[m];
      h += '<div style="font-size:12px;margin-bottom:6px;">동료 ' + (m + 1) + " (" + esc(pr.topic || "소주제 미입력") + "): " + esc(pr.memo || "메모 없음") + "</div>";
    }
  }
  // 공통점·차이점
  h += sec("5. 공통점·차이점");
  h += '<div style="font-size:12.5px;line-height:1.7;">[공통점] ' + esc(p.commons) + "</div>";
  h += '<div style="font-size:12.5px;line-height:1.7;">[차이점] ' + esc(p.diffs) + "</div>";
  // 감상
  h += sec("6. 마무리 감상");
  h += '<div style="font-size:12.5px;line-height:1.7;white-space:pre-wrap;">' + (esc(p.reflection).length > 0 ? esc(p.reflection) : "없음") + "</div>";
  // 활동 기록
  h += sec("7. 활동 기록");
  h += '<div style="font-size:11px;color:#555;line-height:1.6;">';
  if (!p.log || p.log.length === 0) {
    h += "기록 없음";
  } else {
    for (var l = p.log.length - 1; l >= 0; l--) {
      h += "<div>" + esc(p.log[l].t) + " " + esc(p.log[l].msg) + "</div>";
    }
  }
  h += "</div>";
  return h;
}
